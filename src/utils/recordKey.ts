import type { CellValue, SheetColumn } from '../types';

export interface RowKeyResolution {
  recordKeys: string[];
  recordIdLabels: string[];
  strategyLabel: string;
  sourceColumnName: string | null;
}

const UNIQUE_ID_PRIORITY_PATTERNS: RegExp[] = [
  /^attendance[_\s-]*id$/,
  /^record[_\s-]*id$/,
  /^row[_\s-]*id$/,
  /^entry[_\s-]*id$/,
  /^log[_\s-]*id$/,
  /^zoho[_\s-]*id$/,
  /^id$/,
  /^uuid$/,
  /^guid$/,
  /_id$/,
  /\bid\b/,
];

function normalizeHeader(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeCellForKey(value: CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value).trim();
}

function sanitizeLabel(raw: string): string {
  // Never emit email addresses into shared cell labels
  if (raw.includes('@')) return 'record';
  const cleaned = raw.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 64);
  return cleaned || 'record';
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function isColumnStrictlyUnique(rows: CellValue[][], colIndex: number): boolean {
  if (rows.length === 0) return false;
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const val = normalizeCellForKey(rows[i]?.[colIndex] ?? null);
    if (!val || seen.has(val)) return false;
    seen.add(val);
  }
  return true;
}

function findUniqueIdColumn(columns: SheetColumn[], rows: CellValue[][]): SheetColumn | null {
  if (rows.length === 0) return null;

  // First check columns whose name matches common unique ID patterns in priority order
  for (const pattern of UNIQUE_ID_PRIORITY_PATTERNS) {
    const candidate = columns.find((col) => pattern.test(normalizeHeader(col.name)));
    if (candidate && isColumnStrictlyUnique(rows, candidate.index)) {
      return candidate;
    }
  }

  return null;
}

function isCompositeCandidateColumn(col: SheetColumn): boolean {
  const header = normalizeHeader(col.name);
  return (
    /id|code|number|no\b|emp|employee|date|time|day|shift|check|punch|name|email|user|department/.test(
      header,
    )
  );
}

/**
 * Generates stable, collision-free SHA-256 record keys for every Zoho row.
 * Never keys comments by row number or spreadsheet sort/filter position.
 */
export async function computeRowRecordKeys(
  columns: SheetColumn[],
  rows: CellValue[][],
): Promise<RowKeyResolution> {
  if (rows.length === 0) {
    return {
      recordKeys: [],
      recordIdLabels: [],
      strategyLabel: 'No rows loaded',
      sourceColumnName: null,
    };
  }

  // Strategy 1: A verified, non-empty, 100% unique Zoho ID column
  const uniqueCol = findUniqueIdColumn(columns, rows);
  if (uniqueCol) {
    const normalizedName = normalizeHeader(uniqueCol.name);
    const keys = await Promise.all(
      rows.map(async (row) => {
        const val = normalizeCellForKey(row[uniqueCol.index] ?? null);
        return sha256Hex(`zoho-id-v1|${normalizedName}|${val}`);
      }),
    );
    const labels = rows.map((row) => {
      const val = normalizeCellForKey(row[uniqueCol.index] ?? null);
      return `id:${sanitizeLabel(val)}`.slice(0, 128);
    });
    return {
      recordKeys: keys,
      recordIdLabels: labels,
      strategyLabel: `Unique ID column: "${uniqueCol.name}"`,
      sourceColumnName: uniqueCol.name,
    };
  }

  // Strategy 2: Deterministic composite signature using sorted column names so column reordering never breaks keys
  const sortedCols = [...columns].sort((a, b) =>
    normalizeHeader(a.name).localeCompare(normalizeHeader(b.name)),
  );
  const candidateCols = sortedCols.filter(isCompositeCandidateColumn);

  // Check if identity/date/name columns alone form a 100% unique composite key
  let signatureCols = sortedCols;
  let strategyLabel = 'Canonical full-row signature';
  if (candidateCols.length >= 2) {
    const seen = new Set<string>();
    let allUnique = true;
    for (let i = 0; i < rows.length; i++) {
      const sig = candidateCols
        .map((c) => `${normalizeHeader(c.name)}=${normalizeCellForKey(rows[i]?.[c.index] ?? null)}`)
        .join('\x1f');
      if (seen.has(sig)) {
        allUnique = false;
        break;
      }
      seen.add(sig);
    }
    if (allUnique) {
      signatureCols = candidateCols;
      strategyLabel = `Composite key (${candidateCols.map((c) => c.name).slice(0, 3).join(', ')}${
        candidateCols.length > 3 ? ` +${candidateCols.length - 3}` : ''
      })`;
    }
  }

  // Compute canonical signature per row, disambiguating true byte-identical duplicates deterministically
  const occurrenceCounter = new Map<string, number>();
  const rawSignatures = rows.map((row) => {
    const base = signatureCols
      .map((c) => `${normalizeHeader(c.name)}=${normalizeCellForKey(row[c.index] ?? null)}`)
      .join('\x1f');
    const count = occurrenceCounter.get(base) ?? 0;
    occurrenceCounter.set(base, count + 1);
    return count === 0 ? `zoho-sig-v1|${base}` : `zoho-sig-v1|${base}#dup${count}`;
  });

  const keys = await Promise.all(rawSignatures.map((sig) => sha256Hex(sig)));
  const labels = keys.map((hash) => `sig:${hash.slice(0, 12)}`);

  return {
    recordKeys: keys,
    recordIdLabels: labels,
    strategyLabel,
    sourceColumnName: null,
  };
}
