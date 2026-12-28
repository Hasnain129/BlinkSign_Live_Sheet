import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  CustomCellDoc,
  CustomColumnDef,
  WorkspaceInviteDoc,
  WorkspaceMemberDoc,
} from '../types';

// Validation constraints synchronized verbatim with firebase-blueprint.json & firestore.rules
export const MAX_COLUMN_NAME_LENGTH = 80;
export const MAX_CELL_VALUE_LENGTH = 4000;
export const MAX_COLUMN_ID_LENGTH = 60;
export const MAX_RECORD_ID_LABEL_LENGTH = 128;
export const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const INVITE_KEY_PATTERN = /^[a-z0-9_]+$/;
export const BOOTSTRAPPED_ADMIN_EMAIL = 'hasnain@blinkswag.com';
export const DEFAULT_COMMENTS_COLUMN_ID = 'default_comments';

export function getAnnotationWorkspaceId(zohoWorkspaceId: string, zohoViewId: string): string {
  const safeWs = (zohoWorkspaceId || '1700113000001852001').replace(/[^0-9]/g, '');
  const safeView = (zohoViewId || '1700113000087725444').replace(/[^0-9]/g, '');
  return `zoho_${safeWs}_${safeView}`.slice(0, 128);
}

export function normalizedEmailKey(email: string): string {
  return email.trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
}

export function isBootstrappedAdminEmail(email: string | null | undefined): boolean {
  return Boolean(email && email.trim().toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL);
}

function timestampToMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return Date.now();
}

function generateColumnId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `col_${hex}`.slice(0, MAX_COLUMN_ID_LENGTH);
}

export function buildCellDocId(columnId: string, recordKey: string): string {
  return `${columnId}__${recordKey}`;
}

/**
 * Ensures the workspace document, current member record, and default "Comments" column
 * exist atomically. Seed flag guarantees "Comments" is created at most once.
 */
export async function ensureWorkspaceInitialized(params: {
  workspaceId: string;
  zohoWorkspaceId: string;
  zohoViewId: string;
  uid: string;
  email: string;
}): Promise<{ isAdmin: boolean }> {
  const { workspaceId, zohoWorkspaceId, zohoViewId, uid, email } = params;
  const workspaceRef = doc(db, 'workspaces', workspaceId);
  const memberRef = doc(db, 'workspaces', workspaceId, 'members', uid);
  const isBootstrapped = isBootstrappedAdminEmail(email);

  let workspaceExists = false;
  try {
    const wsSnap = await getDoc(workspaceRef);
    workspaceExists = wsSnap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `workspaces/${workspaceId}`);
  }

  if (!workspaceExists) {
    if (!isBootstrapped) {
      throw new Error(
        `This annotation workspace has not been initialized yet. Ask ${BOOTSTRAPPED_ADMIN_EMAIL} to sign in once first.`,
      );
    }
    const batch = writeBatch(db);
    batch.set(workspaceRef, {
      workspaceId,
      zohoWorkspaceId,
      zohoViewId,
      ownerUid: uid,
      defaultColumnSeeded: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(memberRef, {
      uid,
      workspaceId,
      email: email.trim().toLowerCase(),
      role: 'admin',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'workspaces', workspaceId, 'columns', DEFAULT_COMMENTS_COLUMN_ID), {
      id: DEFAULT_COMMENTS_COLUMN_ID,
      workspaceId,
      name: 'Comments',
      order: 0,
      isDefault: true,
      createdByUid: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspaceId}`);
    }
    return { isAdmin: true };
  }

  // Ensure the signed-in member has a member profile doc
  try {
    const memberSnap = await getDoc(memberRef);
    if (memberSnap.exists()) {
      const role = memberSnap.data()?.['role'];
      return { isAdmin: isBootstrapped || role === 'admin' };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `workspaces/${workspaceId}/members/${uid}`);
  }

  // Create member record for bootstrapped admin or invited user
  const role: 'admin' | 'editor' = isBootstrapped ? 'admin' : 'editor';
  try {
    await setDoc(memberRef, {
      uid,
      workspaceId,
      email: email.trim().toLowerCase(),
      role,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `workspaces/${workspaceId}/members/${uid}`);
  }

  return { isAdmin: role === 'admin' || isBootstrapped };
}

export function subscribeCustomColumns(
  workspaceId: string,
  onData: (columns: CustomColumnDef[]) => void,
  onError: (message: string) => void,
): Unsubscribe {
  const path = `workspaces/${workspaceId}/columns`;
  const q = query(
    collection(db, path),
    where('workspaceId', '==', workspaceId),
    limit(100),
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: CustomColumnDef[] = snapshot.docs.map((snap) => {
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
      list.sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
        return a.id.localeCompare(b.id);
      });
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped.message : String(wrapped));
      }
    },
  );
}

export function subscribeCustomCells(
  workspaceId: string,
  onData: (cellsByKey: Map<string, CustomCellDoc>) => void,
  onError: (message: string) => void,
): Unsubscribe {
  const path = `workspaces/${workspaceId}/cells`;
  const q = query(
    collection(db, path),
    where('workspaceId', '==', workspaceId),
    limit(5000),
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const map = new Map<string, CustomCellDoc>();
      for (const snap of snapshot.docs) {
        const d = snap.data();
        const cellId = String(d['cellId'] ?? snap.id);
        map.set(cellId, {
          cellId,
          workspaceId: String(d['workspaceId'] ?? workspaceId),
          columnId: String(d['columnId'] ?? ''),
          recordKey: String(d['recordKey'] ?? ''),
          recordIdLabel: String(d['recordIdLabel'] ?? ''),
          value: String(d['value'] ?? ''),
          updatedByUid: String(d['updatedByUid'] ?? ''),
          createdAtMs: timestampToMs(d['createdAt']),
          updatedAtMs: timestampToMs(d['updatedAt']),
        });
      }
      onData(map);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped.message : String(wrapped));
      }
    },
  );
}

export async function createCustomColumn(params: {
  workspaceId: string;
  name: string;
  order: number;
  uid: string;
}): Promise<string> {
  const trimmedName = params.name.trim().slice(0, MAX_COLUMN_NAME_LENGTH);
  if (!trimmedName) {
    throw new Error('Column name cannot be empty.');
  }
  const safeOrder = Math.max(0, Math.min(10000, params.order));
  const id = generateColumnId();
  const path = `workspaces/${params.workspaceId}/columns/${id}`;
  try {
    await setDoc(doc(db, 'workspaces', params.workspaceId, 'columns', id), {
      id,
      workspaceId: params.workspaceId,
      name: trimmedName,
      order: safeOrder,
      isDefault: false,
      createdByUid: params.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function renameCustomColumn(params: {
  workspaceId: string;
  columnId: string;
  name: string;
}): Promise<void> {
  const trimmedName = params.name.trim().slice(0, MAX_COLUMN_NAME_LENGTH);
  if (!trimmedName) {
    throw new Error('Column name cannot be empty.');
  }
  const path = `workspaces/${params.workspaceId}/columns/${params.columnId}`;
  try {
    await updateDoc(doc(db, 'workspaces', params.workspaceId, 'columns', params.columnId), {
      name: trimmedName,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCustomColumnWithCells(params: {
  workspaceId: string;
  columnId: string;
  cellIds: string[];
}): Promise<void> {
  const { workspaceId, columnId, cellIds } = params;
  const BATCH_LIMIT = 450;

  try {
    // Delete associated cell documents in safe chunks first
    for (let i = 0; i < cellIds.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db);
      const slice = cellIds.slice(i, i + BATCH_LIMIT);
      for (const cellId of slice) {
        batch.delete(doc(db, 'workspaces', workspaceId, 'cells', cellId));
      }
      await batch.commit();
    }

    await deleteDoc(doc(db, 'workspaces', workspaceId, 'columns', columnId));
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.DELETE,
      `workspaces/${workspaceId}/columns/${columnId}`,
    );
  }
}

export async function saveCustomCellValue(params: {
  workspaceId: string;
  columnId: string;
  recordKey: string;
  recordIdLabel: string;
  value: string;
  uid: string;
  existingCell?: CustomCellDoc;
}): Promise<'saved' | 'deleted' | 'noop'> {
  const { workspaceId, columnId, recordKey, recordIdLabel, value, uid, existingCell } = params;
  const safeValue = value.slice(0, MAX_CELL_VALUE_LENGTH);
  const cellId = buildCellDocId(columnId, recordKey);
  const safeLabel = recordIdLabel.slice(0, MAX_RECORD_ID_LABEL_LENGTH);
  const cellRef = doc(db, 'workspaces', workspaceId, 'cells', cellId);
  const path = `workspaces/${workspaceId}/cells/${cellId}`;

  if (!ID_PATTERN.test(cellId) || !ID_PATTERN.test(columnId) || !ID_PATTERN.test(recordKey)) {
    throw new Error('Invalid record identifier format.');
  }

  // Delete blank docs to save storage & quota
  if (safeValue.trim() === '') {
    if (!existingCell) return 'noop';
    try {
      await deleteDoc(cellRef);
      return 'deleted';
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
    }
  }

  // Skip no-op writes
  if (existingCell && existingCell.value === safeValue) {
    return 'noop';
  }

  if (existingCell) {
    try {
      await updateDoc(cellRef, {
        value: safeValue,
        recordIdLabel: safeLabel,
        updatedByUid: uid,
        updatedAt: serverTimestamp(),
      });
      return 'saved';
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }

  try {
    await setDoc(cellRef, {
      cellId,
      workspaceId,
      columnId,
      recordKey,
      recordIdLabel: safeLabel,
      value: safeValue,
      updatedByUid: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return 'saved';
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export function subscribeWorkspaceMembers(
  workspaceId: string,
  onData: (members: WorkspaceMemberDoc[]) => void,
  onError: (message: string) => void,
): Unsubscribe {
  const path = `workspaces/${workspaceId}/members`;
  const q = query(collection(db, path), where('workspaceId', '==', workspaceId), limit(100));
  return onSnapshot(
    q,
    (snapshot) => {
      onData(
        snapshot.docs.map((snap) => {
          const d = snap.data();
          return {
            uid: String(d['uid'] ?? snap.id),
            workspaceId: String(d['workspaceId'] ?? workspaceId),
            email: String(d['email'] ?? ''),
            role: d['role'] === 'admin' ? 'admin' : 'editor',
            createdAtMs: timestampToMs(d['createdAt']),
            updatedAtMs: timestampToMs(d['updatedAt']),
          };
        }),
      );
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped.message : String(wrapped));
      }
    },
  );
}

export function subscribeWorkspaceInvites(
  workspaceId: string,
  onData: (invites: WorkspaceInviteDoc[]) => void,
  onError: (message: string) => void,
): Unsubscribe {
  const path = `workspaces/${workspaceId}/invites`;
  const q = query(collection(db, path), where('workspaceId', '==', workspaceId), limit(100));
  return onSnapshot(
    q,
    (snapshot) => {
      onData(
        snapshot.docs.map((snap) => {
          const d = snap.data();
          return {
            inviteId: String(d['inviteId'] ?? snap.id),
            workspaceId: String(d['workspaceId'] ?? workspaceId),
            email: String(d['email'] ?? ''),
            role: d['role'] === 'admin' ? 'admin' : 'editor',
            createdByUid: String(d['createdByUid'] ?? ''),
            createdAtMs: timestampToMs(d['createdAt']),
            updatedAtMs: timestampToMs(d['updatedAt']),
          };
        }),
      );
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped.message : String(wrapped));
      }
    },
  );
}

export async function addWorkspaceInvite(params: {
  workspaceId: string;
  email: string;
  role: 'admin' | 'editor';
  createdByUid: string;
}): Promise<void> {
  const normalizedEmail = params.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail) || normalizedEmail.length > 254) {
    throw new Error('Enter a valid email address.');
  }
  const inviteId = normalizedEmailKey(normalizedEmail);
  if (!INVITE_KEY_PATTERN.test(inviteId) || inviteId.length > 128) {
    throw new Error('Email could not be converted to a valid invite key.');
  }
  const path = `workspaces/${params.workspaceId}/invites/${inviteId}`;
  try {
    await setDoc(doc(db, 'workspaces', params.workspaceId, 'invites', inviteId), {
      inviteId,
      workspaceId: params.workspaceId,
      email: normalizedEmail,
      role: params.role,
      createdByUid: params.createdByUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function removeWorkspaceInvite(workspaceId: string, inviteId: string): Promise<void> {
  const path = `workspaces/${workspaceId}/invites/${inviteId}`;
  try {
    await deleteDoc(doc(db, 'workspaces', workspaceId, 'invites', inviteId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function removeWorkspaceMember(workspaceId: string, memberUid: string): Promise<void> {
  const path = `workspaces/${workspaceId}/members/${memberUid}`;
  try {
    await deleteDoc(doc(db, 'workspaces', workspaceId, 'members', memberUid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
