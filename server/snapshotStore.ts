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

export interface ExpectedSnapshotScope {
  workspaceId?: string;
  viewId?: string;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');

function sanitizeSnapshotKey(rawKey?: string): string {
  const cleaned = (rawKey ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  return cleaned;
}

function buildKeyFromPayload(payload: Pick<SheetDataPayload, 'workspaceId' | 'viewId'>): string {
  const safeWs = (payload.workspaceId || '').replace(/[^0-9]/g, '');
  const safeView = (payload.viewId || '').replace(/[^0-9]/g, '');
  if (safeWs && safeView) {
    return `zoho_${safeWs}_${safeView}`.slice(0, 128);
  }
  return '';
}

function parseScopeFromKey(snapshotKey?: string): ExpectedSnapshotScope {
  const match = /^zoho_(\d+)_(\d+)$/.exec((snapshotKey ?? '').trim());
  if (!match) return {};
  return { workspaceId: match[1], viewId: match[2] };
}

function resolveSnapshotPaths(snapshotKey?: string): { filePath: string; tempPath: string } {
  const safeKey = sanitizeSnapshotKey(snapshotKey);
  const fileName = safeKey ? `latest-snapshot-${safeKey}.json` : 'latest-snapshot.json';
  const tempName = safeKey ? `latest-snapshot-${safeKey}.tmp.json` : 'latest-snapshot.tmp.json';
  return {
    filePath: path.resolve(DATA_DIR, fileName),
    tempPath: path.resolve(DATA_DIR, tempName),
  };
}

function assertInsideDataDir(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Refusing to access snapshot path outside data directory.');
  }
}

function matchesScope(
  payload: SheetDataPayload,
  snapshotKey?: string,
  expected?: ExpectedSnapshotScope,
): boolean {
  const derived = parseScopeFromKey(snapshotKey);
  const expectedWs = expected?.workspaceId || derived.workspaceId;
  const expectedView = expected?.viewId || derived.viewId;
  if (expectedWs && payload.workspaceId !== expectedWs) return false;
  if (expectedView && payload.viewId !== expectedView) return false;
  return true;
}

export function loadPersistedSnapshot(
  snapshotKey?: string,
  expected?: ExpectedSnapshotScope,
): PersistedSnapshotRecord | null {
  try {
    const safeKey = sanitizeSnapshotKey(snapshotKey);
    const { filePath } = resolveSnapshotPaths(safeKey);
    assertInsideDataDir(filePath);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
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
    if (!matchesScope(parsed.payload, safeKey, expected)) {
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

export function savePersistedSnapshot(
  record: Omit<PersistedSnapshotRecord, 'version' | 'savedAt'>,
  snapshotKey?: string,
): void {
  try {
    const resolvedKey = sanitizeSnapshotKey(snapshotKey) || buildKeyFromPayload(record.payload);
    if (resolvedKey && !matchesScope(record.payload, resolvedKey)) {
      return;
    }
    const { filePath, tempPath } = resolveSnapshotPaths(resolvedKey);
    assertInsideDataDir(filePath);
    assertInsideDataDir(tempPath);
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
    fs.writeFileSync(tempPath, JSON.stringify(serialized), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch {
    // Non-fatal in read-only or ephemeral filesystems; in-memory snapshot remains intact
  }
}
