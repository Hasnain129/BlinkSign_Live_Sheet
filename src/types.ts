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

export interface DataCenterOption {
  code: ZohoDataCenterCode;
  label: string;
  analyticsApiUrl: string;
  accountsUrl: string;
}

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
  scheduleMode?: 'twice-daily';
  scheduleLabel?: string;
  scheduleTimesLabel?: string;
  timeZone?: string;
  dailySlots?: string[];
  refreshIntervalMs: number;
  retryIntervalMs: number;
  lastSuccessfulSyncAt: string | null;
  nextScheduledSyncAt: string | null;
  lastScheduledSlotKey?: string | null;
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
  callbackPath?: string;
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

export type ConnectionStatus = 'connected' | 'syncing' | 'disconnected' | 'error';

export type SortDirection = 'asc' | 'desc' | null;

export interface SortState {
  columnIndex: number | null;
  direction: SortDirection;
}

export interface CellCoord {
  row: number;
  col: number;
}

export interface CellRange {
  start: CellCoord;
  end: CellCoord;
}

export interface ConnectionTestResult {
  ok: boolean;
  rowCount?: number;
  columnCount?: number;
  sampleColumns?: string[];
  syncMethod?: string;
  jobId?: string | null;
  jobCode?: string | null;
  jobStatus?: string | null;
  durationMs?: number;
  testedAt?: string;
  error?: string;
  zohoCode?: string;
  needsCredentials?: boolean;
}

export type AppView = 'sheet';
export type BootstrapMode = 'env-configured' | 'claimed' | 'needs-setup';

export type CellSaveState = 'idle' | 'saving' | 'saved' | 'error';

export interface CustomColumnDef {
  id: string;
  workspaceId: string;
  name: string;
  order: number;
  isDefault: boolean;
  createdByUid: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CustomCellDoc {
  cellId: string;
  workspaceId: string;
  columnId: string;
  recordKey: string;
  recordIdLabel: string;
  value: string;
  updatedByUid: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UnifiedColumn extends SheetColumn {
  source: 'zoho' | 'custom';
  customColumnId?: string;
  isDefault?: boolean;
}

export interface IndexedDisplayRow {
  recordKey: string;
  recordIdLabel: string;
  values: CellValue[];
}

export interface WorkspaceMemberDoc {
  uid: string;
  workspaceId: string;
  email: string;
  role: 'admin' | 'editor';
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WorkspaceInviteDoc {
  inviteId: string;
  workspaceId: string;
  email: string;
  role: 'admin' | 'editor';
  createdByUid: string;
  createdAtMs: number;
  updatedAtMs: number;
}

