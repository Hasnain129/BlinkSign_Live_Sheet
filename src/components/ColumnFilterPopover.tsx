import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownAZ, ArrowUpZA, Check, Pencil, Search, Trash2, X } from 'lucide-react';
import type { SortDirection } from '../types';

interface ColumnFilterPopoverProps {
  columnName: string;
  uniqueValues: string[];
  totalUniqueCount: number;
  selectedValues: Set<string> | null;
  textFilter: string;
  sortDirection: SortDirection;
  isCustomColumn?: boolean;
  onRenameColumn?: () => void;
  onDeleteColumn?: () => void;
  onApplyTextFilter: (value: string) => void;
  onApplySelectedValues: (values: Set<string> | null) => void;
  onSort: (direction: 'asc' | 'desc') => void;
  onClearAll: () => void;
  onClose: () => void;
  anchorRect: DOMRect;
}

export function ColumnFilterPopover({
  columnName,
  uniqueValues,
  totalUniqueCount,
  selectedValues,
  textFilter,
  sortDirection,
  isCustomColumn = false,
  onRenameColumn,
  onDeleteColumn,
  onApplyTextFilter,
  onApplySelectedValues,
  onSort,
  onClearAll,
  onClose,
  anchorRect,
}: ColumnFilterPopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [searchValue, setSearchValue] = useState(textFilter);
  const [draftSelection, setDraftSelection] = useState<Set<string>>(() => {
    if (selectedValues) return new Set(selectedValues);
    return new Set(uniqueValues);
  });

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const filteredUniqueValues = useMemo(() => {
    const q = searchValue.trim().toLowerCase();
    if (!q) return uniqueValues;
    return uniqueValues.filter((val) => {
      const display = val === '' ? '(blank)' : val.toLowerCase();
      return display.includes(q);
    });
  }, [uniqueValues, searchValue]);

  const popoverWidth = 264;
  const viewportWidth = window.innerWidth;
  const left = Math.max(8, Math.min(anchorRect.left, viewportWidth - popoverWidth - 12));
  const top = Math.min(anchorRect.bottom + 4, window.innerHeight - 380);

  const toggleValue = (val: string) => {
    setDraftSelection((prev) => {
      const next = new Set(prev);
      if (next.has(val)) next.delete(val);
      else next.add(val);
      return next;
    });
  };

  const handleSelectAll = () => {
    setDraftSelection(new Set(filteredUniqueValues));
  };

  const handleClearSelection = () => {
    setDraftSelection(new Set());
  };

  const handleApply = () => {
    onApplyTextFilter(searchValue.trim());
    if (draftSelection.size === uniqueValues.length && uniqueValues.length > 0) {
      onApplySelectedValues(null);
    } else if (selectedValues === null && draftSelection.size === uniqueValues.length) {
      onApplySelectedValues(null);
    } else {
      onApplySelectedValues(new Set(draftSelection));
    }
    onClose();
  };

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={`Filter column ${columnName}`}
      style={{ top: `${Math.max(8, top)}px`, left: `${left}px`, width: `${popoverWidth}px` }}
      className="fixed z-50 bg-white border border-[#d0d7de] rounded-lg shadow-[0_8px_24px_rgba(15,23,42,0.12)] text-xs text-slate-800 overflow-hidden"
    >
      <div className="flex items-center justify-between px-3 py-2 bg-[#f8f9fa] border-b border-[#e2e5e9]">
        <span className="font-semibold text-slate-900 truncate pr-2">{columnName}</span>
        <button
          type="button"
          onClick={onClose}
          className="text-slate-500 hover:text-slate-800 p-0.5 rounded"
          aria-label="Close filter menu"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="p-1.5 border-b border-[#e2e5e9] space-y-0.5">
        <button
          type="button"
          onClick={() => {
            onSort('asc');
            onClose();
          }}
          className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left transition-colors ${
            sortDirection === 'asc'
              ? 'bg-[#e8f0fe] text-[#1a73e8] font-medium'
              : 'hover:bg-slate-100 text-slate-700'
          }`}
        >
          <ArrowDownAZ className="w-3.5 h-3.5 shrink-0" />
          Sort A to Z (ascending)
        </button>
        <button
          type="button"
          onClick={() => {
            onSort('desc');
            onClose();
          }}
          className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left transition-colors ${
            sortDirection === 'desc'
              ? 'bg-[#e8f0fe] text-[#1a73e8] font-medium'
              : 'hover:bg-slate-100 text-slate-700'
          }`}
        >
          <ArrowUpZA className="w-3.5 h-3.5 shrink-0" />
          Sort Z to A (descending)
        </button>
      </div>

      {isCustomColumn && (onRenameColumn || onDeleteColumn) && (
        <div className="p-1.5 border-b border-[#e2e5e9] space-y-0.5 bg-[#f8fbf9]">
          {onRenameColumn && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onRenameColumn();
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-slate-700 hover:bg-slate-200/60 transition-colors"
            >
              <Pencil className="w-3.5 h-3.5 shrink-0 text-[#188038]" />
              Rename column
            </button>
          )}
          {onDeleteColumn && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onDeleteColumn();
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-[#c5221f] hover:bg-[#fce8e6] transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              Delete column
            </button>
          )}
        </div>
      )}

      <div className="p-2.5 border-b border-[#e2e5e9]">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchValue}
            onChange={(e) => setSearchValue(e.target.value)}
            placeholder="Search or filter text..."
            className="w-full h-8 pl-8 pr-2.5 text-xs bg-white border border-[#d0d7de] rounded text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8]"
            autoFocus
          />
        </div>
        <div className="flex items-center justify-between mt-2 text-[11px]">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSelectAll}
              className="text-[#1a73e8] hover:underline font-medium"
            >
              Select all
            </button>
            <span className="text-slate-300">·</span>
            <button
              type="button"
              onClick={handleClearSelection}
              className="text-[#1a73e8] hover:underline font-medium"
            >
              Clear
            </button>
          </div>
          {totalUniqueCount > uniqueValues.length && (
            <span className="text-slate-400">Top {uniqueValues.length}</span>
          )}
        </div>
      </div>

      <div className="max-h-44 overflow-y-auto p-1.5 space-y-0.5 sheet-scroll">
        {filteredUniqueValues.length === 0 ? (
          <p className="py-4 text-center text-slate-400">No matching values</p>
        ) : (
          filteredUniqueValues.map((val) => {
            const checked = draftSelection.has(val);
            const display = val === '' ? '(Blank)' : val;
            return (
              <button
                key={val === '' ? '__BLANK__' : val}
                type="button"
                onClick={() => toggleValue(val)}
                className="w-full flex items-center gap-2 px-2 py-1 rounded hover:bg-slate-100 text-left"
              >
                <span
                  className={`w-3.5 h-3.5 rounded-[3px] border flex items-center justify-center shrink-0 ${
                    checked
                      ? 'bg-[#188038] border-[#188038] text-white'
                      : 'border-slate-300 bg-white'
                  }`}
                >
                  {checked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                </span>
                <span className={`truncate ${val === '' ? 'italic text-slate-400' : 'text-slate-700'}`}>
                  {display}
                </span>
              </button>
            );
          })
        )}
      </div>

      <div className="flex items-center justify-between px-2.5 py-2 bg-[#f8f9fa] border-t border-[#e2e5e9]">
        <button
          type="button"
          onClick={() => {
            onClearAll();
            onClose();
          }}
          className="text-slate-600 hover:text-slate-900 px-2 py-1 rounded hover:bg-slate-200/60 font-medium"
        >
          Reset
        </button>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 text-slate-600 hover:text-slate-900 rounded hover:bg-slate-200/60"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleApply}
            className="px-3 py-1 bg-[#188038] hover:bg-[#137333] text-white font-medium rounded transition-colors"
          >
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}
