import writeXlsxFile, { type Row } from 'write-excel-file/browser';
import type { CellValue, SheetColumn } from '../types';

export async function downloadExcel(
  columns: SheetColumn[],
  rows: CellValue[][],
  filenameBase: string,
  columnWidths?: number[],
): Promise<void> {
  const headerRow: Row = columns.map((col) => ({
    value: col.name,
    type: String,
    fontWeight: 'bold',
    backgroundColor: '#F3F4F6',
    borderColor: '#D1D5DB',
  }));

  const dataRows: Row[] = rows.map((row) =>
    columns.map((col) => {
      const raw = row[col.index] ?? null;
      if (raw === null || raw === undefined || raw === '') {
        return null;
      }
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return { value: raw, type: Number };
      }
      if (typeof raw === 'boolean') {
        return { value: raw, type: Boolean };
      }
      if (col.dataType === 'number') {
        const cleaned = String(raw).replace(/,/g, '').trim();
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) {
          const parsed = Number(cleaned);
          if (Number.isFinite(parsed)) {
            return { value: parsed, type: Number };
          }
        }
      }
      return { value: String(raw), type: String };
    }),
  );

  const sheetColumns = columns.map((col, idx) => {
    const px = columnWidths?.[idx] ?? 150;
    return {
      width: Math.max(12, Math.min(60, Math.round(px / 7.5))),
    };
  });

  await writeXlsxFile(
    [headerRow, ...dataRows],
    {
      columns: sheetColumns,
      sheet: 'Zoho Live Data',
      stickyRowsCount: 1,
    },
    {
      fontFamily: 'Calibri',
      fontSize: 11,
    },
  ).toFile(`${filenameBase}.xlsx`);
}
