export type ZohoDataCenterCode =
  | 'com'
  | 'eu'
  | 'in'
  | 'com.au'
  | 'jp'
  | 'ca'
  | 'sa'
  | 'uk'
  | 'com.cn';

export interface ZohoDataCenterConfig {
  code: ZohoDataCenterCode;
  label: string;
  accountsUrl: string;
  analyticsApiUrl: string;
  webUrl: string;
}

export const ZOHO_DATA_CENTERS: Record<ZohoDataCenterCode, ZohoDataCenterConfig> = {
  com: {
    code: 'com',
    label: 'United States (.com)',
    accountsUrl: 'https://accounts.zoho.com',
    analyticsApiUrl: 'https://analyticsapi.zoho.com',
    webUrl: 'https://analytics.zoho.com',
  },
  eu: {
    code: 'eu',
    label: 'Europe (.eu)',
    accountsUrl: 'https://accounts.zoho.eu',
    analyticsApiUrl: 'https://analyticsapi.zoho.eu',
    webUrl: 'https://analytics.zoho.eu',
  },
  in: {
    code: 'in',
    label: 'India (.in)',
    accountsUrl: 'https://accounts.zoho.in',
    analyticsApiUrl: 'https://analyticsapi.zoho.in',
    webUrl: 'https://analytics.zoho.in',
  },
  'com.au': {
    code: 'com.au',
    label: 'Australia (.com.au)',
    accountsUrl: 'https://accounts.zoho.com.au',
    analyticsApiUrl: 'https://analyticsapi.zoho.com.au',
    webUrl: 'https://analytics.zoho.com.au',
  },
  jp: {
    code: 'jp',
    label: 'Japan (.jp)',
    accountsUrl: 'https://accounts.zoho.jp',
    analyticsApiUrl: 'https://analyticsapi.zoho.jp',
    webUrl: 'https://analytics.zoho.jp',
  },
  ca: {
    code: 'ca',
    label: 'Canada (.ca)',
    accountsUrl: 'https://accounts.zohocloud.ca',
    analyticsApiUrl: 'https://analyticsapi.zohocloud.ca',
    webUrl: 'https://analytics.zohocloud.ca',
  },
  sa: {
    code: 'sa',
    label: 'Saudi Arabia (.sa)',
    accountsUrl: 'https://accounts.zoho.sa',
    analyticsApiUrl: 'https://analyticsapi.zoho.sa',
    webUrl: 'https://analytics.zoho.sa',
  },
  uk: {
    code: 'uk',
    label: 'United Kingdom (.uk)',
    accountsUrl: 'https://accounts.zoho.uk',
    analyticsApiUrl: 'https://analyticsapi.zoho.uk',
    webUrl: 'https://analytics.zoho.uk',
  },
  'com.cn': {
    code: 'com.cn',
    label: 'China (.com.cn)',
    accountsUrl: 'https://accounts.zoho.com.cn',
    analyticsApiUrl: 'https://analyticsapi.zoho.com.cn',
    webUrl: 'https://analytics.zoho.com.cn',
  },
};

export const DEFAULT_ORG_ID = '666337204';
export const DEFAULT_WORKSPACE_ID = '1700113000001852001';
export const DEFAULT_VIEW_ID = '1700113000088101002';
export const DEFAULT_DATA_CENTER: ZohoDataCenterCode = 'com';
export const AUTO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // Legacy fallback interval (primary schedule is fixed 09:00 AM & 03:00 PM)
export const RETRY_SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes minimum delay guard

export type CellValue = string | number | boolean | null;
export type ColumnDataType = 'text' | 'number' | 'date' | 'boolean';

export interface SheetColumn {
  key: string;
  name: string;
  index: number;
  dataType: ColumnDataType;
}

export interface SchemaChanges {
  added: string[];
  removed: string[];
  detectedAt: string;
}

export type SyncMethod =
  | 'async-bulk-json'
  | 'async-bulk-matrix'
  | 'async-bulk-csv'
  | 'sync-json'
  | 'sync-matrix'
  | 'sync-csv';

export interface SheetDataPayload {
  columns: SheetColumn[];
  rows: CellValue[][];
  rowCount: number;
  columnCount: number;
  syncedAt: string;
  syncMethod: SyncMethod;
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  schemaChanges: SchemaChanges | null;
  workspaceId: string;
  viewId: string;
  orgId: string;
  dataCenter: ZohoDataCenterCode;
  durationMs: number;
  rateLimitNote: string | null;
}

export type BulkJobPhase =
  | 'idle'
  | 'creating'
  | 'polling'
  | 'downloading'
  | 'completed'
  | 'failed';

export interface SanitizedApiLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  step: 'oauth' | 'create-job' | 'poll-status' | 'download-data' | 'scheduler' | 'system';
  method?: 'GET' | 'POST';
  endpoint?: string;
  httpStatus?: number;
  durationMs?: number;
  jobId?: string;
  jobCode?: string;
  jobStatus?: string;
  message: string;
}

export interface SchedulerStatus {
  autoRefreshEnabled: boolean;
  scheduleMode: 'twice-daily';
  scheduleLabel: string;
  scheduleTimesLabel: string;
  timeZone: string;
  dailySlots: string[];
  refreshIntervalMs: number;
  retryIntervalMs: number;
  lastSuccessfulSyncAt: string | null;
  nextScheduledSyncAt: string | null;
  lastScheduledSlotKey: string | null;
  retryScheduled: boolean;
  consecutiveFailures: number;
  externalSchedulerConfigured: boolean;
}

export interface BulkJobSnapshot {
  running: boolean;
  phase: BulkJobPhase;
  trigger: 'manual' | 'login' | 'scheduled' | 'retry' | 'external-cron' | null;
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
  reusedExistingJob?: boolean;
  completedSyncedAt: string | null;
  hasCachedData: boolean;
  serverlessMode?: boolean;
  payload?: SheetDataPayload;
  scheduler: SchedulerStatus;
  logs: SanitizedApiLogEntry[];
}

export interface ZohoRuntimeConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  orgId: string;
  workspaceId: string;
  viewId: string;
  dataCenter: ZohoDataCenterCode;
}

export interface ZohoPublicConfigStatus {
  configured: boolean;
  source: 'env' | 'runtime' | 'mixed' | 'none';
  hasClientId: boolean;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
  hasOrgId: boolean;
  refreshTokenSource: 'env' | 'runtime' | 'none';
  refreshTokenHint: string;
  refreshTokenEnvInvalid?: boolean;
  refreshTokenEnvError?: string | null;
  refreshTokenOverrideActive?: boolean;
  oauthTokenUrl?: string;
  redirectUri?: string;
  oauthCallbackReceivedRefreshToken: boolean | null;
  oauthCallbackAt: string | null;
  refreshTokenValidated?: boolean | null;
  clientIdHint: string;
  orgId: string;
  workspaceId: string;
  viewId: string;
  dataCenter: ZohoDataCenterCode;
  apiBaseUrl: string;
  viewUrl: string;
  missingFields: string[];
  envBackedFields: string[];
}

export interface ZohoOAuthDiagnostic {
  checkedAt: string;
  configured: boolean;
  dataCenter: ZohoDataCenterCode;
  accountsUrl: string;
  oauthTokenUrl: string;
  clientIdHint: string;
  clientIdSource: 'env' | 'runtime' | 'none';
  clientSecretConfigured: boolean;
  clientSecretSource: 'env' | 'runtime' | 'none';
  refreshTokenSource: 'oauth-callback' | 'env' | 'runtime' | 'none';
  refreshTokenHint: string;
  refreshTokenLength: number;
  refreshTokenDotSegments: number;
  looksLikeTokenFormat: boolean;
  matchesEnvSecret: boolean;
  differsFromCachedAccessToken: boolean | null;
  tokenExchangeOk: boolean;
  httpStatus: number | null;
  zohoError: string | null;
  expiresInSec: number | null;
  errorMessage: string | null;
  lastOAuthCallback: {
    receivedRefreshToken: boolean;
    validated: boolean;
    at: string;
    dataCenter: ZohoDataCenterCode;
  } | null;
}
