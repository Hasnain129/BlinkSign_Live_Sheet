import express from 'express';
import cookieParser from 'cookie-parser';
import {
  OAUTH_STATE_COOKIE_NAME,
  claimInitialPassword,
  consumeOAuthState,
  createOAuthState,
  extractBearerToken,
  getAuthBootstrapState,
  getRedirectUri,
  isValidSessionToken,
  issueSessionToken,
  renderOAuthCallbackHtml,
  requireAppAuth,
  revokeSessionToken,
  verifyAccessPassword,
} from './auth.ts';
import { handleCronSyncRequest } from './cronHandler.ts';
import { ZOHO_DATA_CENTERS, type ZohoDataCenterCode } from './types.ts';
import {
  ZohoApiError,
  clearRuntimeOverrides,
  clearSanitizedApiLogs,
  exchangeOAuthCodeForRefreshToken,
  getBulkJobSnapshot,
  getLastCachedPayload,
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

// Rate limiter for administrator re-authentication attempts on refresh token reveal
const revealFailures = new Map<string, { count: number; resetAt: number }>();
const REVEAL_MAX_FAILURES = 5;
const REVEAL_WINDOW_MS = 5 * 60 * 1000;

export function createApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // --- Application Access Authentication Routes ---

  app.get('/api/auth/state', (req, res) => {
    const token = extractBearerToken(req);
    const authenticated = isValidSessionToken(token);
    const bootstrap = getAuthBootstrapState();
    res.json({
      authenticated,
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
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const result = await claimInitialPassword(password);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    const sessionToken = issueSessionToken();
    res.json({ ok: true, sessionToken });
  });

  app.post('/api/auth/login', async (req, res) => {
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
    res.json({ ok: true, sessionToken });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    revokeSessionToken(token);
    res.json({ ok: true });
  });

  // --- Zoho OAuth 2.0 Popup Authorization Flow ---

  app.get('/api/oauth/url', requireAppAuth, (_req, res) => {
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
      await exchangeOAuthCodeForRefreshToken({
        code,
        redirectUri: getRedirectUri('/auth/callback'),
        accountsServer,
      });
      res.type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Zoho OAuth token exchange failed.';
      res.status(500).type('html').send(renderOAuthCallbackHtml(false, message));
    }
  });

  // --- Protected Zoho Analytics REST API v2 Proxy Routes ---

  app.get('/api/zoho/config', requireAppAuth, (_req, res) => {
    res.json({
      ...getPublicConfigStatus(),
      callbackPath: '/auth/callback',
    });
  });

  app.post('/api/zoho/config', requireAppAuth, (req, res) => {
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

  app.post('/api/zoho/config/reset', requireAppAuth, (_req, res) => {
    const status = clearRuntimeOverrides();
    res.json({ ok: true, config: status });
  });

  app.post('/api/zoho/refresh-token/reveal', requireAppAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');

    const clientKey = req.ip || 'unknown';
    const now = Date.now();
    const record = revealFailures.get(clientKey);
    if (record && record.resetAt > now && record.count >= REVEAL_MAX_FAILURES) {
      const waitSec = Math.ceil((record.resetAt - now) / 1000);
      res.status(429).json({
        error: `Too many failed verification attempts. Try again in ${waitSec}s.`,
      });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      res.status(400).json({ error: 'Enter your administrator access password to continue.' });
      return;
    }

    const valid = await verifyAccessPassword(password);
    if (!valid) {
      const nextCount = record && record.resetAt > now ? record.count + 1 : 1;
      revealFailures.set(clientKey, {
        count: nextCount,
        resetAt: record && record.resetAt > now ? record.resetAt : now + REVEAL_WINDOW_MS,
      });
      res.status(403).json({ error: 'Incorrect administrator password.' });
      return;
    }

    revealFailures.delete(clientKey);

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
    });
  });

  app.post('/api/zoho/test', requireAppAuth, async (req, res) => {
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
      if (err instanceof ZohoApiError) {
        res
          .status(err.status === 502 || err.status === 503 || err.status === 504 ? 500 : err.status)
          .json({
            error: err.message,
            zohoCode: err.zohoCode,
            needsCredentials: err.needsCredentials,
            hasCachedData: Boolean(getLastCachedPayload()),
          });
        return;
      }
      res.status(500).json({
        error: 'Failed to start Zoho Bulk Export job.',
        hasCachedData: Boolean(getLastCachedPayload()),
      });
    }
  });

  // Authenticated Scheduled Sync Endpoint (supports both GET for Vercel Cron and POST for external cron)
  app.get('/api/cron/sync', handleCronSyncRequest);
  app.post('/api/cron/sync', handleCronSyncRequest);

  app.get('/api/zoho/jobs/status', requireAppAuth, async (req, res) => {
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
    res.json(getBulkJobSnapshot());
  });

  app.get('/api/zoho/logs', requireAppAuth, (_req, res) => {
    res.json({ logs: getSanitizedApiLogs() });
  });

  app.post('/api/zoho/logs/clear', requireAppAuth, (_req, res) => {
    clearSanitizedApiLogs();
    res.json({ ok: true, logs: [] });
  });

  app.get('/api/zoho/data/cached', requireAppAuth, (_req, res) => {
    const cached = getLastCachedPayload();
    if (!cached) {
      res.status(404).json({ error: 'No cached snapshot available yet.' });
      return;
    }
    res.json(cached);
  });

  return app;
}
