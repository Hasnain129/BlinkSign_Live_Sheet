import type {
  BootstrapMode,
  BulkJobSnapshot,
  ConnectionTestResult,
  CustomCellDoc,
  CustomColumnDef,
  DataCenterOption,
  SanitizedApiLogEntry,
  SheetDataPayload,
  ZohoDataCenterCode,
  ZohoOAuthDiagnostic,
  ZohoPublicConfigStatus,
} from '../types';

// Held strictly in JS memory — never stored in localStorage or sessionStorage.
let inMemorySessionToken: string | null = null;

export function setSessionToken(token: string | null): void {
  inMemorySessionToken = token;
}

export function getSessionToken(): string | null {
  return inMemorySessionToken;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  needsCredentials?: boolean;
  hasCachedData?: boolean;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      needsCredentials?: boolean;
      hasCachedData?: boolean;
    },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = options?.status ?? 500;
    this.code = options?.code;
    this.needsCredentials = options?.needsCredentials;
    this.hasCachedData = options?.hasCachedData;
  }
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('X-Requested-With', 'ZohoLiveSheet');
  if (inMemorySessionToken) {
    headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  }
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'include',
    cache: 'no-store',
  });

  const text = await response.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ApiError(`Server returned an unexpected response (HTTP ${response.status}).`, {
        status: response.status,
      });
    }
  }

  if (!response.ok) {
    throw new ApiError(
      typeof json['error'] === 'string'
        ? json['error']
        : `Request failed (HTTP ${response.status}).`,
      {
        status: response.status,
        code: typeof json['code'] === 'string' ? json['code'] : undefined,
        needsCredentials: Boolean(json['needsCredentials']),
        hasCachedData: Boolean(json['hasCachedData']),
      },
    );
  }

  return json as T;
}

export async function fetchAuthState(): Promise<{
  authenticated: boolean;
  sessionExpiresAt?: string | null;
  bootstrapMode: BootstrapMode;
  dataCenters: DataCenterOption[];
}> {
  return apiRequest('/api/auth/state');
}

export async function setupInitialPassword(password: string): Promise<{ sessionToken: string }> {
  const res = await apiRequest<{ ok: boolean; sessionToken: string }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
  setSessionToken(res.sessionToken);
  return res;
}

export async function loginWithPassword(password: string): Promise<{ sessionToken: string }> {
  const res = await apiRequest<{ ok: boolean; sessionToken: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
  setSessionToken(res.sessionToken);
  return res;
}

export async function logoutSession(): Promise<void> {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } finally {
    setSessionToken(null);
  }
}

export async function fetchZohoConfig(): Promise<ZohoPublicConfigStatus> {
  return apiRequest('/api/zoho/config');
}

export async function saveZohoConfig(payload: {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  orgId?: string;
  workspaceId?: string;
  viewId?: string;
  dataCenter?: ZohoDataCenterCode;
}): Promise<{ ok: boolean; config: ZohoPublicConfigStatus }> {
  return apiRequest('/api/zoho/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function resetZohoRuntimeConfig(): Promise<{
  ok: boolean;
  config: ZohoPublicConfigStatus;
}> {
  return apiRequest('/api/zoho/config/reset', { method: 'POST' });
}

export async function testZohoConnection(payload: {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  orgId?: string;
  workspaceId?: string;
  viewId?: string;
  dataCenter?: ZohoDataCenterCode;
}): Promise<ConnectionTestResult> {
  try {
    return await apiRequest<ConnectionTestResult>('/api/zoho/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (err instanceof ApiError) {
      return {
        ok: false,
        error: err.message,
        needsCredentials: err.needsCredentials,
      };
    }
    return {
      ok: false,
      error: 'Unable to complete connection test.',
    };
  }
}

export async function startBulkExportJob(
  trigger: 'manual' | 'login' = 'manual',
): Promise<BulkJobSnapshot> {
  return apiRequest('/api/zoho/jobs/start', {
    method: 'POST',
    body: JSON.stringify({ trigger }),
  });
}

export async function fetchBulkJobStatus(jobId?: string | null): Promise<BulkJobSnapshot> {
  if (jobId) {
    return apiRequest(`/api/zoho/jobs/status?jobId=${encodeURIComponent(jobId)}`);
  }
  return apiRequest('/api/zoho/jobs/status');
}

export async function fetchCachedZohoData(): Promise<SheetDataPayload> {
  return apiRequest('/api/zoho/data/cached');
}

export async function fetchApiLogs(): Promise<{ logs: SanitizedApiLogEntry[] }> {
  return apiRequest('/api/zoho/logs');
}

export async function clearApiLogs(): Promise<{ logs: SanitizedApiLogEntry[] }> {
  return apiRequest('/api/zoho/logs/clear', { method: 'POST' });
}

export async function fetchOAuthAuthorizeUrl(): Promise<{ url: string; redirectUri: string }> {
  return apiRequest('/api/oauth/url');
}

export async function revealRefreshToken(password: string): Promise<{
  ok: boolean;
  refreshToken: string;
  source: 'oauth-callback' | 'env' | 'runtime';
  validated?: boolean;
  dataCenter?: ZohoDataCenterCode;
  tokenLength?: number;
  segmentCount?: number;
  matchesEnvSecret?: boolean;
}> {
  return apiRequest('/api/zoho/refresh-token/reveal', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export async function diagnoseZohoOAuth(): Promise<ZohoOAuthDiagnostic> {
  return apiRequest('/api/zoho/oauth/diagnose', {
    method: 'POST',
  });
}

export async function fetchComments(workspaceId?: string): Promise<{
  ok: boolean;
  configured: boolean;
  workspaceId: string;
  projectId: string;
  databaseId: string;
  columns: CustomColumnDef[];
  cells: CustomCellDoc[];
  fetchedAt: string;
}> {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
  return apiRequest(`/api/comments${query}`);
}

export async function saveCommentCell(payload: {
  workspaceId?: string;
  columnId: string;
  recordKey: string;
  recordIdLabel: string;
  value: string;
}): Promise<{
  ok: boolean;
  status: 'saved' | 'deleted' | 'noop';
  cellId: string;
  cell?: CustomCellDoc;
}> {
  return apiRequest('/api/comments/cell', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}
