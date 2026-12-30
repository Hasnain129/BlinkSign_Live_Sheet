import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
const MAX_REVOKED_TOKENS = 2000;
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CONSUMED_STATES = 500;

export const SESSION_COOKIE_NAME = 'zls_session';
export const OAUTH_STATE_COOKIE_NAME = 'zoho_oauth_state_nonce';
export const PENDING_REFRESH_COOKIE_NAME = 'zoho_pending_refresh_token';
const CSRF_HEADER_NAME = 'x-requested-with';
const CSRF_HEADER_VALUE = 'ZohoLiveSheet';
const SESSION_TOKEN_REGEX = /^([a-f0-9]{10,16}\.[a-f0-9]{32}\.[a-f0-9]{12}\.[a-f0-9]{64})$/i;

interface PasswordHashRecord {
  saltHex: string;
  hashHex: string;
}

const globalAuthStore = globalThis as typeof globalThis & {
  __zlsRevokedTokens?: Map<string, number>;
  __zlsConsumedStates?: Map<string, number>;
  __zlsEphemeralSigningKey?: string;
  __zlsClaimedPasswordHash?: PasswordHashRecord | null;
  __zlsAdminAuthFailures?: Map<string, { count: number; resetAt: number }>;
};

const revokedTokens = (globalAuthStore.__zlsRevokedTokens ??= new Map());
const consumedStates = (globalAuthStore.__zlsConsumedStates ??= new Map());
const adminAuthFailures = (globalAuthStore.__zlsAdminAuthFailures ??= new Map());

const ADMIN_MAX_FAILURES = 5;
const ADMIN_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_ADMIN_FAILURE_KEYS = 1000;

function isVercelEnvironment(): boolean {
  return Boolean(process.env['VERCEL']);
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function getEnvAccessPassword(): string {
  return (process.env['APP_ACCESS_PASSWORD'] ?? '').trim();
}

function getEnvAdminPassword(): string {
  return (process.env['ADMIN_ACCESS_PASSWORD'] ?? '').trim();
}

/**
 * Resolves a deterministic HMAC signing key across serverless instances.
 * Priority: SESSION_SECRET env var -> deterministic HMAC derived from APP_ACCESS_PASSWORD
 * -> ephemeral per-process secret for local/unconfigured dev previews.
 */
function getSigningKey(): string {
  const explicit = (process.env['SESSION_SECRET'] ?? '').trim();
  if (explicit.length >= 16) {
    return explicit;
  }
  const envPass = getEnvAccessPassword();
  if (envPass.length > 0) {
    return crypto
      .createHmac('sha256', 'zoho-live-sheet-session-key-v1')
      .update(envPass, 'utf8')
      .digest('hex');
  }
  if (!globalAuthStore.__zlsEphemeralSigningKey) {
    globalAuthStore.__zlsEphemeralSigningKey = crypto.randomBytes(32).toString('hex');
  }
  return globalAuthStore.__zlsEphemeralSigningKey;
}

function hmacSign(payload: string): string {
  return crypto
    .createHmac('sha256', getSigningKey())
    .update(payload, 'utf8')
    .digest('hex');
}

function getEncryptionKey(): Buffer {
  return crypto
    .createHmac('sha256', getSigningKey())
    .update('zoho-live-sheet-cookie-enc-v1', 'utf8')
    .digest();
}

export function sealTokenCookiePayload(data: Record<string, unknown>, ttlMs = 10 * 60 * 1000): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const envelope = JSON.stringify({ ...data, exp: Date.now() + ttlMs });
  const encrypted = Buffer.concat([cipher.update(envelope, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${authTag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function unsealTokenCookiePayload<T = Record<string, unknown>>(raw: string | undefined): T | null {
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  try {
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const authTag = Buffer.from(tagB64, 'base64url');
    const encrypted = Buffer.from(dataB64, 'base64url');
    if (iv.length !== 12 || authTag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as { exp?: number } & T;
    if (typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function pruneExpiryMap(map: Map<string, number>, maxEntries: number, now: number): void {
  for (const [key, exp] of map.entries()) {
    if (exp <= now) map.delete(key);
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export function getAuthBootstrapState(): {
  mode: 'env-configured' | 'claimed' | 'needs-setup';
} {
  if (getEnvAccessPassword().length > 0) {
    return { mode: 'env-configured' };
  }
  if (globalAuthStore.__zlsClaimedPasswordHash) {
    return { mode: 'claimed' };
  }
  return { mode: 'needs-setup' };
}

function deriveScryptHex(password: string, saltHex: string): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(saltHex, 'hex'), 64, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey.toString('hex'));
    });
  });
}

export async function claimInitialPassword(password: string): Promise<{ ok: boolean; error?: string }> {
  if (isVercelEnvironment() && getEnvAccessPassword().length === 0) {
    return {
      ok: false,
      error:
        'Set APP_ACCESS_PASSWORD in your Vercel Environment Variables (Production & Preview) and redeploy to enable password protection.',
    };
  }
  const state = getAuthBootstrapState();
  if (state.mode !== 'needs-setup') {
    return { ok: false, error: 'Application access password is already configured.' };
  }
  const trimmed = password.trim();
  if (trimmed.length < 8) {
    return { ok: false, error: 'Choose an access password of at least 8 characters.' };
  }
  const saltHex = crypto.randomBytes(16).toString('hex');
  const hashHex = await deriveScryptHex(trimmed, saltHex);
  // Re-check atomically after async derivation
  if (getAuthBootstrapState().mode !== 'needs-setup') {
    return { ok: false, error: 'Application access password is already configured.' };
  }
  globalAuthStore.__zlsClaimedPasswordHash = { saltHex, hashHex };
  return { ok: true };
}

export async function verifyAccessPassword(candidate: string): Promise<boolean> {
  const envPass = getEnvAccessPassword();
  if (envPass.length > 0) {
    return timingSafeHexEqual(sha256Hex(candidate), sha256Hex(envPass));
  }
  const claimed = globalAuthStore.__zlsClaimedPasswordHash;
  if (!claimed) {
    return false;
  }
  const candidateHash = await deriveScryptHex(candidate, claimed.saltHex);
  return timingSafeHexEqual(candidateHash, claimed.hashHex);
}

/**
 * Verifies administrator credentials for sensitive credential-management endpoints.
 * Prioritizes ADMIN_ACCESS_PASSWORD when configured so normal app users cannot invoke
 * admin endpoints even with a valid shared APP_ACCESS_PASSWORD session.
 */
export async function verifyAdminPassword(candidate: string): Promise<boolean> {
  if (!candidate) return false;
  const envAdminPass = getEnvAdminPassword();
  if (envAdminPass.length > 0) {
    return timingSafeHexEqual(sha256Hex(candidate), sha256Hex(envAdminPass));
  }
  return verifyAccessPassword(candidate);
}

function getPasswordVersionTag(): string {
  const envPass = getEnvAccessPassword();
  if (envPass.length > 0) {
    return crypto
      .createHmac('sha256', 'zoho-live-sheet-pw-ver-v1')
      .update(envPass, 'utf8')
      .digest('hex')
      .slice(0, 12);
  }
  const claimed = globalAuthStore.__zlsClaimedPasswordHash;
  if (claimed) {
    return crypto
      .createHmac('sha256', 'zoho-live-sheet-pw-ver-v1')
      .update(`${claimed.saltHex}:${claimed.hashHex}`, 'utf8')
      .digest('hex')
      .slice(0, 12);
  }
  return '000000000000';
}

export function applyNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
}

export function setSessionCookie(res: Response, token: string): void {
  const expiresUtc = new Date(Date.now() + SESSION_TTL_MS).toUTCString();
  const cookieValue = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Max-Age=${SESSION_TTL_SECONDS}`,
    `Expires=${expiresUtc}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ].join('; ');
  res.append('Set-Cookie', cookieValue);
}

export function clearSessionCookie(res: Response): void {
  const cookieValue = [
    `${SESSION_COOKIE_NAME}=`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ].join('; ');
  res.append('Set-Cookie', cookieValue);
}

/**
 * Issues a stateless HMAC-SHA256 signed session token (30-day TTL):
 * `<expiresAtMsHex>.<nonceHex>.<passwordVersionHex12>.<hmacHex>`
 * Works reliably across Vercel serverless instances, restarts, and redeployments
 * when SESSION_SECRET (or APP_ACCESS_PASSWORD) is configured.
 */
export function issueSessionToken(): string {
  const expiresAtHex = (Date.now() + SESSION_TTL_MS).toString(16);
  const nonceHex = crypto.randomBytes(16).toString('hex');
  const pwVersionHex = getPasswordVersionTag();
  const payload = `${expiresAtHex}.${nonceHex}.${pwVersionHex}`;
  const signatureHex = hmacSign(payload);
  return `${payload}.${signatureHex}`;
}

export function extractSessionToken(req: Request): {
  token: string | null;
  source: 'bearer' | 'cookie' | null;
} {
  const header = req.headers.authorization;
  if (header && typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match && SESSION_TOKEN_REGEX.test(match[1].trim())) {
      return { token: match[1].trim().toLowerCase(), source: 'bearer' };
    }
  }

  const rawCookie = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof rawCookie === 'string' && rawCookie.trim()) {
    const decoded = rawCookie.trim();
    if (SESSION_TOKEN_REGEX.test(decoded)) {
      return { token: decoded.toLowerCase(), source: 'cookie' };
    }
  }

  return { token: null, source: null };
}

export function extractBearerToken(req: Request): string | null {
  return extractSessionToken(req).token;
}

export function getSessionExpiryMs(token: string | null): number | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const exp = Number.parseInt(parts[0], 16);
  return Number.isFinite(exp) ? exp : null;
}

export function isValidSessionToken(token: string | null): boolean {
  if (!token || !SESSION_TOKEN_REGEX.test(token)) return false;
  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [expiresAtHex, nonceHex, pwVersionHex, signatureHex] = parts;
  if (!expiresAtHex || !nonceHex || !pwVersionHex || !signatureHex) return false;

  const expiresAt = Number.parseInt(expiresAtHex, 16);
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return false;
  }

  const expectedSig = hmacSign(`${expiresAtHex}.${nonceHex}.${pwVersionHex}`);
  if (!timingSafeHexEqual(signatureHex, expectedSig)) {
    return false;
  }

  // Rotating APP_ACCESS_PASSWORD invalidates existing sessions across all instances
  const currentVersion = getPasswordVersionTag();
  if (!timingSafeHexEqual(pwVersionHex, currentVersion)) {
    return false;
  }

  // Immediate same-instance revocation on Lock
  pruneExpiryMap(revokedTokens, MAX_REVOKED_TOKENS, now);
  if (revokedTokens.has(token)) {
    return false;
  }
  return true;
}

export function revokeSessionToken(token: string | null): void {
  if (!token) return;
  const exp = getSessionExpiryMs(token);
  const now = Date.now();
  pruneExpiryMap(revokedTokens, MAX_REVOKED_TOKENS, now);
  revokedTokens.set(token, exp && exp > now ? exp : now + SESSION_TTL_MS);
}

/**
 * CSRF guard for cookie-authenticated state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`).
 * Accepts requests carrying the custom `X-Requested-With: ZohoLiveSheet` header OR
 * a verified same-host `Origin`.
 */
export function isSafeCookieMutationRequest(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const customHeader = req.headers[CSRF_HEADER_NAME];
  if (typeof customHeader === 'string' && customHeader.trim() === CSRF_HEADER_VALUE) {
    return true;
  }

  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    try {
      const originHost = new URL(origin.trim()).host.toLowerCase();
      const allowedHosts = new Set<string>();
      const fwdHost = req.headers['x-forwarded-host'];
      if (typeof fwdHost === 'string' && fwdHost.trim()) {
        allowedHosts.add(fwdHost.split(',')[0].trim().toLowerCase());
      }
      if (typeof req.headers.host === 'string' && req.headers.host.trim()) {
        allowedHosts.add(req.headers.host.trim().toLowerCase());
      }
      try {
        allowedHosts.add(new URL(getAppUrl()).host.toLowerCase());
      } catch {
        // Ignore invalid APP_URL fallback
      }
      return allowedHosts.has(originHost);
    } catch {
      return false;
    }
  }

  return false;
}

export function requireAppAuth(req: Request, res: Response, next: NextFunction): void {
  const { token, source } = extractSessionToken(req);
  if (!isValidSessionToken(token)) {
    if (source === 'cookie') {
      clearSessionCookie(res);
    }
    res.status(401).json({
      error: 'Authorized application session required. Please unlock Blink Signs Bidding Project Analysis Database first.',
      code: 'AUTH_REQUIRED',
    });
    return;
  }
  if (source === 'cookie' && !isSafeCookieMutationRequest(req)) {
    res.status(403).json({
      error: 'Cross-site request rejected. Refresh the page and try again.',
      code: 'CSRF_REJECTED',
    });
    return;
  }
  next();
}

function pruneAdminFailures(now: number): void {
  for (const [key, entry] of adminAuthFailures.entries()) {
    if (entry.resetAt <= now) adminAuthFailures.delete(key);
  }
  while (adminAuthFailures.size >= MAX_ADMIN_FAILURE_KEYS) {
    const oldest = adminAuthFailures.keys().next().value;
    if (!oldest) break;
    adminAuthFailures.delete(oldest);
  }
}

/**
 * Enforces server-side administrator authorization on sensitive credential-management routes.
 * Requires both a valid application Bearer session AND explicit administrator password
 * verification (via x-admin-password header, body.adminPassword, or body.password).
 */
export async function requireAdminAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');

  const { token, source } = extractSessionToken(req);
  if (!isValidSessionToken(token)) {
    if (source === 'cookie') {
      clearSessionCookie(res);
    }
    res.status(401).json({
      error: 'Authorized application session required.',
      code: 'AUTH_REQUIRED',
    });
    return;
  }
  if (source === 'cookie' && !isSafeCookieMutationRequest(req)) {
    res.status(403).json({
      error: 'Cross-site request rejected.',
      code: 'CSRF_REJECTED',
    });
    return;
  }

  const now = Date.now();
  pruneAdminFailures(now);
  const clientKey = req.ip || 'unknown';
  const record = adminAuthFailures.get(clientKey);
  if (record && record.resetAt > now && record.count >= ADMIN_MAX_FAILURES) {
    const waitSec = Math.ceil((record.resetAt - now) / 1000);
    res.status(429).json({
      error: `Too many failed administrator verification attempts. Try again in ${waitSec}s.`,
      code: 'ADMIN_RATE_LIMITED',
    });
    return;
  }

  const headerPass = req.headers['x-admin-password'];
  const rawCandidate =
    typeof headerPass === 'string' && headerPass.length > 0
      ? headerPass
      : typeof req.body?.adminPassword === 'string' && req.body.adminPassword.length > 0
        ? req.body.adminPassword
        : typeof req.body?.password === 'string'
          ? req.body.password
          : '';

  if (!rawCandidate) {
    res.status(403).json({
      error: 'Administrator authorization is required to access credential management endpoints.',
      code: 'ADMIN_AUTH_REQUIRED',
    });
    return;
  }

  const valid = await verifyAdminPassword(rawCandidate);
  if (!valid) {
    const nextCount = record && record.resetAt > now ? record.count + 1 : 1;
    adminAuthFailures.set(clientKey, {
      count: nextCount,
      resetAt: record && record.resetAt > now ? record.resetAt : now + ADMIN_FAILURE_WINDOW_MS,
    });
    res.status(403).json({
      error: 'Incorrect administrator password.',
      code: 'ADMIN_AUTH_INVALID',
    });
    return;
  }

  adminAuthFailures.delete(clientKey);
  next();
}

export function getAppUrl(): string {
  const explicit = (process.env['APP_URL'] ?? '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const vercelProd = (process.env['VERCEL_PROJECT_PRODUCTION_URL'] ?? '').trim();
  if (vercelProd) {
    return (vercelProd.startsWith('http') ? vercelProd : `https://${vercelProd}`).replace(/\/+$/, '');
  }

  const vercelUrl = (process.env['VERCEL_URL'] ?? '').trim();
  if (vercelUrl) {
    return (vercelUrl.startsWith('http') ? vercelUrl : `https://${vercelUrl}`).replace(/\/+$/, '');
  }

  return 'http://localhost:3000';
}

export function getRedirectUri(callbackPath = '/auth/callback'): string {
  return `${getAppUrl()}${callbackPath}`;
}

/**
 * Creates a stateless signed OAuth CSRF state bound to the HttpOnly cookie nonce
 * so `/auth/callback` works across multiple serverless instances.
 */
export function createOAuthState(): { state: string; nonce: string } {
  const nonce = crypto.randomBytes(32).toString('hex');
  const nonceHash = sha256Hex(nonce);
  const expiresAtHex = (Date.now() + STATE_TTL_MS).toString(16);
  const payload = `${expiresAtHex}.${nonceHash}`;
  const signatureHex = hmacSign(`oauth-state.${payload}`);
  return {
    state: `${payload}.${signatureHex}`,
    nonce,
  };
}

export function consumeOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): boolean {
  if (!incomingState || !cookieNonce) return false;
  const parts = incomingState.trim().toLowerCase().split('.');
  if (parts.length !== 3) return false;
  const [expiresAtHex, nonceHash, signatureHex] = parts;
  if (!expiresAtHex || !nonceHash || !signatureHex) return false;

  const expiresAt = Number.parseInt(expiresAtHex, 16);
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;

  const expectedSig = hmacSign(`oauth-state.${expiresAtHex}.${nonceHash}`);
  if (!timingSafeHexEqual(signatureHex, expectedSig)) return false;

  const incomingCookieHash = sha256Hex(cookieNonce);
  if (!timingSafeHexEqual(nonceHash, incomingCookieHash)) return false;

  pruneExpiryMap(consumedStates, MAX_CONSUMED_STATES, now);
  if (consumedStates.has(incomingState)) return false;
  consumedStates.set(incomingState, expiresAt);
  return true;
}

export function renderOAuthCallbackHtml(success: boolean, errorMessage?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: errorMessage || 'Zoho authorization failed' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'Zoho Analytics authorized successfully. This window will close automatically.'
    : 'Authorization could not be completed. You can close this window and try again.';

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Zoho Authorization</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; color: #1f2328; background: #f8f9fa; padding: 24px; text-align: center; }
      p { max-width: 400px; line-height: 1.5; font-size: 14px; }
    </style>
  </head>
  <body>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}
