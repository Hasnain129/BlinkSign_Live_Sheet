import crypto from 'node:crypto';
import {
  acquireDistributedSyncLock,
  getZohoSnapshotKey,
  isValidSnapshotPayload,
  loadDistributedSyncState,
  loadDurableSnapshot,
  loadDurableSnapshotAsync,
  loadSnapshotMetadataAsync,
  recordSnapshotScheduleAsync,
  releaseDistributedSyncLock,
  releaseDistributedSyncLockByJobId,
  saveDurableSnapshot,
  saveDurableSnapshotAsync,
  updateDistributedSyncState,
} from './durableStore.ts';
import {
  DAILY_SYNC_SLOTS,
  SCHEDULE_LABEL,
  SCHEDULE_TIMES_LABEL,
  getConfiguredSyncTimezone,
  getNextScheduledSyncAt,
  getSlotKeyForDate,
} from './schedule.ts';
import {
  AUTO_SYNC_INTERVAL_MS,
  DEFAULT_DATA_CENTER,
  DEFAULT_ORG_ID,
  DEFAULT_VIEW_ID,
  DEFAULT_WORKSPACE_ID,
  RETRY_SYNC_INTERVAL_MS,
  ZOHO_DATA_CENTERS,
  type BulkJobPhase,
  type BulkJobSnapshot,
  type CellValue,
  type ColumnDataType,
  type SanitizedApiLogEntry,
  type SchemaChanges,
  type SheetColumn,
  type SheetDataPayload,
  type SyncMethod,
  type ZohoDataCenterCode,
  type ZohoOAuthDiagnostic,
  type ZohoPublicConfigStatus,
  type ZohoRuntimeConfig,
} from './types.ts';

const POLL_INTERVAL_MS = 10_000; // Poll Zoho every 10 seconds
const MAX_POLLS = 60; // Up to 10 minutes timeout
const MAX_API_LOGS = 80;

export function isServerlessMode(): boolean {
  return Boolean(process.env['VERCEL']);
}

type SyncTrigger = 'manual' | 'login' | 'scheduled' | 'retry' | 'external-cron';

interface CachedAccessToken {
  token: string;
  expiresAt: number;
  configFingerprint: string;
}

interface InternalJobState {
  running: boolean;
  phase: BulkJobPhase;
  trigger: SyncTrigger | null;
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  pollCount: number;
  maxPolls: number;
  pollIntervalMs: number;
  nextPollAt: string | null;
  error: string | null;
  rateLimitNote: string | null;
  completedSyncedAt: string | null;
  runToken: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
}

interface InternalSchedulerState {
  initialized: boolean;
  autoRefreshEnabled: boolean;
  refreshIntervalMs: number;
  retryIntervalMs: number;
  lastSuccessfulSyncAt: string | null;
  nextScheduledSyncAt: string | null;
  lastScheduledSlotKey: string | null;
  retryScheduled: boolean;
  consecutiveFailures: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface LastOAuthCallbackInfo {
  receivedRefreshToken: boolean;
  validated?: boolean;
  at: string;
  dataCenter: ZohoDataCenterCode;
}

const globalZohoStore = globalThis as typeof globalThis & {
  __zlsRuntimeConfig?: Partial<ZohoRuntimeConfig>;
  __zlsCachedToken?: CachedAccessToken | null;
  __zlsRefreshPromise?: Promise<string> | null;
  __zlsRefreshPromiseFingerprint?: string | null;
  __zlsPreferRuntimeRefreshToken?: boolean;
  __zlsEnvRefreshTokenInvalid?: boolean;
  __zlsEnvRefreshTokenError?: string | null;
  __zlsLastSchema?: string[] | null;
  __zlsLastPayload?: SheetDataPayload | null;
  __zlsApiLogs?: SanitizedApiLogEntry[];
  __zlsActiveJob?: InternalJobState;
  __zlsScheduler?: InternalSchedulerState;
  __zlsLastOAuthCallback?: LastOAuthCallbackInfo | null;
};

globalZohoStore.__zlsRuntimeConfig ??= {};
globalZohoStore.__zlsPreferRuntimeRefreshToken ??= false;
globalZohoStore.__zlsEnvRefreshTokenInvalid ??= false;
globalZohoStore.__zlsEnvRefreshTokenError ??= null;
globalZohoStore.__zlsApiLogs ??= [];
globalZohoStore.__zlsActiveJob ??= {
  running: false,
  phase: 'idle',
  trigger: null,
  jobId: null,
  jobCode: null,
  jobStatus: null,
  startedAt: null,
  updatedAt: null,
  pollCount: 0,
  maxPolls: MAX_POLLS,
  pollIntervalMs: POLL_INTERVAL_MS,
  nextPollAt: null,
  error: null,
  rateLimitNote: null,
  completedSyncedAt: null,
  runToken: 0,
  pollTimer: null,
};
globalZohoStore.__zlsScheduler ??= {
  initialized: false,
  autoRefreshEnabled: true,
  refreshIntervalMs: AUTO_SYNC_INTERVAL_MS,
  retryIntervalMs: RETRY_SYNC_INTERVAL_MS,
  lastSuccessfulSyncAt: null,
  nextScheduledSyncAt: null,
  lastScheduledSlotKey: null,
  retryScheduled: false,
  consecutiveFailures: 0,
  timer: null,
};

export class ZohoApiError extends Error {
  status: number;
  zohoCode?: string;
  needsCredentials?: boolean;

  constructor(
    message: string,
    options?: {
      status?: number;
      zohoCode?: string;
      needsCredentials?: boolean;
    },
  ) {
    super(message);
    this.name = 'ZohoApiError';
    this.status = options?.status ?? 500;
    this.zohoCode = options?.zohoCode;
    this.needsCredentials = options?.needsCredentials;
  }
}

const JOB_CODE_LABELS: Record<string, string> = {
  '1001': 'JOB NOT INITIATED',
  '1002': 'JOB IN PROGRESS',
  '1003': 'JOB FAILED',
  '1004': 'JOB COMPLETED',
};

function sanitizeLogText(text: string): string {
  return text
    .replace(/Zoho-oauthtoken\s+[A-Za-z0-9._-]+/gi, 'Zoho-oauthtoken [REDACTED]')
    .replace(/(client_secret|refresh_token|access_token)=[^&\s]+/gi, '$1=[REDACTED]')
    .replace(/1000\.[A-Za-z0-9._-]{12,}/g, '[REDACTED_TOKEN]')
    .slice(0, 400);
}

function addApiLog(entry: Omit<SanitizedApiLogEntry, 'id' | 'timestamp'>): void {
  const logs = (globalZohoStore.__zlsApiLogs ??= []);
  logs.unshift({
    ...entry,
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: new Date().toISOString(),
    endpoint: entry.endpoint ? sanitizeLogText(entry.endpoint) : undefined,
    message: sanitizeLogText(entry.message),
  });
  if (logs.length > MAX_API_LOGS) {
    logs.length = MAX_API_LOGS;
  }
}

export function getSanitizedApiLogs(): SanitizedApiLogEntry[] {
  return [...(globalZohoStore.__zlsApiLogs ?? [])];
}

export function clearSanitizedApiLogs(): void {
  globalZohoStore.__zlsApiLogs = [];
}

function isValidDataCenter(value: string | undefined): value is ZohoDataCenterCode {
  return Boolean(value && Object.prototype.hasOwnProperty.call(ZOHO_DATA_CENTERS, value));
}

function isValidNumericId(value: string): boolean {
  return /^\d{5,30}$/.test(value.trim());
}

function maskHint(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 5)}••••${trimmed.slice(-4)}`;
}

function sanitizeCredentialInput(raw: string | undefined): string {
  if (!raw) return '';
  let value = raw.trim();
  // Strip accidental surrounding single/double quotes copied from .env or secrets UI
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  // Strip accidental Authorization header or query key prefixes
  value = value.replace(/^Zoho-oauthtoken\s+/i, '').replace(/^Bearer\s+/i, '');
  value = value.replace(/^refresh_token\s*=\s*/i, '');
  return value.trim();
}

function getEnvOrRuntime(
  envKey: string,
  runtimeKey: keyof ZohoRuntimeConfig,
  preferEnv = false,
  isCredential = false,
): { value: string; source: 'env' | 'runtime' | 'none' } {
  const envVal = isCredential
    ? sanitizeCredentialInput(process.env[envKey])
    : (process.env[envKey] ?? '').trim();
  const runtimeVal = isCredential
    ? sanitizeCredentialInput(globalZohoStore.__zlsRuntimeConfig?.[runtimeKey])
    : (globalZohoStore.__zlsRuntimeConfig?.[runtimeKey] ?? '').trim();

  if (preferEnv) {
    if (envVal.length > 0) return { value: envVal, source: 'env' };
    if (runtimeVal.length > 0) return { value: runtimeVal, source: 'runtime' };
    return { value: '', source: 'none' };
  }

  if (runtimeVal.length > 0) return { value: runtimeVal, source: 'runtime' };
  if (envVal.length > 0) return { value: envVal, source: 'env' };
  return { value: '', source: 'none' };
}

export function resolveZohoConfig(): {
  config: Partial<ZohoRuntimeConfig> & {
    orgId: string;
    workspaceId: string;
    viewId: string;
    dataCenter: ZohoDataCenterCode;
  };
  envBackedFields: string[];
  runtimeFields: string[];
  missingFields: string[];
  refreshTokenSource: 'env' | 'runtime' | 'none';
} {
  const clientId = getEnvOrRuntime('ZOHO_CLIENT_ID', 'clientId', false, true);
  const clientSecret = getEnvOrRuntime('ZOHO_CLIENT_SECRET', 'clientSecret', false, true);
  // Prioritize ZOHO_REFRESH_TOKEN secret by default on boot, but allow an explicit
  // Re-authorize Zoho or Connection Settings replacement to take over immediately
  // without being shadowed by a stale or revoked environment secret.
  const preferEnvRefresh = !globalZohoStore.__zlsPreferRuntimeRefreshToken;
  const refreshToken = getEnvOrRuntime('ZOHO_REFRESH_TOKEN', 'refreshToken', preferEnvRefresh, true);
  const orgId = getEnvOrRuntime('ZOHO_ORG_ID', 'orgId');
  const workspaceId = getEnvOrRuntime('ZOHO_WORKSPACE_ID', 'workspaceId');
  const viewId = getEnvOrRuntime('ZOHO_VIEW_ID', 'viewId');
  const dcRaw = getEnvOrRuntime('ZOHO_DATA_CENTER', 'dataCenter');

  const dataCenter: ZohoDataCenterCode = isValidDataCenter(dcRaw.value)
    ? dcRaw.value
    : DEFAULT_DATA_CENTER;
  const resolvedOrgId = orgId.value || DEFAULT_ORG_ID;
  const resolvedWorkspaceId = workspaceId.value || DEFAULT_WORKSPACE_ID;
  const resolvedViewId = viewId.value || DEFAULT_VIEW_ID;

  const envBackedFields: string[] = [];
  const runtimeFields: string[] = [];
  const track = (name: string, src: 'env' | 'runtime' | 'none') => {
    if (src === 'env') envBackedFields.push(name);
    else if (src === 'runtime') runtimeFields.push(name);
  };

  track('clientId', clientId.source);
  track('clientSecret', clientSecret.source);
  track('refreshToken', refreshToken.source);
  track('orgId', orgId.source);
  track('workspaceId', workspaceId.source);
  track('viewId', viewId.source);
  track('dataCenter', dcRaw.source);

  const missingFields: string[] = [];
  if (!clientId.value) missingFields.push('Zoho Client ID');
  if (!clientSecret.value) missingFields.push('Zoho Client Secret');
  if (!refreshToken.value) missingFields.push('Zoho Refresh Token');
  if (!resolvedOrgId) missingFields.push('Zoho Organization ID');
  if (!resolvedWorkspaceId) missingFields.push('Workspace ID');
  if (!resolvedViewId) missingFields.push('View ID');

  return {
    config: {
      clientId: clientId.value,
      clientSecret: clientSecret.value,
      refreshToken: refreshToken.value,
      orgId: resolvedOrgId,
      workspaceId: resolvedWorkspaceId,
      viewId: resolvedViewId,
      dataCenter,
    },
    envBackedFields,
    runtimeFields,
    missingFields,
    refreshTokenSource: refreshToken.source,
  };
}

export function getPublicConfigStatus(): ZohoPublicConfigStatus {
  const { config, envBackedFields, runtimeFields, missingFields, refreshTokenSource } =
    resolveZohoConfig();
  const dc = ZOHO_DATA_CENTERS[config.dataCenter];
  const hasSecretSource = envBackedFields.length > 0;
  const hasRuntimeSource = runtimeFields.length > 0;
  let source: ZohoPublicConfigStatus['source'] = 'none';
  if (hasSecretSource && hasRuntimeSource) source = 'mixed';
  else if (hasSecretSource) source = 'env';
  else if (hasRuntimeSource) source = 'runtime';

  const lastOAuth = globalZohoStore.__zlsLastOAuthCallback ?? null;

  return {
    configured: missingFields.length === 0,
    source,
    hasClientId: Boolean(config.clientId),
    hasClientSecret: Boolean(config.clientSecret),
    hasRefreshToken: Boolean(config.refreshToken),
    hasOrgId: Boolean(config.orgId),
    refreshTokenSource,
    refreshTokenHint: config.refreshToken ? maskHint(config.refreshToken) : '',
    refreshTokenEnvInvalid: Boolean(globalZohoStore.__zlsEnvRefreshTokenInvalid),
    refreshTokenEnvError: globalZohoStore.__zlsEnvRefreshTokenError ?? null,
    refreshTokenOverrideActive: Boolean(
      globalZohoStore.__zlsPreferRuntimeRefreshToken &&
        refreshTokenSource === 'runtime' &&
        sanitizeCredentialInput(process.env['ZOHO_REFRESH_TOKEN']).length > 0,
    ),
    oauthTokenUrl: `${dc.accountsUrl}/oauth/v2/token`,
    oauthCallbackReceivedRefreshToken: lastOAuth ? lastOAuth.receivedRefreshToken : null,
    oauthCallbackAt: lastOAuth ? lastOAuth.at : null,
    refreshTokenValidated: lastOAuth?.validated ?? null,
    clientIdHint: config.clientId ? maskHint(config.clientId) : '',
    orgId: config.orgId,
    workspaceId: config.workspaceId,
    viewId: config.viewId,
    dataCenter: config.dataCenter,
    apiBaseUrl: `${dc.analyticsApiUrl}/restapi/v2`,
    viewUrl: `${dc.webUrl}/workspace/${config.workspaceId}/view/${config.viewId}`,
    missingFields,
    envBackedFields,
  };
}

/**
 * ONLY call from the administrator re-authentication endpoint after verifying password.
 * Never call from public status, config, or log routes.
 */
export function getRefreshTokenForAuthorizedReveal(): {
  refreshToken: string;
  source: 'env' | 'runtime';
} | null {
  const { config, refreshTokenSource } = resolveZohoConfig();
  if (!config.refreshToken || refreshTokenSource === 'none') {
    return null;
  }
  return {
    refreshToken: config.refreshToken,
    source: refreshTokenSource,
  };
}

export function updateRuntimeConfig(
  incoming: Partial<{
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    orgId: string;
    workspaceId: string;
    viewId: string;
    dataCenter: string;
  }>,
): ZohoPublicConfigStatus {
  const current = globalZohoStore.__zlsRuntimeConfig ?? {};
  const next: Partial<ZohoRuntimeConfig> = { ...current };

  if (typeof incoming.clientId === 'string' && incoming.clientId.trim().length > 0) {
    next.clientId = sanitizeCredentialInput(incoming.clientId);
  }
  if (typeof incoming.clientSecret === 'string' && incoming.clientSecret.trim().length > 0) {
    next.clientSecret = sanitizeCredentialInput(incoming.clientSecret);
  }
  if (typeof incoming.refreshToken === 'string' && incoming.refreshToken.trim().length > 0) {
    const cleanedRefresh = sanitizeCredentialInput(incoming.refreshToken);
    if (cleanedRefresh.length > 0) {
      next.refreshToken = cleanedRefresh;
      // Allow explicit administrator replacement to take precedence over a stale/invalid env secret
      globalZohoStore.__zlsPreferRuntimeRefreshToken = true;
      globalZohoStore.__zlsEnvRefreshTokenInvalid = false;
      globalZohoStore.__zlsEnvRefreshTokenError = null;
    }
  }
  if (typeof incoming.orgId === 'string' && incoming.orgId.trim().length > 0) {
    if (!isValidNumericId(incoming.orgId)) {
      throw new ZohoApiError('Zoho Organization ID must contain only digits.', { status: 400 });
    }
    next.orgId = incoming.orgId.trim();
  }
  if (typeof incoming.workspaceId === 'string' && incoming.workspaceId.trim().length > 0) {
    if (!isValidNumericId(incoming.workspaceId)) {
      throw new ZohoApiError('Workspace ID must contain only digits.', { status: 400 });
    }
    next.workspaceId = incoming.workspaceId.trim();
  }
  if (typeof incoming.viewId === 'string' && incoming.viewId.trim().length > 0) {
    if (!isValidNumericId(incoming.viewId)) {
      throw new ZohoApiError('View ID must contain only digits.', { status: 400 });
    }
    next.viewId = incoming.viewId.trim();
  }
  if (typeof incoming.dataCenter === 'string' && incoming.dataCenter.trim().length > 0) {
    if (!isValidDataCenter(incoming.dataCenter.trim())) {
      throw new ZohoApiError('Unsupported Zoho Data Center selection.', { status: 400 });
    }
    next.dataCenter = incoming.dataCenter.trim() as ZohoDataCenterCode;
  }

  globalZohoStore.__zlsRuntimeConfig = next;
  globalZohoStore.__zlsCachedToken = null;
  globalZohoStore.__zlsRefreshPromise = null;
  globalZohoStore.__zlsRefreshPromiseFingerprint = null;
  // Clear cached payload & schema if the target Workspace/View changed so old sheet data never leaks
  const nextResolved = resolveZohoConfig().config;
  if (
    globalZohoStore.__zlsLastPayload &&
    !payloadMatchesConfig(globalZohoStore.__zlsLastPayload, nextResolved)
  ) {
    globalZohoStore.__zlsLastPayload = null;
    globalZohoStore.__zlsLastSchema = null;
    globalZohoStore.__zlsScheduler!.lastSuccessfulSyncAt = null;
    globalZohoStore.__zlsActiveJob!.completedSyncedAt = null;
  }
  addApiLog({
    level: 'info',
    step: 'system',
    message: `Updated server-side Zoho connection settings (Org ${next.orgId || DEFAULT_ORG_ID}, View ${next.viewId || DEFAULT_VIEW_ID}, DC ${next.dataCenter || DEFAULT_DATA_CENTER}).`,
  });

  // If credentials are now complete, ensure the fixed twice-daily scheduler is armed
  const status = getPublicConfigStatus();
  if (status.configured && !globalZohoStore.__zlsScheduler?.nextScheduledSyncAt) {
    scheduleNextFixedSlot();
  }
  return status;
}

export function clearRuntimeOverrides(): ZohoPublicConfigStatus {
  globalZohoStore.__zlsRuntimeConfig = {};
  globalZohoStore.__zlsPreferRuntimeRefreshToken = false;
  globalZohoStore.__zlsEnvRefreshTokenInvalid = false;
  globalZohoStore.__zlsEnvRefreshTokenError = null;
  globalZohoStore.__zlsCachedToken = null;
  globalZohoStore.__zlsRefreshPromise = null;
  globalZohoStore.__zlsRefreshPromiseFingerprint = null;
  addApiLog({
    level: 'info',
    step: 'system',
    message: 'Cleared in-memory credential overrides; reverted to environment variables.',
  });
  return getPublicConfigStatus();
}

function payloadMatchesConfig(
  payload: SheetDataPayload,
  cfg: Pick<ZohoRuntimeConfig, 'workspaceId' | 'viewId'>,
): boolean {
  return payload.workspaceId === cfg.workspaceId && payload.viewId === cfg.viewId;
}

function getActiveWorkspaceKey(cfg?: Pick<ZohoRuntimeConfig, 'workspaceId' | 'viewId'>): string {
  const resolved = cfg ?? resolveZohoConfig().config;
  return getZohoSnapshotKey(resolved.workspaceId, resolved.viewId);
}

export function getLastCachedPayload(): SheetDataPayload | null {
  const resolved = resolveZohoConfig().config;
  if (
    globalZohoStore.__zlsLastPayload &&
    isValidSnapshotPayload(globalZohoStore.__zlsLastPayload) &&
    payloadMatchesConfig(globalZohoStore.__zlsLastPayload, resolved)
  ) {
    return globalZohoStore.__zlsLastPayload;
  }
  const workspaceKey = getActiveWorkspaceKey(resolved);
  const persisted = loadDurableSnapshot(workspaceKey);
  if (
    persisted &&
    isValidSnapshotPayload(persisted.payload) &&
    payloadMatchesConfig(persisted.payload, resolved)
  ) {
    globalZohoStore.__zlsLastPayload = persisted.payload;
    globalZohoStore.__zlsLastSchema = persisted.lastSchema;
    globalZohoStore.__zlsScheduler!.lastSuccessfulSyncAt = persisted.payload.syncedAt;
    if (!globalZohoStore.__zlsScheduler!.nextScheduledSyncAt && persisted.nextScheduledSyncAt) {
      globalZohoStore.__zlsScheduler!.nextScheduledSyncAt = persisted.nextScheduledSyncAt;
    }
    return persisted.payload;
  }
  return null;
}

/**
 * Hydrates the latest validated snapshot from durable Firestore storage (`blinksign-live-sheet`)
 * so cold-started Vercel serverless instances immediately serve the complete dataset.
 * Strictly isolated by active Workspace ID + View ID.
 */
export async function getLastCachedPayloadAsync(options?: {
  forceRefresh?: boolean;
}): Promise<SheetDataPayload | null> {
  const resolved = resolveZohoConfig().config;
  const workspaceKey = getActiveWorkspaceKey(resolved);
  const hydrated = await loadDurableSnapshotAsync(workspaceKey, {
    forceRefresh: options?.forceRefresh,
  });
  if (
    hydrated.record &&
    isValidSnapshotPayload(hydrated.record.payload) &&
    payloadMatchesConfig(hydrated.record.payload, resolved)
  ) {
    globalZohoStore.__zlsLastPayload = hydrated.record.payload;
    globalZohoStore.__zlsLastSchema = hydrated.record.lastSchema;
    const sched = globalZohoStore.__zlsScheduler!;
    sched.lastSuccessfulSyncAt = hydrated.record.payload.syncedAt;
    if (hydrated.record.nextScheduledSyncAt) {
      sched.nextScheduledSyncAt = hydrated.record.nextScheduledSyncAt;
    }
    if (typeof hydrated.consecutiveFailures === 'number') {
      sched.consecutiveFailures = hydrated.consecutiveFailures;
    }
    if (typeof hydrated.retryScheduled === 'boolean') {
      sched.retryScheduled = hydrated.retryScheduled;
    }
    const job = globalZohoStore.__zlsActiveJob!;
    if (!job.running) {
      job.completedSyncedAt = hydrated.record.payload.syncedAt;
      if (!job.jobId && hydrated.record.payload.jobId) {
        job.jobId = hydrated.record.payload.jobId;
      }
      if (!job.jobCode && hydrated.record.payload.jobCode) {
        job.jobCode = hydrated.record.payload.jobCode;
      }
      if (!job.jobStatus && hydrated.record.payload.jobStatus) {
        job.jobStatus = hydrated.record.payload.jobStatus;
      }
    }
    return hydrated.record.payload;
  }
  if (
    globalZohoStore.__zlsLastPayload &&
    !payloadMatchesConfig(globalZohoStore.__zlsLastPayload, resolved)
  ) {
    globalZohoStore.__zlsLastPayload = null;
    globalZohoStore.__zlsLastSchema = null;
    globalZohoStore.__zlsScheduler!.lastSuccessfulSyncAt = null;
    globalZohoStore.__zlsActiveJob!.completedSyncedAt = null;
  }
  return null;
}

function resolveEffectiveNextSyncIso(storedIso: string | null): string {
  const nowMs = Date.now();
  if (storedIso) {
    const parsed = Date.parse(storedIso);
    if (Number.isFinite(parsed) && parsed > nowMs + 1000) {
      return storedIso;
    }
  }
  return getNextScheduledSyncAt(nowMs).iso;
}

function getSchedulerStatus(): BulkJobSnapshot['scheduler'] {
  const sched = globalZohoStore.__zlsScheduler!;
  const timeZone = getConfiguredSyncTimezone();
  return {
    autoRefreshEnabled: sched.autoRefreshEnabled,
    scheduleMode: 'twice-daily',
    scheduleLabel: SCHEDULE_LABEL,
    scheduleTimesLabel: SCHEDULE_TIMES_LABEL,
    timeZone,
    dailySlots: DAILY_SYNC_SLOTS.map((s) => s.displayTime),
    refreshIntervalMs: sched.refreshIntervalMs,
    retryIntervalMs: sched.retryIntervalMs,
    lastSuccessfulSyncAt: sched.lastSuccessfulSyncAt,
    nextScheduledSyncAt: resolveEffectiveNextSyncIso(sched.nextScheduledSyncAt),
    lastScheduledSlotKey: sched.lastScheduledSlotKey,
    retryScheduled: sched.retryScheduled,
    consecutiveFailures: sched.consecutiveFailures,
    externalSchedulerConfigured: Boolean((process.env['CRON_SECRET'] ?? '').trim().length > 0),
  };
}

export function getBulkJobSnapshot(
  reusedExistingJob = false,
  inlinePayload?: SheetDataPayload,
): BulkJobSnapshot {
  const job = globalZohoStore.__zlsActiveJob!;
  return {
    running: job.running,
    phase: job.phase,
    trigger: job.trigger,
    jobId: job.jobId,
    jobCode: job.jobCode,
    jobStatus: job.jobStatus,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    pollCount: job.pollCount,
    maxPolls: job.maxPolls,
    pollIntervalMs: job.pollIntervalMs,
    nextPollAt: job.nextPollAt,
    error: job.error,
    rateLimitNote: job.rateLimitNote,
    reusedExistingJob: reusedExistingJob || undefined,
    completedSyncedAt: job.completedSyncedAt,
    hasCachedData: Boolean(getLastCachedPayload()),
    serverlessMode: isServerlessMode(),
    payload: inlinePayload,
    scheduler: getSchedulerStatus(),
    logs: getSanitizedApiLogs(),
  };
}

/**
 * Distributed-state-aware status snapshot for Vercel serverless instances.
 * Reads tiny ~1 KB Firestore sync-state & snapshot-metadata docs (0 chunk reads)
 * so every container accurately reports `hasCachedData`, `jobId`, `lastSuccessfulSyncAt`,
 * `nextScheduledSyncAt`, and any active sync lock or error.
 */
export async function getBulkJobSnapshotAsync(): Promise<BulkJobSnapshot> {
  const workspaceKey = getActiveWorkspaceKey();
  const job = globalZohoStore.__zlsActiveJob!;
  const sched = globalZohoStore.__zlsScheduler!;

  const [distState, meta] = await Promise.all([
    loadDistributedSyncState(workspaceKey),
    loadSnapshotMetadataAsync(workspaceKey),
  ]);

  const now = Date.now();
  const distLockActive = Boolean(
    distState && distState.lockOwner && distState.lockExpiresAtMs > now,
  );
  const localHasCached = Boolean(getLastCachedPayload());
  const hasCachedData = Boolean(localHasCached || meta?.exists);

  const effectiveLastSync =
    sched.lastSuccessfulSyncAt ??
    meta?.syncedAt ??
    distState?.lastCompletedSyncedAt ??
    null;
  const timeZone = getConfiguredSyncTimezone();
  const effectiveNextSync = resolveEffectiveNextSyncIso(
    sched.nextScheduledSyncAt ?? meta?.nextScheduledSyncAt ?? distState?.nextScheduledSyncAt ?? null,
  );
  const effectiveSlotKey = sched.lastScheduledSlotKey ?? distState?.lastScheduledSlotKey ?? null;

  if (effectiveLastSync && !sched.lastSuccessfulSyncAt) {
    sched.lastSuccessfulSyncAt = effectiveLastSync;
  }
  if (effectiveNextSync) {
    sched.nextScheduledSyncAt = effectiveNextSync;
  }
  if (effectiveSlotKey && !sched.lastScheduledSlotKey) {
    sched.lastScheduledSlotKey = effectiveSlotKey;
  }

  const running = Boolean(job.running || distLockActive);
  const effectiveJobId = job.jobId ?? (distLockActive ? distState?.activeJobId : null) ?? meta?.jobId ?? distState?.lastCompletedJobId ?? null;
  const effectiveJobCode = job.jobCode ?? (distLockActive ? distState?.activeJobCode : null) ?? meta?.jobCode ?? null;
  const effectiveJobStatus = job.jobStatus ?? (distLockActive ? distState?.activeJobStatus : null) ?? meta?.jobStatus ?? null;
  const effectiveError = job.error ?? distState?.lastSyncError ?? meta?.lastSyncError ?? null;
  const effectivePhase: BulkJobPhase = running
    ? (job.running ? job.phase : 'polling')
    : effectiveError && !job.completedSyncedAt && job.phase === 'failed'
      ? 'failed'
      : hasCachedData
        ? 'completed'
        : job.phase;

  return {
    running,
    phase: effectivePhase,
    trigger: job.trigger,
    jobId: effectiveJobId,
    jobCode: effectiveJobCode,
    jobStatus: effectiveJobStatus,
    startedAt: job.startedAt ?? (distLockActive ? distState?.activeJobStartedAt ?? null : null),
    updatedAt: job.updatedAt ?? distState?.activeJobUpdatedAt ?? null,
    pollCount: job.pollCount,
    maxPolls: job.maxPolls,
    pollIntervalMs: job.pollIntervalMs,
    nextPollAt: job.nextPollAt,
    error: effectiveError,
    rateLimitNote: job.rateLimitNote,
    completedSyncedAt: job.completedSyncedAt ?? effectiveLastSync,
    hasCachedData,
    serverlessMode: isServerlessMode(),
    scheduler: {
      autoRefreshEnabled: sched.autoRefreshEnabled,
      scheduleMode: 'twice-daily',
      scheduleLabel: SCHEDULE_LABEL,
      scheduleTimesLabel: SCHEDULE_TIMES_LABEL,
      timeZone,
      dailySlots: DAILY_SYNC_SLOTS.map((s) => s.displayTime),
      refreshIntervalMs: sched.refreshIntervalMs,
      retryIntervalMs: sched.retryIntervalMs,
      lastSuccessfulSyncAt: effectiveLastSync,
      nextScheduledSyncAt: effectiveNextSync,
      lastScheduledSlotKey: effectiveSlotKey,
      retryScheduled: Boolean(sched.retryScheduled || distState?.retryScheduled || meta?.retryScheduled),
      consecutiveFailures: Math.max(
        sched.consecutiveFailures,
        distState?.consecutiveFailures ?? 0,
        meta?.consecutiveFailures ?? 0,
      ),
      externalSchedulerConfigured: Boolean((process.env['CRON_SECRET'] ?? '').trim().length > 0),
    },
    logs: getSanitizedApiLogs(),
  };
}

function clearSchedulerTimer(): void {
  const sched = globalZohoStore.__zlsScheduler!;
  if (sched.timer) {
    clearTimeout(sched.timer);
    sched.timer = null;
  }
}

function scheduleNextFixedSlot(nowMs: number = Date.now(), isAfterFailure = false): void {
  const sched = globalZohoStore.__zlsScheduler!;
  clearSchedulerTimer();
  const nextSlot = getNextScheduledSyncAt(nowMs);
  sched.nextScheduledSyncAt = nextSlot.iso;
  sched.retryScheduled = false;

  // On Vercel serverless, background timers cannot outlive the HTTP response.
  // Two daily cron triggers (04:00 UTC and 10:00 UTC) invoke /api/cron/sync instead.
  if (!isServerlessMode()) {
    const safeDelay = Math.max(1000, Math.min(nextSlot.delayMs, 2_147_000_000));
    sched.timer = setTimeout(() => {
      void runScheduledSync(nextSlot.slotId);
    }, safeDelay);

    // Do not prevent graceful process shutdown
    if (typeof sched.timer === 'object' && 'unref' in sched.timer) {
      sched.timer.unref();
    }
  }

  addApiLog({
    level: isAfterFailure ? 'warn' : 'info',
    step: 'scheduler',
    message: isServerlessMode()
      ? `Next scheduled sync (${SCHEDULE_LABEL}): ${nextSlot.displayTime} ${nextSlot.timeZone} (${nextSlot.iso}, slot ${nextSlot.slotKey}).`
      : isAfterFailure
        ? `Previous snapshot retained after failure. Next scheduled sync armed for ${nextSlot.displayTime} ${nextSlot.timeZone} (${nextSlot.iso}).`
        : `Next fixed daily sync armed for ${nextSlot.displayTime} ${nextSlot.timeZone} (${nextSlot.iso}, slot ${nextSlot.slotKey}).`,
  });

  // Persist schedule alongside last valid dataset (never writes credentials)
  if (globalZohoStore.__zlsLastPayload) {
    saveDurableSnapshot(
      {
        payload: globalZohoStore.__zlsLastPayload,
        lastSchema:
          globalZohoStore.__zlsLastSchema ?? globalZohoStore.__zlsLastPayload.columns.map((c) => c.name),
        nextScheduledSyncAt: sched.nextScheduledSyncAt,
      },
      getActiveWorkspaceKey(globalZohoStore.__zlsLastPayload),
    );
  }
}

async function runScheduledSync(slotId: string): Promise<void> {
  const status = getPublicConfigStatus();
  if (!status.configured) {
    scheduleNextFixedSlot();
    return;
  }
  try {
    await startBulkExportJob('scheduled', { slot: slotId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Scheduled sync could not start.';
    addApiLog({
      level: 'error',
      step: 'scheduler',
      message: `Scheduled sync (slot ${slotId}) failed: ${msg}`,
    });
  } finally {
    // Always re-arm for the next fixed daily slot so strictly 2 scheduled syncs run per day
    scheduleNextFixedSlot(Date.now() + 2000);
  }
}

/**
 * Restores the last persisted snapshot and arms the fixed twice-daily scheduler
 * (09:00 AM and 03:00 PM in SYNC_TIMEZONE, default Asia/Karachi).
 * Never triggers unscheduled Bulk Export jobs on server boot or restart.
 */
export function startServerScheduler(): void {
  const sched = globalZohoStore.__zlsScheduler!;
  if (sched.initialized) return;
  sched.initialized = true;

  const resolvedBootCfg = resolveZohoConfig().config;
  const bootWorkspaceKey = getActiveWorkspaceKey(resolvedBootCfg);
  const persisted = loadDurableSnapshot(bootWorkspaceKey);
  if (persisted && payloadMatchesConfig(persisted.payload, resolvedBootCfg)) {
    globalZohoStore.__zlsLastPayload = persisted.payload;
    globalZohoStore.__zlsLastSchema = persisted.lastSchema;
    globalZohoStore.__zlsActiveJob!.completedSyncedAt = persisted.payload.syncedAt;
    sched.lastSuccessfulSyncAt = persisted.payload.syncedAt;
    addApiLog({
      level: 'info',
      step: 'scheduler',
      message: `Restored persisted snapshot (${persisted.payload.rowCount.toLocaleString()} rows × ${persisted.payload.columnCount} columns) for view ${persisted.payload.viewId} from ${persisted.payload.syncedAt}.`,
    });
  }

  const cfgStatus = getPublicConfigStatus();
  if (!cfgStatus.configured) {
    const nextSlot = getNextScheduledSyncAt();
    sched.nextScheduledSyncAt = nextSlot.iso;
    addApiLog({
      level: 'info',
      step: 'scheduler',
      message: `Server scheduler armed (${SCHEDULE_LABEL}: ${SCHEDULE_TIMES_LABEL} ${nextSlot.timeZone}). Waiting for Zoho OAuth credentials.`,
    });
    return;
  }

  // Always arm strictly for the next fixed daily slot (09:00 AM or 03:00 PM) without running an extra boot export
  scheduleNextFixedSlot();

  // Quietly hydrate from Firestore in the background if local cache was empty or stale
  void (async () => {
    const hydrated = await getLastCachedPayloadAsync().catch(() => null);
    if (hydrated && !persisted) {
      addApiLog({
        level: 'info',
        step: 'scheduler',
        message: `Restored durable Firestore snapshot (${hydrated.rowCount.toLocaleString()} rows × ${hydrated.columnCount} columns) from ${hydrated.syncedAt}.`,
      });
    }
  })();
}

function buildConfigFingerprint(cfg: ZohoRuntimeConfig): string {
  return crypto
    .createHash('sha256')
    .update(`${cfg.dataCenter}|${cfg.clientId}|${cfg.clientSecret}|${cfg.refreshToken}|${cfg.orgId}`)
    .digest('hex');
}

function assertCompleteConfig(override?: Partial<ZohoRuntimeConfig>): ZohoRuntimeConfig {
  const { config } = resolveZohoConfig();
  const merged: ZohoRuntimeConfig = {
    clientId: sanitizeCredentialInput(override?.clientId || config.clientId || ''),
    clientSecret: sanitizeCredentialInput(override?.clientSecret || config.clientSecret || ''),
    refreshToken: sanitizeCredentialInput(override?.refreshToken || config.refreshToken || ''),
    orgId: (override?.orgId || config.orgId || DEFAULT_ORG_ID).trim(),
    workspaceId: (override?.workspaceId || config.workspaceId || DEFAULT_WORKSPACE_ID).trim(),
    viewId: (override?.viewId || config.viewId || DEFAULT_VIEW_ID).trim(),
    dataCenter: isValidDataCenter(override?.dataCenter) ? override.dataCenter : config.dataCenter,
  };

  const missing: string[] = [];
  if (!merged.clientId) missing.push('Zoho Client ID');
  if (!merged.clientSecret) missing.push('Zoho Client Secret');
  if (!merged.refreshToken) missing.push('Zoho Refresh Token');
  if (!merged.orgId) missing.push('Zoho Organization ID');
  if (!merged.workspaceId) missing.push('Workspace ID');
  if (!merged.viewId) missing.push('View ID');

  if (missing.length > 0) {
    throw new ZohoApiError(`Missing required Zoho configuration: ${missing.join(', ')}.`, {
      status: 400,
      needsCredentials: true,
    });
  }
  if (!isValidNumericId(merged.orgId)) {
    throw new ZohoApiError('Zoho Organization ID must contain only digits.', { status: 400 });
  }
  if (!isValidNumericId(merged.workspaceId)) {
    throw new ZohoApiError('Workspace ID must contain only digits.', { status: 400 });
  }
  if (!isValidNumericId(merged.viewId)) {
    throw new ZohoApiError('View ID must contain only digits.', { status: 400 });
  }

  return merged;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeJobCode(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return String(raw).trim();
}

function describeJobCode(code: string | null, rawStatus: unknown): string {
  if (typeof rawStatus === 'string' && rawStatus.trim().length > 0) {
    return rawStatus.trim();
  }
  if (code && JOB_CODE_LABELS[code]) {
    return JOB_CODE_LABELS[code];
  }
  return 'UNKNOWN';
}

async function executeTokenRefreshRequest(
  cfg: ZohoRuntimeConfig,
  fingerprint: string,
): Promise<string> {
  const dc = ZOHO_DATA_CENTERS[cfg.dataCenter];
  const tokenUrl = `${dc.accountsUrl}/oauth/v2/token`;
  const startedAt = Date.now();
  const activeEnvRefresh = sanitizeCredentialInput(process.env['ZOHO_REFRESH_TOKEN']);
  const usingEnvRefresh = activeEnvRefresh.length > 0 && cfg.refreshToken === activeEnvRefresh;
  const sourceLabel = usingEnvRefresh ? 'Settings → Secrets (ZOHO_REFRESH_TOKEN)' : 'server memory';

  const body = new URLSearchParams({
    refresh_token: cfg.refreshToken,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'refresh_token',
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  let resp: Response;
  try {
    resp = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? 'Timed out while refreshing the Zoho OAuth access token.'
        : 'Network error while contacting Zoho OAuth token server.';
    addApiLog({
      level: 'error',
      step: 'oauth',
      method: 'POST',
      endpoint: tokenUrl,
      durationMs: Date.now() - startedAt,
      message: msg,
    });
    throw new ZohoApiError(msg, { status: 500 });
  } finally {
    clearTimeout(timeoutId);
  }

  const rawText = await resp.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    const msg = `Zoho OAuth server returned an unexpected response (HTTP ${resp.status}). Verify your Zoho Data Center selection (${dc.code}).`;
    addApiLog({
      level: 'error',
      step: 'oauth',
      method: 'POST',
      endpoint: tokenUrl,
      httpStatus: resp.status,
      durationMs: Date.now() - startedAt,
      message: msg,
    });
    throw new ZohoApiError(msg, { status: 500 });
  }

  const accessToken = typeof json['access_token'] === 'string' ? json['access_token'] : '';
  const errorStr = typeof json['error'] === 'string' ? json['error'] : '';
  const expiresInSec = typeof json['expires_in'] === 'number' ? json['expires_in'] : 3600;

  if (!resp.ok || errorStr || !accessToken) {
    const segCount = cfg.refreshToken.split('.').length;
    const looksLikeClientId = cfg.refreshToken.startsWith('1000.') && segCount === 2;
    const looksLikeNonRefreshFormat = !cfg.refreshToken.startsWith('1000.') || segCount < 3;
    const formatHint = looksLikeClientId
      ? ' The configured value has 2 dot-separated segments, which looks like a Zoho Client ID rather than a refresh token (expected 3 segments: 1000.xxxx.xxxx).'
      : looksLikeNonRefreshFormat
        ? ' The configured value does not look like a Zoho OAuth refresh token (expected 3 dot-separated segments: 1000.xxxx.xxxx).'
        : '';

    const friendlyError =
      errorStr === 'invalid_client'
        ? `Invalid Zoho Client ID or Client Secret for data center .${cfg.dataCenter}.`
        : errorStr === 'invalid_code' || errorStr === 'invalid_grant'
          ? `The Zoho Refresh Token from ${sourceLabel} is invalid, revoked, is an access token instead of a refresh token, or belongs to a different data center than .${cfg.dataCenter}.${formatHint}`
          : errorStr
            ? `Zoho OAuth error: ${errorStr}. Verify your Client ID, Client Secret, Refresh Token, and Data Center (.${cfg.dataCenter}).`
            : `Failed to refresh Zoho access token (HTTP ${resp.status}).`;

    // Flag invalid env secret without overwriting it, so Connection Settings warns clearly
    if (usingEnvRefresh && (errorStr === 'invalid_code' || errorStr === 'invalid_grant')) {
      globalZohoStore.__zlsEnvRefreshTokenInvalid = true;
      globalZohoStore.__zlsEnvRefreshTokenError = friendlyError;
    }

    addApiLog({
      level: 'error',
      step: 'oauth',
      method: 'POST',
      endpoint: tokenUrl,
      httpStatus: resp.status,
      durationMs: Date.now() - startedAt,
      message: `${friendlyError} [source: ${usingEnvRefresh ? 'env' : 'runtime'}, format: ${cfg.refreshToken.startsWith('1000.') ? '1000.*' : 'non-1000'}, len: ${cfg.refreshToken.length}]`,
    });
    throw new ZohoApiError(friendlyError, { status: 401, zohoCode: errorStr || undefined });
  }

  if (usingEnvRefresh) {
    globalZohoStore.__zlsEnvRefreshTokenInvalid = false;
    globalZohoStore.__zlsEnvRefreshTokenError = null;
  }

  globalZohoStore.__zlsCachedToken = {
    token: accessToken,
    expiresAt: Date.now() + expiresInSec * 1000,
    configFingerprint: fingerprint,
  };

  addApiLog({
    level: 'info',
    step: 'oauth',
    method: 'POST',
    endpoint: tokenUrl,
    httpStatus: resp.status,
    durationMs: Date.now() - startedAt,
    message: `Access token refreshed successfully via ${usingEnvRefresh ? 'ZOHO_REFRESH_TOKEN secret' : 'server memory'} (expires in ${Math.round(expiresInSec / 60)} min).`,
  });

  return accessToken;
}

async function refreshAccessToken(cfg: ZohoRuntimeConfig, forceRefresh = false): Promise<string> {
  const fingerprint = buildConfigFingerprint(cfg);
  const cached = globalZohoStore.__zlsCachedToken;
  if (
    !forceRefresh &&
    cached &&
    cached.configFingerprint === fingerprint &&
    cached.expiresAt > Date.now() + 2 * 60 * 1000
  ) {
    return cached.token;
  }

  // Deduplicate concurrent token refresh calls to respect Zoho OAuth rate limits
  if (
    globalZohoStore.__zlsRefreshPromise &&
    globalZohoStore.__zlsRefreshPromiseFingerprint === fingerprint
  ) {
    return globalZohoStore.__zlsRefreshPromise;
  }

  const refreshPromise = executeTokenRefreshRequest(cfg, fingerprint).finally(() => {
    if (globalZohoStore.__zlsRefreshPromise === refreshPromise) {
      globalZohoStore.__zlsRefreshPromise = null;
      globalZohoStore.__zlsRefreshPromiseFingerprint = null;
    }
  });
  globalZohoStore.__zlsRefreshPromise = refreshPromise;
  globalZohoStore.__zlsRefreshPromiseFingerprint = fingerprint;
  return refreshPromise;
}

function isTokenExpiredPayload(status: number, bodyText: string): boolean {
  if (status === 401) return true;
  return /8535|8536|INVALID_OAUTHTOKEN|INVALID_TOKEN|invalid oauth token/i.test(bodyText);
}

function extractZohoErrorMessage(status: number, bodyText: string): { message: string; code?: string } {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const dataObj = parsed['data'] as Record<string, unknown> | undefined;
    const errorCode =
      dataObj?.['errorCode'] !== undefined
        ? String(dataObj['errorCode'])
        : parsed['errorCode'] !== undefined
          ? String(parsed['errorCode'])
          : undefined;
    const message =
      (typeof dataObj?.['errorMessage'] === 'string' && dataObj['errorMessage']) ||
      (typeof parsed['summary'] === 'string' && parsed['summary']) ||
      (typeof parsed['message'] === 'string' && parsed['message']) ||
      `Zoho Analytics API returned HTTP ${status}.`;
    return { message: errorCode ? `${message} (Error ${errorCode})` : message, code: errorCode };
  } catch {
    const snippet = bodyText.trim().slice(0, 200);
    return {
      message: snippet
        ? `Zoho Analytics API returned HTTP ${status}: ${snippet}`
        : `Zoho Analytics API returned HTTP ${status}.`,
    };
  }
}

async function fetchZohoWithRateLimit(
  url: string,
  endpointLabel: string,
  step: SanitizedApiLogEntry['step'],
  cfg: ZohoRuntimeConfig,
  accessToken: string,
  timeoutMs = 30000,
  attempt = 0,
): Promise<{ response: Response; bodyText: string; durationMs: number; rateLimitNote: string | null }> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        'ZANALYTICS-ORGID': cfg.orgId,
        Accept: 'application/json, text/csv, */*',
      },
      signal: controller.signal,
    });
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? `Request timed out after ${Math.round(timeoutMs / 1000)}s.`
        : 'Unable to reach Zoho Analytics REST API.';
    addApiLog({
      level: 'error',
      step,
      method: 'GET',
      endpoint: endpointLabel,
      durationMs: Date.now() - startedAt,
      message: msg,
    });
    throw new ZohoApiError(msg, { status: 500 });
  } finally {
    clearTimeout(timeoutId);
  }

  if (resp.status === 429 && attempt < 3) {
    const retryAfterHeader = resp.headers.get('retry-after');
    const retrySec = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    const waitMs =
      Number.isFinite(retrySec) && retrySec > 0
        ? Math.min(retrySec * 1000, 30_000)
        : (attempt + 1) * 5_000;
    const note = `HTTP 429 rate limit received; retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1}/3).`;
    addApiLog({
      level: 'warn',
      step,
      method: 'GET',
      endpoint: endpointLabel,
      httpStatus: 429,
      durationMs: Date.now() - startedAt,
      message: note,
    });
    await sleep(waitMs);
    const next = await fetchZohoWithRateLimit(
      url,
      endpointLabel,
      step,
      cfg,
      accessToken,
      timeoutMs,
      attempt + 1,
    );
    return { ...next, rateLimitNote: note };
  }

  const bodyText = await resp.text();
  return {
    response: resp,
    bodyText,
    durationMs: Date.now() - startedAt,
    rateLimitNote: null,
  };
}

async function fetchZohoAuthedGet(
  url: string,
  endpointLabel: string,
  step: SanitizedApiLogEntry['step'],
  cfg: ZohoRuntimeConfig,
  timeoutMs = 30000,
): Promise<{ response: Response; bodyText: string; durationMs: number; rateLimitNote: string | null }> {
  let token = await refreshAccessToken(cfg, false);
  let res = await fetchZohoWithRateLimit(url, endpointLabel, step, cfg, token, timeoutMs);

  if (isTokenExpiredPayload(res.response.status, res.bodyText)) {
    addApiLog({
      level: 'warn',
      step: 'oauth',
      endpoint: endpointLabel,
      httpStatus: res.response.status,
      message: 'Access token expired or rejected; forcing OAuth token refresh and retrying once.',
    });
    token = await refreshAccessToken(cfg, true);
    res = await fetchZohoWithRateLimit(url, endpointLabel, step, cfg, token, timeoutMs);
  }

  return res;
}

// --- Parsing helpers (preserve exact column names, order, values, and empty cells; no deduplication) ---

export function parseCsv(text: string): { headers: string[]; rows: CellValue[][] } {
  const clean = text.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let currentField = '';
  let currentRow: string[] = [];
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      currentRow.push(currentField);
      records.push(currentRow);
      currentRow = [];
      currentField = '';
    } else if (ch === '\n') {
      currentRow.push(currentField);
      records.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    records.push(currentRow);
  }

  while (
    records.length > 0 &&
    records[records.length - 1].length === 1 &&
    records[records.length - 1][0] === ''
  ) {
    records.pop();
  }

  if (records.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = records[0];
  const rows: CellValue[][] = records.slice(1).map((row) => {
    const normalized: CellValue[] = new Array(headers.length);
    for (let c = 0; c < headers.length; c++) {
      const raw = c < row.length ? row[c] : '';
      normalized[c] = raw === '' ? null : raw;
    }
    return normalized;
  });

  return { headers, rows };
}

function normalizeCell(value: unknown): CellValue {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    return value;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseKeyValueArray(items: unknown[]): {
  headers: string[];
  rows: CellValue[][];
} {
  if (items.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const key of Object.keys(item as Record<string, unknown>)) {
        if (!seen.has(key)) {
          seen.add(key);
          headers.push(key);
        }
      }
    }
  }

  const rows: CellValue[][] = items.map((item) => {
    const rec =
      item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : {};
    return headers.map((header) => normalizeCell(rec[header]));
  });

  return { headers, rows };
}

function parseDownloadedPayload(
  rawText: string,
  contentType: string,
): {
  headers: string[];
  rows: CellValue[][];
  syncMethod: SyncMethod;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { headers: [], rows: [], syncMethod: 'async-bulk-json' };
  }

  const looksCsv =
    contentType.toLowerCase().includes('text/csv') ||
    (!trimmed.startsWith('{') && !trimmed.startsWith('['));

  if (looksCsv) {
    const parsed = parseCsv(rawText);
    return { ...parsed, syncMethod: 'async-bulk-csv' };
  }

  const json = JSON.parse(rawText) as unknown;

  if (Array.isArray(json)) {
    const kv = parseKeyValueArray(json);
    return { ...kv, syncMethod: 'async-bulk-json' };
  }

  if (json && typeof json === 'object') {
    const obj = json as Record<string, unknown>;

    const dataField = obj['data'];
    if (Array.isArray(dataField)) {
      const kv = parseKeyValueArray(dataField);
      return { ...kv, syncMethod: 'async-bulk-json' };
    }

    if (dataField && typeof dataField === 'object' && !Array.isArray(dataField)) {
      const dObj = dataField as Record<string, unknown>;
      if (Array.isArray(dObj['column_order']) && Array.isArray(dObj['rows'])) {
        const headers = (dObj['column_order'] as unknown[]).map((h) => String(h));
        const rows = (dObj['rows'] as unknown[]).map((r) => {
          const arr = Array.isArray(r) ? r : [];
          return headers.map((_, i) => normalizeCell(arr[i]));
        });
        return { headers, rows, syncMethod: 'async-bulk-matrix' };
      }
      if (Array.isArray(dObj['columns']) && Array.isArray(dObj['rows'])) {
        const headers = (dObj['columns'] as unknown[]).map((h) => String(h));
        const rows = (dObj['rows'] as unknown[]).map((r) => {
          const arr = Array.isArray(r) ? r : [];
          return headers.map((_, i) => normalizeCell(arr[i]));
        });
        return { headers, rows, syncMethod: 'async-bulk-matrix' };
      }
      if (Array.isArray(dObj['records'])) {
        const kv = parseKeyValueArray(dObj['records']);
        return { ...kv, syncMethod: 'async-bulk-json' };
      }
    }

    const responseObj = obj['response'] as Record<string, unknown> | undefined;
    const resultObj = responseObj?.['result'] as Record<string, unknown> | undefined;
    if (resultObj && Array.isArray(resultObj['column_order']) && Array.isArray(resultObj['rows'])) {
      const headers = (resultObj['column_order'] as unknown[]).map((h) => String(h));
      const rows = (resultObj['rows'] as unknown[]).map((r) => {
        const arr = Array.isArray(r) ? r : [];
        return headers.map((_, i) => normalizeCell(arr[i]));
      });
      return { headers, rows, syncMethod: 'async-bulk-matrix' };
    }

    if (obj['status'] === 'failure') {
      const { message, code } = extractZohoErrorMessage(400, rawText);
      throw new ZohoApiError(message, { status: 400, zohoCode: code });
    }
  }

  throw new ZohoApiError('Unexpected JSON structure received from Zoho Bulk Export download.', {
    status: 500,
  });
}

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const HUMAN_DATE_RE =
  /^(?:\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?)$/;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function inferColumnType(rows: CellValue[][], colIndex: number): ColumnDataType {
  const sampleLimit = Math.min(rows.length, 300);
  let nonEmpty = 0;
  let numCount = 0;
  let boolCount = 0;
  let dateCount = 0;

  for (let i = 0; i < sampleLimit; i++) {
    const val = rows[i][colIndex];
    if (val === null || val === '') continue;
    nonEmpty++;
    if (typeof val === 'number') {
      numCount++;
    } else if (typeof val === 'boolean') {
      boolCount++;
    } else if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length === 0) {
        nonEmpty--;
        continue;
      }
      if (trimmed === 'true' || trimmed === 'false') {
        boolCount++;
      } else if (
        STRICT_NUMBER_RE.test(trimmed) &&
        !(trimmed.length > 1 && trimmed.startsWith('0') && !trimmed.startsWith('0.'))
      ) {
        numCount++;
      } else if (ISO_DATE_RE.test(trimmed) || HUMAN_DATE_RE.test(trimmed)) {
        dateCount++;
      }
    }
  }

  if (nonEmpty === 0) return 'text';
  if (boolCount / nonEmpty >= 0.9) return 'boolean';
  if (numCount / nonEmpty >= 0.85) return 'number';
  if (dateCount / nonEmpty >= 0.8) return 'date';
  return 'text';
}

function buildColumns(headers: string[], rows: CellValue[][]): SheetColumn[] {
  return headers.map((name, index) => ({
    key: `col_${index}_${name}`,
    name,
    index,
    dataType: inferColumnType(rows, index),
  }));
}

function detectSchemaChanges(nextHeaders: string[]): SchemaChanges | null {
  const prev = globalZohoStore.__zlsLastSchema;
  if (!prev || prev.length === 0) {
    globalZohoStore.__zlsLastSchema = [...nextHeaders];
    return null;
  }

  const prevSet = new Set(prev);
  const nextSet = new Set(nextHeaders);
  const added = nextHeaders.filter((h) => !prevSet.has(h));
  const removed = prev.filter((h) => !nextSet.has(h));

  globalZohoStore.__zlsLastSchema = [...nextHeaders];

  if (added.length === 0 && removed.length === 0) {
    return null;
  }
  return {
    added,
    removed,
    detectedAt: new Date().toISOString(),
  };
}

// --- Primary Bulk Export API v2 Workflow (Create -> Poll every 10s -> Download -> Atomically Replace) ---

function clearJobPollTimer(job: InternalJobState): void {
  if (job.pollTimer) {
    clearTimeout(job.pollTimer);
    job.pollTimer = null;
  }
}

function failJob(
  job: InternalJobState,
  errorMessage: string,
  jobCode?: string,
  jobStatus?: string,
): void {
  clearJobPollTimer(job);
  job.running = false;
  job.phase = 'failed';
  if (jobCode) job.jobCode = jobCode;
  if (jobStatus) job.jobStatus = jobStatus;
  job.nextPollAt = null;
  job.error = errorMessage;
  job.updatedAt = new Date().toISOString();

  // Retain last successfully fetched dataset untouched and schedule the next fixed daily slot
  const sched = globalZohoStore.__zlsScheduler!;
  sched.consecutiveFailures += 1;
  scheduleNextFixedSlot(Date.now(), true);

  void recordSnapshotScheduleAsync(getActiveWorkspaceKey(), {
    nextScheduledSyncAt: sched.nextScheduledSyncAt,
    retryScheduled: false,
    consecutiveFailures: sched.consecutiveFailures,
    lastSyncError: errorMessage,
    lastSyncFailedAt: job.updatedAt,
  });
}

async function createExportJob(cfg: ZohoRuntimeConfig): Promise<{
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  inlinePayload?: { headers: string[]; rows: CellValue[][]; syncMethod: SyncMethod };
  rateLimitNote: string | null;
}> {
  const dc = ZOHO_DATA_CENTERS[cfg.dataCenter];
  const configJson = JSON.stringify({ responseFormat: 'json' });
  const createUrl = `${dc.analyticsApiUrl}/restapi/v2/bulk/workspaces/${cfg.workspaceId}/views/${cfg.viewId}/data?CONFIG=${encodeURIComponent(configJson)}`;
  const endpointLabel = `${dc.analyticsApiUrl}/restapi/v2/bulk/workspaces/${cfg.workspaceId}/views/${cfg.viewId}/data?CONFIG={"responseFormat":"json"}`;

  const res = await fetchZohoAuthedGet(createUrl, endpointLabel, 'create-job', cfg, 30_000);

  if (!res.response.ok) {
    const { message, code } = extractZohoErrorMessage(res.response.status, res.bodyText);
    const hint =
      res.response.status === 401
        ? ' Verify that your refresh token includes ZohoAnalytics.data.read.'
        : res.response.status === 403
          ? ' Verify Organization ID (666337204) and read permissions for this view.'
          : res.response.status === 404
            ? ' Verify Workspace ID, View ID, and Data Center.'
            : '';
    const fullMsg = `${message}${hint}`;
    addApiLog({
      level: 'error',
      step: 'create-job',
      method: 'GET',
      endpoint: endpointLabel,
      httpStatus: res.response.status,
      durationMs: res.durationMs,
      message: fullMsg,
    });
    throw new ZohoApiError(fullMsg, {
      status: res.response.status === 401 ? 401 : 400,
      zohoCode: code,
    });
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
  } catch {
    const msg = 'Zoho Bulk Export creation endpoint returned non-JSON response.';
    addApiLog({
      level: 'error',
      step: 'create-job',
      method: 'GET',
      endpoint: endpointLabel,
      httpStatus: res.response.status,
      durationMs: res.durationMs,
      message: msg,
    });
    throw new ZohoApiError(msg, { status: 500 });
  }

  const dataObj = parsed['data'] as Record<string, unknown> | undefined;
  const rawJobId = dataObj?.['jobId'] ?? parsed['jobId'];

  if (rawJobId !== undefined && rawJobId !== null && String(rawJobId).trim() !== '') {
    const jobId = String(rawJobId).trim();
    const jobCode = normalizeJobCode(dataObj?.['jobCode'] ?? parsed['jobCode']);
    const jobStatus = describeJobCode(jobCode, dataObj?.['jobStatus'] ?? parsed['jobStatus'] ?? 'JOB CREATED');
    addApiLog({
      level: 'info',
      step: 'create-job',
      method: 'GET',
      endpoint: endpointLabel,
      httpStatus: res.response.status,
      durationMs: res.durationMs,
      jobId,
      jobCode: jobCode ?? undefined,
      jobStatus,
      message: `Bulk export job created (${jobId}). Starting status polling every 10s.`,
    });
    return {
      jobId,
      jobCode,
      jobStatus,
      rateLimitNote: res.rateLimitNote,
    };
  }

  const inline = parseDownloadedPayload(
    res.bodyText,
    res.response.headers.get('content-type') || 'application/json',
  );
  addApiLog({
    level: 'info',
    step: 'create-job',
    method: 'GET',
    endpoint: endpointLabel,
    httpStatus: res.response.status,
    durationMs: res.durationMs,
    message: `Zoho returned ${inline.rows.length.toLocaleString()} inline rows without a pending job.`,
  });
  return {
    jobId: null,
    jobCode: '1004',
    jobStatus: 'JOB COMPLETED',
    inlinePayload: inline,
    rateLimitNote: res.rateLimitNote,
  };
}

async function checkExportJobStatus(
  cfg: ZohoRuntimeConfig,
  jobId: string,
): Promise<{
  jobCode: string | null;
  jobStatus: string;
  rateLimitNote: string | null;
}> {
  const dc = ZOHO_DATA_CENTERS[cfg.dataCenter];
  const statusUrl = `${dc.analyticsApiUrl}/restapi/v2/bulk/workspaces/${cfg.workspaceId}/exportjobs/${encodeURIComponent(jobId)}`;
  const res = await fetchZohoAuthedGet(statusUrl, statusUrl, 'poll-status', cfg, 25_000);

  if (!res.response.ok) {
    const { message, code } = extractZohoErrorMessage(res.response.status, res.bodyText);
    addApiLog({
      level: 'error',
      step: 'poll-status',
      method: 'GET',
      endpoint: statusUrl,
      httpStatus: res.response.status,
      durationMs: res.durationMs,
      jobId,
      message: `Status check failed: ${message}`,
    });
    throw new ZohoApiError(`Error checking export job status: ${message}`, {
      status: res.response.status === 401 ? 401 : 500,
      zohoCode: code,
    });
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
  } catch {
    throw new ZohoApiError('Export job status endpoint returned invalid JSON.', { status: 500 });
  }

  const dataObj = parsed['data'] as Record<string, unknown> | undefined;
  const jobCode = normalizeJobCode(dataObj?.['jobCode'] ?? parsed['jobCode']);
  const jobStatus = describeJobCode(jobCode, dataObj?.['jobStatus'] ?? parsed['jobStatus']);

  addApiLog({
    level: jobCode === '1003' ? 'error' : 'info',
    step: 'poll-status',
    method: 'GET',
    endpoint: statusUrl,
    httpStatus: res.response.status,
    durationMs: res.durationMs,
    jobId,
    jobCode: jobCode ?? undefined,
    jobStatus,
    message: `Job ${jobId} status: ${jobCode ? `${jobCode} — ` : ''}${jobStatus}`,
  });

  return {
    jobCode,
    jobStatus,
    rateLimitNote: res.rateLimitNote,
  };
}

async function downloadExportJobData(
  cfg: ZohoRuntimeConfig,
  jobId: string,
): Promise<{
  headers: string[];
  rows: CellValue[][];
  syncMethod: SyncMethod;
  rateLimitNote: string | null;
}> {
  const dc = ZOHO_DATA_CENTERS[cfg.dataCenter];
  const downloadUrl = `${dc.analyticsApiUrl}/restapi/v2/bulk/workspaces/${cfg.workspaceId}/exportjobs/${encodeURIComponent(jobId)}/data`;
  const res = await fetchZohoAuthedGet(downloadUrl, downloadUrl, 'download-data', cfg, 60_000);

  if (!res.response.ok) {
    const { message, code } = extractZohoErrorMessage(res.response.status, res.bodyText);
    addApiLog({
      level: 'error',
      step: 'download-data',
      method: 'GET',
      endpoint: downloadUrl,
      httpStatus: res.response.status,
      durationMs: res.durationMs,
      jobId,
      message: `Data download failed: ${message}`,
    });
    throw new ZohoApiError(`Failed to download completed export data: ${message}`, {
      status: res.response.status === 401 ? 401 : 500,
      zohoCode: code,
    });
  }

  const parsed = parseDownloadedPayload(
    res.bodyText,
    res.response.headers.get('content-type') || 'application/json',
  );

  addApiLog({
    level: 'info',
    step: 'download-data',
    method: 'GET',
    endpoint: downloadUrl,
    httpStatus: res.response.status,
    durationMs: res.durationMs,
    jobId,
    jobCode: '1004',
    jobStatus: 'JOB COMPLETED',
    message: `Downloaded ${parsed.rows.length.toLocaleString()} rows × ${parsed.headers.length} columns (${parsed.syncMethod}).`,
  });

  return {
    ...parsed,
    rateLimitNote: res.rateLimitNote,
  };
}

async function finalizeSheetPayload(params: {
  headers: string[];
  rows: CellValue[][];
  syncMethod: SyncMethod;
  cfg: ZohoRuntimeConfig;
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  startedAtMs: number;
  rateLimitNote: string | null;
  isConnectionTest?: boolean;
}): Promise<SheetDataPayload> {
  // Guard: never overwrite a valid snapshot with an empty, headerless, or failed response
  if (!Array.isArray(params.headers) || params.headers.length === 0) {
    throw new ZohoApiError(
      'Zoho Bulk Export returned zero columns (incomplete or empty response). Previous valid spreadsheet data has been preserved.',
      { status: 500 },
    );
  }
  if (!Array.isArray(params.rows)) {
    throw new ZohoApiError(
      'Zoho Bulk Export returned invalid row data. Previous valid spreadsheet data has been preserved.',
      { status: 500 },
    );
  }

  const columns = buildColumns(params.headers, params.rows);
  const schemaChanges = params.isConnectionTest ? null : detectSchemaChanges(params.headers);

  if (!params.isConnectionTest && params.rows.length === 0) {
    addApiLog({
      level: 'warn',
      step: 'download-data',
      jobId: params.jobId ?? undefined,
      message: `Zoho view returned a genuinely empty dataset (0 rows with ${columns.length} valid columns).`,
    });
  }

  const payload: SheetDataPayload = {
    columns,
    rows: params.rows,
    rowCount: params.rows.length,
    columnCount: columns.length,
    syncedAt: new Date().toISOString(),
    syncMethod: params.syncMethod,
    jobId: params.jobId,
    jobCode: params.jobCode,
    jobStatus: params.jobStatus,
    schemaChanges,
    workspaceId: params.cfg.workspaceId,
    viewId: params.cfg.viewId,
    orgId: params.cfg.orgId,
    dataCenter: params.cfg.dataCenter,
    durationMs: Date.now() - params.startedAtMs,
    rateLimitNote: params.rateLimitNote,
  };

  if (!params.isConnectionTest) {
    // Atomically replace the entire dataset only after a full, validated download
    globalZohoStore.__zlsLastPayload = payload;
    const sched = globalZohoStore.__zlsScheduler!;
    sched.lastSuccessfulSyncAt = payload.syncedAt;
    sched.consecutiveFailures = 0;
    sched.retryScheduled = false;
    scheduleNextFixedSlot(Date.now() + 2000, false);

    // Must await Firestore commit BEFORE returning HTTP response so Vercel never drops the write
    const workspaceKey = getActiveWorkspaceKey(params.cfg);
    const saved = await saveDurableSnapshotAsync(workspaceKey, {
      payload,
      lastSchema:
        globalZohoStore.__zlsLastSchema ?? payload.columns.map((c) => c.name),
      nextScheduledSyncAt: sched.nextScheduledSyncAt,
    });
    if (saved.persistedToFirestore) {
      addApiLog({
        level: 'info',
        step: 'system',
        jobId: params.jobId ?? undefined,
        message: saved.deduped
          ? `Durable snapshot verified unchanged (${payload.rowCount.toLocaleString()} rows × ${payload.columnCount} cols); metadata updated.`
          : `Persisted snapshot to Firestore (${payload.rowCount.toLocaleString()} rows × ${payload.columnCount} cols, ${(saved.compressedBytes / 1024).toFixed(1)} KB gzip in ${saved.chunkCount} chunk${saved.chunkCount === 1 ? '' : 's'}).`,
      });
    } else if (saved.error) {
      addApiLog({
        level: 'warn',
        step: 'system',
        jobId: params.jobId ?? undefined,
        message: `Snapshot kept in memory/local cache; Firestore persistence unavailable: ${saved.error}`,
      });
    }

    await updateDistributedSyncState(workspaceKey, {
      lastCompletedJobId: params.jobId,
      lastCompletedSyncedAt: payload.syncedAt,
      activeJobId: params.jobId,
      activeJobCode: params.jobCode,
      activeJobStatus: params.jobStatus,
      nextScheduledSyncAt: sched.nextScheduledSyncAt,
      lastSyncError: null,
      lastSyncFailedAt: null,
      consecutiveFailures: 0,
      retryScheduled: false,
    });
  }
  return payload;
}

function scheduleNextPoll(
  cfg: ZohoRuntimeConfig,
  job: InternalJobState,
  runToken: number,
  startedAtMs: number,
): void {
  clearJobPollTimer(job);
  if (!job.running || job.runToken !== runToken || !job.jobId) return;

  if (job.pollCount >= job.maxPolls) {
    const timeoutMsg = `Export job ${job.jobId} timed out after ${Math.round((job.maxPolls * job.pollIntervalMs) / 60000)} minutes.`;
    addApiLog({
      level: 'error',
      step: 'poll-status',
      jobId: job.jobId,
      jobCode: job.jobCode ?? undefined,
      jobStatus: job.jobStatus ?? undefined,
      message: timeoutMsg,
    });
    failJob(job, timeoutMsg);
    return;
  }

  job.nextPollAt = new Date(Date.now() + job.pollIntervalMs).toISOString();
  job.updatedAt = new Date().toISOString();

  job.pollTimer = setTimeout(() => {
    void executePollTick(cfg, job, runToken, startedAtMs);
  }, job.pollIntervalMs);
}

async function executePollTick(
  cfg: ZohoRuntimeConfig,
  job: InternalJobState,
  runToken: number,
  startedAtMs: number,
): Promise<void> {
  if (!job.running || job.runToken !== runToken || !job.jobId) return;

  job.nextPollAt = null;
  job.pollCount += 1;
  job.updatedAt = new Date().toISOString();

  try {
    const statusResult = await checkExportJobStatus(cfg, job.jobId);
    if (!job.running || job.runToken !== runToken) return;

    job.jobCode = statusResult.jobCode;
    job.jobStatus = statusResult.jobStatus;
    if (statusResult.rateLimitNote) job.rateLimitNote = statusResult.rateLimitNote;
    job.updatedAt = new Date().toISOString();

    if (statusResult.jobCode === '1004') {
      job.phase = 'downloading';
      job.nextPollAt = null;
      job.updatedAt = new Date().toISOString();

      const downloaded = await downloadExportJobData(cfg, job.jobId);
      if (!job.running || job.runToken !== runToken) return;

      const payload = await finalizeSheetPayload({
        headers: downloaded.headers,
        rows: downloaded.rows,
        syncMethod: downloaded.syncMethod,
        cfg,
        jobId: job.jobId,
        jobCode: '1004',
        jobStatus: statusResult.jobStatus,
        startedAtMs,
        rateLimitNote: downloaded.rateLimitNote || job.rateLimitNote,
      });

      clearJobPollTimer(job);
      job.running = false;
      job.phase = 'completed';
      job.completedSyncedAt = payload.syncedAt;
      job.error = null;
      job.updatedAt = new Date().toISOString();
      return;
    }

    if (statusResult.jobCode === '1003') {
      failJob(
        job,
        `Zoho Analytics export job ${job.jobId} failed (jobCode 1003: ${statusResult.jobStatus}).`,
        '1003',
        statusResult.jobStatus,
      );
      return;
    }

    job.phase = 'polling';
    scheduleNextPoll(cfg, job, runToken, startedAtMs);
  } catch (err) {
    if (!job.running || job.runToken !== runToken) return;
    const message =
      err instanceof Error ? err.message : 'Failed while checking Zoho export job status.';
    failJob(job, message);
  }
}

/**
 * Starts a Bulk Export API job as the primary workflow.
 * Prevents overlapping export jobs across manual, login, scheduled, retry, and cron triggers.
 */
export async function startBulkExportJob(
  trigger: SyncTrigger = 'manual',
  options?: { slot?: string },
): Promise<BulkJobSnapshot> {
  const job = globalZohoStore.__zlsActiveJob!;
  const cfg = assertCompleteConfig();
  const workspaceKey = getActiveWorkspaceKey(cfg);

  // Never create a new Zoho Bulk Export job on browser refresh or employee login when a valid snapshot already exists
  if (trigger === 'login') {
    const existingPayload = await getLastCachedPayloadAsync().catch(() => null);
    if (existingPayload) {
      addApiLog({
        level: 'info',
        step: 'scheduler',
        message: `Skipped login-triggered Bulk Export; serving persisted snapshot (${existingPayload.rowCount.toLocaleString()} rows × ${existingPayload.columnCount} cols) from ${existingPayload.syncedAt}.`,
      });
      return {
        ...(await getBulkJobSnapshotAsync()),
        running: false,
        phase: 'completed',
        reusedExistingJob: true,
        hasCachedData: true,
      };
    }
  }

  if (job.running && !isServerlessMode()) {
    addApiLog({
      level: 'info',
      step: 'system',
      jobId: job.jobId ?? undefined,
      jobCode: job.jobCode ?? undefined,
      jobStatus: job.jobStatus ?? undefined,
      message: `Skipped overlapping ${trigger} sync because job ${job.jobId || 'pending'} is already running.`,
    });
    return getBulkJobSnapshot(true);
  }

  const slotKey =
    trigger === 'scheduled' || trigger === 'external-cron'
      ? getSlotKeyForDate(Date.now(), options?.slot)
      : null;

  const startedAtMs = Date.now();
  const runToken = job.runToken + 1;
  const lockOwner = `job-${trigger}-${runToken}-${crypto.randomBytes(4).toString('hex')}`;

  // Distributed transactional lock + per-slot deduplication prevents duplicate jobs across users & instances
  const lock = await acquireDistributedSyncLock(workspaceKey, {
    owner: lockOwner,
    trigger,
    ttlMs: 3 * 60 * 1000,
    slotKey,
  });
  if (!lock.acquired) {
    if (lock.reason === 'slot-already-executed') {
      addApiLog({
        level: 'info',
        step: 'scheduler',
        message: `Skipped duplicate ${trigger} sync because daily slot ${slotKey} has already executed.`,
      });
      return {
        ...(await getBulkJobSnapshotAsync()),
        reusedExistingJob: true,
      };
    }
    addApiLog({
      level: 'info',
      step: 'system',
      jobId: lock.activeLock?.jobId ?? undefined,
      message: `Skipped overlapping ${trigger} sync; reusing active export job ${lock.activeLock?.jobId || 'in-progress'}.`,
    });
    return {
      ...(await getBulkJobSnapshotAsync()),
      running: true,
      phase: 'polling',
      jobId: lock.activeLock?.jobId ?? job.jobId,
      reusedExistingJob: true,
    };
  }
  if (slotKey) {
    globalZohoStore.__zlsScheduler!.lastScheduledSlotKey = slotKey;
  }

  clearJobPollTimer(job);
  job.runToken = runToken;
  job.running = true;
  job.trigger = trigger;
  job.phase = 'creating';
  job.jobId = null;
  job.jobCode = null;
  job.jobStatus = 'CREATING EXPORT JOB';
  job.startedAt = new Date().toISOString();
  job.updatedAt = job.startedAt;
  job.pollCount = 0;
  job.maxPolls = MAX_POLLS;
  job.pollIntervalMs = POLL_INTERVAL_MS;
  job.nextPollAt = null;
  job.error = null;
  job.rateLimitNote = null;

  try {
    addApiLog({
      level: 'info',
      step: 'scheduler',
      message: `Starting Bulk Export synchronization (trigger: ${trigger}).`,
    });

    const created = await createExportJob(cfg);
    if (job.runToken !== runToken) return getBulkJobSnapshot();

    if (created.rateLimitNote) job.rateLimitNote = created.rateLimitNote;

    if (created.inlinePayload) {
      const payload = await finalizeSheetPayload({
        headers: created.inlinePayload.headers,
        rows: created.inlinePayload.rows,
        syncMethod: created.inlinePayload.syncMethod,
        cfg,
        jobId: null,
        jobCode: '1004',
        jobStatus: 'JOB COMPLETED',
        startedAtMs,
        rateLimitNote: created.rateLimitNote,
      });
      job.running = false;
      job.phase = 'completed';
      job.jobCode = '1004';
      job.jobStatus = 'JOB COMPLETED';
      job.completedSyncedAt = payload.syncedAt;
      job.updatedAt = new Date().toISOString();
      await releaseDistributedSyncLock(workspaceKey, lockOwner, {
        lastCompletedSyncedAt: payload.syncedAt,
        lastSyncError: null,
        lastSyncFailedAt: null,
      });
      return getBulkJobSnapshot(false, payload);
    }

    job.jobId = created.jobId;
    job.jobCode = created.jobCode;
    job.jobStatus = created.jobStatus;
    job.phase = 'polling';
    job.updatedAt = new Date().toISOString();

    await updateDistributedSyncState(workspaceKey, {
      activeJobId: created.jobId,
      activeJobCode: created.jobCode,
      activeJobStatus: created.jobStatus,
      activeJobUpdatedAt: job.updatedAt,
    });

    if (isServerlessMode()) {
      // Do not launch background timers on Vercel serverless; frontend polls /api/zoho/jobs/status?jobId=...
      job.nextPollAt = new Date(Date.now() + 2500).toISOString();
      return getBulkJobSnapshot();
    }

    job.nextPollAt = new Date(Date.now() + 2000).toISOString();
    job.pollTimer = setTimeout(() => {
      void executePollTick(cfg, job, runToken, startedAtMs);
    }, 2000);

    return getBulkJobSnapshot();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to start Zoho Bulk Export job.';
    failJob(job, message);
    await releaseDistributedSyncLock(workspaceKey, lockOwner, {
      lastSyncError: message,
      lastSyncFailedAt: new Date().toISOString(),
    });
    throw err;
  }
}

/**
 * Stateless single-step Bulk Export poll for Vercel serverless execution.
 * Performs one status check against Zoho Analytics, downloads & returns payload inline on code 1004.
 */
export async function pollBulkExportJobOnce(jobIdRaw: string): Promise<BulkJobSnapshot> {
  const jobId = jobIdRaw.trim();
  if (!/^\d{4,32}$/.test(jobId)) {
    throw new ZohoApiError('Invalid Zoho export job ID.', { status: 400 });
  }

  const job = globalZohoStore.__zlsActiveJob!;
  const cfg = assertCompleteConfig();
  const workspaceKey = getActiveWorkspaceKey(cfg);
  const startedAtMs = job.startedAt ? Date.parse(job.startedAt) || Date.now() : Date.now();

  try {
    const statusResult = await checkExportJobStatus(cfg, jobId);
    job.jobId = jobId;
    job.jobCode = statusResult.jobCode;
    job.jobStatus = statusResult.jobStatus;
    job.pollCount = (job.pollCount || 0) + 1;
    job.updatedAt = new Date().toISOString();
    if (statusResult.rateLimitNote) job.rateLimitNote = statusResult.rateLimitNote;

    if (statusResult.jobCode === '1004') {
      job.phase = 'downloading';
      job.nextPollAt = null;
      const downloaded = await downloadExportJobData(cfg, jobId);
      const payload = await finalizeSheetPayload({
        headers: downloaded.headers,
        rows: downloaded.rows,
        syncMethod: downloaded.syncMethod,
        cfg,
        jobId,
        jobCode: '1004',
        jobStatus: statusResult.jobStatus,
        startedAtMs,
        rateLimitNote: downloaded.rateLimitNote || job.rateLimitNote,
      });

      job.running = false;
      job.phase = 'completed';
      job.completedSyncedAt = payload.syncedAt;
      job.error = null;
      job.updatedAt = new Date().toISOString();
      await releaseDistributedSyncLockByJobId(workspaceKey, jobId, {
        lastCompletedJobId: jobId,
        lastCompletedSyncedAt: payload.syncedAt,
        lastSyncError: null,
        lastSyncFailedAt: null,
      });
      return getBulkJobSnapshot(false, payload);
    }

    if (statusResult.jobCode === '1003') {
      const errorMsg = `Zoho Analytics export job ${jobId} failed (jobCode 1003: ${statusResult.jobStatus}).`;
      failJob(job, errorMsg, '1003', statusResult.jobStatus);
      await releaseDistributedSyncLockByJobId(workspaceKey, jobId, {
        lastSyncError: errorMsg,
        lastSyncFailedAt: new Date().toISOString(),
      });
      return getBulkJobSnapshot();
    }

    job.running = true;
    job.phase = 'polling';
    job.nextPollAt = new Date(Date.now() + POLL_INTERVAL_MS).toISOString();
    return getBulkJobSnapshot();
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed while checking Zoho export job status.';
    failJob(job, message);
    await releaseDistributedSyncLockByJobId(workspaceKey, jobId, {
      lastSyncError: message,
      lastSyncFailedAt: new Date().toISOString(),
    });
    return getBulkJobSnapshot();
  }
}

/**
 * Vercel-safe bounded cron synchronization.
 * Creates (or resumes) a Zoho Bulk Export job, polls every 10s within `deadlineMs`,
 * persists the snapshot if completed, and always exits cleanly before serverless timeout.
 */
export async function runBoundedCronSync(options?: {
  deadlineMs?: number;
  resumeJobId?: string;
  slot?: string;
  resumeOnly?: boolean;
}): Promise<{
  ok: boolean;
  skipped?: boolean;
  phase: BulkJobPhase;
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  slotKey?: string | null;
  reusedExistingJob?: boolean;
  rowCount?: number;
  columnCount?: number;
  syncedAt?: string;
  nextScheduledSyncAt: string | null;
  message?: string;
}> {
  const deadlineMs = options?.deadlineMs ?? Date.now() + 45_000;
  const explicitResumeJobId =
    options?.resumeJobId && /^\d{4,32}$/.test(options.resumeJobId.trim())
      ? options.resumeJobId.trim()
      : null;

  const cfgForKey = assertCompleteConfig();
  const workspaceKey = getActiveWorkspaceKey(cfgForKey);

  // Resume-only mode polls an already-created activeJobId stored in Firestore without ever creating a new job
  let resumeJobId = explicitResumeJobId;
  let reusedExistingJob = Boolean(explicitResumeJobId);
  if (!resumeJobId && options?.resumeOnly) {
    const distState = await loadDistributedSyncState(workspaceKey, { forceRefresh: true });
    if (
      distState?.activeJobId &&
      distState.activeJobId !== distState.lastCompletedJobId &&
      /^\d{4,32}$/.test(distState.activeJobId)
    ) {
      resumeJobId = distState.activeJobId;
      reusedExistingJob = true;
    } else {
      return {
        ok: true,
        skipped: true,
        phase: 'idle',
        jobId: null,
        jobCode: null,
        jobStatus: 'NO PENDING JOB',
        nextScheduledSyncAt: resolveEffectiveNextSyncIso(
          globalZohoStore.__zlsScheduler?.nextScheduledSyncAt ?? distState?.nextScheduledSyncAt ?? null,
        ),
        message: 'No in-progress Zoho export job to resume.',
      };
    }
  }

  let slotKey = !resumeJobId ? getSlotKeyForDate(Date.now(), options?.slot) : null;
  const lockOwner = `cron-${crypto.randomBytes(6).toString('hex')}`;
  const BOUNDED_LOCK_TTL_MS = 2 * 60 * 1000;
  let lock = await acquireDistributedSyncLock(workspaceKey, {
    owner: lockOwner,
    trigger: 'external-cron',
    jobId: resumeJobId,
    ttlMs: BOUNDED_LOCK_TTL_MS,
    slotKey,
  });

  // If another recent uncompleted export job exists in Firestore, seamlessly resume it
  // instead of creating a duplicate Bulk Export job.
  if (!lock.acquired && lock.reason === 'pending-job-exists' && lock.pendingJobId) {
    resumeJobId = lock.pendingJobId;
    reusedExistingJob = true;
    slotKey = null;
    lock = await acquireDistributedSyncLock(workspaceKey, {
      owner: lockOwner,
      trigger: 'external-cron',
      jobId: resumeJobId,
      ttlMs: BOUNDED_LOCK_TTL_MS,
      slotKey: null,
    });
  }

  if (!lock.acquired) {
    if (lock.reason === 'slot-already-executed') {
      return {
        ok: true,
        skipped: true,
        phase: 'completed',
        jobId: null,
        jobCode: null,
        jobStatus: 'SLOT ALREADY EXECUTED',
        slotKey,
        nextScheduledSyncAt: resolveEffectiveNextSyncIso(
          globalZohoStore.__zlsScheduler?.nextScheduledSyncAt ?? null,
        ),
        message: `Skipped duplicate scheduled sync because daily slot ${slotKey} has already executed.`,
      };
    }
    return {
      ok: true,
      skipped: true,
      phase: 'polling',
      jobId: lock.activeLock?.jobId ?? lock.pendingJobId ?? resumeJobId ?? null,
      jobCode: null,
      jobStatus: 'SYNC ALREADY IN PROGRESS',
      slotKey,
      reusedExistingJob: true,
      nextScheduledSyncAt: resolveEffectiveNextSyncIso(
        globalZohoStore.__zlsScheduler?.nextScheduledSyncAt ?? null,
      ),
      message: 'Another invocation is currently checking this Zoho export job; retry shortly to resume.',
    };
  }
  if (slotKey) {
    globalZohoStore.__zlsScheduler!.lastScheduledSlotKey = slotKey;
  }

  const job = globalZohoStore.__zlsActiveJob!;
  const startedAtMs = Date.now();
  let activeJobId = resumeJobId;
  let lastCode: string | null = null;
  let lastStatus: string | null = null;
  let rateLimitNote: string | null = null;
  let definitiveFailure = false;

  try {
    const cfg = cfgForKey;

    if (!activeJobId) {
      const created = await createExportJob(cfg);
      lastCode = created.jobCode;
      lastStatus = created.jobStatus;
      rateLimitNote = created.rateLimitNote;

      if (created.inlinePayload) {
        const payload = await finalizeSheetPayload({
          headers: created.inlinePayload.headers,
          rows: created.inlinePayload.rows,
          syncMethod: created.inlinePayload.syncMethod,
          cfg,
          jobId: null,
          jobCode: '1004',
          jobStatus: 'JOB COMPLETED',
          startedAtMs,
          rateLimitNote,
        });
        job.running = false;
        job.phase = 'completed';
        job.completedSyncedAt = payload.syncedAt;
        job.error = null;
        job.updatedAt = new Date().toISOString();
        await releaseDistributedSyncLock(workspaceKey, lockOwner, {
          lastCompletedSyncedAt: payload.syncedAt,
          lastSyncError: null,
          lastSyncFailedAt: null,
        });
        return {
          ok: true,
          phase: 'completed',
          jobId: null,
          jobCode: '1004',
          jobStatus: 'JOB COMPLETED',
          slotKey,
          reusedExistingJob: false,
          rowCount: payload.rowCount,
          columnCount: payload.columnCount,
          syncedAt: payload.syncedAt,
          nextScheduledSyncAt: globalZohoStore.__zlsScheduler?.nextScheduledSyncAt ?? null,
        };
      }

      activeJobId = created.jobId;
      await updateDistributedSyncState(workspaceKey, {
        activeJobId,
        activeJobCode: lastCode,
        activeJobStatus: lastStatus,
        activeJobUpdatedAt: new Date().toISOString(),
      });
    }

    if (!activeJobId) {
      throw new ZohoApiError('Zoho Bulk Export did not return a job ID.', { status: 500 });
    }

    job.running = true;
    job.trigger = 'external-cron';
    job.jobId = activeJobId;
    job.phase = 'polling';
    job.updatedAt = new Date().toISOString();

    let firstCheck = true;
    do {
      if (!firstCheck) {
        const remaining = deadlineMs - Date.now();
        if (remaining < 1500) break;
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      } else {
        firstCheck = false;
        // Wait briefly only right after creating a brand-new job; check resumed jobs immediately
        if (!reusedExistingJob) {
          const initialDelay = Math.min(2000, Math.max(0, deadlineMs - Date.now()));
          if (initialDelay > 0) await sleep(initialDelay);
        }
      }

      const status = await checkExportJobStatus(cfg, activeJobId);
      lastCode = status.jobCode;
      lastStatus = status.jobStatus;
      if (status.rateLimitNote) rateLimitNote = status.rateLimitNote;
      job.jobCode = lastCode;
      job.jobStatus = lastStatus;
      job.updatedAt = new Date().toISOString();

      if (status.jobCode === '1004') {
        job.phase = 'downloading';
        const downloaded = await downloadExportJobData(cfg, activeJobId);
        const payload = await finalizeSheetPayload({
          headers: downloaded.headers,
          rows: downloaded.rows,
          syncMethod: downloaded.syncMethod,
          cfg,
          jobId: activeJobId,
          jobCode: '1004',
          jobStatus: status.jobStatus,
          startedAtMs,
          rateLimitNote: downloaded.rateLimitNote || rateLimitNote,
        });
        job.running = false;
        job.phase = 'completed';
        job.completedSyncedAt = payload.syncedAt;
        job.error = null;
        job.updatedAt = new Date().toISOString();
        await releaseDistributedSyncLock(workspaceKey, lockOwner, {
          lastCompletedJobId: activeJobId,
          lastCompletedSyncedAt: payload.syncedAt,
          lastSyncError: null,
          lastSyncFailedAt: null,
        });
        return {
          ok: true,
          phase: 'completed',
          jobId: activeJobId,
          jobCode: '1004',
          jobStatus: status.jobStatus,
          slotKey,
          reusedExistingJob,
          rowCount: payload.rowCount,
          columnCount: payload.columnCount,
          syncedAt: payload.syncedAt,
          nextScheduledSyncAt: globalZohoStore.__zlsScheduler?.nextScheduledSyncAt ?? null,
        };
      }

      if (status.jobCode === '1003') {
        definitiveFailure = true;
        const errMsg = `Zoho Analytics export job ${activeJobId} failed (jobCode 1003: ${status.jobStatus}).`;
        failJob(job, errMsg, '1003', status.jobStatus);
        await releaseDistributedSyncLock(workspaceKey, lockOwner, {
          activeJobId: null,
          activeJobCode: '1003',
          activeJobStatus: status.jobStatus,
          lastSyncError: errMsg,
          lastSyncFailedAt: new Date().toISOString(),
        });
        throw new ZohoApiError(errMsg, { status: 500, zohoCode: '1003' });
      }
    } while (Date.now() < deadlineMs);

    // Execution deadline approached while Zoho is still exporting; release lock but preserve activeJobId for resume
    const updatedIso = new Date().toISOString();
    await releaseDistributedSyncLock(workspaceKey, lockOwner, {
      activeJobId,
      activeJobCode: lastCode,
      activeJobStatus: lastStatus,
      activeJobUpdatedAt: updatedIso,
    });
    return {
      ok: true,
      phase: 'polling',
      jobId: activeJobId,
      jobCode: lastCode,
      jobStatus: lastStatus,
      slotKey,
      reusedExistingJob,
      nextScheduledSyncAt: globalZohoStore.__zlsScheduler?.nextScheduledSyncAt ?? null,
      message: `Bulk export job ${activeJobId} is still processing on Zoho. Resume polling with ?mode=resume&jobId=${activeJobId}.`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Scheduled sync failed.';
    // On transient errors (network/timeout/5xx) preserve activeJobId so the next retry resumes the exact same job.
    // Only definitive failures (e.g. jobCode 1003) clear activeJobId.
    if (!definitiveFailure) {
      await releaseDistributedSyncLock(
        workspaceKey,
        lockOwner,
        activeJobId
          ? {
              activeJobId,
              activeJobCode: lastCode,
              activeJobStatus: lastStatus,
              activeJobUpdatedAt: new Date().toISOString(),
              lastSyncError: message,
              lastSyncFailedAt: new Date().toISOString(),
            }
          : {
              lastSyncError: message,
              lastSyncFailedAt: new Date().toISOString(),
            },
      );
    }
    throw err;
  }
}

export async function testBulkExportConnection(
  overrideConfig?: Partial<ZohoRuntimeConfig>,
): Promise<SheetDataPayload> {
  const startedAtMs = Date.now();
  const cfg = assertCompleteConfig(overrideConfig);

  const created = await createExportJob(cfg);
  if (created.inlinePayload) {
    return finalizeSheetPayload({
      headers: created.inlinePayload.headers,
      rows: created.inlinePayload.rows,
      syncMethod: created.inlinePayload.syncMethod,
      cfg,
      jobId: null,
      jobCode: '1004',
      jobStatus: 'JOB COMPLETED',
      startedAtMs,
      rateLimitNote: created.rateLimitNote,
      isConnectionTest: true,
    });
  }

  const jobId = created.jobId!;
  let lastCode = created.jobCode;
  let lastStatus = created.jobStatus;
  let rateLimitNote = created.rateLimitNote;

  for (let i = 0; i < 12; i++) {
    await sleep(i === 0 ? 2000 : POLL_INTERVAL_MS);
    const status = await checkExportJobStatus(cfg, jobId);
    lastCode = status.jobCode;
    lastStatus = status.jobStatus;
    if (status.rateLimitNote) rateLimitNote = status.rateLimitNote;

    if (status.jobCode === '1004') {
      const downloaded = await downloadExportJobData(cfg, jobId);
      return finalizeSheetPayload({
        headers: downloaded.headers,
        rows: downloaded.rows,
        syncMethod: downloaded.syncMethod,
        cfg,
        jobId,
        jobCode: '1004',
        jobStatus: status.jobStatus,
        startedAtMs,
        rateLimitNote: downloaded.rateLimitNote || rateLimitNote,
        isConnectionTest: true,
      });
    }

    if (status.jobCode === '1003') {
      throw new ZohoApiError(
        `Bulk export job ${jobId} failed (jobCode 1003: ${status.jobStatus}).`,
        { status: 400, zohoCode: '1003' },
      );
    }
  }

  throw new ZohoApiError(
    `Export job ${jobId} was created and is still processing (${lastCode ?? 'pending'} — ${lastStatus}). Try "Save & Fetch Live Data" to track it to completion.`,
    { status: 408, zohoCode: lastCode ?? undefined },
  );
}

export async function diagnoseZohoOAuth(pendingCookie?: {
  refreshToken: string;
  clientId?: string;
  dataCenter?: ZohoDataCenterCode;
} | null): Promise<ZohoOAuthDiagnostic> {
  const checkedAt = new Date().toISOString();
  const clientIdInfo = getEnvOrRuntime('ZOHO_CLIENT_ID', 'clientId', false, true);
  const clientSecretInfo = getEnvOrRuntime('ZOHO_CLIENT_SECRET', 'clientSecret', false, true);
  const resolved = resolveZohoConfig();

  const usePending = Boolean(pendingCookie?.refreshToken);
  const activeRefreshToken = usePending
    ? sanitizeCredentialInput(pendingCookie!.refreshToken)
    : sanitizeCredentialInput(resolved.config.refreshToken || '');
  const activeClientId = usePending && pendingCookie?.clientId
    ? sanitizeCredentialInput(pendingCookie.clientId)
    : clientIdInfo.value;
  const activeClientSecret = clientSecretInfo.value;
  const dataCenter: ZohoDataCenterCode =
    usePending && pendingCookie?.dataCenter && isValidDataCenter(pendingCookie.dataCenter)
      ? pendingCookie.dataCenter
      : resolved.config.dataCenter;

  const dc = ZOHO_DATA_CENTERS[dataCenter];
  const oauthTokenUrl = `${dc.accountsUrl}/oauth/v2/token`;
  const envRefresh = sanitizeCredentialInput(process.env['ZOHO_REFRESH_TOKEN']);
  const cachedAccess = globalZohoStore.__zlsCachedToken?.token ?? null;
  const segments = activeRefreshToken ? activeRefreshToken.split('.').length : 0;
  const lastOAuth = globalZohoStore.__zlsLastOAuthCallback ?? null;

  const base: ZohoOAuthDiagnostic = {
    checkedAt,
    configured: Boolean(activeClientId && activeClientSecret && activeRefreshToken),
    dataCenter,
    accountsUrl: dc.accountsUrl,
    oauthTokenUrl,
    clientIdHint: activeClientId ? maskHint(activeClientId) : '',
    clientIdSource: clientIdInfo.source,
    clientSecretConfigured: Boolean(activeClientSecret),
    clientSecretSource: clientSecretInfo.source,
    refreshTokenSource: usePending ? 'oauth-callback' : resolved.refreshTokenSource,
    refreshTokenHint: activeRefreshToken ? maskHint(activeRefreshToken) : '',
    refreshTokenLength: activeRefreshToken.length,
    refreshTokenDotSegments: segments,
    looksLikeTokenFormat: activeRefreshToken.startsWith('1000.') && segments === 3,
    matchesEnvSecret: Boolean(envRefresh && activeRefreshToken && envRefresh === activeRefreshToken),
    differsFromCachedAccessToken:
      cachedAccess && activeRefreshToken ? activeRefreshToken !== cachedAccess : null,
    tokenExchangeOk: false,
    httpStatus: null,
    zohoError: null,
    expiresInSec: null,
    errorMessage: null,
    lastOAuthCallback: lastOAuth
      ? {
          receivedRefreshToken: lastOAuth.receivedRefreshToken,
          validated: Boolean(lastOAuth.validated),
          at: lastOAuth.at,
          dataCenter: lastOAuth.dataCenter,
        }
      : null,
  };

  if (!activeClientId || !activeClientSecret || !activeRefreshToken) {
    base.errorMessage = 'Missing Zoho Client ID, Client Secret, or Refresh Token.';
    return base;
  }

  try {
    const resp = await fetch(oauthTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: activeClientId,
        client_secret: activeClientSecret,
        refresh_token: activeRefreshToken,
      }),
    });
    base.httpStatus = resp.status;
    const rawText = await resp.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      base.errorMessage = `Unexpected non-JSON response (HTTP ${resp.status}) from ${dc.accountsUrl}.`;
      return base;
    }
    const accessToken = typeof json['access_token'] === 'string' ? json['access_token'] : '';
    const errCode = typeof json['error'] === 'string' ? json['error'] : '';
    if (!resp.ok || errCode || !accessToken) {
      base.zohoError = errCode || null;
      base.errorMessage =
        errCode === 'invalid_client'
          ? `Zoho rejected the Client ID / Client Secret for data center .${dataCenter}.`
          : errCode === 'invalid_code' || errCode === 'invalid_grant'
            ? `Zoho rejected this refresh token (${errCode}) on ${dc.accountsUrl}. Common causes: wrong data center, token generated by a different Client ID/Secret, token is an access token or grant code, or token was revoked/evicted (Zoho max 20 active refresh tokens per client).`
            : errCode
              ? `Zoho OAuth returned error: ${errCode}.`
              : `Refresh token validation failed (HTTP ${resp.status}).`;
      return base;
    }

    base.tokenExchangeOk = true;
    base.expiresInSec = typeof json['expires_in'] === 'number' ? json['expires_in'] : 3600;
    if (base.matchesEnvSecret) {
      globalZohoStore.__zlsEnvRefreshTokenInvalid = false;
      globalZohoStore.__zlsEnvRefreshTokenError = null;
    }
    return base;
  } catch {
    base.errorMessage = `Network error while contacting ${oauthTokenUrl}.`;
    return base;
  }
}

export async function exchangeOAuthCodeForRefreshToken(params: {
  code: string;
  redirectUri: string;
  accountsServer?: string;
}): Promise<{
  refreshToken: string;
  dataCenter: ZohoDataCenterCode;
  clientId: string;
  validatedAt: string;
  tokenLength: number;
  segmentCount: number;
}> {
  const { config } = resolveZohoConfig();
  const clientId = (config.clientId || '').trim();
  const clientSecret = (config.clientSecret || '').trim();

  if (!clientId || !clientSecret) {
    throw new ZohoApiError(
      'Zoho Client ID and Client Secret must be configured before authorizing.',
      { status: 400 },
    );
  }

  let dataCenter: ZohoDataCenterCode = config.dataCenter;
  if (params.accountsServer) {
    try {
      const parsedHost = new URL(params.accountsServer).origin;
      const matched = Object.values(ZOHO_DATA_CENTERS).find(
        (dc) => dc.accountsUrl === parsedHost,
      );
      if (matched) {
        dataCenter = matched.code;
      }
    } catch {
      // Keep configured data center
    }
  }

  const dc = ZOHO_DATA_CENTERS[dataCenter];
  const tokenUrl = `${dc.accountsUrl}/oauth/v2/token`;

  const resp = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: params.redirectUri,
      code: params.code,
    }),
  });

  const data = (await resp.json()) as Record<string, unknown>;
  if (!resp.ok || data['error']) {
    throw new ZohoApiError(
      typeof data['error'] === 'string'
        ? `Zoho OAuth token exchange failed: ${data['error']}`
        : 'Zoho OAuth token exchange failed.',
      { status: 400 },
    );
  }

  const refreshToken =
    typeof data['refresh_token'] === 'string' ? data['refresh_token'].trim() : '';
  const accessToken = typeof data['access_token'] === 'string' ? data['access_token'].trim() : '';
  const expiresIn = typeof data['expires_in'] === 'number' ? data['expires_in'] : 3600;

  if (!refreshToken) {
    // Record that Zoho did not return a refresh_token without overwriting any existing valid token
    globalZohoStore.__zlsLastOAuthCallback = {
      receivedRefreshToken: false,
      validated: false,
      at: new Date().toISOString(),
      dataCenter,
    };
    addApiLog({
      level: 'warn',
      step: 'oauth',
      method: 'POST',
      endpoint: tokenUrl,
      httpStatus: resp.status,
      message:
        'Zoho OAuth callback succeeded without returning a new refresh_token. Existing valid token preserved; use Re-authorize Zoho with prompt=consent.',
    });

    // Still cache access token if Zoho returned one so the current session continues working
    if (accessToken) {
      const resolved = resolveZohoConfig();
      if (resolved.config.clientId && resolved.config.orgId && resolved.config.refreshToken) {
        globalZohoStore.__zlsCachedToken = {
          token: accessToken,
          expiresAt: Date.now() + expiresIn * 1000,
          configFingerprint: buildConfigFingerprint({
            clientId: resolved.config.clientId,
            clientSecret: resolved.config.clientSecret || '',
            refreshToken: resolved.config.refreshToken,
            orgId: resolved.config.orgId,
            workspaceId: resolved.config.workspaceId,
            viewId: resolved.config.viewId,
            dataCenter,
          }),
        };
      }
    }

    throw new ZohoApiError(
      'Zoho did not return a refresh_token. Click "Re-authorize Zoho" (uses access_type=offline and prompt=consent) to issue a new refresh token.',
      { status: 400 },
    );
  }

  if (accessToken && refreshToken === accessToken) {
    throw new ZohoApiError(
      'Zoho returned identical access_token and refresh_token values; refusing to store an access token as a refresh token.',
      { status: 500 },
    );
  }

  // Immediately validate the newly issued refresh_token by exchanging it for an access token
  // using the exact same client_id, client_secret, and Zoho accounts endpoint.
  const verifyResp = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }),
  });
  const verifyRaw = await verifyResp.text();
  let verifyJson: Record<string, unknown> = {};
  try {
    verifyJson = JSON.parse(verifyRaw) as Record<string, unknown>;
  } catch {
    throw new ZohoApiError(
      `Newly issued refresh_token could not be validated (non-JSON HTTP ${verifyResp.status} from ${dc.accountsUrl}).`,
      { status: 500 },
    );
  }
  const verifiedAccessToken =
    typeof verifyJson['access_token'] === 'string' ? verifyJson['access_token'].trim() : '';
  const verifyError = typeof verifyJson['error'] === 'string' ? verifyJson['error'] : '';
  const verifiedExpiresIn =
    typeof verifyJson['expires_in'] === 'number' ? verifyJson['expires_in'] : expiresIn;

  if (!verifyResp.ok || verifyError || !verifiedAccessToken) {
    globalZohoStore.__zlsLastOAuthCallback = {
      receivedRefreshToken: true,
      validated: false,
      at: new Date().toISOString(),
      dataCenter,
    };
    addApiLog({
      level: 'error',
      step: 'oauth',
      method: 'POST',
      endpoint: tokenUrl,
      httpStatus: verifyResp.status,
      message: `Newly issued refresh_token failed immediate validation on ${dc.accountsUrl} (error: ${verifyError || 'missing_access_token'}, segments: ${refreshToken.split('.').length}, len: ${refreshToken.length}).`,
    });
    throw new ZohoApiError(
      `Zoho issued a refresh_token, but immediate validation against ${dc.accountsUrl}/oauth/v2/token failed (${verifyError || `HTTP ${verifyResp.status}`}). Verify Client ID, Client Secret, and Data Center (.${dataCenter}).`,
      { status: 400, zohoCode: verifyError || undefined },
    );
  }

  const validatedAt = new Date().toISOString();
  const segmentCount = refreshToken.split('.').length;

  // Never overwrite a valid refresh token with an empty value.
  // Activate the freshly issued & validated refresh token immediately.
  globalZohoStore.__zlsLastOAuthCallback = {
    receivedRefreshToken: true,
    validated: true,
    at: validatedAt,
    dataCenter,
  };
  globalZohoStore.__zlsRuntimeConfig = {
    ...(globalZohoStore.__zlsRuntimeConfig ?? {}),
    refreshToken,
    dataCenter,
  };
  globalZohoStore.__zlsPreferRuntimeRefreshToken = true;
  globalZohoStore.__zlsEnvRefreshTokenInvalid = false;
  globalZohoStore.__zlsEnvRefreshTokenError = null;
  globalZohoStore.__zlsRefreshPromise = null;
  globalZohoStore.__zlsRefreshPromiseFingerprint = null;

  const resolved = resolveZohoConfig();
  if (resolved.config.clientId && resolved.config.orgId) {
    globalZohoStore.__zlsCachedToken = {
      token: verifiedAccessToken,
      expiresAt: Date.now() + verifiedExpiresIn * 1000,
      configFingerprint: buildConfigFingerprint({
        clientId: resolved.config.clientId,
        clientSecret: resolved.config.clientSecret || '',
        refreshToken,
        orgId: resolved.config.orgId,
        workspaceId: resolved.config.workspaceId,
        viewId: resolved.config.viewId,
        dataCenter,
      }),
    };
  }

  addApiLog({
    level: 'info',
    step: 'oauth',
    method: 'POST',
    endpoint: tokenUrl,
    httpStatus: verifyResp.status,
    message: `Fresh refresh_token extracted (distinct from access_token, segments: ${segmentCount}, len: ${refreshToken.length}) and validated against ${dc.accountsUrl}/oauth/v2/token. Copy it from Connection Settings into ZOHO_REFRESH_TOKEN in both AI Studio Secrets and Vercel Environment Variables.`,
  });

  return {
    refreshToken,
    dataCenter,
    clientId,
    validatedAt,
    tokenLength: refreshToken.length,
    segmentCount,
  };
}
