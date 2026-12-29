import crypto from 'node:crypto';
import {
  cert,
  getApps,
  initializeApp,
  type App,
  type ServiceAccount,
} from 'firebase-admin/app';
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type Firestore,
} from 'firebase-admin/firestore';

export const EXPECTED_FIREBASE_PROJECT_ID = 'blinksign-live-sheet';
export const OLD_POS_PROJECT_ID = 'gen-lang-client-0459883385';
export const DEFAULT_COMMENTS_COLUMN_ID = 'default_comments';

export const MAX_COLUMN_NAME_LENGTH = 80;
export const MAX_CELL_VALUE_LENGTH = 4000;
export const MAX_COLUMN_ID_LENGTH = 60;
export const MAX_RECORD_ID_LABEL_LENGTH = 128;
export const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const RECORD_KEY_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

const ADMIN_APP_NAME = 'blinksign-live-sheet-admin';
const MAX_COLUMNS_LIMIT = 100;
const MAX_CELLS_LIMIT = 5000;
const DELETE_BATCH_LIMIT = 450;

export interface ServerCustomColumnDoc {
  id: string;
  workspaceId: string;
  name: string;
  order: number;
  isDefault: boolean;
  createdByUid: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ServerCustomCellDoc {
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

export class CommentsStoreError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'CommentsStoreError';
    this.status = status;
    this.code = code;
  }
}

interface RawServiceAccountJson {
  project_id?: unknown;
  client_email?: unknown;
  private_key?: unknown;
}

let cachedDb: Firestore | null = null;
let cachedRawFingerprint: string | null = null;
let cachedProjectId: string | null = null;

export function getAnnotationWorkspaceId(zohoWorkspaceId: string, zohoViewId: string): string {
  const safeWs = (zohoWorkspaceId || '1700113000001852001').replace(/[^0-9]/g, '');
  const safeView = (zohoViewId || '1700113000087725444').replace(/[^0-9]/g, '');
  return `zoho_${safeWs}_${safeView}`.slice(0, 128);
}

export function buildCellDocId(columnId: string, recordKey: string): string {
  return `${columnId}__${recordKey}`;
}

function timestampToMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return Date.now();
}

function parseServiceAccountFromEnv(): {
  serviceAccount: ServiceAccount;
  projectId: string;
  fingerprint: string;
} {
  const raw = (process.env['FIREBASE_SERVICE_ACCOUNT_JSON'] ?? '').trim();
  if (!raw) {
    throw new CommentsStoreError(
      'Comments database is not configured yet. Add FIREBASE_SERVICE_ACCOUNT_JSON in AI Studio Settings → Secrets and Vercel Environment Variables.',
      503,
      'FIREBASE_NOT_CONFIGURED',
    );
  }

  let parsed: RawServiceAccountJson;
  try {
    parsed = JSON.parse(raw) as RawServiceAccountJson;
  } catch {
    throw new CommentsStoreError(
      'FIREBASE_SERVICE_ACCOUNT_JSON could not be parsed as valid JSON. Verify the complete service account JSON was saved.',
      503,
      'FIREBASE_INVALID_CREDENTIALS',
    );
  }

  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const rawPrivateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';
  const privateKey = rawPrivateKey.replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    throw new CommentsStoreError(
      'FIREBASE_SERVICE_ACCOUNT_JSON is missing required fields (project_id, client_email, or private_key).',
      503,
      'FIREBASE_INVALID_CREDENTIALS',
    );
  }

  // Safety guard: refuse to ever access or modify the old POS Firebase project
  if (projectId === OLD_POS_PROJECT_ID) {
    throw new CommentsStoreError(
      `Refusing to connect to legacy Firebase project "${OLD_POS_PROJECT_ID}". Provide the service account JSON for "${EXPECTED_FIREBASE_PROJECT_ID}".`,
      503,
      'FIREBASE_WRONG_PROJECT',
    );
  }

  // Strict allowlist: accept only the dedicated blinksign-live-sheet project
  if (projectId !== EXPECTED_FIREBASE_PROJECT_ID) {
    throw new CommentsStoreError(
      `Unexpected Firebase project "${projectId}". This application is locked strictly to "${EXPECTED_FIREBASE_PROJECT_ID}".`,
      503,
      'FIREBASE_WRONG_PROJECT',
    );
  }

  const fingerprint = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
  return {
    serviceAccount: {
      projectId,
      clientEmail,
      privateKey,
    },
    projectId,
    fingerprint,
  };
}

export function isFirebaseAdminConfigured(): boolean {
  try {
    parseServiceAccountFromEnv();
    return true;
  } catch {
    return false;
  }
}

export function getAdminFirestore(): {
  db: Firestore;
  projectId: string;
  databaseId: string;
} {
  const { serviceAccount, projectId, fingerprint } = parseServiceAccountFromEnv();

  if (cachedDb && cachedRawFingerprint === fingerprint && cachedProjectId) {
    return {
      db: cachedDb,
      projectId: cachedProjectId,
      databaseId: cachedDb.databaseId || '(default)',
    };
  }

  let app: App | undefined = getApps().find((a) => a.name === ADMIN_APP_NAME);
  if (!app || cachedRawFingerprint !== fingerprint) {
    const appName =
      cachedRawFingerprint && cachedRawFingerprint !== fingerprint
        ? `${ADMIN_APP_NAME}-${fingerprint}`
        : ADMIN_APP_NAME;
    app = getApps().find((a) => a.name === appName) ?? initializeApp(
      {
        credential: cert(serviceAccount),
        projectId,
      },
      appName,
    );
  }

  const resolvedProjectId = app.options.projectId || projectId;
  if (resolvedProjectId !== EXPECTED_FIREBASE_PROJECT_ID) {
    throw new CommentsStoreError(
      `Initialized Firebase app project "${resolvedProjectId}" does not match "${EXPECTED_FIREBASE_PROJECT_ID}".`,
      503,
      'FIREBASE_WRONG_PROJECT',
    );
  }

  // Strictly use the (default) Firestore database on blinksign-live-sheet
  cachedDb = getFirestore(app);
  cachedRawFingerprint = fingerprint;
  cachedProjectId = resolvedProjectId;
  return {
    db: cachedDb,
    projectId: resolvedProjectId,
    databaseId: cachedDb.databaseId || '(default)',
  };
}

function assertValidWorkspaceId(workspaceId: string): string {
  const clean = workspaceId.trim();
  if (!clean || clean.length > 128 || !ID_PATTERN.test(clean)) {
    throw new CommentsStoreError('Invalid workspace identifier.', 400, 'INVALID_WORKSPACE_ID');
  }
  return clean;
}

function assertValidColumnId(columnId: string): string {
  const clean = columnId.trim();
  if (!clean || clean.length > MAX_COLUMN_ID_LENGTH || !ID_PATTERN.test(clean)) {
    throw new CommentsStoreError('Invalid column identifier.', 400, 'INVALID_COLUMN_ID');
  }
  return clean;
}

function assertValidRecordKey(recordKey: string): string {
  const clean = recordKey.trim();
  if (!RECORD_KEY_PATTERN.test(clean)) {
    throw new CommentsStoreError('Invalid row record identifier.', 400, 'INVALID_RECORD_KEY');
  }
  return clean;
}

function mapFirestoreError(err: unknown): CommentsStoreError {
  if (err instanceof CommentsStoreError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();

  if (lower.includes('quota exceeded') || lower.includes('resource_exhausted')) {
    return new CommentsStoreError(
      'Firestore free daily quota exceeded. Quotas reset at midnight Pacific time.',
      429,
      'FIREBASE_QUOTA_EXCEEDED',
    );
  }
  if (lower.includes('permission_denied') || lower.includes('insufficient permissions')) {
    return new CommentsStoreError(
      'Firebase service account does not have permission to access Firestore on project blinksign-live-sheet.',
      503,
      'FIREBASE_PERMISSION_DENIED',
    );
  }
  if (lower.includes('not_found') || lower.includes('database (default) does not exist')) {
    return new CommentsStoreError(
      'The (default) Firestore database has not been created yet in Firebase project blinksign-live-sheet.',
      503,
      'FIREBASE_DATABASE_NOT_FOUND',
    );
  }
  return new CommentsStoreError(
    'Unable to reach the comments database right now. Please try again.',
    500,
    'FIREBASE_ERROR',
  );
}

function makeDefaultCommentsColumn(workspaceId: string): ServerCustomColumnDoc {
  return {
    id: DEFAULT_COMMENTS_COLUMN_ID,
    workspaceId,
    name: 'Comments',
    order: 0,
    isDefault: true,
    createdByUid: 'system',
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

/**
 * Loads all custom columns and saved comments for a workspace in two bounded reads.
 * Avoids any writes on GET to stay within Spark free-tier quotas.
 */
export async function getWorkspaceComments(rawWorkspaceId: string): Promise<{
  workspaceId: string;
  projectId: string;
  databaseId: string;
  columns: ServerCustomColumnDoc[];
  cells: ServerCustomCellDoc[];
  fetchedAt: string;
}> {
  const workspaceId = assertValidWorkspaceId(rawWorkspaceId);
  try {
    const { db, projectId, databaseId } = getAdminFirestore();
    const baseRef = db.collection('workspaces').doc(workspaceId);

    const [columnsSnap, cellsSnap] = await Promise.all([
      baseRef.collection('columns').limit(MAX_COLUMNS_LIMIT).get(),
      baseRef.collection('cells').limit(MAX_CELLS_LIMIT).get(),
    ]);

    const columns: ServerCustomColumnDoc[] = columnsSnap.docs.map((snap) => {
      const d = snap.data();
      return {
        id: String(d['id'] ?? snap.id),
        workspaceId: String(d['workspaceId'] ?? workspaceId),
        name: String(d['name'] ?? ''),
        order: typeof d['order'] === 'number' ? d['order'] : 0,
        isDefault: Boolean(d['isDefault']),
        createdByUid: String(d['createdByUid'] ?? ''),
        createdAtMs: timestampToMs(d['createdAt']),
        updatedAtMs: timestampToMs(d['updatedAt']),
      };
    });

    columns.sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      return a.id.localeCompare(b.id);
    });

    const effectiveColumns =
      columns.length > 0 ? columns : [makeDefaultCommentsColumn(workspaceId)];

    const cells: ServerCustomCellDoc[] = cellsSnap.docs.map((snap) => {
      const d = snap.data();
      const cellId = String(d['cellId'] ?? snap.id);
      return {
        cellId,
        workspaceId: String(d['workspaceId'] ?? workspaceId),
        columnId: String(d['columnId'] ?? ''),
        recordKey: String(d['recordKey'] ?? ''),
        recordIdLabel: String(d['recordIdLabel'] ?? ''),
        value: String(d['value'] ?? ''),
        updatedByUid: String(d['updatedByUid'] ?? ''),
        createdAtMs: timestampToMs(d['createdAt']),
        updatedAtMs: timestampToMs(d['updatedAt']),
      };
    });

    return {
      workspaceId,
      projectId,
      databaseId,
      columns: effectiveColumns,
      cells,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    throw mapFirestoreError(err);
  }
}

/**
 * Saves, updates, or deletes a single comment cell matched strictly by stable SHA-256 recordKey.
 * Lazily persists the workspace doc and default Comments column only on the first real write.
 */
export async function saveCommentCell(params: {
  workspaceId: string;
  zohoWorkspaceId: string;
  zohoViewId: string;
  columnId: string;
  recordKey: string;
  recordIdLabel?: string;
  value: unknown;
}): Promise<{
  status: 'saved' | 'deleted' | 'noop';
  cellId: string;
  cell?: ServerCustomCellDoc;
}> {
  const workspaceId = assertValidWorkspaceId(params.workspaceId);
  const columnId = assertValidColumnId(params.columnId);
  const recordKey = assertValidRecordKey(params.recordKey);
  if (typeof params.value !== 'string') {
    throw new CommentsStoreError('Comment value must be text.', 400, 'INVALID_CELL_VALUE');
  }
  const safeValue = params.value.slice(0, MAX_CELL_VALUE_LENGTH);
  const safeLabel =
    typeof params.recordIdLabel === 'string'
      ? params.recordIdLabel.slice(0, MAX_RECORD_ID_LABEL_LENGTH)
      : '';
  const cellId = buildCellDocId(columnId, recordKey);
  const safeZohoWs = (params.zohoWorkspaceId || '').replace(/[^0-9]/g, '').slice(0, 64) || '0';
  const safeZohoView = (params.zohoViewId || '').replace(/[^0-9]/g, '').slice(0, 64) || '0';

  try {
    const { db } = getAdminFirestore();
    const wsRef = db.collection('workspaces').doc(workspaceId);
    const cellRef = wsRef.collection('cells').doc(cellId);
    const existingSnap = await cellRef.get();

    // Blank value removes the doc instead of storing empty strings
    if (safeValue.trim() === '') {
      if (!existingSnap.exists) {
        return { status: 'noop', cellId };
      }
      await cellRef.delete();
      return { status: 'deleted', cellId };
    }

    const nowMs = Date.now();
    if (existingSnap.exists) {
      const existingData = existingSnap.data() ?? {};
      if (String(existingData['value'] ?? '') === safeValue) {
        return {
          status: 'noop',
          cellId,
          cell: {
            cellId,
            workspaceId,
            columnId,
            recordKey,
            recordIdLabel: String(existingData['recordIdLabel'] ?? safeLabel),
            value: safeValue,
            updatedByUid: String(existingData['updatedByUid'] ?? 'app-user'),
            createdAtMs: timestampToMs(existingData['createdAt']),
            updatedAtMs: timestampToMs(existingData['updatedAt']),
          },
        };
      }

      await cellRef.update({
        value: safeValue,
        recordIdLabel: safeLabel,
        updatedByUid: 'app-user',
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        status: 'saved',
        cellId,
        cell: {
          cellId,
          workspaceId,
          columnId,
          recordKey,
          recordIdLabel: safeLabel,
          value: safeValue,
          updatedByUid: 'app-user',
          createdAtMs: timestampToMs(existingData['createdAt']),
          updatedAtMs: nowMs,
        },
      };
    }

    // First write for this cell: lazily initialize workspace + default Comments column if missing
    const colRef = wsRef.collection('columns').doc(columnId);
    const [wsSnap, colSnap] = await Promise.all([wsRef.get(), colRef.get()]);

    if (!colSnap.exists && columnId !== DEFAULT_COMMENTS_COLUMN_ID) {
      throw new CommentsStoreError(
        'Target column does not exist.',
        404,
        'COLUMN_NOT_FOUND',
      );
    }

    const batch = db.batch();
    if (!wsSnap.exists) {
      batch.set(wsRef, {
        workspaceId,
        zohoWorkspaceId: safeZohoWs,
        zohoViewId: safeZohoView,
        ownerUid: 'app-admin',
        defaultColumnSeeded: true,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    if (!colSnap.exists && columnId === DEFAULT_COMMENTS_COLUMN_ID) {
      batch.set(colRef, {
        id: DEFAULT_COMMENTS_COLUMN_ID,
        workspaceId,
        name: 'Comments',
        order: 0,
        isDefault: true,
        createdByUid: 'app-admin',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    batch.set(cellRef, {
      cellId,
      workspaceId,
      columnId,
      recordKey,
      recordIdLabel: safeLabel,
      value: safeValue,
      updatedByUid: 'app-user',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();

    return {
      status: 'saved',
      cellId,
      cell: {
        cellId,
        workspaceId,
        columnId,
        recordKey,
        recordIdLabel: safeLabel,
        value: safeValue,
        updatedByUid: 'app-user',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
    };
  } catch (err) {
    throw mapFirestoreError(err);
  }
}

/**
 * Administrator-only: create a custom column (endpoint protected by requireAdminAuth).
 */
export async function createAdminColumn(params: {
  workspaceId: string;
  zohoWorkspaceId: string;
  zohoViewId: string;
  name: unknown;
  order?: unknown;
}): Promise<ServerCustomColumnDoc> {
  const workspaceId = assertValidWorkspaceId(params.workspaceId);
  if (typeof params.name !== 'string') {
    throw new CommentsStoreError('Column name must be text.', 400, 'INVALID_COLUMN_NAME');
  }
  const trimmedName = params.name.trim().slice(0, MAX_COLUMN_NAME_LENGTH);
  if (!trimmedName) {
    throw new CommentsStoreError('Column name cannot be empty.', 400, 'INVALID_COLUMN_NAME');
  }
  const rawOrder = typeof params.order === 'number' && Number.isFinite(params.order) ? params.order : 1;
  const safeOrder = Math.max(0, Math.min(10000, Math.floor(rawOrder)));
  const id = `col_${crypto.randomBytes(8).toString('hex')}`;
  const safeZohoWs = (params.zohoWorkspaceId || '').replace(/[^0-9]/g, '').slice(0, 64) || '0';
  const safeZohoView = (params.zohoViewId || '').replace(/[^0-9]/g, '').slice(0, 64) || '0';

  try {
    const { db } = getAdminFirestore();
    const wsRef = db.collection('workspaces').doc(workspaceId);
    const colRef = wsRef.collection('columns').doc(id);
    const wsSnap = await wsRef.get();

    const batch = db.batch();
    if (!wsSnap.exists) {
      batch.set(wsRef, {
        workspaceId,
        zohoWorkspaceId: safeZohoWs,
        zohoViewId: safeZohoView,
        ownerUid: 'app-admin',
        defaultColumnSeeded: true,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    batch.set(colRef, {
      id,
      workspaceId,
      name: trimmedName,
      order: safeOrder,
      isDefault: false,
      createdByUid: 'app-admin',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();

    const nowMs = Date.now();
    return {
      id,
      workspaceId,
      name: trimmedName,
      order: safeOrder,
      isDefault: false,
      createdByUid: 'app-admin',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  } catch (err) {
    throw mapFirestoreError(err);
  }
}

/**
 * Administrator-only: rename an existing custom column.
 */
export async function renameAdminColumn(params: {
  workspaceId: string;
  columnId: string;
  name: unknown;
}): Promise<{ id: string; name: string }> {
  const workspaceId = assertValidWorkspaceId(params.workspaceId);
  const columnId = assertValidColumnId(params.columnId);
  if (typeof params.name !== 'string') {
    throw new CommentsStoreError('Column name must be text.', 400, 'INVALID_COLUMN_NAME');
  }
  const trimmedName = params.name.trim().slice(0, MAX_COLUMN_NAME_LENGTH);
  if (!trimmedName) {
    throw new CommentsStoreError('Column name cannot be empty.', 400, 'INVALID_COLUMN_NAME');
  }

  try {
    const { db } = getAdminFirestore();
    const colRef = db.collection('workspaces').doc(workspaceId).collection('columns').doc(columnId);
    const snap = await colRef.get();
    if (!snap.exists) {
      throw new CommentsStoreError('Column not found.', 404, 'COLUMN_NOT_FOUND');
    }
    await colRef.update({
      name: trimmedName,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { id: columnId, name: trimmedName };
  } catch (err) {
    throw mapFirestoreError(err);
  }
}

/**
 * Administrator-only: delete a custom column and all of its associated cell documents.
 */
export async function deleteAdminColumnWithCells(params: {
  workspaceId: string;
  columnId: string;
}): Promise<{ deletedColumnId: string; deletedCells: number }> {
  const workspaceId = assertValidWorkspaceId(params.workspaceId);
  const columnId = assertValidColumnId(params.columnId);

  try {
    const { db } = getAdminFirestore();
    const wsRef = db.collection('workspaces').doc(workspaceId);
    const cellsSnap = await wsRef
      .collection('cells')
      .where('columnId', '==', columnId)
      .limit(MAX_CELLS_LIMIT)
      .get();

    const docs = cellsSnap.docs;
    for (let i = 0; i < docs.length; i += DELETE_BATCH_LIMIT) {
      const batch = db.batch();
      for (const docSnap of docs.slice(i, i + DELETE_BATCH_LIMIT)) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
    }

    await wsRef.collection('columns').doc(columnId).delete();
    return { deletedColumnId: columnId, deletedCells: docs.length };
  } catch (err) {
    throw mapFirestoreError(err);
  }
}

/**
 * Administrator-only live connectivity test:
 * writes, reads back, verifies, and deletes a single temporary document in the
 * (default) Firestore database on blinksign-live-sheet.
 */
export async function verifyCommentsDatabaseConnection(): Promise<{
  ok: true;
  projectId: string;
  databaseId: string;
  verifiedWrite: boolean;
  verifiedRead: boolean;
  verifiedDelete: boolean;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const docId = `verify_${token}`;
  let verifiedWrite = false;
  let verifiedRead = false;
  let verifiedDelete = false;

  try {
    const { db, projectId, databaseId } = getAdminFirestore();
    const ref = db.collection('_healthcheck').doc(docId);

    try {
      await ref.set({
        token,
        projectId,
        databaseId,
        createdAt: FieldValue.serverTimestamp(),
      });
      verifiedWrite = true;

      const snap = await ref.get();
      if (!snap.exists || String(snap.data()?.['token'] ?? '') !== token) {
        throw new CommentsStoreError(
          'Temporary verification document could not be read back with matching value.',
          500,
          'FIREBASE_VERIFY_READ_MISMATCH',
        );
      }
      verifiedRead = true;
    } finally {
      if (verifiedWrite) {
        await ref.delete();
        const afterSnap = await ref.get();
        verifiedDelete = !afterSnap.exists;
      }
    }

    return {
      ok: true,
      projectId,
      databaseId,
      verifiedWrite,
      verifiedRead,
      verifiedDelete,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    throw mapFirestoreError(err);
  }
}
