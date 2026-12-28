import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Filter,
  Loader2,
  Pencil,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import type {
  CellRange,
  CellSaveState,
  CellValue,
  IndexedDisplayRow,
  SortState,
  UnifiedColumn,
} from '../types';
import { MAX_CELL_VALUE_LENGTH } from '../utils/customColumnsStore';
import {
  formatCellDisplay,
  formatRangeLabel,
  indexToColumnLetter,
  normalizeRange,
  rangeToTsv,
} from '../utils/sheetHelpers';
import { ColumnFilterPopover } from './ColumnFilterPopover';

const ROW_HEADER_WIDTH = 56;
const LETTER_ROW_HEIGHT = 24;
const HEADER_ROW_HEIGHT = 38;
const DATA_ROW_HEIGHT = 32;

interface CellStatusEntry {
  state: CellSaveState;
  error?: string;
}

interface SpreadsheetGridProps {
  columns: UnifiedColumn[];
  allRows: CellValue[][];
  displayRows: IndexedDisplayRow[];
  columnWidths: number[];
  onResizeColumn: (colIndex: number, nextWidth: number) => void;
  onAutoFitColumn: (colIndex: number) => void;
  sortState: SortState;
  onSortColumn: (colIndex: number, direction: 'asc' | 'desc' | null) => void;
  columnTextFilters: Record<number, string>;
  columnValueFilters: Record<number, Set<string> | null>;
  onSetColumnTextFilter: (colIndex: number, value: string) => void;
  onSetColumnValueFilter: (colIndex: number, values: Set<string> | null) => void;
  onClearColumnFilter: (colIndex: number) => void;
  selection: CellRange | null;
  onSelectionChange: (range: CellRange | null) => void;
  isLoading: boolean;
  onClearAllFilters: () => void;
  hasActiveFilters: boolean;
  // Custom editable columns
  canEditCustomCells: boolean;
  cellStatuses: Record<string, CellStatusEntry>;
  onSaveCustomCell: (params: {
    columnId: string;
    recordKey: string;
    recordIdLabel: string;
    value: string;
  }) => Promise<void>;
  onRequestCommentsAuth: () => void;
  onRenameCustomColumn: (columnId: string) => void;
  onDeleteCustomColumn: (columnId: string) => void;
}

export function SpreadsheetGrid({
  columns,
  allRows,
  displayRows,
  columnWidths,
  onResizeColumn,
  onAutoFitColumn,
  sortState,
  onSortColumn,
  columnTextFilters,
  columnValueFilters,
  onSetColumnTextFilter,
  onSetColumnValueFilter,
  onClearColumnFilter,
  selection,
  onSelectionChange,
  isLoading,
  onClearAllFilters,
  hasActiveFilters,
  canEditCustomCells,
  cellStatuses,
  onSaveCustomCell,
  onRequestCommentsAuth,
  onRenameCustomColumn,
  onDeleteCustomColumn,
}: SpreadsheetGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const editInputRef = useRef<HTMLInputElement>(null);
  const editCommittedRef = useRef(false);

  const [copiedNotice, setCopiedNotice] = useState(false);
  const [filterMenu, setFilterMenu] = useState<{
    colIndex: number;
    anchorRect: DOMRect;
  } | null>(null);
  const [editingCell, setEditingCell] = useState<{
    rowIndex: number;
    colIndex: number;
    columnId: string;
    recordKey: string;
    recordIdLabel: string;
    originalValue: string;
    draftValue: string;
  } | null>(null);

  const rowVirtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DATA_ROW_HEIGHT,
    overscan: 16,
  });

  const firstCustomColIndex = useMemo(
    () => columns.findIndex((col) => col.source === 'custom'),
    [columns],
  );

  const totalTableWidth = useMemo(() => {
    const dataWidth = columns.reduce((sum, _, idx) => sum + (columnWidths[idx] ?? 150), 0);
    return ROW_HEADER_WIDTH + dataWidth;
  }, [columns, columnWidths]);

  const normalizedSelection = useMemo(
    () => (selection ? normalizeRange(selection) : null),
    [selection],
  );

  const activeColumn = useMemo(
    () => (selection ? columns[selection.start.col] ?? null : null),
    [selection, columns],
  );

  const activeCellValue = useMemo(() => {
    if (!selection) return '';
    const row = displayRows[selection.start.row];
    if (!row) return '';
    return formatCellDisplay(row.values[selection.start.col] ?? null);
  }, [selection, displayRows]);

  const rawMatrixForCopy = useMemo(
    () => displayRows.map((r) => r.values),
    [displayRows],
  );

  const copySelectionToClipboard = useCallback(async () => {
    if (!selection || displayRows.length === 0) return;
    const tsv = rangeToTsv(rawMatrixForCopy, selection);
    try {
      await navigator.clipboard.writeText(tsv);
      setCopiedNotice(true);
      window.setTimeout(() => setCopiedNotice(false), 1600);
    } catch {
      const el = document.createElement('textarea');
      el.value = tsv;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
      setCopiedNotice(true);
      window.setTimeout(() => setCopiedNotice(false), 1600);
    }
  }, [selection, displayRows.length, rawMatrixForCopy]);

  // Focus inline editor immediately when opened
  useEffect(() => {
    if (editingCell && editInputRef.current) {
      editInputRef.current.focus();
      const len = editInputRef.current.value.length;
      editInputRef.current.setSelectionRange(len, len);
    }
  }, [editingCell?.rowIndex, editingCell?.colIndex, editingCell?.columnId]);

  const startEditingCell = useCallback(
    (rowIndex: number, colIndex: number) => {
      const col = columns[colIndex];
      const row = displayRows[rowIndex];
      if (!col || !row || col.source !== 'custom' || !col.customColumnId) return;
      if (!canEditCustomCells) {
        onRequestCommentsAuth();
        return;
      }
      if (!row.recordKey) return;
      const currentVal = formatCellDisplay(row.values[colIndex] ?? null);
      editCommittedRef.current = false;
      setEditingCell({
        rowIndex,
        colIndex,
        columnId: col.customColumnId,
        recordKey: row.recordKey,
        recordIdLabel: row.recordIdLabel,
        originalValue: currentVal,
        draftValue: currentVal,
      });
      onSelectionChange({
        start: { row: rowIndex, col: colIndex },
        end: { row: rowIndex, col: colIndex },
      });
    },
    [columns, displayRows, canEditCustomCells, onRequestCommentsAuth, onSelectionChange],
  );

  const commitActiveEdit = useCallback(
    (moveNext?: 'down' | 'right') => {
      if (!editingCell || editCommittedRef.current) return;
      editCommittedRef.current = true;
      const snapshot = editingCell;
      setEditingCell(null);

      if (snapshot.draftValue !== snapshot.originalValue) {
        void onSaveCustomCell({
          columnId: snapshot.columnId,
          recordKey: snapshot.recordKey,
          recordIdLabel: snapshot.recordIdLabel,
          value: snapshot.draftValue,
        });
      }

      if (moveNext === 'down' && snapshot.rowIndex + 1 < displayRows.length) {
        const nextRow = snapshot.rowIndex + 1;
        onSelectionChange({
          start: { row: nextRow, col: snapshot.colIndex },
          end: { row: nextRow, col: snapshot.colIndex },
        });
        rowVirtualizer.scrollToIndex(nextRow, { align: 'auto' });
      } else if (moveNext === 'right' && snapshot.colIndex + 1 < columns.length) {
        const nextCol = snapshot.colIndex + 1;
        onSelectionChange({
          start: { row: snapshot.rowIndex, col: nextCol },
          end: { row: snapshot.rowIndex, col: nextCol },
        });
      }

      scrollRef.current?.focus({ preventScroll: true });
    },
    [editingCell, onSaveCustomCell, displayRows.length, columns.length, onSelectionChange, rowVirtualizer],
  );

  const cancelActiveEdit = useCallback(() => {
    editCommittedRef.current = true;
    setEditingCell(null);
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  // Global mouse up stops drag-selection
  useEffect(() => {
    const handleMouseUp = () => {
      draggingRef.current = false;
    };
    window.addEventListener('mouseup', handleMouseUp);
    return () => window.removeEventListener('mouseup', handleMouseUp);
  }, []);

  // Keyboard navigation + Ctrl/Cmd+C copy + Enter/F2 edit on custom cells
  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (editingCell) return;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
      if (selection) {
        e.preventDefault();
        void copySelectionToClipboard();
      }
      return;
    }

    if (e.key === 'Escape') {
      onSelectionChange(null);
      setFilterMenu(null);
      return;
    }

    if (!selection || displayRows.length === 0 || columns.length === 0) return;

    const { row, col } = selection.start;
    const selectedColumn = columns[col];

    if (e.key === 'F2' && selectedColumn?.source === 'custom') {
      e.preventDefault();
      startEditingCell(row, col);
      return;
    }

    let nextRow = row;
    let nextCol = col;

    switch (e.key) {
      case 'ArrowDown':
        nextRow = Math.min(displayRows.length - 1, row + 1);
        break;
      case 'ArrowUp':
        nextRow = Math.max(0, row - 1);
        break;
      case 'ArrowRight':
      case 'Tab':
        e.preventDefault();
        nextCol = Math.min(columns.length - 1, col + 1);
        break;
      case 'ArrowLeft':
        nextCol = Math.max(0, col - 1);
        break;
      case 'Enter':
        e.preventDefault();
        if (selectedColumn?.source === 'custom') {
          startEditingCell(row, col);
          return;
        }
        nextRow = Math.min(displayRows.length - 1, row + 1);
        break;
      case 'Home':
        nextCol = 0;
        break;
      case 'End':
        nextCol = columns.length - 1;
        break;
      default:
        return;
    }

    e.preventDefault();
    const coord = { row: nextRow, col: nextCol };
    onSelectionChange(
      e.shiftKey ? { start: selection.start, end: coord } : { start: coord, end: coord },
    );
    rowVirtualizer.scrollToIndex(nextRow, { align: 'auto' });
  };

  const startColumnResize = (e: ReactMouseEvent<HTMLDivElement>, colIndex: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = columnWidths[colIndex] ?? 150;

    const handleMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      onResizeColumn(colIndex, Math.max(88, Math.min(680, startWidth + delta)));
    };

    const handleUp = () => {
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', handleUp);
      document.body.style.cursor = '';
    };

    document.body.style.cursor = 'col-resize';
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', handleUp);
  };

  const handleCellMouseDown = (
    e: ReactMouseEvent<HTMLDivElement>,
    rowIndex: number,
    colIndex: number,
  ) => {
    if (e.button !== 0) return;
    if (editingCell && editingCell.rowIndex === rowIndex && editingCell.colIndex === colIndex) {
      return;
    }
    scrollRef.current?.focus({ preventScroll: true });
    if (e.shiftKey && selection) {
      onSelectionChange({ start: selection.start, end: { row: rowIndex, col: colIndex } });
    } else {
      draggingRef.current = true;
      onSelectionChange({
        start: { row: rowIndex, col: colIndex },
        end: { row: rowIndex, col: colIndex },
      });
    }
  };

  const handleCellMouseEnter = (rowIndex: number, colIndex: number) => {
    if (!draggingRef.current || !selection || editingCell) return;
    onSelectionChange({
      start: selection.start,
      end: { row: rowIndex, col: colIndex },
    });
  };

  const handleRowHeaderClick = (rowIndex: number) => {
    if (columns.length === 0) return;
    onSelectionChange({
      start: { row: rowIndex, col: 0 },
      end: { row: rowIndex, col: columns.length - 1 },
    });
    scrollRef.current?.focus({ preventScroll: true });
  };

  const handleColumnLetterClick = (colIndex: number) => {
    if (displayRows.length === 0) return;
    onSelectionChange({
      start: { row: 0, col: colIndex },
      end: { row: displayRows.length - 1, col: colIndex },
    });
    scrollRef.current?.focus({ preventScroll: true });
  };

  const activeFilterUniqueValues = useMemo(() => {
    if (!filterMenu) return { values: [] as string[], total: 0 };
    const seen = new Set<string>();
    const idx = filterMenu.colIndex;
    for (let i = 0; i < allRows.length; i++) {
      const val = formatCellDisplay(allRows[i]?.[idx] ?? null);
      seen.add(val);
    }
    const sorted = Array.from(seen).sort((a, b) => {
      if (a === '' && b !== '') return 1;
      if (b === '' && a !== '') return -1;
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    });
    return {
      values: sorted.slice(0, 200),
      total: sorted.length,
    };
  }, [filterMenu, allRows]);

  const virtualRows = rowVirtualizer.getVirtualItems();
  const headerStickyTop = LETTER_ROW_HEIGHT;
  const totalHeaderHeight = LETTER_ROW_HEIGHT + HEADER_ROW_HEIGHT;

  if (isLoading && columns.length === 0) {
    return (
      <div className="flex-1 flex flex-col bg-white overflow-hidden">
        <div className="h-8 border-b border-[#e2e5e9] bg-[#f8f9fa] flex items-center px-3 text-xs text-slate-400">
          Loading view schema from Zoho Analytics...
        </div>
        <div className="flex-1 p-4 space-y-2">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="flex gap-2">
              <div className="w-12 h-7 bg-slate-100 rounded-sm animate-pulse shrink-0" />
              {Array.from({ length: 6 }).map((__, j) => (
                <div
                  key={j}
                  className="flex-1 h-7 bg-slate-100 rounded-sm animate-pulse"
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white">
      {/* Formula / Cell Inspector Bar */}
      <div className="h-8 shrink-0 flex items-center border-b border-[#e2e5e9] bg-white text-xs">
        <div className="w-[88px] shrink-0 h-full flex items-center justify-center border-r border-[#e2e5e9] font-mono text-[11px] font-medium text-slate-700 bg-[#f8f9fa] tabular-nums select-none">
          {formatRangeLabel(selection)}
        </div>
        <div className="w-8 shrink-0 h-full flex items-center justify-center border-r border-[#e2e5e9] text-slate-400 font-serif italic text-[13px] select-none">
          fx
        </div>
        <div
          className={`flex-1 h-full flex items-center px-3 min-w-0 overflow-hidden gap-2 ${
            activeColumn?.source === 'custom' ? 'cursor-text' : ''
          }`}
          onDoubleClick={() => {
            if (selection && activeColumn?.source === 'custom') {
              startEditingCell(selection.start.row, selection.start.col);
            }
          }}
        >
          <span className="truncate font-mono text-[12px] text-slate-800 select-text">
            {selection ? activeCellValue : ''}
          </span>
          {selection && activeColumn?.source === 'custom' && !activeCellValue && (
            <span className="text-[11px] text-slate-400 truncate select-none">
              {canEditCustomCells
                ? 'Double-click cell or press Enter to add a note'
                : 'Sign in with Google to edit custom columns'}
            </span>
          )}
        </div>

        {selection && activeColumn?.source === 'custom' && (
          <button
            type="button"
            onClick={() => startEditingCell(selection.start.row, selection.start.col)}
            className="h-full px-2.5 flex items-center gap-1 border-l border-[#e2e5e9] text-[#188038] hover:bg-[#f3f8f4] transition-colors whitespace-nowrap shrink-0"
            title="Edit selected custom cell"
          >
            <Pencil className="w-3 h-3" />
            <span>Edit</span>
          </button>
        )}

        {selection && (
          <button
            type="button"
            onClick={() => void copySelectionToClipboard()}
            className="h-full px-3 flex items-center gap-1.5 border-l border-[#e2e5e9] text-slate-600 hover:text-slate-900 hover:bg-[#f8f9fa] transition-colors whitespace-nowrap shrink-0"
            title="Copy selected cells (Ctrl/Cmd + C)"
          >
            {copiedNotice ? (
              <>
                <Check className="w-3.5 h-3.5 text-[#188038]" />
                <span className="text-[#188038] font-medium">Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        )}
      </div>

      {/* Main Scrollable Virtualized Spreadsheet */}
      <div
        ref={scrollRef}
        tabIndex={0}
        onKeyDown={handleGridKeyDown}
        className="flex-1 min-h-0 overflow-auto relative bg-white focus:outline-none sheet-scroll select-none"
        role="grid"
        aria-rowcount={displayRows.length + 1}
        aria-colcount={columns.length}
      >
        <div style={{ width: `${totalTableWidth}px`, minWidth: '100%' }} className="relative">
          {/* Sticky Column Letters Row (A, B, C, ...) */}
          <div
            className="sticky top-0 z-30 flex bg-[#f8f9fa] border-b border-[#dadce0]"
            style={{ height: `${LETTER_ROW_HEIGHT}px` }}
          >
            <div
              className="sticky left-0 z-40 shrink-0 bg-[#f1f3f4] border-r border-[#dadce0]"
              style={{ width: `${ROW_HEADER_WIDTH}px`, height: `${LETTER_ROW_HEIGHT}px` }}
            />
            {columns.map((col, colIdx) => {
              const width = columnWidths[colIdx] ?? 150;
              const isColSelected =
                normalizedSelection !== null &&
                colIdx >= normalizedSelection.minCol &&
                colIdx <= normalizedSelection.maxCol;
              const isCustom = col.source === 'custom';
              const isFirstCustom = colIdx === firstCustomColIndex;
              return (
                <button
                  key={`letter_${col.key}`}
                  type="button"
                  onClick={() => handleColumnLetterClick(colIdx)}
                  style={{ width: `${width}px`, height: `${LETTER_ROW_HEIGHT}px` }}
                  className={`shrink-0 border-r border-[#e2e5e9] flex items-center justify-center font-mono text-[11px] font-medium transition-colors ${
                    isFirstCustom ? 'border-l-2 border-l-[#188038]/35' : ''
                  } ${
                    isColSelected
                      ? 'bg-[#e8f0fe] text-[#1a73e8]'
                      : isCustom
                        ? 'bg-[#f1f7f3] text-[#137333] hover:bg-[#e4f1e8]'
                        : 'bg-[#f8f9fa] text-slate-500 hover:bg-[#eef0f2]'
                  }`}
                  title={`Select column ${indexToColumnLetter(colIdx)}`}
                >
                  {indexToColumnLetter(colIdx)}
                </button>
              );
            })}
          </div>

          {/* Sticky Column Headings Row */}
          <div
            className="sticky z-30 flex bg-[#f8f9fa] border-b border-[#cfd4da]"
            style={{ top: `${headerStickyTop}px`, height: `${HEADER_ROW_HEIGHT}px` }}
          >
            <div
              className="sticky left-0 z-40 shrink-0 bg-[#f8f9fa] border-r border-[#dadce0] flex items-center justify-center font-mono text-[10px] text-slate-400"
              style={{ width: `${ROW_HEADER_WIDTH}px`, height: `${HEADER_ROW_HEIGHT}px` }}
            >
              #
            </div>
            {columns.map((col, colIdx) => {
              const width = columnWidths[colIdx] ?? 150;
              const isSorted = sortState.columnIndex === colIdx && sortState.direction !== null;
              const hasTextFilter = Boolean(columnTextFilters[colIdx]?.trim());
              const hasValueFilter = Boolean(columnValueFilters[colIdx]);
              const isFiltered = hasTextFilter || hasValueFilter;
              const isCustom = col.source === 'custom';
              const isFirstCustom = colIdx === firstCustomColIndex;

              return (
                <div
                  key={col.key}
                  style={{ width: `${width}px`, height: `${HEADER_ROW_HEIGHT}px` }}
                  className={`relative shrink-0 border-r border-[#e2e5e9] flex items-center px-2.5 gap-1 group transition-colors ${
                    isFirstCustom ? 'border-l-2 border-l-[#188038]/35' : ''
                  } ${
                    isSorted || isFiltered
                      ? 'bg-[#f1f6fd]'
                      : isCustom
                        ? 'bg-[#f3f8f4] hover:bg-[#e8f3eb]'
                        : 'bg-[#f8f9fa] hover:bg-[#f1f3f4]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (sortState.columnIndex !== colIdx) onSortColumn(colIdx, 'asc');
                      else if (sortState.direction === 'asc') onSortColumn(colIdx, 'desc');
                      else onSortColumn(colIdx, null);
                    }}
                    className="flex-1 min-w-0 flex items-center gap-1.5 text-left h-full"
                    title={
                      isCustom
                        ? `${col.name} (Custom editable column) — double-click cells to edit`
                        : `${col.name} (${col.dataType}, read-only) — click to sort`
                    }
                  >
                    {isCustom && (
                      <Pencil
                        className="w-3 h-3 text-[#188038] shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="text-[12px] font-semibold text-slate-800 truncate">
                      {col.name}
                    </span>
                    {isSorted && (
                      <span className="text-[#1a73e8] shrink-0">
                        {sortState.direction === 'asc' ? (
                          <ArrowUp className="w-3.5 h-3.5" />
                        ) : (
                          <ArrowDown className="w-3.5 h-3.5" />
                        )}
                      </span>
                    )}
                  </button>

                  {isCustom && col.customColumnId && (
                    <>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRenameCustomColumn(col.customColumnId!);
                        }}
                        className="w-5 h-5 rounded flex items-center justify-center shrink-0 text-slate-500 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-slate-200/70 hover:text-slate-800 transition-opacity"
                        aria-label={`Rename ${col.name}`}
                        title={`Rename ${col.name}`}
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteCustomColumn(col.customColumnId!);
                        }}
                        className="w-5 h-5 rounded flex items-center justify-center shrink-0 text-slate-500 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-[#fce8e6] hover:text-[#c5221f] transition-opacity"
                        aria-label={`Delete ${col.name}`}
                        title={`Delete ${col.name}`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setFilterMenu((prev) =>
                        prev?.colIndex === colIdx ? null : { colIndex: colIdx, anchorRect: rect },
                      );
                    }}
                    className={`w-6 h-6 rounded flex items-center justify-center shrink-0 transition-colors ${
                      isFiltered
                        ? 'text-[#1a73e8] bg-[#e8f0fe]'
                        : 'text-slate-400 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-slate-200/70 hover:text-slate-700'
                    }`}
                    aria-label={`Filter and sort ${col.name}`}
                    title={`Filter ${col.name}`}
                  >
                    <Filter className="w-3 h-3" />
                  </button>

                  {/* Resize handle */}
                  <div
                    onMouseDown={(e) => startColumnResize(e, colIdx)}
                    onDoubleClick={() => onAutoFitColumn(colIdx)}
                    className="w-[7px] h-full absolute -right-[3px] top-0 cursor-col-resize z-20 hover:bg-[#1a73e8]/40 active:bg-[#1a73e8]"
                    title="Drag to resize · Double-click to auto-fit"
                    role="separator"
                    aria-orientation="vertical"
                  />
                </div>
              );
            })}
          </div>

          {/* Virtualized Rows Container */}
          {displayRows.length === 0 ? (
            <div
              className="py-16 px-6 text-center text-sm text-slate-500"
              style={{ minHeight: '280px' }}
            >
              {columns.length === 0 ? (
                <p>This Zoho Analytics view currently has no columns or rows.</p>
              ) : hasActiveFilters ? (
                <div className="space-y-3">
                  <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-slate-100 text-slate-400">
                    <SlidersHorizontal className="w-5 h-5" />
                  </div>
                  <p className="text-slate-700 font-medium">No rows match the current search or filters.</p>
                  <button
                    type="button"
                    onClick={onClearAllFilters}
                    className="px-4 py-1.5 text-xs font-medium text-[#1a73e8] border border-[#dadce0] rounded-md hover:bg-[#f8f9fa] transition-colors"
                  >
                    Clear all filters
                  </button>
                </div>
              ) : (
                <p>This Zoho Analytics view returned 0 rows.</p>
              )}
            </div>
          ) : (
            <div
              className="relative"
              style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
            >
              {virtualRows.map((virtualRow) => {
                const rowIdx = virtualRow.index;
                const rowRecord = displayRows[rowIdx];
                const rowData = rowRecord.values;
                const isRowSelected =
                  normalizedSelection !== null &&
                  rowIdx >= normalizedSelection.minRow &&
                  rowIdx <= normalizedSelection.maxRow;

                return (
                  <div
                    key={rowRecord.recordKey || virtualRow.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className="flex border-b border-[#e2e5e9] bg-white hover:bg-[#f7fafd]"
                    role="row"
                    aria-rowindex={rowIdx + 2}
                  >
                    {/* Sticky Row Number */}
                    <button
                      type="button"
                      onClick={() => handleRowHeaderClick(rowIdx)}
                      style={{ width: `${ROW_HEADER_WIDTH}px` }}
                      className={`sticky left-0 z-10 shrink-0 h-full border-r border-[#dadce0] flex items-center justify-center font-mono text-[11px] tabular-nums transition-colors ${
                        isRowSelected
                          ? 'bg-[#e8f0fe] text-[#1a73e8] font-medium'
                          : 'bg-[#f8f9fa] text-slate-500 hover:bg-[#eef0f2]'
                      }`}
                    >
                      {rowIdx + 1}
                    </button>

                    {/* Cells */}
                    {columns.map((col, colIdx) => {
                      const width = columnWidths[colIdx] ?? 150;
                      const raw = rowData[col.index] ?? null;
                      const display = formatCellDisplay(raw);
                      const isNumeric = col.dataType === 'number';
                      const isCustom = col.source === 'custom' && Boolean(col.customColumnId);
                      const isFirstCustom = colIdx === firstCustomColIndex;

                      const isEditingThis =
                        editingCell !== null &&
                        editingCell.rowIndex === rowIdx &&
                        editingCell.colIndex === colIdx;

                      const statusKey =
                        isCustom && col.customColumnId && rowRecord.recordKey
                          ? `${col.customColumnId}__${rowRecord.recordKey}`
                          : null;
                      const cellStatus = statusKey ? cellStatuses[statusKey] : undefined;

                      const inRange =
                        normalizedSelection !== null &&
                        rowIdx >= normalizedSelection.minRow &&
                        rowIdx <= normalizedSelection.maxRow &&
                        colIdx >= normalizedSelection.minCol &&
                        colIdx <= normalizedSelection.maxCol;
                      const isAnchorCell =
                        selection !== null &&
                        selection.start.row === rowIdx &&
                        selection.start.col === colIdx;

                      return (
                        <div
                          key={`${rowRecord.recordKey || rowIdx}_${col.key}`}
                          onMouseDown={(e) => handleCellMouseDown(e, rowIdx, colIdx)}
                          onMouseEnter={() => handleCellMouseEnter(rowIdx, colIdx)}
                          onDoubleClick={() => {
                            if (isCustom) {
                              startEditingCell(rowIdx, colIdx);
                            }
                          }}
                          style={{ width: `${width}px` }}
                          className={`shrink-0 h-full border-r border-[#e2e5e9] flex items-center text-[12.5px] leading-none overflow-hidden relative ${
                            isFirstCustom ? 'border-l-2 border-l-[#188038]/35' : ''
                          } ${
                            isEditingThis
                              ? 'px-0 bg-white'
                              : `px-2.5 ${isCustom ? 'cursor-text' : 'cursor-cell'}`
                          } ${
                            !isEditingThis && isNumeric
                              ? 'justify-end font-mono tabular-nums text-slate-800'
                              : !isEditingThis && col.dataType === 'date'
                                ? 'justify-start font-mono tabular-nums text-slate-700'
                                : !isEditingThis && col.dataType === 'boolean'
                                  ? 'justify-center font-mono text-[11px] text-slate-700'
                                  : 'justify-start text-slate-800'
                          } ${
                            !isEditingThis && inRange
                              ? 'bg-[#e8f0fe]/60'
                              : !isEditingThis && isCustom && cellStatus?.state === 'error'
                                ? 'bg-[#fce8e6]/60'
                                : !isEditingThis && isCustom
                                  ? 'bg-[#fcfefd]'
                                  : ''
                          }`}
                          title={
                            cellStatus?.state === 'error'
                              ? `Save failed: ${cellStatus.error ?? 'Retry editing'}`
                              : display.length > 26
                                ? display
                                : isCustom
                                  ? 'Double-click to edit'
                                  : undefined
                          }
                          role="gridcell"
                        >
                          {isEditingThis ? (
                            <input
                              ref={editInputRef}
                              type="text"
                              value={editingCell.draftValue}
                              maxLength={MAX_CELL_VALUE_LENGTH}
                              onChange={(e) =>
                                setEditingCell((prev) =>
                                  prev ? { ...prev, draftValue: e.target.value } : null,
                                )
                              }
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitActiveEdit('down');
                                } else if (e.key === 'Tab') {
                                  e.preventDefault();
                                  commitActiveEdit('right');
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  cancelActiveEdit();
                                }
                              }}
                              onBlur={() => commitActiveEdit()}
                              className="w-full h-full px-2.5 text-[12.5px] text-slate-900 bg-white border-2 border-[#1a73e8] focus:outline-none select-text"
                              aria-label={`Edit ${col.name}`}
                            />
                          ) : (
                            <>
                              <span className="truncate flex-1">{display}</span>
                              {cellStatus?.state === 'saving' && (
                                <Loader2
                                  className="w-3 h-3 text-[#1a73e8] animate-spin shrink-0 ml-1"
                                  aria-label="Saving"
                                />
                              )}
                              {cellStatus?.state === 'saved' && (
                                <Check
                                  className="w-3 h-3 text-[#188038] shrink-0 ml-1"
                                  aria-label="Saved"
                                />
                              )}
                              {cellStatus?.state === 'error' && (
                                <AlertCircle
                                  className="w-3 h-3 text-[#c5221f] shrink-0 ml-1"
                                  aria-label="Save failed"
                                />
                              )}
                              {isAnchorCell && (
                                <span
                                  className="absolute inset-0 pointer-events-none border-2 border-[#1a73e8]"
                                  aria-hidden="true"
                                />
                              )}
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}

          {/* Extra vertical cushion below last row */}
          <div style={{ height: `${totalHeaderHeight > 0 ? 32 : 0}px` }} />
        </div>
      </div>

      {/* Column Filter Popover */}
      {filterMenu && columns[filterMenu.colIndex] && (
        <ColumnFilterPopover
          columnName={columns[filterMenu.colIndex].name}
          uniqueValues={activeFilterUniqueValues.values}
          totalUniqueCount={activeFilterUniqueValues.total}
          selectedValues={columnValueFilters[filterMenu.colIndex] ?? null}
          textFilter={columnTextFilters[filterMenu.colIndex] ?? ''}
          sortDirection={
            sortState.columnIndex === filterMenu.colIndex ? sortState.direction : null
          }
          isCustomColumn={columns[filterMenu.colIndex].source === 'custom'}
          onRenameColumn={
            columns[filterMenu.colIndex].customColumnId
              ? () => onRenameCustomColumn(columns[filterMenu.colIndex].customColumnId!)
              : undefined
          }
          onDeleteColumn={
            columns[filterMenu.colIndex].customColumnId
              ? () => onDeleteCustomColumn(columns[filterMenu.colIndex].customColumnId!)
              : undefined
          }
          onApplyTextFilter={(val) => onSetColumnTextFilter(filterMenu.colIndex, val)}
          onApplySelectedValues={(vals) => onSetColumnValueFilter(filterMenu.colIndex, vals)}
          onSort={(dir) => onSortColumn(filterMenu.colIndex, dir)}
          onClearAll={() => onClearColumnFilter(filterMenu.colIndex)}
          onClose={() => setFilterMenu(null)}
          anchorRect={filterMenu.anchorRect}
        />
      )}
    </div>
  );
}
