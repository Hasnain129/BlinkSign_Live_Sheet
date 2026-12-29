import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { getAdminFirestore } from './commentsStore.ts';
import type { PersistedSnapshotRecord } from './snapshotStore.ts';
import { loadPersistedSnapshot, savePersistedSnapshot } from './snapshotStore.ts';
import type { SheetColumn, SheetDataPayload } from './types.ts';

export interface SyncLockRecord {
  owner: string;
  trigger: string;
  jobId: string | null;
  acquiredAt: string;
  expiresAtMs: number;
}

export interface DistributedSyncState {
  lockOwner: string | null;
  lockTrigger: string | null;
  lockExpiresAtMs: number;
  activeJobId: string | null;
  activeJobCode: string | null;
  activeJobStatus: string | null;
  activeJobStartedAt: string | null;
  activeJobUpdatedAt: string | null;
  lastCompletedJobId: string | null;
  lastCompletedSyncedAt: string | null;
  nextScheduledSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncFailedAt: string | null;
  consecutiveFailures: number;
  retryScheduled: boolean;
  lastScheduledSlotKey: string | null;
  lastScheduledSlotAt: string | null;
}

interface FirestoreSnapshotMeta {
  version: 2;
  workspaceKey: string;
  workspaceId: string;
  viewId: string;
  orgId: string;
  dataCenter: SheetDataPayload['dataCenter'];
  syncedAt: string;
  savedAt: string;
  syncMethod: SheetDataPayload['syncMethod'];
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  durationMs: number;
  rateLimitNote: string | null;
  rowCount: number;
  columnCount: number;
  columns: SheetColumn[];
  lastSchema: string[];
  schemaChanges: SheetDataPayload['schemaChanges'];
  compression: 'gzip-base64';
  chunkCount: number;
  snapshotId: string;
  compressedBytes: number;
  rawBytes: number;
  sha256: string;
  nextScheduledSyncAt: string | null;
  lastSyncError?: string | null;
  lastSyncFailedAt?: string | null;
  consecutiveFailures?: number;
  retryScheduled?: boolean;
}

export interface SaveDurableSnapshotResult {
  persistedToFirestore: boolean;
  deduped: boolean;
  snapshotId: string | null;
  chunkCount: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
  error?: string;
}

export interface HydratedSnapshotResult {
  record: PersistedSnapshotRecord | null;
  source: 'memory' | 'firestore' | 'local' | 'none';
  snapshotId: string | null;
  lastSyncError?: string | null;
  lastSyncFailedAt?: string | null;
  consecutiveFailures?: number;
  retryScheduled?: boolean;
}

const SNAPSHOTS_COLLECTION = 'zoho_snapshots';
const SYNC_STATE_COLLECTION = 'zoho_sync_state';
const CHUNKS_SUBCOLLECTION = 'chunks';

// Safely below Firestore's 1,048,576-byte document limit (with room for fields/metadata)
const CHUNK_CHAR_LIMIT = 700_000;
const WRITE_BATCH_LIMIT = 20;
const DELETE_BATCH_LIMIT = 200;
const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;
const META_RECHECK_INTERVAL_MS = 60_000; // Check tiny 1 KB meta doc at most once per minute when warm
const SYNC_STATE_RECHECK_MS = 15_000; // Throttle warm status doc reads to protect Spark free quotas

const TMP_BASE_DIR = path.resolve(os.tmpdir(), 'zoho-live-sheet');
const LOCK_FILE = path.resolve(TMP_BASE_DIR, 'sync-lock.json');

interface CachedSnapshotEntry {
  record: PersistedSnapshotRecord;
  snapshotId: string | null;
  sha256: string | null;
  lastMetaCheckedAtMs: number;
  meta: Partial<FirestoreSnapshotMeta> | null;
}

const globalDurableStore = globalThis as typeof globalThis & {
  __zlsSyncLock?: SyncLockRecord | null;
  __zlsSnapshotCache?: Map<string, CachedSnapshotEntry>;
  __zlsSyncStateCache?: Map<string, { state: DistributedSyncState; checkedAtMs: number }>;
};

const snapshotCache = (globalDurableStore.__zlsSnapshotCache ??= new Map());
const syncStateCache = (globalDurableStore.__zlsSyncStateCache ??= new Map());

function isServerless(): boolean {
  return Boolean(process.env['VERCEL']);
}

export function getZohoSnapshotKey(workspaceId: string, viewId: string): string {
  const safeWs = (workspaceId || '1700113000001852001').replace(/[^0-9]/g, '');
  const safeView = (viewId || '1700113000088101002').replace(/[^0-9]/g, '');
  return `zoho_${safeWs}_${safeView}`.slice(0, 128);
}

function sanitizeWorkspaceKey(rawKey?: string): string {
  return (rawKey ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
}

function parseScopeFromWorkspaceKey(workspaceKey?: string): {
  workspaceId?: string;
  viewId?: string;
} {
  const match = /^zoho_(\d+)_(\d+)$/.exec((workspaceKey ?? '').trim());
  if (!match) return {};
  return { workspaceId: match[1], viewId: match[2] };
}

function matchesWorkspaceKey(payload: SheetDataPayload, workspaceKey?: string): boolean {
  const scope = parseScopeFromWorkspaceKey(workspaceKey);
  if (scope.workspaceId && payload.workspaceId !== scope.workspaceId) return false;
  if (scope.viewId && payload.viewId !== scope.viewId) return false;
  return true;
}

function resolveTmpSnapshotPaths(workspaceKey?: string): { filePath: string; tempPath: string } {
  const safeKey = sanitizeWorkspaceKey(workspaceKey);
  const fileName = safeKey ? `latest-snapshot-${safeKey}.json` : 'latest-snapshot.json';
  const tempName = safeKey ? `latest-snapshot-${safeKey}.tmp.json` : 'latest-snapshot.tmp.json';
  return {
    filePath: path.resolve(TMP_BASE_DIR, fileName),
    tempPath: path.resolve(TMP_BASE_DIR, tempName),
  };
}

function tryGetFirestore(): Firestore | null {
  try {
    // Strictly bound to blinksign-live-sheet (default) database; blocks legacy POS project
    return getAdminFirestore().db;
  } catch {
    return null;
  }
}

export function isValidSnapshotPayload(payload: SheetDataPayload | null | undefined): boolean {
  if (!payload) return false;
  if (!Array.isArray(payload.columns) || payload.columns.length === 0) return false;
  if (!Array.isArray(payload.rows)) return false;
  if (typeof payload.syncedAt !== 'string' || !payload.syncedAt.trim()) return false;
  if (payload.rowCount !== payload.rows.length || payload.columnCount !== payload.columns.length) {
    return false;
  }
  return true;
}

function computeContentSha256(columns: SheetColumn[], rows: SheetDataPayload['rows']): {
  sha256: string;
  rawJson: string;
} {
  const rawJson = JSON.stringify({ columns, rows });
  const sha256 = crypto.createHash('sha256').update(rawJson, 'utf8').digest('hex');
  return { sha256, rawJson };
}

function ensureTmpDir(): void {
  if (!fs.existsSync(TMP_BASE_DIR)) {
    fs.mkdirSync(TMP_BASE_DIR, { recursive: true });
  }
}

function assertInsideTmpDir(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(TMP_BASE_DIR + path.sep)) {
    throw new Error('Refusing to access durable cache path outside temp base directory.');
  }
}

function readTmpSnapshot(workspaceKey?: string): PersistedSnapshotRecord | null {
  try {
    const safeKey = sanitizeWorkspaceKey(workspaceKey);
    const { filePath } = resolveTmpSnapshotPaths(safeKey);
    assertInsideTmpDir(filePath);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedSnapshotRecord>;
    if (
      parsed.version !== 1 ||
      !parsed.payload ||
      !isValidSnapshotPayload(parsed.payload) ||
      !matchesWorkspaceKey(parsed.payload, safeKey)
    ) {
      return null;
    }
    return {
      version: 1,
      payload: parsed.payload,
      lastSchema: Array.isArray(parsed.lastSchema)
        ? parsed.lastSchema.map((c) => String(c))
        : parsed.payload.columns.map((c) => c.name),
      nextScheduledSyncAt:
        typeof parsed.nextScheduledSyncAt === 'string' ? parsed.nextScheduledSyncAt : null,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : parsed.payload.syncedAt,
    };
  } catch {
    return null;
  }
}

function writeTmpSnapshot(
  record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>,
  workspaceKey?: string,
): void {
  if (!isValidSnapshotPayload(record.payload)) return;
  try {
    const resolvedKey =
      sanitizeWorkspaceKey(workspaceKey) ||
      getZohoSnapshotKey(record.payload.workspaceId, record.payload.viewId);
    if (!matchesWorkspaceKey(record.payload, resolvedKey)) return;
    ensureTmpDir();
    const { filePath, tempPath } = resolveTmpSnapshotPaths(resolvedKey);
    assertInsideTmpDir(filePath);
    assertInsideTmpDir(tempPath);
    const serialized: PersistedSnapshotRecord = {
      version: 1,
      payload: record.payload,
      lastSchema: record.lastSchema,
      nextScheduledSyncAt: record.nextScheduledSyncAt,
      savedAt: new Date().toISOString(),
    };
    fs.writeFileSync(tempPath, JSON.stringify(serialized), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch {
    // Non-fatal secondary warm cache failure
  }
}

/**
 * Synchronous secondary cache reader used on boot and warm cache hits.
 * Primary durable source of truth across Vercel instances is Firestore (`loadDurableSnapshotAsync`).
 * Always scoped by `workspaceKey` so snapshots from different View IDs can never mix.
 */
export function loadDurableSnapshot(workspaceKey?: string): PersistedSnapshotRecord | null {
  if (isServerless()) {
    return readTmpSnapshot(workspaceKey) ?? loadPersistedSnapshot(workspaceKey);
  }
  return loadPersistedSnapshot(workspaceKey);
}

export function saveDurableSnapshot(
  record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>,
  workspaceKey?: string,
): void {
  if (!isValidSnapshotPayload(record.payload)) return;
  const resolvedKey =
    sanitizeWorkspaceKey(workspaceKey) ||
    getZohoSnapshotKey(record.payload.workspaceId, record.payload.viewId);
  if (!matchesWorkspaceKey(record.payload, resolvedKey)) return;
  if (isServerless()) {
    writeTmpSnapshot(record, resolvedKey);
    return;
  }
  savePersistedSnapshot(record, resolvedKey);
}

export function clearInMemoryDurableCaches(workspaceKey?: string): void {
  if (workspaceKey) {
    snapshotCache.delete(workspaceKey);
    syncStateCache.delete(workspaceKey);
  } else {
    snapshotCache.clear();
    syncStateCache.clear();
  }
}

function normalizeMeta(raw: Record<string, unknown>, workspaceKey: string): FirestoreSnapshotMeta | null {
  if (
    typeof raw['snapshotId'] !== 'string' ||
    typeof raw['chunkCount'] !== 'number' ||
    typeof raw['sha256'] !== 'string' ||
    typeof raw['syncedAt'] !== 'string' ||
    !Array.isArray(raw['columns']) ||
    raw['columns'].length === 0
  ) {
    return null;
  }
  return {
    version: 2,
    workspaceKey: typeof raw['workspaceKey'] === 'string' ? raw['workspaceKey'] : workspaceKey,
    workspaceId: String(raw['workspaceId'] ?? ''),
    viewId: String(raw['viewId'] ?? ''),
    orgId: String(raw['orgId'] ?? ''),
    dataCenter: (raw['dataCenter'] as SheetDataPayload['dataCenter']) || 'com',
    syncedAt: raw['syncedAt'],
    savedAt: typeof raw['savedAt'] === 'string' ? raw['savedAt'] : raw['syncedAt'],
    syncMethod: (raw['syncMethod'] as SheetDataPayload['syncMethod']) || 'async-bulk-json',
    jobId: typeof raw['jobId'] === 'string' ? raw['jobId'] : null,
    jobCode: typeof raw['jobCode'] === 'string' ? raw['jobCode'] : null,
    jobStatus: typeof raw['jobStatus'] === 'string' ? raw['jobStatus'] : null,
    durationMs: typeof raw['durationMs'] === 'number' ? raw['durationMs'] : 0,
    rateLimitNote: typeof raw['rateLimitNote'] === 'string' ? raw['rateLimitNote'] : null,
    rowCount: typeof raw['rowCount'] === 'number' ? raw['rowCount'] : 0,
    columnCount: typeof raw['columnCount'] === 'number' ? raw['columnCount'] : (raw['columns'] as unknown[]).length,
    columns: raw['columns'] as SheetColumn[],
    lastSchema: Array.isArray(raw['lastSchema'])
      ? raw['lastSchema'].map((c) => String(c))
      : (raw['columns'] as SheetColumn[]).map((c) => c.name),
    schemaChanges: (raw['schemaChanges'] as SheetDataPayload['schemaChanges']) ?? null,
    compression: 'gzip-base64',
    chunkCount: Math.max(0, Math.floor(raw['chunkCount'])),
    snapshotId: raw['snapshotId'],
    compressedBytes: typeof raw['compressedBytes'] === 'number' ? raw['compressedBytes'] : 0,
    rawBytes: typeof raw['rawBytes'] === 'number' ? raw['rawBytes'] : 0,
    sha256: raw['sha256'],
    nextScheduledSyncAt:
      typeof raw['nextScheduledSyncAt'] === 'string' ? raw['nextScheduledSyncAt'] : null,
    lastSyncError: typeof raw['lastSyncError'] === 'string' ? raw['lastSyncError'] : null,
    lastSyncFailedAt: typeof raw['lastSyncFailedAt'] === 'string' ? raw['lastSyncFailedAt'] : null,
    consecutiveFailures:
      typeof raw['consecutiveFailures'] === 'number' ? raw['consecutiveFailures'] : 0,
    retryScheduled: Boolean(raw['retryScheduled']),
  };
}

async function deleteSnapshotChunks(
  db: Firestore,
  workspaceKey: string,
  snapshotId: string,
): Promise<number> {
  if (!snapshotId) return 0;
  const colRef = db
    .collection(SNAPSHOTS_COLLECTION)
    .doc(workspaceKey)
    .collection(CHUNKS_SUBCOLLECTION);
  const oldSnap = await colRef.where('snapshotId', '==', snapshotId).get();
  let deleted = 0;
  for (let i = 0; i < oldSnap.docs.length; i += DELETE_BATCH_LIMIT) {
    const batch = db.batch();
    for (const docSnap of oldSnap.docs.slice(i, i + DELETE_BATCH_LIMIT)) {
      batch.delete(docSnap.ref);
      deleted++;
    }
    await batch.commit();
  }
  return deleted;
}

/**
 * Atomically persists a validated Zoho snapshot to Firestore (`blinksign-live-sheet`, `(default)`).
 * Compresses with gzip, splits into 700 KB chunks, writes the new generation first,
 * atomically flips the metadata pointer, and only then removes the previous generation's chunks.
 * Skips rewriting chunks when content SHA-256 is unchanged to minimize Spark free-tier writes.
 */
export async function saveDurableSnapshotAsync(
  workspaceKey: string,
  record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>,
  options?: { skipLocalCache?: boolean },
): Promise<SaveDurableSnapshotResult> {
  if (!isValidSnapshotPayload(record.payload)) {
    return {
      persistedToFirestore: false,
      deduped: false,
      snapshotId: null,
      chunkCount: 0,
      rawBytes: 0,
      compressedBytes: 0,
      sha256: '',
      error: 'Refusing to persist empty or incomplete Zoho snapshot (missing columns or invalid rows).',
    };
  }

  if (!matchesWorkspaceKey(record.payload, workspaceKey)) {
    return {
      persistedToFirestore: false,
      deduped: false,
      snapshotId: null,
      chunkCount: 0,
      rawBytes: 0,
      compressedBytes: 0,
      sha256: '',
      error: `Refusing to store snapshot for view ${record.payload.viewId} under key ${workspaceKey}.`,
    };
  }

  const savedAt = new Date().toISOString();
  const { sha256, rawJson } = computeContentSha256(record.payload.columns, record.payload.rows);
  const rawBuf = Buffer.from(rawJson, 'utf8');
  const rawBytes = rawBuf.length;

  // Update secondary local cache (Node disk or /tmp) unless explicitly disabled (e.g., isolated tests)
  if (!options?.skipLocalCache) {
    saveDurableSnapshot(record, workspaceKey);
  }

  const fullRecord: PersistedSnapshotRecord = {
    version: 1,
    payload: record.payload,
    lastSchema: record.lastSchema,
    nextScheduledSyncAt: record.nextScheduledSyncAt,
    savedAt,
  };

  const db = tryGetFirestore();
  if (!db) {
    snapshotCache.set(workspaceKey, {
      record: fullRecord,
      snapshotId: null,
      sha256,
      lastMetaCheckedAtMs: Date.now(),
      meta: null,
    });
    return {
      persistedToFirestore: false,
      deduped: false,
      snapshotId: null,
      chunkCount: 0,
      rawBytes,
      compressedBytes: 0,
      sha256,
      error: 'Firebase Admin SDK is not configured.',
    };
  }

  const metaRef = db.collection(SNAPSHOTS_COLLECTION).doc(workspaceKey);

  try {
    const existingMetaSnap = await metaRef.get();
    const existingMeta = existingMetaSnap.exists
      ? normalizeMeta(existingMetaSnap.data() ?? {}, workspaceKey)
      : null;

    // Content unchanged -> update metadata timestamps & schedule only (saves chunk writes on Spark plan)
    if (existingMeta && existingMeta.sha256 === sha256 && existingMeta.chunkCount > 0) {
      const updatedMeta: Partial<FirestoreSnapshotMeta> & { updatedAt: unknown } = {
        syncedAt: record.payload.syncedAt,
        savedAt,
        jobId: record.payload.jobId,
        jobCode: record.payload.jobCode,
        jobStatus: record.payload.jobStatus,
        durationMs: record.payload.durationMs,
        rateLimitNote: record.payload.rateLimitNote,
        nextScheduledSyncAt: record.nextScheduledSyncAt,
        lastSyncError: null,
        lastSyncFailedAt: null,
        consecutiveFailures: 0,
        retryScheduled: false,
        updatedAt: FieldValue.serverTimestamp(),
      };
      await metaRef.set(updatedMeta, { merge: true });

      snapshotCache.set(workspaceKey, {
        record: fullRecord,
        snapshotId: existingMeta.snapshotId,
        sha256,
        lastMetaCheckedAtMs: Date.now(),
        meta: { ...existingMeta, ...updatedMeta },
      });

      return {
        persistedToFirestore: true,
        deduped: true,
        snapshotId: existingMeta.snapshotId,
        chunkCount: existingMeta.chunkCount,
        rawBytes,
        compressedBytes: existingMeta.compressedBytes,
        sha256,
      };
    }

    const compressedBuf = zlib.gzipSync(rawBuf, { level: 6 });
    const compressedBytes = compressedBuf.length;
    const base64Data = compressedBuf.toString('base64');

    const chunks: string[] = [];
    for (let offset = 0; offset < base64Data.length; offset += CHUNK_CHAR_LIMIT) {
      chunks.push(base64Data.slice(offset, offset + CHUNK_CHAR_LIMIT));
    }

    const snapshotId = `snap_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const chunksCol = metaRef.collection(CHUNKS_SUBCOLLECTION);

    // Step 1: Write all new chunks under the new generation ID first
    for (let i = 0; i < chunks.length; i += WRITE_BATCH_LIMIT) {
      const batch = db.batch();
      const slice = chunks.slice(i, i + WRITE_BATCH_LIMIT);
      slice.forEach((chunkStr, relIdx) => {
        const idx = i + relIdx;
        batch.set(chunksCol.doc(`${snapshotId}__${idx}`), {
          snapshotId,
          index: idx,
          data: chunkStr,
          createdAt: FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }

    // Step 2: Atomically switch metadata pointer to the new complete generation
    const nextMeta: FirestoreSnapshotMeta & { updatedAt: unknown } = {
      version: 2,
      workspaceKey,
      workspaceId: record.payload.workspaceId,
      viewId: record.payload.viewId,
      orgId: record.payload.orgId,
      dataCenter: record.payload.dataCenter,
      syncedAt: record.payload.syncedAt,
      savedAt,
      syncMethod: record.payload.syncMethod,
      jobId: record.payload.jobId,
      jobCode: record.payload.jobCode,
      jobStatus: record.payload.jobStatus,
      durationMs: record.payload.durationMs,
      rateLimitNote: record.payload.rateLimitNote,
      rowCount: record.payload.rowCount,
      columnCount: record.payload.columnCount,
      columns: record.payload.columns,
      lastSchema: record.lastSchema,
      schemaChanges: record.payload.schemaChanges,
      compression: 'gzip-base64',
      chunkCount: chunks.length,
      snapshotId,
      compressedBytes,
      rawBytes,
      sha256,
      nextScheduledSyncAt: record.nextScheduledSyncAt,
      lastSyncError: null,
      lastSyncFailedAt: null,
      consecutiveFailures: 0,
      retryScheduled: false,
      updatedAt: FieldValue.serverTimestamp(),
    };
    await metaRef.set(nextMeta);

    // Step 3: Update warm cache
    snapshotCache.set(workspaceKey, {
      record: fullRecord,
      snapshotId,
      sha256,
      lastMetaCheckedAtMs: Date.now(),
      meta: nextMeta,
    });

    // Step 4: Clean up previous generation chunks so storage stays small on Spark free plan
    if (existingMeta && existingMeta.snapshotId && existingMeta.snapshotId !== snapshotId) {
      await deleteSnapshotChunks(db, workspaceKey, existingMeta.snapshotId).catch(() => {});
    }

    return {
      persistedToFirestore: true,
      deduped: false,
      snapshotId,
      chunkCount: chunks.length,
      rawBytes,
      compressedBytes,
      sha256,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      persistedToFirestore: false,
      deduped: false,
      snapshotId: null,
      chunkCount: 0,
      rawBytes,
      compressedBytes: 0,
      sha256,
      error: message,
    };
  }
}

/**
 * Deletes a snapshot metadata doc and all of its chunks (used by isolated verification cleanup).
 */
export async function deleteDurableSnapshotForTest(workspaceKey: string): Promise<void> {
  const db = tryGetFirestore();
  if (!db) return;
  const metaRef = db.collection(SNAPSHOTS_COLLECTION).doc(workspaceKey);
  const chunksSnap = await metaRef.collection(CHUNKS_SUBCOLLECTION).get();
  for (let i = 0; i < chunksSnap.docs.length; i += DELETE_BATCH_LIMIT) {
    const batch = db.batch();
    for (const docSnap of chunksSnap.docs.slice(i, i + DELETE_BATCH_LIMIT)) {
      batch.delete(docSnap.ref);
    }
    await batch.commit();
  }
  await metaRef.delete().catch(() => {});
  await db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey).delete().catch(() => {});
  clearInMemoryDurableCaches(workspaceKey);
}

/**
 * Reads the complete persisted snapshot from Firestore (`blinksign-live-sheet`, `(default)`),
 * verifying SHA-256 integrity and row/column counts before returning.
 * Uses a 60s metadata check when warm to minimize Spark free-tier reads.
 */
export async function loadDurableSnapshotAsync(
  workspaceKey: string,
  options?: { forceRefresh?: boolean; skipLocalFallback?: boolean },
): Promise<HydratedSnapshotResult> {
  const now = Date.now();
  const cached = snapshotCache.get(workspaceKey);

  // Fast warm hit within metadata recheck interval
  if (
    cached &&
    !options?.forceRefresh &&
    now - cached.lastMetaCheckedAtMs < META_RECHECK_INTERVAL_MS &&
    isValidSnapshotPayload(cached.record.payload) &&
    matchesWorkspaceKey(cached.record.payload, workspaceKey)
  ) {
    return {
      record: cached.record,
      source: 'memory',
      snapshotId: cached.snapshotId,
      lastSyncError: cached.meta?.lastSyncError ?? null,
      lastSyncFailedAt: cached.meta?.lastSyncFailedAt ?? null,
      consecutiveFailures: cached.meta?.consecutiveFailures ?? 0,
      retryScheduled: Boolean(cached.meta?.retryScheduled),
    };
  }

  const db = tryGetFirestore();
  if (db) {
    try {
      const metaRef = db.collection(SNAPSHOTS_COLLECTION).doc(workspaceKey);
      const metaSnap = await metaRef.get();
      if (metaSnap.exists) {
        const meta = normalizeMeta(metaSnap.data() ?? {}, workspaceKey);
        if (meta && meta.chunkCount > 0) {
          // If warm cache already holds this exact generation, refresh metadata only (1 tiny read!)
          if (
            cached &&
            cached.snapshotId === meta.snapshotId &&
            cached.sha256 === meta.sha256 &&
            isValidSnapshotPayload(cached.record.payload)
          ) {
            const refreshedRecord: PersistedSnapshotRecord = {
              ...cached.record,
              nextScheduledSyncAt: meta.nextScheduledSyncAt ?? cached.record.nextScheduledSyncAt,
              payload: {
                ...cached.record.payload,
                syncedAt: meta.syncedAt,
                jobId: meta.jobId,
                jobCode: meta.jobCode,
                jobStatus: meta.jobStatus,
                durationMs: meta.durationMs,
                rateLimitNote: meta.rateLimitNote,
              },
            };
            snapshotCache.set(workspaceKey, {
              record: refreshedRecord,
              snapshotId: meta.snapshotId,
              sha256: meta.sha256,
              lastMetaCheckedAtMs: now,
              meta,
            });
            return {
              record: refreshedRecord,
              source: 'memory',
              snapshotId: meta.snapshotId,
              lastSyncError: meta.lastSyncError ?? null,
              lastSyncFailedAt: meta.lastSyncFailedAt ?? null,
              consecutiveFailures: meta.consecutiveFailures ?? 0,
              retryScheduled: Boolean(meta.retryScheduled),
            };
          }

          // Cold start or newer generation published by another instance -> fetch exact chunk docs
          const chunksCol = metaRef.collection(CHUNKS_SUBCOLLECTION);
          const chunkRefs = Array.from({ length: meta.chunkCount }, (_, idx) =>
            chunksCol.doc(`${meta.snapshotId}__${idx}`),
          );
          const chunkSnaps = await db.getAll(...chunkRefs);

          const orderedBase64: string[] = [];
          for (let idx = 0; idx < chunkSnaps.length; idx++) {
            const snap = chunkSnaps[idx];
            if (!snap || !snap.exists) {
              throw new Error(`Missing snapshot chunk ${idx} for generation ${meta.snapshotId}.`);
            }
            const chunkData = snap.data()?.['data'];
            if (typeof chunkData !== 'string') {
              throw new Error(`Corrupt snapshot chunk ${idx} for generation ${meta.snapshotId}.`);
            }
            orderedBase64.push(chunkData);
          }

          const compressedBuf = Buffer.from(orderedBase64.join(''), 'base64');
          const rawJson = zlib.gunzipSync(compressedBuf).toString('utf8');
          const computedSha = crypto.createHash('sha256').update(rawJson, 'utf8').digest('hex');
          if (computedSha !== meta.sha256) {
            throw new Error(`Snapshot integrity checksum mismatch for generation ${meta.snapshotId}.`);
          }

          const decoded = JSON.parse(rawJson) as {
            columns?: SheetColumn[];
            rows?: SheetDataPayload['rows'];
          };
          if (
            !Array.isArray(decoded.columns) ||
            !Array.isArray(decoded.rows) ||
            decoded.columns.length !== meta.columnCount ||
            decoded.rows.length !== meta.rowCount ||
            decoded.columns.length === 0
          ) {
            throw new Error(`Decoded snapshot dimensions mismatch for generation ${meta.snapshotId}.`);
          }

          const payload: SheetDataPayload = {
            columns: decoded.columns,
            rows: decoded.rows,
            rowCount: decoded.rows.length,
            columnCount: decoded.columns.length,
            syncedAt: meta.syncedAt,
            syncMethod: meta.syncMethod,
            jobId: meta.jobId,
            jobCode: meta.jobCode,
            jobStatus: meta.jobStatus,
            schemaChanges: meta.schemaChanges,
            workspaceId: meta.workspaceId,
            viewId: meta.viewId,
            orgId: meta.orgId,
            dataCenter: meta.dataCenter,
            durationMs: meta.durationMs,
            rateLimitNote: meta.rateLimitNote,
          };

          if (!matchesWorkspaceKey(payload, workspaceKey)) {
            throw new Error(`Snapshot view mismatch for key ${workspaceKey} (got view ${payload.viewId}).`);
          }

          const record: PersistedSnapshotRecord = {
            version: 1,
            payload,
            lastSchema: meta.lastSchema,
            nextScheduledSyncAt: meta.nextScheduledSyncAt,
            savedAt: meta.savedAt,
          };

          snapshotCache.set(workspaceKey, {
            record,
            snapshotId: meta.snapshotId,
            sha256: meta.sha256,
            lastMetaCheckedAtMs: now,
            meta,
          });
          if (!options?.skipLocalFallback) {
            saveDurableSnapshot(record, workspaceKey);
          }

          return {
            record,
            source: 'firestore',
            snapshotId: meta.snapshotId,
            lastSyncError: meta.lastSyncError ?? null,
            lastSyncFailedAt: meta.lastSyncFailedAt ?? null,
            consecutiveFailures: meta.consecutiveFailures ?? 0,
            retryScheduled: Boolean(meta.retryScheduled),
          };
        }
      }
    } catch {
      // Fall through cleanly to warm memory or secondary local cache without wiping anything
    }
  }

  if (
    cached &&
    isValidSnapshotPayload(cached.record.payload) &&
    matchesWorkspaceKey(cached.record.payload, workspaceKey)
  ) {
    return {
      record: cached.record,
      source: 'memory',
      snapshotId: cached.snapshotId,
      lastSyncError: cached.meta?.lastSyncError ?? null,
      lastSyncFailedAt: cached.meta?.lastSyncFailedAt ?? null,
      consecutiveFailures: cached.meta?.consecutiveFailures ?? 0,
      retryScheduled: Boolean(cached.meta?.retryScheduled),
    };
  }

  if (!options?.skipLocalFallback) {
    const local = loadDurableSnapshot(workspaceKey);
    if (
      local &&
      isValidSnapshotPayload(local.payload) &&
      matchesWorkspaceKey(local.payload, workspaceKey)
    ) {
      snapshotCache.set(workspaceKey, {
        record: local,
        snapshotId: null,
        sha256: null,
        lastMetaCheckedAtMs: now,
        meta: null,
      });
      return { record: local, source: 'local', snapshotId: null };
    }
  }

  return { record: null, source: 'none', snapshotId: null };
}

/**
 * Lightweight metadata-only read (1 KB doc, 0 chunk reads) to check whether a snapshot exists
 * and retrieve its last sync/failure/schedule info.
 */
export async function loadSnapshotMetadataAsync(
  workspaceKey: string,
): Promise<{
  exists: boolean;
  snapshotId: string | null;
  syncedAt: string | null;
  rowCount: number;
  columnCount: number;
  jobId: string | null;
  jobCode: string | null;
  jobStatus: string | null;
  nextScheduledSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncFailedAt: string | null;
  consecutiveFailures: number;
  retryScheduled: boolean;
} | null> {
  const db = tryGetFirestore();
  if (!db) return null;
  try {
    const snap = await db.collection(SNAPSHOTS_COLLECTION).doc(workspaceKey).get();
    if (!snap.exists) return null;
    const meta = normalizeMeta(snap.data() ?? {}, workspaceKey);
    if (!meta) return null;
    return {
      exists: meta.chunkCount > 0 && meta.columnCount > 0,
      snapshotId: meta.snapshotId,
      syncedAt: meta.syncedAt,
      rowCount: meta.rowCount,
      columnCount: meta.columnCount,
      jobId: meta.jobId,
      jobCode: meta.jobCode,
      jobStatus: meta.jobStatus,
      nextScheduledSyncAt: meta.nextScheduledSyncAt,
      lastSyncError: meta.lastSyncError ?? null,
      lastSyncFailedAt: meta.lastSyncFailedAt ?? null,
      consecutiveFailures: meta.consecutiveFailures ?? 0,
      retryScheduled: Boolean(meta.retryScheduled),
    };
  } catch {
    return null;
  }
}

export async function recordSnapshotScheduleAsync(
  workspaceKey: string,
  patch: {
    nextScheduledSyncAt: string | null;
    retryScheduled: boolean;
    consecutiveFailures: number;
    lastSyncError?: string | null;
    lastSyncFailedAt?: string | null;
  },
): Promise<void> {
  const cached = snapshotCache.get(workspaceKey);
  if (cached && cached.meta) {
    cached.meta = {
      ...cached.meta,
      nextScheduledSyncAt: patch.nextScheduledSyncAt,
      retryScheduled: patch.retryScheduled,
      consecutiveFailures: patch.consecutiveFailures,
      ...(patch.lastSyncError !== undefined ? { lastSyncError: patch.lastSyncError } : {}),
      ...(patch.lastSyncFailedAt !== undefined ? { lastSyncFailedAt: patch.lastSyncFailedAt } : {}),
    };
  }

  const db = tryGetFirestore();
  if (!db) return;
  try {
    const payload: Record<string, unknown> = {
      nextScheduledSyncAt: patch.nextScheduledSyncAt,
      retryScheduled: patch.retryScheduled,
      consecutiveFailures: patch.consecutiveFailures,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (patch.lastSyncError !== undefined) payload['lastSyncError'] = patch.lastSyncError;
    if (patch.lastSyncFailedAt !== undefined) payload['lastSyncFailedAt'] = patch.lastSyncFailedAt;
    await db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey).set(payload, { merge: true });

    // Also update snapshot meta doc only if it already exists (never create an empty snapshot doc)
    const metaRef = db.collection(SNAPSHOTS_COLLECTION).doc(workspaceKey);
    const snap = await metaRef.get();
    if (snap.exists) {
      await metaRef.set(payload, { merge: true });
    }
  } catch {
    // Non-fatal; existing snapshot remains intact
  }
}

// --- Distributed Transactional Sync Lock & Shared Job State ---

function normalizeSyncState(raw: Record<string, unknown>): DistributedSyncState {
  return {
    lockOwner: typeof raw['lockOwner'] === 'string' ? raw['lockOwner'] : null,
    lockTrigger: typeof raw['lockTrigger'] === 'string' ? raw['lockTrigger'] : null,
    lockExpiresAtMs:
      typeof raw['lockExpiresAtMs'] === 'number' && Number.isFinite(raw['lockExpiresAtMs'])
        ? raw['lockExpiresAtMs']
        : 0,
    activeJobId: typeof raw['activeJobId'] === 'string' ? raw['activeJobId'] : null,
    activeJobCode: typeof raw['activeJobCode'] === 'string' ? raw['activeJobCode'] : null,
    activeJobStatus: typeof raw['activeJobStatus'] === 'string' ? raw['activeJobStatus'] : null,
    activeJobStartedAt:
      typeof raw['activeJobStartedAt'] === 'string' ? raw['activeJobStartedAt'] : null,
    activeJobUpdatedAt:
      typeof raw['activeJobUpdatedAt'] === 'string' ? raw['activeJobUpdatedAt'] : null,
    lastCompletedJobId:
      typeof raw['lastCompletedJobId'] === 'string' ? raw['lastCompletedJobId'] : null,
    lastCompletedSyncedAt:
      typeof raw['lastCompletedSyncedAt'] === 'string' ? raw['lastCompletedSyncedAt'] : null,
    nextScheduledSyncAt:
      typeof raw['nextScheduledSyncAt'] === 'string' ? raw['nextScheduledSyncAt'] : null,
    lastSyncError: typeof raw['lastSyncError'] === 'string' ? raw['lastSyncError'] : null,
    lastSyncFailedAt:
      typeof raw['lastSyncFailedAt'] === 'string' ? raw['lastSyncFailedAt'] : null,
    consecutiveFailures:
      typeof raw['consecutiveFailures'] === 'number' ? raw['consecutiveFailures'] : 0,
    retryScheduled: Boolean(raw['retryScheduled']),
    lastScheduledSlotKey:
      typeof raw['lastScheduledSlotKey'] === 'string' ? raw['lastScheduledSlotKey'] : null,
    lastScheduledSlotAt:
      typeof raw['lastScheduledSlotAt'] === 'string' ? raw['lastScheduledSlotAt'] : null,
  };
}

export async function loadDistributedSyncState(
  workspaceKey: string,
  options?: { forceRefresh?: boolean },
): Promise<DistributedSyncState | null> {
  const now = Date.now();
  const cached = syncStateCache.get(workspaceKey);
  if (cached && !options?.forceRefresh && now - cached.checkedAtMs < SYNC_STATE_RECHECK_MS) {
    return cached.state;
  }
  const db = tryGetFirestore();
  if (!db) return cached?.state ?? null;
  try {
    const snap = await db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey).get();
    if (!snap.exists) return null;
    const state = normalizeSyncState(snap.data() ?? {});
    syncStateCache.set(workspaceKey, { state, checkedAtMs: now });
    return state;
  } catch {
    return cached?.state ?? null;
  }
}

export async function acquireDistributedSyncLock(
  workspaceKey: string,
  params: {
    owner: string;
    trigger: string;
    jobId?: string | null;
    ttlMs?: number;
    slotKey?: string | null;
  },
): Promise<{
  acquired: boolean;
  reason?: 'lock-active' | 'slot-already-executed' | 'pending-job-exists';
  activeLock: SyncLockRecord | null;
  pendingJobId?: string | null;
  lastScheduledSlotKey?: string | null;
}> {
  const PENDING_JOB_MAX_AGE_MS = 2 * 60 * 60 * 1000;
  const db = tryGetFirestore();
  if (!db) {
    const local = acquireSyncLock(params);
    return {
      ...local,
      reason: local.acquired ? undefined : 'lock-active',
    };
  }

  const now = Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const ref = db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey);

  try {
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? normalizeSyncState(snap.data() ?? {}) : null;

      if (
        existing &&
        existing.lockOwner &&
        existing.lockOwner !== params.owner &&
        existing.lockExpiresAtMs > now
      ) {
        return {
          acquired: false as const,
          reason: 'lock-active' as const,
          activeLock: {
            owner: existing.lockOwner,
            trigger: existing.lockTrigger || 'unknown',
            jobId: existing.activeJobId,
            acquiredAt: existing.activeJobStartedAt || new Date(now).toISOString(),
            expiresAtMs: existing.lockExpiresAtMs,
          },
          pendingJobId: existing.activeJobId,
          lastScheduledSlotKey: existing.lastScheduledSlotKey,
        };
      }

      // Check if an earlier uncompleted Zoho Bulk Export job is still pending so callers resume it
      // instead of creating a duplicate export job or wiping out activeJobId.
      if (
        !params.jobId &&
        existing?.activeJobId &&
        existing.activeJobId !== existing.lastCompletedJobId &&
        /^\d{4,32}$/.test(existing.activeJobId)
      ) {
        const refIso = existing.activeJobUpdatedAt ?? existing.activeJobStartedAt ?? null;
        const refMs = refIso ? Date.parse(refIso) : NaN;
        const isRecent = Number.isFinite(refMs) && now - refMs <= PENDING_JOB_MAX_AGE_MS;
        if (isRecent) {
          return {
            acquired: false as const,
            reason: 'pending-job-exists' as const,
            activeLock: null,
            pendingJobId: existing.activeJobId,
            lastScheduledSlotKey: existing.lastScheduledSlotKey,
          };
        }
      }

      // Enforce at most one scheduled export job per fixed daily slot across all instances
      if (params.slotKey && existing?.lastScheduledSlotKey === params.slotKey) {
        return {
          acquired: false as const,
          reason: 'slot-already-executed' as const,
          activeLock: null,
          pendingJobId: null,
          lastScheduledSlotKey: existing.lastScheduledSlotKey,
        };
      }

      const startedIso = new Date(now).toISOString();
      const txPatch: Record<string, unknown> = {
        lockOwner: params.owner,
        lockTrigger: params.trigger,
        lockExpiresAtMs: now + ttlMs,
        activeJobId: params.jobId ?? null,
        activeJobStatus: params.jobId ? 'RESUMING EXPORT JOB' : 'CREATING EXPORT JOB',
        activeJobStartedAt: params.jobId && existing?.activeJobStartedAt ? existing.activeJobStartedAt : startedIso,
        activeJobUpdatedAt: startedIso,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (params.slotKey) {
        txPatch['lastScheduledSlotKey'] = params.slotKey;
        txPatch['lastScheduledSlotAt'] = startedIso;
      }
      tx.set(ref, txPatch, { merge: true });

      return {
        acquired: true as const,
        activeLock: {
          owner: params.owner,
          trigger: params.trigger,
          jobId: params.jobId ?? null,
          acquiredAt: startedIso,
          expiresAtMs: now + ttlMs,
        },
        pendingJobId: params.jobId ?? null,
        lastScheduledSlotKey: params.slotKey ?? existing?.lastScheduledSlotKey ?? null,
      };
    });

    if (outcome.acquired) {
      globalDurableStore.__zlsSyncLock = outcome.activeLock;
    }
    syncStateCache.delete(workspaceKey);
    return outcome;
  } catch {
    const local = acquireSyncLock(params);
    return {
      ...local,
      reason: local.acquired ? undefined : 'lock-active',
    };
  }
}

export async function updateDistributedSyncState(
  workspaceKey: string,
  patch: Partial<DistributedSyncState>,
): Promise<void> {
  const db = tryGetFirestore();
  if (!db) return;
  try {
    const data: Record<string, unknown> = {
      ...patch,
      updatedAt: FieldValue.serverTimestamp(),
    };
    await db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey).set(data, { merge: true });
    syncStateCache.delete(workspaceKey);
  } catch {
    // Non-fatal
  }
}

export async function releaseDistributedSyncLock(
  workspaceKey: string,
  owner: string,
  patch?: Partial<DistributedSyncState>,
): Promise<void> {
  releaseSyncLock(owner);
  const db = tryGetFirestore();
  if (!db) return;
  const ref = db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? normalizeSyncState(snap.data() ?? {}) : null;
      const shouldRelease = !existing || existing.lockOwner === owner || existing.lockExpiresAtMs <= Date.now();
      const update: Record<string, unknown> = {
        ...patch,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (shouldRelease) {
        update['lockOwner'] = null;
        update['lockTrigger'] = null;
        update['lockExpiresAtMs'] = 0;
        if (!patch || !('activeJobId' in patch)) {
          update['activeJobId'] = null;
        }
      }
      tx.set(ref, update, { merge: true });
    });
    syncStateCache.delete(workspaceKey);
  } catch {
    // Non-fatal
  }
}

export async function releaseDistributedSyncLockByJobId(
  workspaceKey: string,
  jobId: string,
  patch?: Partial<DistributedSyncState>,
): Promise<void> {
  releaseSyncLockByJobId(jobId);
  const db = tryGetFirestore();
  if (!db) return;
  const ref = db.collection(SYNC_STATE_COLLECTION).doc(workspaceKey);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? normalizeSyncState(snap.data() ?? {}) : null;
      const shouldRelease = !existing || existing.activeJobId === jobId || existing.lockExpiresAtMs <= Date.now();
      const update: Record<string, unknown> = {
        ...patch,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (shouldRelease) {
        update['lockOwner'] = null;
        update['lockTrigger'] = null;
        update['lockExpiresAtMs'] = 0;
        if (!patch || !('activeJobId' in patch)) {
          update['activeJobId'] = null;
        }
      }
      tx.set(ref, update, { merge: true });
    });
    syncStateCache.delete(workspaceKey);
  } catch {
    // Non-fatal
  }
}

// --- Local / Same-Instance Lock Helpers (fast secondary layer) ---

function readLockFile(): SyncLockRecord | null {
  try {
    assertInsideTmpDir(LOCK_FILE);
    if (!fs.existsSync(LOCK_FILE)) return null;
    const raw = fs.readFileSync(LOCK_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SyncLockRecord>;
    if (
      typeof parsed.owner !== 'string' ||
      typeof parsed.expiresAtMs !== 'number' ||
      !Number.isFinite(parsed.expiresAtMs)
    ) {
      return null;
    }
    return {
      owner: parsed.owner,
      trigger: typeof parsed.trigger === 'string' ? parsed.trigger : 'unknown',
      jobId: typeof parsed.jobId === 'string' ? parsed.jobId : null,
      acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : new Date().toISOString(),
      expiresAtMs: parsed.expiresAtMs,
    };
  } catch {
    return null;
  }
}

export function acquireSyncLock(params: {
  owner: string;
  trigger: string;
  jobId?: string | null;
  ttlMs?: number;
}): { acquired: boolean; activeLock: SyncLockRecord | null } {
  const now = Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const mem = globalDurableStore.__zlsSyncLock ?? null;

  if (mem && mem.expiresAtMs > now && mem.owner !== params.owner) {
    return { acquired: false, activeLock: mem };
  }

  const nextLock: SyncLockRecord = {
    owner: params.owner,
    trigger: params.trigger,
    jobId: params.jobId ?? null,
    acquiredAt: new Date(now).toISOString(),
    expiresAtMs: now + ttlMs,
  };

  try {
    ensureTmpDir();
    assertInsideTmpDir(LOCK_FILE);
    const existing = readLockFile();
    if (existing && existing.expiresAtMs > now && existing.owner !== params.owner) {
      globalDurableStore.__zlsSyncLock = existing;
      return { acquired: false, activeLock: existing };
    }
    if (existing && existing.expiresAtMs <= now) {
      try {
        fs.unlinkSync(LOCK_FILE);
      } catch {
        // Ignore race
      }
    }
    const fd = fs.openSync(LOCK_FILE, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(nextLock), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EEXIST') {
      const winner = readLockFile();
      if (winner && winner.expiresAtMs > now && winner.owner !== params.owner) {
        return { acquired: false, activeLock: winner };
      }
    }
  }

  globalDurableStore.__zlsSyncLock = nextLock;
  return { acquired: true, activeLock: nextLock };
}

export function updateSyncLockJobId(owner: string, jobId: string | null, ttlMs = DEFAULT_LOCK_TTL_MS): void {
  const current = globalDurableStore.__zlsSyncLock;
  if (!current || current.owner !== owner) return;
  const updated: SyncLockRecord = {
    ...current,
    jobId,
    expiresAtMs: Date.now() + ttlMs,
  };
  globalDurableStore.__zlsSyncLock = updated;
  try {
    ensureTmpDir();
    assertInsideTmpDir(LOCK_FILE);
    fs.writeFileSync(LOCK_FILE, JSON.stringify(updated), 'utf8');
  } catch {
    // Non-fatal
  }
}

export function releaseSyncLock(owner: string): void {
  const current = globalDurableStore.__zlsSyncLock;
  if (current && current.owner === owner) {
    globalDurableStore.__zlsSyncLock = null;
  }
  try {
    assertInsideTmpDir(LOCK_FILE);
    const existing = readLockFile();
    if (!existing || existing.owner === owner || existing.expiresAtMs <= Date.now()) {
      if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
    }
  } catch {
    // Non-fatal
  }
}

export function releaseSyncLockByJobId(jobId: string): void {
  const current = globalDurableStore.__zlsSyncLock;
  if (current && current.jobId === jobId) {
    globalDurableStore.__zlsSyncLock = null;
  }
  try {
    assertInsideTmpDir(LOCK_FILE);
    const existing = readLockFile();
    if (!existing || existing.jobId === jobId || existing.expiresAtMs <= Date.now()) {
      if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
    }
  } catch {
    // Non-fatal
  }
}
