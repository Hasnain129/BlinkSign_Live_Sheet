// Shared validation constants & deterministic ID helpers synchronized with server/commentsStore.ts
export const MAX_COLUMN_NAME_LENGTH = 80;
export const MAX_CELL_VALUE_LENGTH = 4000;
export const MAX_COLUMN_ID_LENGTH = 60;
export const MAX_RECORD_ID_LABEL_LENGTH = 128;
export const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const DEFAULT_COMMENTS_COLUMN_ID = 'default_comments';

export function getAnnotationWorkspaceId(zohoWorkspaceId: string, zohoViewId: string): string {
  const safeWs = (zohoWorkspaceId || '1700113000001852001').replace(/[^0-9]/g, '');
  const safeView = (zohoViewId || '1700113000087725444').replace(/[^0-9]/g, '');
  return `zoho_${safeWs}_${safeView}`.slice(0, 128);
}

export function buildCellDocId(columnId: string, recordKey: string): string {
  return `${columnId}__${recordKey}`;
}
