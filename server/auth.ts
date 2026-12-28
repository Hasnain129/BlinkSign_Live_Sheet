import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_REVOKED_TOKENS = 1000;
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CONSUMED_STATES = 500;

export const OAUTH_STATE_COOKIE_NAME = 'zoho_oauth_state_nonce';

interface PasswordHashRecord {
  saltHex: string;
  hashHex: string;
}

const globalAuthStore = globalThis as typeof globalThis & {
  __zlsRevokedTokens?: Map<string, number>;
  __zlsConsumedStates?: Map<string, number>;
  __zlsEphemeralSigningKey?: string;
  __zlsClaimedPasswordHash?: PasswordHashRecord | null;
};

const revokedTokens = (globalAuthStore.__zlsRevokedTokens ??= new Map());
const consumedStates = (globalAuthStore.__zlsConsumedStates ??= new Map());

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
 * Issues a stateless HMAC-SHA256 signed Bearer token:
 * `<expiresAtMsHex>.<nonceHex>.<hmacHex>`
 * Works reliably across stateless Vercel serverless instances.
 */
export function issueSessionToken(): string {
  const expiresAtHex = (Date.now() + SESSION_TTL_MS).toString(16);
  const nonceHex = crypto.randomBytes(16).toString('hex');
  const payload = `${expiresAtHex}.${nonceHex}`;
  const signatureHex = hmacSign(payload);
  return `${payload}.${signatureHex}`;
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+([a-f0-9]{10,16}\.[a-f0-9]{32}\.[a-f0-9]{64})$/i.exec(header.trim());
  return match ? match[1].toLowerCase() : null;
}

export function isValidSessionToken(token: string | null): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expiresAtHex, nonceHex, signatureHex] = parts;
  if (!expiresAtHex || !nonceHex || !signatureHex) return false;

  const expiresAt = Number.parseInt(expiresAtHex, 16);
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return false;
  }

  const expectedSig = hmacSign(`${expiresAtHex}.${nonceHex}`);
  if (!timingSafeHexEqual(signatureHex, expectedSig)) {
    return false;
  }

  // Check best-effort local revocation list for immediate same-instance logout
  pruneExpiryMap(revokedTokens, MAX_REVOKED_TOKENS, now);
  if (revokedTokens.has(token)) {
    return false;
  }
  return true;
}

export function revokeSessionToken(token: string | null): void {
  if (!token) return;
  const parts = token.split('.');
  const exp = parts.length === 3 ? Number.parseInt(parts[0], 16) : NaN;
  const now = Date.now();
  pruneExpiryMap(revokedTokens, MAX_REVOKED_TOKENS, now);
  revokedTokens.set(token, Number.isFinite(exp) && exp > now ? exp : now + SESSION_TTL_MS);
}

export function requireAppAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!isValidSessionToken(token)) {
    res.status(401).json({
      error: 'Authorized application session required. Please unlock Zoho Live Sheet first.',
      code: 'AUTH_REQUIRED',
    });
    return;
  }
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
