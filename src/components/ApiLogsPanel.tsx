import { Trash2, X } from 'lucide-react';
import type { SanitizedApiLogEntry } from '../types';

interface ApiLogsPanelProps {
  logs: SanitizedApiLogEntry[];
  onClear: () => void;
  onClose: () => void;
}

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function ApiLogsPanel({ logs, onClear, onClose }: ApiLogsPanelProps) {
  return (
    <div
      className="shrink-0 border-t border-[#d0d7de] bg-[#fcfcfd] flex flex-col max-h-[240px]"
      role="region"
      aria-label="Sanitized API logs"
    >
      <div className="h-9 shrink-0 px-4 border-b border-[#e2e5e9] bg-[#f8f9fa] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-semibold text-slate-800">API Logs</span>
          <span className="text-slate-400">·</span>
          <span className="text-slate-500">
            Sanitized Zoho Bulk Export requests (secrets redacted)
          </span>
        </div>
        <div className="flex items-center gap-2">
          {logs.length > 0 && (
            <button
              type="button"
              onClick={onClear}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 rounded hover:bg-slate-200/60"
            >
              <Trash2 className="w-3 h-3" />
              Clear
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="text-slate-500 hover:text-slate-900 p-1 rounded hover:bg-slate-200/60"
            aria-label="Close API logs"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-2 font-mono text-[11px] sheet-scroll">
        {logs.length === 0 ? (
          <p className="py-6 text-center font-sans text-xs text-slate-400">
            No API requests recorded yet. Trigger a sync or connection test to inspect step-by-step logs.
          </p>
        ) : (
          <div className="divide-y divide-[#eceff2]">
            {logs.map((entry) => {
              const levelColor =
                entry.level === 'error'
                  ? 'text-[#c5221f]'
                  : entry.level === 'warn'
                    ? 'text-[#b06000]'
                    : 'text-[#137333]';

              return (
                <div key={entry.id} className="py-1.5 flex flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-slate-400 tabular-nums shrink-0">
                      {formatLogTime(entry.timestamp)}
                    </span>
                    <span className={`font-medium shrink-0 ${levelColor}`}>
                      {entry.step}
                    </span>
                    {entry.httpStatus !== undefined && (
                      <span className="text-slate-600 tabular-nums shrink-0">
                        HTTP {entry.httpStatus}
                      </span>
                    )}
                    {entry.durationMs !== undefined && (
                      <span className="text-slate-400 tabular-nums shrink-0">
                        {entry.durationMs}ms
                      </span>
                    )}
                    {entry.jobId && (
                      <span className="text-slate-600 shrink-0">jobId={entry.jobId}</span>
                    )}
                    {entry.jobCode && (
                      <span className="text-[#1a73e8] shrink-0">code={entry.jobCode}</span>
                    )}
                    <span className="text-slate-800 break-words">{entry.message}</span>
                  </div>
                  {entry.endpoint && (
                    <div className="text-[10.5px] text-slate-400 truncate pl-[68px]">
                      {entry.method ? `${entry.method} ` : ''}
                      {entry.endpoint}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
