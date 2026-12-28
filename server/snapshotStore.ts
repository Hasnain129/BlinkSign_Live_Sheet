import fs from 'node:fs';
import path from 'node:path';
import type { SheetDataPayload } from './types.ts';

export interface PersistedSnapshotRecord {
  version: 1;
  payload: SheetDataPayload;
  lastSchema: string[];
  nextScheduledSyncAt: string | null;
  savedAt: string;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SNAPSHOT_FILE = path.resolve(DATA_DIR, 'latest-snapshot.json');
const TEMP_FILE = path.resolve(DATA_DIR, 'latest-snapshot.tmp.json');

function assertInsideDataDir(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Refusing to access snapshot path outside data directory.');
  }
}

export function loadPersistedSnapshot(): PersistedSnapshotRecord | null {
  try {
    assertInsideDataDir(SNAPSHOT_FILE);
    if (!fs.existsSync(SNAPSHOT_FILE)) return null;
    const raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8');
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

export function savePersistedSnapshot(record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>): void {
  try {
    assertInsideDataDir(SNAPSHOT_FILE);
    assertInsideDataDir(TEMP_FILE);
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const serialized: PersistedSnapshotRecord = {
      version: 1,
      payload: record.payload,
      lastSchema: record.lastSchema,
      nextScheduledSyncAt: record.nextScheduledSyncAt,
      savedAt: new Date().toISOString(),
    };
    // Atomic replace so a crash mid-write never corrupts the last valid dataset
    fs.writeFileSync(TEMP_FILE, JSON.stringify(serialized), 'utf8');
    fs.renameSync(TEMP_FILE, SNAPSHOT_FILE);
  } catch {
    // Non-fatal in read-only or ephemeral filesystems; in-memory snapshot remains intact
  }
}
