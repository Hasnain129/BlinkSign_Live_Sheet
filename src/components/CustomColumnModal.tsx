import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { MAX_COLUMN_NAME_LENGTH } from '../utils/customColumnsStore';

interface ColumnNameModalProps {
  mode: 'create' | 'rename';
  initialName?: string;
  existingNames: string[];
  submitting: boolean;
  error: string | null;
  onSubmit: (name: string) => void;
  onClose: () => void;
}

export function ColumnNameModal({
  mode,
  initialName = '',
  existingNames,
  submitting,
  error,
  onSubmit,
  onClose,
}: ColumnNameModalProps) {
  const [name, setName] = useState(initialName);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setLocalError('Enter a column name.');
      return;
    }
    if (trimmed.length > MAX_COLUMN_NAME_LENGTH) {
      setLocalError(`Column name must be ${MAX_COLUMN_NAME_LENGTH} characters or fewer.`);
      return;
    }
    const lower = trimmed.toLowerCase();
    const conflict = existingNames.some(
      (n) => n.trim().toLowerCase() === lower && n.trim().toLowerCase() !== initialName.trim().toLowerCase(),
    );
    if (conflict) {
      setLocalError('A column with that name already exists.');
      return;
    }
    setLocalError(null);
    onSubmit(trimmed);
  };

  const displayError = localError || error;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/30 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? 'Add custom column' : 'Rename custom column'}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[400px] bg-white border border-[#dadce0] rounded-xl shadow-[0_16px_40px_rgba(15,23,42,0.16)] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#e2e5e9] flex items-center justify-between bg-[#f8f9fa]">
          <h2 className="text-sm font-semibold text-slate-900">
            {mode === 'create' ? 'Add Custom Column' : 'Rename Custom Column'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 p-1 rounded"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div>
            <label
              htmlFor="custom-column-name"
              className="block text-xs font-medium text-slate-700 mb-1.5"
            >
              Column heading
            </label>
            <input
              id="custom-column-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={MAX_COLUMN_NAME_LENGTH}
              placeholder="e.g., Comments, HR Review, Action Needed"
              className="w-full h-9 px-3 text-sm bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
              autoFocus
            />
            <p className="mt-1.5 text-[11px] text-slate-500">
              Stored permanently in Firestore and kept read-only relative to Zoho Analytics.
            </p>
          </div>

          {displayError && (
            <p
              role="alert"
              className="text-xs text-[#c5221f] bg-[#fce8e6] border border-[#f6aea9] rounded-md px-3 py-2"
            >
              {displayError}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="h-8 px-3.5 text-xs font-medium text-slate-700 border border-[#dadce0] rounded-md hover:bg-[#f8f9fa]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="h-8 px-4 text-xs font-medium text-white bg-[#188038] hover:bg-[#137333] disabled:opacity-60 rounded-md"
            >
              {submitting
                ? mode === 'create'
                  ? 'Adding...'
                  : 'Renaming...'
                : mode === 'create'
                  ? 'Add Column'
                  : 'Save Name'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface DeleteColumnModalProps {
  columnName: string;
  savedCellCount: number;
  submitting: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

export function DeleteColumnModal({
  columnName,
  savedCellCount,
  submitting,
  error,
  onConfirm,
  onClose,
}: DeleteColumnModalProps) {
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/30 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Delete custom column ${columnName}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[420px] bg-white border border-[#dadce0] rounded-xl shadow-[0_16px_40px_rgba(15,23,42,0.16)] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#e2e5e9] flex items-center justify-between bg-[#f8f9fa]">
          <div className="flex items-center gap-2 text-[#c5221f]">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <h2 className="text-sm font-semibold text-slate-900">Delete Custom Column</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 p-1 rounded"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-sm text-slate-700 leading-relaxed">
            Are you sure you want to permanently delete{' '}
            <span className="font-semibold text-slate-900">&ldquo;{columnName}&rdquo;</span>?
            {savedCellCount > 0 ? (
              <>
                {' '}
                This will also remove{' '}
                <span className="font-semibold text-slate-900">
                  {savedCellCount.toLocaleString()} saved {savedCellCount === 1 ? 'entry' : 'entries'}
                </span>{' '}
                from Firestore.
              </>
            ) : (
              ' This column currently has no saved entries.'
            )}
          </p>

          <p className="text-xs text-slate-500">
            Your original Zoho Analytics data will not be affected.
          </p>

          {error && (
            <p
              role="alert"
              className="text-xs text-[#c5221f] bg-[#fce8e6] border border-[#f6aea9] rounded-md px-3 py-2"
            >
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="h-8 px-3.5 text-xs font-medium text-slate-700 border border-[#dadce0] rounded-md hover:bg-[#f8f9fa]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onConfirm}
              disabled={submitting}
              className="h-8 px-4 text-xs font-medium text-white bg-[#c5221f] hover:bg-[#a51c19] disabled:opacity-60 rounded-md"
            >
              {submitting ? 'Deleting...' : 'Delete Column'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
