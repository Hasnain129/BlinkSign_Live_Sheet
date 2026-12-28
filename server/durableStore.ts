import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PersistedSnapshotRecord } from './snapshotStore.ts';
import { loadPersistedSnapshot, savePersistedSnapshot } from './snapshotStore.ts';

export interface SyncLockRecord {
  owner: string;
  trigger: string;
  jobId: string | null;
  acquiredAt: string;
  expiresAtMs: number;
}

const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000; // 10 minutes lease guard against crashed runs
const TMP_BASE_DIR = path.resolve(os.tmpdir(), 'zoho-live-sheet');
const TMP_SNAPSHOT_FILE = path.resolve(TMP_BASE_DIR, 'latest-snapshot.json');
const TMP_SNAPSHOT_TEMP_FILE = path.resolve(TMP_BASE_DIR, 'latest-snapshot.tmp.json');
const LOCK_FILE = path.resolve(TMP_BASE_DIR, 'sync-lock.json');

const globalDurableStore = globalThis as typeof globalThis & {
  __zlsSyncLock?: SyncLockRecord | null;
};

function isServerless(): boolean {
  return Boolean(process.env['VERCEL']);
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

function readTmpSnapshot(): PersistedSnapshotRecord | null {
  try {
    assertInsideTmpDir(TMP_SNAPSHOT_FILE);
    if (!fs.existsSync(TMP_SNAPSHOT_FILE)) return null;
    const raw = fs.readFileSync(TMP_SNAPSHOT_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedSnapshotRecord>;
    if (
      parsed.version !== 1 ||
      !parsed.payload ||
      !Array.isArray(parsed.payload.columns) ||
      !Array.isArray(parsed.payload.rows) ||
      typeof parsed.payload.syncedAt !== 'string'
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

function writeTmpSnapshot(record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>): void {
  try {
    ensureTmpDir();
    assertInsideTmpDir(TMP_SNAPSHOT_FILE);
    assertInsideTmpDir(TMP_SNAPSHOT_TEMP_FILE);
    const serialized: PersistedSnapshotRecord = {
      version: 1,
      payload: record.payload,
      lastSchema: record.lastSchema,
      nextScheduledSyncAt: record.nextScheduledSyncAt,
      savedAt: new Date().toISOString(),
    };
    fs.writeFileSync(TMP_SNAPSHOT_TEMP_FILE, JSON.stringify(serialized), 'utf8');
    fs.renameSync(TMP_SNAPSHOT_TEMP_FILE, TMP_SNAPSHOT_FILE);
  } catch {
    // Non-fatal in ephemeral serverless containers
  }
}

/**
 * Snapshot store abstraction.
 * - On Node.js (AI Studio): reads/writes atomically to `data/latest-snapshot.json`.
 * - On Vercel serverless: uses `/tmp/zoho-live-sheet/latest-snapshot.json` (per-instance warm cache).
 *
 * NOTE: The connected Firebase project (gen-lang-client-0459883385) is a Google-hosted Starter Tier
 * project without server-side IAM / Admin SDK access. To share snapshots & distributed locks across
 * all Vercel serverless instances using Firestore, upgrade the Firebase project to a user-owned
 * Google Cloud project (or attach a hosted KV store such as Upstash Redis).
 */
export function loadDurableSnapshot(): PersistedSnapshotRecord | null {
  if (isServerless()) {
    return readTmpSnapshot() ?? loadPersistedSnapshot();
  }
  return loadPersistedSnapshot();
}

export function saveDurableSnapshot(
  record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>,
): void {
  if (isServerless()) {
    writeTmpSnapshot(record);
    return;
  }
  savePersistedSnapshot(record);
}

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

/**
 * Lease-based sync lock preventing overlapping Bulk Export jobs within the same runtime instance.
 * Expired leases automatically clear after `ttlMs` so a crashed serverless invocation cannot deadlock.
 */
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
    // Non-fatal fallback to in-memory lock if tmp filesystem is restricted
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
