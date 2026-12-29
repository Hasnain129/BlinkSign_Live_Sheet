import express from 'express';
import cookieParser from 'cookie-parser';
import {
  OAUTH_STATE_COOKIE_NAME,
  PENDING_REFRESH_COOKIE_NAME,
  applyNoStoreHeaders,
  claimInitialPassword,
  clearSessionCookie,
  consumeOAuthState,
  createOAuthState,
  extractSessionToken,
  getAuthBootstrapState,
  getRedirectUri,
  getSessionExpiryMs,
  isSafeCookieMutationRequest,
  isValidSessionToken,
  issueSessionToken,
  renderOAuthCallbackHtml,
  requireAdminAuth,
  requireAppAuth,
  revokeSessionToken,
  sealTokenCookiePayload,
  setSessionCookie,
  unsealTokenCookiePayload,
  verifyAccessPassword,
} from './auth.ts';
import {
  CommentsStoreError,
  createAdminColumn,
  deleteAdminColumnWithCells,
  getAnnotationWorkspaceId,
  getWorkspaceComments,
  renameAdminColumn,
  saveCommentCell,
  verifyCommentsDatabaseConnection,
} from './commentsStore.ts';
import { handleCronSyncRequest } from './cronHandler.ts';
import { ZOHO_DATA_CENTERS, type ZohoDataCenterCode } from './types.ts';
import {
  ZohoApiError,
  clearRuntimeOverrides,
  clearSanitizedApiLogs,
  diagnoseZohoOAuth,
  exchangeOAuthCodeForRefreshToken,
  getBulkJobSnapshotAsync,
  getLastCachedPayloadAsync,
  getPublicConfigStatus,
  getRefreshTokenForAuthorizedReveal,
  getSanitizedApiLogs,
  isServerlessMode,
  pollBulkExportJobOnce,
  resolveZohoConfig,
  startBulkExportJob,
  testBulkExportConnection,
  updateRuntimeConfig,
} from './zohoClient.ts';

const STATE_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/callback',
};

const PENDING_REFRESH_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/api/zoho',
};

interface SealedPendingRefreshPayload {
  refreshToken: string;
  clientId: string;
  dataCenter: ZohoDataCenterCode;
  validatedAt: string;
  tokenLength: number;
  segmentCount: number;
}

export function createApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // --- Application Access Authentication Routes ---

  app.get('/api/auth/state', (req, res) => {
    applyNoStoreHeaders(res);
    const { token, source } = extractSessionToken(req);
    const authenticated = isValidSessionToken(token);
    if (!authenticated && source === 'cookie') {
      clearSessionCookie(res);
    }
    const expiresAtMs = authenticated ? getSessionExpiryMs(token) : null;
    const bootstrap = getAuthBootstrapState();
    res.json({
      authenticated,
      sessionExpiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
      bootstrapMode: bootstrap.mode,
      dataCenters: Object.values(ZOHO_DATA_CENTERS).map((dc) => ({
        code: dc.code,
        label: dc.label,
        analyticsApiUrl: dc.analyticsApiUrl,
        accountsUrl: dc.accountsUrl,
      })),
    });
  });

  app.post('/api/auth/setup', async (req, res) => {
    applyNoStoreHeaders(res);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const result = await claimInitialPassword(password);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    const sessionToken = issueSessionToken();
    setSessionCookie(res, sessionToken);
    res.json({ ok: true, sessionToken });
  });

  app.post('/api/auth/login', async (req, res) => {
    applyNoStoreHeaders(res);
    const bootstrap = getAuthBootstrapState();
    if (bootstrap.mode === 'needs-setup') {
      res.status(400).json({
        error: isServerlessMode()
          ? 'Set APP_ACCESS_PASSWORD in your Vercel Environment Variables and redeploy before unlocking.'
          : 'Please create an initial access password first.',
      });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      res.status(400).json({ error: 'Enter your access password.' });
      return;
    }
    const valid = await verifyAccessPassword(password);
    if (!valid) {
      res.status(401).json({ error: 'Incorrect access password.' });
      return;
    }
    const sessionToken = issueSessionToken();
    setSessionCookie(res, sessionToken);
    res.json({ ok: true, sessionToken });
  });

  app.post('/api/auth/logout', (req, res) => {
    applyNoStoreHeaders(res);
    const { token, source } = extractSessionToken(req);
    if (source === 'cookie' && !isSafeCookieMutationRequest(req)) {
      res.status(403).json({
        error: 'Cross-site request rejected.',
        code: 'CSRF_REJECTED',
      });
      return;
    }
    revokeSessionToken(token);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // --- Zoho OAuth 2.0 Popup Authorization Flow ---

  app.get('/api/oauth/url', requireAdminAuth, (_req, res) => {
    const { config } = resolveZohoConfig();
    if (!config.clientId) {
      res.status(400).json({
        error:
          'Enter and save your Zoho Client ID before starting interactive Zoho OAuth authorization.',
      });
      return;
    }
    const dc = ZOHO_DATA_CENTERS[config.dataCenter];
    const { state, nonce } = createOAuthState();

    res.cookie(OAUTH_STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_BASE,
      maxAge: 10 * 60 * 1000,
    });

    const params = new URLSearchParams({
      scope: 'ZohoAnalytics.data.read',
      client_id: config.clientId,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      redirect_uri: getRedirectUri('/auth/callback'),
      state,
    });

    res.json({
      url: `${dc.accountsUrl}/oauth/v2/auth?${params.toString()}`,
      redirectUri: getRedirectUri('/auth/callback'),
    });
  });

  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const accountsServer =
      typeof req.query['accounts-server'] === 'string' ? req.query['accounts-server'] : undefined;
    const stateNonce = req.cookies?.[OAUTH_STATE_COOKIE_NAME] as string | undefined;

    res.clearCookie(OAUTH_STATE_COOKIE_NAME, STATE_COOKIE_BASE);

    if (error || !code || !consumeOAuthState(state, stateNonce)) {
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, error || 'Invalid or expired OAuth state.'));
      return;
    }

    try {
      const issued = await exchangeOAuthCodeForRefreshToken({
        code,
        redirectUri: getRedirectUri('/auth/callback'),
        accountsServer,
      });
      // Seal the newly validated refresh_token in a short-lived HttpOnly cookie scoped to /api/zoho
      // so Copy Refresh Token always returns this exact token across Vercel containers & restarts.
      const sealed = sealTokenCookiePayload(
        {
          refreshToken: issued.refreshToken,
          clientId: issued.clientId,
          dataCenter: issued.dataCenter,
          validatedAt: issued.validatedAt,
          tokenLength: issued.tokenLength,
          segmentCount: issued.segmentCount,
        },
        15 * 60 * 1000,
      );
      res.cookie(PENDING_REFRESH_COOKIE_NAME, sealed, {
        ...PENDING_REFRESH_COOKIE_BASE,
        maxAge: 15 * 60 * 1000,
      });
      res.type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Zoho OAuth token exchange failed.';
      res.status(500).type('html').send(renderOAuthCallbackHtml(false, message));
    }
  });

  // --- Protected Zoho Analytics REST API v2 Proxy Routes ---

  app.get('/api/zoho/config', requireAppAuth, (req, res) => {
    const sealed = unsealTokenCookiePayload<SealedPendingRefreshPayload>(
      req.cookies?.[PENDING_REFRESH_COOKIE_NAME] as string | undefined,
    );
    const status = getPublicConfigStatus();
    res.json({
      ...status,
      ...(sealed
        ? {
            hasRefreshToken: true,
            refreshTokenSource: 'runtime' as const,
            oauthCallbackReceivedRefreshToken: true,
            oauthCallbackAt: sealed.validatedAt,
            refreshTokenValidated: true,
            refreshTokenOverrideActive: true,
          }
        : {}),
      redirectUri: getRedirectUri('/auth/callback'),
      callbackPath: '/auth/callback',
    });
  });

  app.post('/api/zoho/config', requireAdminAuth, (req, res) => {
    try {
      const status = updateRuntimeConfig({
        clientId: typeof req.body?.clientId === 'string' ? req.body.clientId : undefined,
        clientSecret: typeof req.body?.clientSecret === 'string' ? req.body.clientSecret : undefined,
        refreshToken: typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined,
        orgId: typeof req.body?.orgId === 'string' ? req.body.orgId : undefined,
        workspaceId: typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined,
        viewId: typeof req.body?.viewId === 'string' ? req.body.viewId : undefined,
        dataCenter: typeof req.body?.dataCenter === 'string' ? req.body.dataCenter : undefined,
      });
      res.json({ ok: true, config: status });
    } catch (err) {
      if (err instanceof ZohoApiError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to update Zoho connection settings.' });
    }
  });

  app.post('/api/zoho/config/reset', requireAdminAuth, (_req, res) => {
    res.clearCookie(PENDING_REFRESH_COOKIE_NAME, PENDING_REFRESH_COOKIE_BASE);
    const status = clearRuntimeOverrides();
    res.json({ ok: true, config: status });
  });

  app.post('/api/zoho/oauth/diagnose', requireAdminAuth, async (req, res) => {
    const sealed = unsealTokenCookiePayload<SealedPendingRefreshPayload>(
      req.cookies?.[PENDING_REFRESH_COOKIE_NAME] as string | undefined,
    );
    const diag = await diagnoseZohoOAuth(
      sealed
        ? {
            refreshToken: sealed.refreshToken,
            clientId: sealed.clientId,
            dataCenter: sealed.dataCenter,
          }
        : null,
    );
    res.json(diag);
  });

  app.post('/api/zoho/refresh-token/reveal', requireAdminAuth, (req, res) => {
    const envRefresh = (process.env['ZOHO_REFRESH_TOKEN'] ?? '').trim();
    const sealed = unsealTokenCookiePayload<SealedPendingRefreshPayload>(
      req.cookies?.[PENDING_REFRESH_COOKIE_NAME] as string | undefined,
    );
    if (sealed && sealed.refreshToken) {
      res.json({
        ok: true,
        refreshToken: sealed.refreshToken,
        source: 'oauth-callback',
        validated: true,
        dataCenter: sealed.dataCenter,
        tokenLength: sealed.tokenLength,
        segmentCount: sealed.segmentCount,
        matchesEnvSecret: Boolean(envRefresh && envRefresh === sealed.refreshToken),
      });
      return;
    }

    const tokenData = getRefreshTokenForAuthorizedReveal();
    if (!tokenData) {
      res.status(404).json({
        error:
          'No Zoho refresh token is currently stored on the server. Click "Re-authorize Zoho" to issue one.',
      });
      return;
    }

    res.json({
      ok: true,
      refreshToken: tokenData.refreshToken,
      source: tokenData.source,
      validated: false,
      dataCenter: resolveZohoConfig().config.dataCenter,
      tokenLength: tokenData.refreshToken.length,
      segmentCount: tokenData.refreshToken.split('.').length,
      matchesEnvSecret: Boolean(envRefresh && envRefresh === tokenData.refreshToken),
    });
  });

  app.post('/api/zoho/test', requireAdminAuth, async (req, res) => {
    try {
      const override = {
        clientId:
          typeof req.body?.clientId === 'string' && req.body.clientId.trim()
            ? req.body.clientId.trim()
            : undefined,
        clientSecret:
          typeof req.body?.clientSecret === 'string' && req.body.clientSecret.trim()
            ? req.body.clientSecret.trim()
            : undefined,
        refreshToken:
          typeof req.body?.refreshToken === 'string' && req.body.refreshToken.trim()
            ? req.body.refreshToken.trim()
            : undefined,
        orgId:
          typeof req.body?.orgId === 'string' && req.body.orgId.trim()
            ? req.body.orgId.trim()
            : undefined,
        workspaceId:
          typeof req.body?.workspaceId === 'string' && req.body.workspaceId.trim()
            ? req.body.workspaceId.trim()
            : undefined,
        viewId:
          typeof req.body?.viewId === 'string' && req.body.viewId.trim()
            ? req.body.viewId.trim()
            : undefined,
        dataCenter:
          typeof req.body?.dataCenter === 'string' &&
          Object.prototype.hasOwnProperty.call(ZOHO_DATA_CENTERS, req.body.dataCenter.trim())
            ? (req.body.dataCenter.trim() as ZohoDataCenterCode)
            : undefined,
      };

      const payload = await testBulkExportConnection(override);

      res.json({
        ok: true,
        rowCount: payload.rowCount,
        columnCount: payload.columnCount,
        sampleColumns: payload.columns.slice(0, 8).map((c) => c.name),
        syncMethod: payload.syncMethod,
        jobId: payload.jobId,
        jobCode: payload.jobCode,
        jobStatus: payload.jobStatus,
        durationMs: payload.durationMs,
        testedAt: payload.syncedAt,
      });
    } catch (err) {
      if (err instanceof ZohoApiError) {
        res
          .status(err.status === 502 || err.status === 503 || err.status === 504 ? 500 : err.status)
          .json({
            ok: false,
            error: err.message,
            zohoCode: err.zohoCode,
            needsCredentials: err.needsCredentials,
          });
        return;
      }
      res.status(500).json({
        ok: false,
        error: 'Connection test failed unexpectedly.',
      });
    }
  });

  // --- Asynchronous Bulk Export Job Endpoints ---

  app.post('/api/zoho/jobs/start', requireAppAuth, async (req, res) => {
    applyNoStoreHeaders(res);
    try {
      const status = getPublicConfigStatus();
      if (!status.configured) {
        res.status(400).json({
          error: `Zoho Analytics credentials are not configured yet (${status.missingFields.join(', ')}).`,
          needsCredentials: true,
          missingFields: status.missingFields,
        });
        return;
      }

      const trigger = req.body?.trigger === 'login' ? 'login' : 'manual';
      const snapshot = await startBulkExportJob(trigger);
      res.json(snapshot);
    } catch (err) {
      const hasCachedData = Boolean(await getLastCachedPayloadAsync().catch(() => null));
      if (err instanceof ZohoApiError) {
        res
          .status(err.status === 502 || err.status === 503 || err.status === 504 ? 500 : err.status)
          .json({
            error: err.message,
            zohoCode: err.zohoCode,
            needsCredentials: err.needsCredentials,
            hasCachedData,
          });
        return;
      }
      res.status(500).json({
        error: 'Failed to start Zoho Bulk Export job.',
        hasCachedData,
      });
    }
  });

  // Authenticated Scheduled Sync Endpoint (supports both GET for Vercel Cron and POST for external cron)
  app.get('/api/cron/sync', handleCronSyncRequest);
  app.post('/api/cron/sync', handleCronSyncRequest);

  app.get('/api/zoho/jobs/status', requireAppAuth, async (req, res) => {
    applyNoStoreHeaders(res);
    const jobIdParam = typeof req.query['jobId'] === 'string' ? req.query['jobId'].trim() : '';
    if (isServerlessMode() && jobIdParam) {
      try {
        const snapshot = await pollBulkExportJobOnce(jobIdParam);
        res.json(snapshot);
        return;
      } catch (err) {
        if (err instanceof ZohoApiError) {
          res.status(err.status).json({ error: err.message, zohoCode: err.zohoCode });
          return;
        }
        res.status(500).json({ error: 'Unable to check Zoho export job status.' });
        return;
      }
    }
    res.json(await getBulkJobSnapshotAsync());
  });

  app.get('/api/zoho/logs', requireAppAuth, (_req, res) => {
    res.json({ logs: getSanitizedApiLogs() });
  });

  app.post('/api/zoho/logs/clear', requireAppAuth, (_req, res) => {
    clearSanitizedApiLogs();
    res.json({ ok: true, logs: [] });
  });

  app.get('/api/zoho/data/cached', requireAppAuth, async (_req, res) => {
    applyNoStoreHeaders(res);
    const cached = await getLastCachedPayloadAsync();
    if (!cached) {
      res.status(404).json({ error: 'No cached snapshot available yet.' });
      return;
    }
    res.json(cached);
  });

  // --- Server-Side Firestore Comments API (Firebase Admin SDK, blinksign-live-sheet) ---

  const resolveActiveWorkspaceIds = (explicitWorkspaceId?: string) => {
    const { config } = resolveZohoConfig();
    const zohoWorkspaceId = config.workspaceId || '1700113000001852001';
    const zohoViewId = config.viewId || '1700113000088101002';
    const workspaceId =
      explicitWorkspaceId && explicitWorkspaceId.trim()
        ? explicitWorkspaceId.trim()
        : getAnnotationWorkspaceId(zohoWorkspaceId, zohoViewId);
    return { workspaceId, zohoWorkspaceId, zohoViewId };
  };

  app.get('/api/comments', requireAppAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    try {
      const requestedWs =
        typeof req.query['workspaceId'] === 'string' ? req.query['workspaceId'] : undefined;
      const { workspaceId } = resolveActiveWorkspaceIds(requestedWs);
      const data = await getWorkspaceComments(workspaceId);
      res.json({ ok: true, configured: true, ...data });
    } catch (err) {
      if (err instanceof CommentsStoreError) {
        res.status(err.status).json({
          ok: false,
          configured: err.code !== 'FIREBASE_NOT_CONFIGURED' && err.code !== 'FIREBASE_INVALID_CREDENTIALS',
          code: err.code,
          error: err.message,
        });
        return;
      }
      res.status(500).json({ ok: false, error: 'Unable to load comments.' });
    }
  });

  app.put('/api/comments/cell', requireAppAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    try {
      const requestedWs =
        typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined;
      const { workspaceId, zohoWorkspaceId, zohoViewId } = resolveActiveWorkspaceIds(requestedWs);
      const result = await saveCommentCell({
        workspaceId,
        zohoWorkspaceId,
        zohoViewId,
        columnId: typeof req.body?.columnId === 'string' ? req.body.columnId : '',
        recordKey: typeof req.body?.recordKey === 'string' ? req.body.recordKey : '',
        recordIdLabel: typeof req.body?.recordIdLabel === 'string' ? req.body.recordIdLabel : '',
        value: req.body?.value,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof CommentsStoreError) {
        res.status(err.status).json({
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      res.status(500).json({ ok: false, error: 'Unable to save comment.' });
    }
  });

  app.post('/api/comments/columns', requireAdminAuth, async (req, res) => {
    try {
      const requestedWs =
        typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined;
      const { workspaceId, zohoWorkspaceId, zohoViewId } = resolveActiveWorkspaceIds(requestedWs);
      const column = await createAdminColumn({
        workspaceId,
        zohoWorkspaceId,
        zohoViewId,
        name: req.body?.name,
        order: req.body?.order,
      });
      res.status(201).json({ ok: true, column });
    } catch (err) {
      if (err instanceof CommentsStoreError) {
        res.status(err.status).json({ ok: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ ok: false, error: 'Unable to create column.' });
    }
  });

  app.patch('/api/comments/columns/:columnId', requireAdminAuth, async (req, res) => {
    try {
      const requestedWs =
        typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined;
      const { workspaceId } = resolveActiveWorkspaceIds(requestedWs);
      const result = await renameAdminColumn({
        workspaceId,
        columnId: req.params['columnId'] ?? '',
        name: req.body?.name,
      });
      res.json({ ok: true, column: result });
    } catch (err) {
      if (err instanceof CommentsStoreError) {
        res.status(err.status).json({ ok: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ ok: false, error: 'Unable to rename column.' });
    }
  });

  app.delete('/api/comments/columns/:columnId', requireAdminAuth, async (req, res) => {
    try {
      const requestedWs =
        typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : undefined;
      const { workspaceId } = resolveActiveWorkspaceIds(requestedWs);
      const result = await deleteAdminColumnWithCells({
        workspaceId,
        columnId: req.params['columnId'] ?? '',
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof CommentsStoreError) {
        res.status(err.status).json({ ok: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ ok: false, error: 'Unable to delete column.' });
    }
  });

  app.post('/api/comments/verify', requireAdminAuth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    try {
      const result = await verifyCommentsDatabaseConnection();
      res.json(result);
    } catch (err) {
      if (err instanceof CommentsStoreError) {
        res.status(err.status).json({ ok: false, code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ ok: false, error: 'Unable to verify comments database.' });
    }
  });

  return app;
}
