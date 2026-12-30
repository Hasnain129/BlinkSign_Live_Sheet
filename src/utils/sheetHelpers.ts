import type { CellRange, CellValue, ColumnDataType, SheetColumn } from '../types';

/**
 * Convert a 0-based column index to Excel-style letters: 0 -> A, 25 -> Z, 26 -> AA.
 */
export function indexToColumnLetter(index: number): string {
  let n = index;
  let result = '';
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

export function formatCellDisplay(value: CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

/**
 * Returns the trimmed original URL string when the cell holds a single valid HTTP/HTTPS URL
 * (preserving query parameters and hash fragments verbatim), or null for empty/invalid/unsafe values.
 */
export function parseHttpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function formatSyncTimestamp(isoString: string | null, timeZone?: string): string {
  if (!isoString) return 'Never';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(date);
  }
}

export function compareCellValues(
  a: CellValue,
  b: CellValue,
  dataType: ColumnDataType,
): number {
  const aEmpty = a === null || a === undefined || a === '';
  const bEmpty = b === null || b === undefined || b === '';
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1; // Always sort empty cells last
  if (bEmpty) return -1;

  if (dataType === 'number') {
    const numA = typeof a === 'number' ? a : Number(String(a).replace(/,/g, ''));
    const numB = typeof b === 'number' ? b : Number(String(b).replace(/,/g, ''));
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
      return numA - numB;
    }
  }

  if (dataType === 'date') {
    const timeA = Date.parse(String(a));
    const timeB = Date.parse(String(b));
    if (Number.isFinite(timeA) && Number.isFinite(timeB)) {
      return timeA - timeB;
    }
  }

  if (dataType === 'boolean') {
    const boolA = a === true || String(a).toLowerCase() === 'true';
    const boolB = b === true || String(b).toLowerCase() === 'true';
    return Number(boolA) - Number(boolB);
  }

  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

export function normalizeRange(range: CellRange): {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
} {
  return {
    minRow: Math.min(range.start.row, range.end.row),
    maxRow: Math.max(range.start.row, range.end.row),
    minCol: Math.min(range.start.col, range.end.col),
    maxCol: Math.max(range.start.col, range.end.col),
  };
}

export function formatRangeLabel(range: CellRange | null): string {
  if (!range) return '—';
  const startLabel = `${indexToColumnLetter(range.start.col)}${range.start.row + 1}`;
  const endLabel = `${indexToColumnLetter(range.end.col)}${range.end.row + 1}`;
  if (startLabel === endLabel) return startLabel;
  return `${startLabel}:${endLabel}`;
}

export function rangeToTsv(rows: CellValue[][], range: CellRange): string {
  const { minRow, maxRow, minCol, maxCol } = normalizeRange(range);
  const lines: string[] = [];
  for (let r = minRow; r <= maxRow; r++) {
    const row = rows[r];
    if (!row) continue;
    const cells: string[] = [];
    for (let c = minCol; c <= maxCol; c++) {
      const val = formatCellDisplay(row[c] ?? null);
      cells.push(val.replace(/\t/g, ' ').replace(/\r?\n/g, ' '));
    }
    lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}

function escapeCsvCell(value: CellValue): string {
  const str = formatCellDisplay(value);
  // Protect formula injection in spreadsheet apps while preserving numbers
  const needsQuote = /[",\r\n]/.test(str);
  const safe = str.replace(/"/g, '""');
  return needsQuote ? `"${safe}"` : safe;
}

export function downloadCsv(
  columns: SheetColumn[],
  rows: CellValue[][],
  filenameBase: string,
): void {
  const headerLine = columns.map((c) => escapeCsvCell(c.name)).join(',');
  const dataLines = rows.map((row) =>
    columns.map((_, colIdx) => escapeCsvCell(row[colIdx] ?? null)).join(','),
  );
  const csvContent = `\uFEFF${headerLine}\r\n${dataLines.join('\r\n')}`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${filenameBase}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export function inferDefaultColumnWidth(
  col: SheetColumn,
  rows: CellValue[][],
): number {
  const sampleCount = Math.min(rows.length, 60);
  let maxLen = Math.max(col.name.length, 6);
  for (let i = 0; i < sampleCount; i++) {
    const val = formatCellDisplay(rows[i]?.[col.index] ?? null);
    if (val.length > maxLen) maxLen = val.length;
  }
  // Rough px per char plus padding, bounded cleanly
  const estimated = Math.round(maxLen * 7.8 + 42);
  return Math.max(108, Math.min(estimated, 320));
}

export function getSyncMethodLabel(method: string): string {
  switch (method) {
    case 'async-bulk-json':
      return 'Bulk Export API v2 (JSON)';
    case 'async-bulk-matrix':
      return 'Bulk Export API v2 (matrix)';
    case 'async-bulk-csv':
      return 'Bulk Export API v2 (CSV)';
    case 'sync-matrix':
      return 'Direct API v2 (matrix)';
    case 'sync-csv':
      return 'Direct API v2 (CSV)';
    default:
      return 'Direct API v2 (JSON)';
  }
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'zoho-live-sheet';
}
