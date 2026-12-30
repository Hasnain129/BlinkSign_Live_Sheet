import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  RefreshCw,
  ScrollText,
  Search,
  Table2,
  WifiOff,
  X,
} from 'lucide-react';
import { AccessGate } from './components/AccessGate';
import { ApiLogsPanel } from './components/ApiLogsPanel';
import { SpreadsheetGrid } from './components/SpreadsheetGrid';
import type {
  BootstrapMode,
  BulkJobSnapshot,
  CellRange,
  CellSaveState,
  CellValue,
  ConnectionStatus,
  CustomCellDoc,
  CustomColumnDef,
  IndexedDisplayRow,
  SanitizedApiLogEntry,
  SheetDataPayload,
  SortState,
  UnifiedColumn,
  ZohoPublicConfigStatus,
} from './types';
import {
  ApiError,
  clearApiLogs,
  fetchAuthState,
  fetchBulkJobStatus,
  fetchCachedZohoData,
  fetchComments,
  fetchZohoConfig,
  logoutSession,
  saveCommentCell,
  setSessionToken,
  startBulkExportJob,
} from './utils/apiClient';
import {
  buildCellDocId,
  DEFAULT_COMMENTS_COLUMN_ID,
  getAnnotationWorkspaceId,
} from './utils/customColumnsStore';
import { downloadExcel } from './utils/excelExport';
import { computeRowRecordKeys, type RowKeyResolution } from './utils/recordKey';
import {
  compareCellValues,
  downloadCsv,
  formatCellDisplay,
  formatSyncTimestamp,
  getSyncMethodLabel,
  inferDefaultColumnWidth,
  sanitizeFilename,
} from './utils/sheetHelpers';

function formatCountdown(targetIso: string | null, nowMs: number): string {
  if (!targetIso) return '--:--:--';
  const remainingSec = Math.max(0, Math.floor((Date.parse(targetIso) - nowMs) / 1000));
  if (!Number.isFinite(remainingSec)) return '--:--:--';
  const h = Math.floor(remainingSec / 3600);
  const m = Math.floor((remainingSec % 3600) / 60);
  const s = remainingSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function App() {
  const [authLoading, setAuthLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [bootstrapMode, setBootstrapMode] = useState<BootstrapMode>('needs-setup');

  const [configStatus, setConfigStatus] = useState<ZohoPublicConfigStatus | null>(null);
  const [sheetData, setSheetData] = useState<SheetDataPayload | null>(null);
  const [jobState, setJobState] = useState<BulkJobSnapshot | null>(null);
  const [apiLogs, setApiLogs] = useState<SanitizedApiLogEntry[]>([]);
  const [showLogs, setShowLogs] = useState(false);

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [schemaNoticeDismissed, setSchemaNoticeDismissed] = useState(false);
  const [isExportingExcel, setIsExportingExcel] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Grid interaction state (preserved across refreshes)
  const [globalSearch, setGlobalSearch] = useState('');
  const [sortState, setSortState] = useState<SortState>({ columnIndex: null, direction: null });
  const [columnTextFilters, setColumnTextFilters] = useState<Record<number, string>>({});
  const [columnValueFilters, setColumnValueFilters] = useState<Record<number, Set<string> | null>>({});
  const [columnWidthByKey, setColumnWidthByKey] = useState<Record<string, number>>({});
  const [selection, setSelection] = useState<CellRange | null>(null);

  // Server-backed Firestore comments state (Firebase Admin SDK, blinksign-live-sheet)
  const [commentsConfigured, setCommentsConfigured] = useState(false);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  const [customColumns, setCustomColumns] = useState<CustomColumnDef[]>([]);
  const [customCellsMap, setCustomCellsMap] = useState<Map<string, CustomCellDoc>>(
    () => new Map(),
  );
  const [rowKeyInfo, setRowKeyInfo] = useState<RowKeyResolution>({
    recordKeys: [],
    recordIdLabels: [],
    strategyLabel: '',
    sourceColumnName: null,
  });
  const [globalSaveState, setGlobalSaveState] = useState<CellSaveState>('idle');
  const [globalSaveError, setGlobalSaveError] = useState<string | null>(null);
  const [cellStatuses, setCellStatuses] = useState<
    Record<string, { state: CellSaveState; error?: string }>
  >({});

  const rootContainerRef = useRef<HTMLDivElement>(null);
  const lastLoadedSyncRef = useRef<string | null>(null);
  const fastPollTimerRef = useRef<number | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const serverlessModeRef = useRef<boolean>(false);
  const saveResetTimerRef = useRef<number | null>(null);
  const pendingSavesCountRef = useRef(0);
  const lastCommentsFetchAtRef = useRef<number>(0);
  const authOriginRef = useRef<'none' | 'restored' | 'login'>('none');

  const stopFastPolling = useCallback(() => {
    if (fastPollTimerRef.current !== null) {
      window.clearTimeout(fastPollTimerRef.current);
      window.clearInterval(fastPollTimerRef.current);
      fastPollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopFastPolling();
      if (saveResetTimerRef.current !== null) {
        window.clearTimeout(saveResetTimerRef.current);
      }
    };
  }, [stopFastPolling]);

  // 1-second tick for live countdown display derived from server nextScheduledSyncAt
  useEffect(() => {
    if (!authenticated) return;
    const tick = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(tick);
  }, [authenticated]);

  // Check initial persistent session state via HttpOnly cookie before showing login or app
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const state = await fetchAuthState();
        if (!active) return;
        setBootstrapMode(state.bootstrapMode);
        if (state.authenticated) {
          authOriginRef.current = 'restored';
          setAuthenticated(true);
        } else {
          authOriginRef.current = 'none';
          setAuthenticated(false);
        }
      } catch {
        // Keep unauthenticated state if session check cannot reach server
        authOriginRef.current = 'none';
      } finally {
        if (active) setAuthLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const activeZohoWorkspaceId = configStatus?.workspaceId ?? sheetData?.workspaceId ?? '1700113000001852001';
  const activeZohoViewId = configStatus?.viewId ?? sheetData?.viewId ?? '1700113000088101002';
  const annotationWorkspaceId = useMemo(
    () => getAnnotationWorkspaceId(activeZohoWorkspaceId, activeZohoViewId),
    [activeZohoWorkspaceId, activeZohoViewId],
  );

  // Load shared Comments column and saved comments directly from the session-protected server API
  const loadCommentsFromServer = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!authenticated) return;
      const silent = Boolean(options?.silent);
      if (!silent) {
        setCommentsLoading(true);
      }
      lastCommentsFetchAtRef.current = Date.now();
      try {
        const res = await fetchComments(annotationWorkspaceId);
        setCommentsConfigured(Boolean(res.configured));
        setCommentsError(null);
        setCustomColumns(res.columns);
        const nextMap = new Map<string, CustomCellDoc>();
        for (const cell of res.cells) {
          nextMap.set(cell.cellId, cell);
        }
        setCustomCellsMap(nextMap);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED') {
          authOriginRef.current = 'none';
          setSessionToken(null);
          setAuthenticated(false);
          return;
        }
        if (err instanceof ApiError && err.status === 503) {
          setCommentsConfigured(false);
        }
        const message =
          err instanceof Error ? err.message : 'Unable to load saved comments from the server.';
        setCommentsError(message);
      } finally {
        if (!silent) {
          setCommentsLoading(false);
        }
      }
    },
    [authenticated, annotationWorkspaceId],
  );

  // Automatically load all shared comments immediately after successful app login
  useEffect(() => {
    if (!authenticated) {
      setCommentsConfigured(false);
      setCommentsLoading(false);
      setCommentsError(null);
      return;
    }
    void loadCommentsFromServer();
  }, [authenticated, annotationWorkspaceId, loadCommentsFromServer]);

  // Quota-friendly cross-device sync: refresh shared comments when returning to the tab (min 60s gap)
  useEffect(() => {
    if (!authenticated) return;
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastCommentsFetchAtRef.current < 60_000) return;
      void loadCommentsFromServer({ silent: true });
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [authenticated, loadCommentsFromServer]);

  // Compute collision-free SHA-256 record keys whenever Zoho data refreshes
  useEffect(() => {
    if (!sheetData || sheetData.rows.length === 0) {
      setRowKeyInfo({
        recordKeys: [],
        recordIdLabels: [],
        strategyLabel: '',
        sourceColumnName: null,
      });
      return;
    }
    let cancelled = false;
    void computeRowRecordKeys(sheetData.columns, sheetData.rows).then((res) => {
      if (!cancelled) setRowKeyInfo(res);
    });
    return () => {
      cancelled = true;
    };
  }, [sheetData]);

  // Reconcile column widths, filters, sorting, and cell selection by column name across Zoho refreshes
  const reconcileColumns = useCallback((next: SheetDataPayload, previous: SheetDataPayload | null) => {
    if (previous) {
      const nextIndexByName = new Map<string, number>();
      next.columns.forEach((col, idx) => nextIndexByName.set(col.name, idx));
      const prevZohoCount = previous.columns.length;
      const nextZohoCount = next.columns.length;

      const remapIndex = (prevIdx: number): number | undefined => {
        if (prevIdx >= prevZohoCount) {
          return nextZohoCount + (prevIdx - prevZohoCount);
        }
        const prevCol = previous.columns[prevIdx];
        if (!prevCol) return undefined;
        return nextIndexByName.get(prevCol.name);
      };

      setColumnTextFilters((prev) => {
        const remapped: Record<number, string> = {};
        Object.entries(prev).forEach(([idxStr, val]) => {
          const nextIdx = remapIndex(Number(idxStr));
          if (nextIdx !== undefined && val) remapped[nextIdx] = val;
        });
        return remapped;
      });

      setColumnValueFilters((prev) => {
        const remapped: Record<number, Set<string> | null> = {};
        Object.entries(prev).forEach(([idxStr, val]) => {
          const nextIdx = remapIndex(Number(idxStr));
          if (nextIdx !== undefined && val !== null) remapped[nextIdx] = val;
        });
        return remapped;
      });

      setSortState((prev) => {
        if (prev.columnIndex === null || prev.direction === null) return prev;
        const nextIdx = remapIndex(prev.columnIndex);
        if (nextIdx === undefined) return { columnIndex: null, direction: null };
        return { columnIndex: nextIdx, direction: prev.direction };
      });
    }

    // Clamp selected range so selection remains visible across Zoho refreshes
    setSelection((prev) => {
      if (!prev || next.rows.length === 0) return null;
      const maxRow = next.rows.length - 1;
      const maxCol = Math.max(0, next.columns.length - 1);
      return {
        start: {
          row: Math.min(prev.start.row, maxRow),
          col: Math.min(prev.start.col, maxCol),
        },
        end: {
          row: Math.min(prev.end.row, maxRow),
          col: Math.min(prev.end.col, maxCol),
        },
      };
    });
  }, []);

  const applyLoadedPayload = useCallback(
    (payload: SheetDataPayload) => {
      const prevSync = lastLoadedSyncRef.current;
      lastLoadedSyncRef.current = payload.syncedAt;
      setSheetData((prev) => {
        reconcileColumns(payload, prev);
        return payload;
      });
      if (payload.schemaChanges) {
        setSchemaNoticeDismissed(false);
      }
      setConnectionStatus('connected');
      setSyncError(null);
      if (prevSync && prevSync !== payload.syncedAt) {
        void loadCommentsFromServer({ silent: true });
      }
    },
    [reconcileColumns, loadCommentsFromServer],
  );

  const loadCachedSnapshot = useCallback(async () => {
    const payload = await fetchCachedZohoData();
    applyLoadedPayload(payload);
  }, [applyLoadedPayload]);

  const applyJobSnapshot = useCallback(
    async (snapshot: BulkJobSnapshot) => {
      setJobState(snapshot);
      if (snapshot.serverlessMode !== undefined) {
        serverlessModeRef.current = Boolean(snapshot.serverlessMode);
      }
      if (snapshot.logs) {
        setApiLogs(snapshot.logs);
      }

      if (snapshot.running) {
        activeJobIdRef.current = snapshot.jobId ?? activeJobIdRef.current;
        setConnectionStatus('syncing');
        return;
      }

      activeJobIdRef.current = null;
      stopFastPolling();

      if (snapshot.phase === 'completed') {
        if (snapshot.payload) {
          applyLoadedPayload(snapshot.payload);
          return;
        }
        if (
          snapshot.hasCachedData &&
          (!lastLoadedSyncRef.current ||
            (snapshot.completedSyncedAt && snapshot.completedSyncedAt !== lastLoadedSyncRef.current))
        ) {
          await loadCachedSnapshot().catch(() => {});
        } else if (snapshot.hasCachedData && lastLoadedSyncRef.current) {
          setConnectionStatus('connected');
        }
        return;
      }

      if (snapshot.phase === 'failed') {
        setSyncError(snapshot.error || 'Bulk export job failed.');
        setConnectionStatus('error');
        return;
      }

      if (snapshot.hasCachedData && lastLoadedSyncRef.current) {
        setConnectionStatus(snapshot.error && snapshot.scheduler.consecutiveFailures > 0 ? 'error' : 'connected');
      }
    },
    [applyLoadedPayload, loadCachedSnapshot, stopFastPolling],
  );

  const ensureFastPolling = useCallback(
    (initialSnapshot?: BulkJobSnapshot) => {
      if (fastPollTimerRef.current !== null) return;

      const scheduleTick = (delayMs: number) => {
        fastPollTimerRef.current = window.setTimeout(async () => {
          fastPollTimerRef.current = null;
          try {
            const jobIdToPoll = serverlessModeRef.current ? activeJobIdRef.current : null;
            const snapshot = await fetchBulkJobStatus(jobIdToPoll);
            await applyJobSnapshot(snapshot);
            if (snapshot.running) {
              const nextDelay = snapshot.serverlessMode
                ? Math.max(2500, Math.min(snapshot.pollIntervalMs || 10_000, 15_000))
                : 2000;
              scheduleTick(nextDelay);
            }
          } catch (err) {
            if (err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED') {
              activeJobIdRef.current = null;
              stopFastPolling();
              authOriginRef.current = 'none';
              setSessionToken(null);
              setAuthenticated(false);
              setConnectionStatus('disconnected');
              return;
            }
            if (activeJobIdRef.current) {
              scheduleTick(10_000);
            }
          }
        }, delayMs);
      };

      const isServerless = Boolean(initialSnapshot?.serverlessMode ?? serverlessModeRef.current);
      const firstDelay = isServerless
        ? Math.max(
            2500,
            initialSnapshot?.nextPollAt
              ? Math.min(Date.parse(initialSnapshot.nextPollAt) - Date.now(), 10_000)
              : 3000,
          )
        : 2000;
      scheduleTick(firstDelay);
    },
    [applyJobSnapshot, stopFastPolling],
  );

  const syncData = useCallback(
    async (trigger: 'manual' | 'login' = 'manual') => {
      setSyncError(null);
      setConnectionStatus('syncing');

      try {
        const snapshot = await startBulkExportJob(trigger);
        await applyJobSnapshot(snapshot);
        if (snapshot.running) {
          ensureFastPolling(snapshot);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED') {
          authOriginRef.current = 'none';
          setSessionToken(null);
          setAuthenticated(false);
          setConnectionStatus('disconnected');
          return;
        }
        const message =
          err instanceof Error ? err.message : 'Unable to start Zoho Bulk Export job.';
        setSyncError(message);
        void fetchBulkJobStatus()
          .then((snap) => {
            setJobState(snap);
            setApiLogs(snap.logs);
          })
          .catch(() => {});

        if (err instanceof ApiError && err.needsCredentials) {
          setConnectionStatus('disconnected');
        } else {
          setConnectionStatus('error');
        }
      }
    },
    [applyJobSnapshot, ensureFastPolling],
  );

  // After auth: always load config & persisted snapshot first; never start a new Bulk Export if a valid snapshot already exists
  useEffect(() => {
    if (!authenticated) return;
    let active = true;

    const tryLoadSnapshotWithRetry = async (): Promise<{
      loaded: boolean;
      error: string | null;
    }> => {
      try {
        await loadCachedSnapshot();
        return { loaded: true, error: null };
      } catch (firstErr) {
        if (firstErr instanceof ApiError && firstErr.status === 404) {
          return { loaded: false, error: null };
        }
        if (firstErr instanceof ApiError && firstErr.status === 401) {
          throw firstErr;
        }
        // Single transient retry before surfacing error
        await new Promise((r) => window.setTimeout(r, 400));
        try {
          await loadCachedSnapshot();
          return { loaded: true, error: null };
        } catch (retryErr) {
          if (retryErr instanceof ApiError && retryErr.status === 404) {
            return { loaded: false, error: null };
          }
          if (retryErr instanceof ApiError && retryErr.status === 401) {
            throw retryErr;
          }
          return {
            loaded: false,
            error:
              retryErr instanceof Error
                ? retryErr.message
                : 'Unable to load the saved spreadsheet snapshot.',
          };
        }
      }
    };

    (async () => {
      try {
        const [cfg, existingJob] = await Promise.all([
          fetchZohoConfig(),
          fetchBulkJobStatus().catch(() => null),
        ]);
        if (!active) return;
        setConfigStatus(cfg);

        if (existingJob) {
          setJobState(existingJob);
          setApiLogs(existingJob.logs);
        }

        // Always attempt to hydrate persisted snapshot directly (survives cold starts & refreshes)
        const snapResult = await tryLoadSnapshotWithRetry();
        if (!active) return;

        if (existingJob?.running) {
          setConnectionStatus('syncing');
          ensureFastPolling();
          return;
        }

        if (snapResult.error) {
          setSyncError(snapResult.error);
          setConnectionStatus('error');
          return;
        }

        if (snapResult.loaded) {
          authOriginRef.current = 'restored';
          if (existingJob?.error && existingJob.scheduler.consecutiveFailures > 0) {
            setSyncError(existingJob.error);
            setConnectionStatus('error');
          } else {
            setSyncError(null);
            setConnectionStatus('connected');
          }
          return;
        }

        if (!cfg.configured) {
          authOriginRef.current = 'restored';
          setConnectionStatus('disconnected');
          return;
        }

        // Only start an initial Bulk Export automatically when NO persisted snapshot exists at all
        if (existingJob?.error && existingJob.scheduler.consecutiveFailures > 0) {
          setSyncError(existingJob.error);
          setConnectionStatus('error');
          return;
        }

        // Browser refreshes, logins, and new tabs never trigger additional Zoho exports when data exists
        authOriginRef.current = 'restored';
        if (!existingJob?.hasCachedData && !existingJob?.running) {
          await syncData('login');
          return;
        }

        setConnectionStatus('disconnected');
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          authOriginRef.current = 'none';
          setSessionToken(null);
          setAuthenticated(false);
          return;
        }
        setConnectionStatus('error');
        setSyncError(err instanceof Error ? err.message : 'Could not load Zoho configuration.');
      }
    })();

    return () => {
      active = false;
    };
  }, [authenticated, ensureFastPolling, loadCachedSnapshot, syncData]);

  // Passive observer to pick up scheduled twice-daily background syncs and schedule updates (every 30s)
  useEffect(() => {
    if (!authenticated) return;
    const observer = window.setInterval(async () => {
      try {
        const snapshot = await fetchBulkJobStatus();
        await applyJobSnapshot(snapshot);
        if (snapshot.running) {
          ensureFastPolling();
        }
      } catch {
        // Silent background check
      }
    }, 30_000);
    return () => window.clearInterval(observer);
  }, [authenticated, applyJobSnapshot, ensureFastPolling]);

  // Native fullscreen change listener
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        setIsFullscreen(false);
        return;
      }
      if (rootContainerRef.current?.requestFullscreen) {
        await rootContainerRef.current.requestFullscreen();
        setIsFullscreen(true);
        return;
      }
    } catch {
      // Fallback for sandboxed iframes blocking requestFullscreen
    }
    setIsFullscreen((prev) => !prev);
  };

  const handleLockApp = async () => {
    activeJobIdRef.current = null;
    authOriginRef.current = 'none';
    stopFastPolling();
    await logoutSession();
    setAuthenticated(false);
    setSheetData(null);
    setJobState(null);
    setApiLogs([]);
    lastLoadedSyncRef.current = null;
    lastCommentsFetchAtRef.current = 0;
    setConfigStatus(null);
    setSyncError(null);
    setConnectionStatus('disconnected');
    setCommentsConfigured(false);
    setCommentsLoading(false);
    setCommentsError(null);
    setCustomColumns([]);
    setCustomCellsMap(new Map());
    setCellStatuses({});
    setGlobalSaveState('idle');
    setGlobalSaveError(null);
    const state = await fetchAuthState().catch(() => null);
    if (state) setBootstrapMode(state.bootstrapMode);
  };

  const handleClearLogs = async () => {
    try {
      await clearApiLogs();
      setApiLogs([]);
    } catch {
      // Ignore
    }
  };

  const handleSaveCustomCell = useCallback(
    async (params: {
      columnId: string;
      recordKey: string;
      recordIdLabel: string;
      value: string;
    }) => {
      if (!commentsConfigured) {
        setCommentsError(
          'Comments database is not configured yet. Add FIREBASE_SERVICE_ACCOUNT_JSON in server environment secrets.',
        );
        return;
      }
      const cellId = buildCellDocId(params.columnId, params.recordKey);
      const existingCell = customCellsMap.get(cellId);
      if (existingCell && existingCell.value === params.value) {
        return;
      }
      if (!existingCell && params.value.trim() === '') {
        return;
      }

      pendingSavesCountRef.current += 1;
      setGlobalSaveState('saving');
      setGlobalSaveError(null);
      setCellStatuses((prev) => ({
        ...prev,
        [cellId]: { state: 'saving' },
      }));

      try {
        const result = await saveCommentCell({
          workspaceId: annotationWorkspaceId,
          columnId: params.columnId,
          recordKey: params.recordKey,
          recordIdLabel: params.recordIdLabel,
          value: params.value,
        });

        setCustomCellsMap((prev) => {
          const next = new Map(prev);
          if (result.status === 'deleted') {
            next.delete(cellId);
          } else if (result.cell) {
            next.set(cellId, result.cell);
          }
          return next;
        });

        pendingSavesCountRef.current = Math.max(0, pendingSavesCountRef.current - 1);
        setCellStatuses((prev) => ({
          ...prev,
          [cellId]: { state: result.status === 'noop' ? 'idle' : 'saved' },
        }));

        if (pendingSavesCountRef.current === 0) {
          setGlobalSaveState('saved');
          if (saveResetTimerRef.current !== null) {
            window.clearTimeout(saveResetTimerRef.current);
          }
          saveResetTimerRef.current = window.setTimeout(() => {
            setGlobalSaveState((curr) => (curr === 'saved' ? 'idle' : curr));
            setCellStatuses((prev) => {
              const next = { ...prev };
              if (next[cellId]?.state === 'saved') {
                delete next[cellId];
              }
              return next;
            });
          }, 2600);
        }
      } catch (err) {
        pendingSavesCountRef.current = Math.max(0, pendingSavesCountRef.current - 1);
        if (err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED') {
          setSessionToken(null);
          setAuthenticated(false);
          return;
        }
        const message =
          err instanceof Error ? err.message : 'Unable to save comment.';
        setGlobalSaveState('error');
        setGlobalSaveError(message);
        setCellStatuses((prev) => ({
          ...prev,
          [cellId]: { state: 'error', error: message },
        }));
      }
    },
    [commentsConfigured, annotationWorkspaceId, customCellsMap],
  );

  // Always display permanent Comments column immediately after the last Zoho column
  // (and preserve any existing Firestore custom columns without exposing add/rename/delete UI)
  const effectiveCustomColumns = useMemo<CustomColumnDef[]>(() => {
    if (customColumns.length > 0) return customColumns;
    return [
      {
        id: DEFAULT_COMMENTS_COLUMN_ID,
        workspaceId: annotationWorkspaceId,
        name: 'Comments',
        order: 0,
        isDefault: true,
        createdByUid: '',
        createdAtMs: 0,
        updatedAtMs: 0,
      },
    ];
  }, [customColumns, annotationWorkspaceId]);

  // Merge original read-only Zoho columns with persistent editable Comments column
  const unifiedColumns = useMemo<UnifiedColumn[]>(() => {
    const zohoCols: UnifiedColumn[] = (sheetData?.columns ?? []).map((col, idx) => ({
      ...col,
      index: idx,
      source: 'zoho',
    }));
    const offset = zohoCols.length;
    const customCols: UnifiedColumn[] = effectiveCustomColumns.map((col, idx) => ({
      key: `custom_${col.id}`,
      name: col.name,
      index: offset + idx,
      dataType: 'text',
      source: 'custom',
      customColumnId: col.id,
      isDefault: col.isDefault,
    }));
    return [...zohoCols, ...customCols];
  }, [sheetData?.columns, effectiveCustomColumns]);

  // Merge Zoho rows with Firestore saved cell values matched strictly by stable recordKey
  const mergedRows = useMemo<IndexedDisplayRow[]>(() => {
    if (!sheetData) return [];
    const zohoCount = sheetData.columns.length;
    const customCount = effectiveCustomColumns.length;
    return sheetData.rows.map((zohoRow, rowIdx) => {
      const recordKey = rowKeyInfo.recordKeys[rowIdx] ?? '';
      const recordIdLabel = rowKeyInfo.recordIdLabels[rowIdx] ?? '';
      const values: CellValue[] = new Array(zohoCount + customCount);
      for (let c = 0; c < zohoCount; c++) {
        values[c] = zohoRow[c] ?? null;
      }
      for (let k = 0; k < customCount; k++) {
        const col = effectiveCustomColumns[k];
        const cellVal = recordKey
          ? customCellsMap.get(buildCellDocId(col.id, recordKey))?.value ?? null
          : null;
        values[zohoCount + k] = cellVal;
      }
      return {
        recordKey,
        recordIdLabel,
        values,
      };
    });
  }, [sheetData, effectiveCustomColumns, customCellsMap, rowKeyInfo]);

  const mergedMatrixForFilter = useMemo(
    () => mergedRows.map((r) => r.values),
    [mergedRows],
  );

  // Derived column widths preserving user-resized widths by stable column key
  const columnWidths = useMemo(() => {
    return unifiedColumns.map((col) => {
      const saved = columnWidthByKey[col.key];
      if (saved) return saved;
      if (col.source === 'custom') {
        return Math.max(180, inferDefaultColumnWidth(col, mergedMatrixForFilter));
      }
      return inferDefaultColumnWidth(col, mergedMatrixForFilter);
    });
  }, [unifiedColumns, columnWidthByKey, mergedMatrixForFilter]);

  // Filtered and sorted rows (preserving recordKey binding at all times!)
  const hasActiveFilters = useMemo(() => {
    if (globalSearch.trim().length > 0) return true;
    if (Object.values(columnTextFilters).some((v) => v.trim().length > 0)) return true;
    if (Object.values(columnValueFilters).some((v) => v !== null)) return true;
    return false;
  }, [globalSearch, columnTextFilters, columnValueFilters]);

  const displayRows = useMemo<IndexedDisplayRow[]>(() => {
    if (mergedRows.length === 0) return [];
    const searchLower = globalSearch.trim().toLowerCase();

    const activeTextEntries = Object.entries(columnTextFilters)
      .filter(([, val]) => val.trim().length > 0)
      .map(([idx, val]) => [Number(idx), val.trim().toLowerCase()] as const);

    const activeValueEntries = Object.entries(columnValueFilters)
      .filter(([, set]) => set !== null)
      .map(([idx, set]) => [Number(idx), set as Set<string>] as const);

    let filtered = mergedRows;
    if (searchLower || activeTextEntries.length > 0 || activeValueEntries.length > 0) {
      filtered = mergedRows.filter((rowRec) => {
        const row = rowRec.values;
        if (searchLower) {
          let matchesGlobal = false;
          for (let c = 0; c < unifiedColumns.length; c++) {
            const cellStr = formatCellDisplay(row[c] ?? null).toLowerCase();
            if (cellStr.includes(searchLower)) {
              matchesGlobal = true;
              break;
            }
          }
          if (!matchesGlobal) return false;
        }

        for (const [colIdx, filterStr] of activeTextEntries) {
          const cellStr = formatCellDisplay(row[colIdx] ?? null).toLowerCase();
          if (!cellStr.includes(filterStr)) return false;
        }

        for (const [colIdx, allowedSet] of activeValueEntries) {
          const cellStr = formatCellDisplay(row[colIdx] ?? null);
          if (!allowedSet.has(cellStr)) return false;
        }

        return true;
      });
    }

    if (sortState.columnIndex !== null && sortState.direction !== null) {
      const col = unifiedColumns[sortState.columnIndex];
      if (col) {
        const dir = sortState.direction === 'asc' ? 1 : -1;
        const copy = [...filtered];
        copy.sort((rowA, rowB) => {
          const cmp = compareCellValues(
            rowA.values[col.index] ?? null,
            rowB.values[col.index] ?? null,
            col.dataType,
          );
          return cmp * dir;
        });
        return copy;
      }
    }

    return filtered;
  }, [mergedRows, unifiedColumns, globalSearch, columnTextFilters, columnValueFilters, sortState]);

  const handleClearAllFilters = () => {
    setGlobalSearch('');
    setColumnTextFilters({});
    setColumnValueFilters({});
    setSortState({ columnIndex: null, direction: null });
  };

  const handleResizeColumn = (colIndex: number, nextWidth: number) => {
    const col = unifiedColumns[colIndex];
    if (!col) return;
    setColumnWidthByKey((prev) => ({ ...prev, [col.key]: nextWidth }));
  };

  const handleAutoFitColumn = (colIndex: number) => {
    const col = unifiedColumns[colIndex];
    if (!col) return;
    const sampleMatrix =
      displayRows.length > 0 ? displayRows.map((r) => r.values) : mergedMatrixForFilter;
    const width = inferDefaultColumnWidth(col, sampleMatrix);
    setColumnWidthByKey((prev) => ({ ...prev, [col.key]: width }));
  };

  const handleDownloadCsv = () => {
    if (!sheetData || unifiedColumns.length === 0) return;
    const filename = sanitizeFilename(`zoho-view-${sheetData.viewId}`);
    downloadCsv(
      unifiedColumns,
      displayRows.map((r) => r.values),
      filename,
    );
  };

  const handleDownloadExcel = async () => {
    if (!sheetData || unifiedColumns.length === 0) return;
    setIsExportingExcel(true);
    try {
      const filename = sanitizeFilename(`zoho-view-${sheetData.viewId}`);
      await downloadExcel(
        unifiedColumns,
        displayRows.map((r) => r.values),
        filename,
        columnWidths,
      );
    } finally {
      setIsExportingExcel(false);
    }
  };

  if (authLoading) {
    return (
      <div
        className="h-screen w-screen flex flex-col items-center justify-center gap-3 bg-[#f8f9fa] text-sm text-slate-600"
        role="status"
        aria-live="polite"
      >
        <Loader2 className="w-5 h-5 animate-spin text-[#188038]" aria-hidden="true" />
        <span>Checking session...</span>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <AccessGate
        bootstrapMode={bootstrapMode}
        onAuthenticated={() => {
          authOriginRef.current = 'login';
          setAuthenticated(true);
        }}
      />
    );
  }

  const statusMeta: Record<
    ConnectionStatus,
    { label: string; colorClass: string; icon: typeof CheckCircle2 }
  > = {
    connected: { label: 'Connected', colorClass: 'text-[#137333]', icon: CheckCircle2 },
    syncing: { label: 'Syncing', colorClass: 'text-[#1a73e8]', icon: RefreshCw },
    disconnected: { label: 'Disconnected', colorClass: 'text-slate-500', icon: WifiOff },
    error: { label: 'Error', colorClass: 'text-[#c5221f]', icon: AlertCircle },
  };
  const currentStatus = statusMeta[connectionStatus];
  const StatusIcon = currentStatus.icon;

  const scheduleLabel = jobState?.scheduler?.scheduleLabel ?? 'Twice Daily';
  const scheduleTimesLabel = jobState?.scheduler?.scheduleTimesLabel ?? '09:00 AM & 03:00 PM';
  const scheduleTimeZone = jobState?.scheduler?.timeZone ?? 'Asia/Karachi';
  const lastSuccessfulSyncIso =
    jobState?.scheduler?.lastSuccessfulSyncAt ?? sheetData?.syncedAt ?? null;
  const nextScheduledSyncIso = jobState?.scheduler?.nextScheduledSyncAt ?? null;
  const countdownText = formatCountdown(nextScheduledSyncIso, nowMs);
  const isRetryPending = Boolean(jobState?.scheduler?.retryScheduled);

  return (
    <div
      ref={rootContainerRef}
      className={`h-screen w-full flex flex-col bg-white overflow-hidden ${
        isFullscreen ? 'fixed inset-0 z-50' : ''
      }`}
    >
      {/* Clean Single-Row Top Header */}
      <header className="h-14 shrink-0 px-4 border-b border-[#e2e5e9] bg-white flex items-center justify-between gap-6">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-md bg-[#188038] text-white flex items-center justify-center shrink-0">
            <Table2 className="w-[18px] h-[18px]" aria-hidden="true" />
          </div>
          <span
            className="text-[15px] sm:text-[16px] font-semibold tracking-tight text-slate-900 truncate"
            title="Blink Signs Bidding Project Analysis Database"
          >
            Blink Signs Bidding Project Analysis Database
          </span>
        </div>

        <nav className="hidden md:flex items-center gap-5 text-xs font-medium text-slate-600 shrink-0">
          <span className="py-1 whitespace-nowrap shrink-0 border-b-2 border-[#188038] text-slate-900">
            Spreadsheet
          </span>
          <a
            href="https://analytics.zoho.com/open-view/1700113000088101002"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 py-1 hover:text-slate-900 whitespace-nowrap shrink-0"
          >
            Zoho View
            <ExternalLink className="w-3 h-3" />
          </a>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <div
            className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 ${currentStatus.colorClass}`}
            role="status"
            aria-live="polite"
          >
            <StatusIcon
              className={`w-3.5 h-3.5 shrink-0 ${
                connectionStatus === 'syncing' ? 'animate-spin' : ''
              }`}
              aria-hidden="true"
            />
            <span>{currentStatus.label}</span>
          </div>

          <button
            type="button"
            onClick={() => void handleLockApp()}
            className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-slate-900 border border-[#dadce0] rounded-md hover:bg-[#f8f9fa] transition-colors whitespace-nowrap shrink-0"
            title="Lock application and clear session"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Lock</span>
          </button>
        </div>
      </header>

      <>
          {/* Spreadsheet Toolbar */}
          <div className="shrink-0 min-h-[44px] px-3 py-1.5 border-b border-[#e2e5e9] bg-[#f8f9fa] flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <div className="relative w-full max-w-[300px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={globalSearch}
                  onChange={(e) => setGlobalSearch(e.target.value)}
                  placeholder="Search across all columns..."
                  className="w-full h-8 pl-8 pr-7 text-xs bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />
                {globalSearch && (
                  <button
                    type="button"
                    onClick={() => setGlobalSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    aria-label="Clear search"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleClearAllFilters}
                  className="h-8 px-2.5 text-xs font-medium text-[#1a73e8] hover:bg-[#e8f0fe] rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Clear filters
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {/* Save state indicator for manual custom column edits */}
              {globalSaveState === 'saving' && (
                <span
                  role="status"
                  aria-live="polite"
                  className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[#1a73e8] whitespace-nowrap px-1.5"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Saving...</span>
                </span>
              )}
              {globalSaveState === 'saved' && (
                <span
                  role="status"
                  aria-live="polite"
                  className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#137333] whitespace-nowrap px-1.5"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Saved</span>
                </span>
              )}
              {globalSaveState === 'error' && (
                <span
                  role="alert"
                  className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#c5221f] whitespace-nowrap px-1.5"
                  title={globalSaveError ?? 'Unable to save comment'}
                >
                  <AlertCircle className="w-3.5 h-3.5" />
                  <span>Save Failed</span>
                </span>
              )}

              <div className="h-5 w-px bg-[#dadce0] mx-0.5 hidden sm:block" />

              <button
                type="button"
                onClick={handleDownloadCsv}
                disabled={!sheetData || displayRows.length === 0}
                className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-[#d0d7de] rounded-md hover:bg-[#f1f3f4] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                title="Download visible rows as CSV"
              >
                <Download className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>

              <button
                type="button"
                onClick={() => void handleDownloadExcel()}
                disabled={!sheetData || displayRows.length === 0 || isExportingExcel}
                className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-[#d0d7de] rounded-md hover:bg-[#f1f3f4] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                title="Download visible rows as Excel (.xlsx)"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>{isExportingExcel ? 'Exporting...' : 'Excel'}</span>
              </button>

              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                className="h-8 w-8 inline-flex items-center justify-center text-slate-600 bg-white border border-[#d0d7de] rounded-md hover:bg-[#f1f3f4] transition-colors shrink-0"
                title={isFullscreen ? 'Exit full screen' : 'Full-screen spreadsheet view'}
                aria-label={isFullscreen ? 'Exit full screen' : 'Full-screen spreadsheet view'}
              >
                {isFullscreen ? (
                  <Minimize2 className="w-3.5 h-3.5" />
                ) : (
                  <Maximize2 className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {/* Minimal Auto-Refresh Status Bar (fixed twice-daily schedule) */}
          <div className="shrink-0 px-4 py-1.5 bg-white border-b border-[#e2e5e9] flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11.5px] text-slate-600 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
              <span className="font-medium text-slate-800 whitespace-nowrap">
                Auto Refresh: ON
              </span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="whitespace-nowrap">
                Refresh Schedule: <span className="text-slate-800">{scheduleLabel}</span>
                <span className="hidden lg:inline text-slate-500">
                  {' '}({scheduleTimesLabel} {scheduleTimeZone})
                </span>
              </span>
              <span aria-hidden="true" className="text-slate-300 hidden sm:inline">
                ·
              </span>
              <span className="whitespace-nowrap">
                Last Successful Sync:{' '}
                <span className="text-slate-800">
                  {formatSyncTimestamp(lastSuccessfulSyncIso, scheduleTimeZone)}
                </span>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 shrink-0">
              <span className="whitespace-nowrap">
                {isRetryPending ? 'Next Retry:' : 'Next Scheduled Sync:'}{' '}
                <span className={isRetryPending ? 'text-[#b06000] font-medium' : 'text-slate-800'}>
                  {formatSyncTimestamp(nextScheduledSyncIso, scheduleTimeZone)}
                </span>
              </span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="font-mono text-slate-800 whitespace-nowrap">
                Next in {countdownText}
              </span>
            </div>
          </div>

          {/* Live Bulk Export Job Progress Strip (visible while creating/polling/downloading) */}
          {jobState?.running && (
            <div
              role="status"
              aria-live="polite"
              className="shrink-0 px-4 py-2 bg-[#e8f0fe] border-b border-[#c2d7fa] flex flex-wrap items-center justify-between gap-3 text-xs text-[#174ea6]"
            >
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0 font-mono text-[11.5px] tabular-nums">
                <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span className="font-sans font-medium text-[#174ea6]">
                  {jobState.phase === 'creating'
                    ? 'Creating Zoho bulk export job...'
                    : jobState.phase === 'downloading'
                      ? 'Downloading completed export data...'
                      : 'Polling Zoho bulk export job (every 10s)'}
                </span>
                {jobState.jobId && (
                  <>
                    <span aria-hidden="true" className="text-[#8ab4f8]">
                      ·
                    </span>
                    <span>Job ID: {jobState.jobId}</span>
                  </>
                )}
                {jobState.jobCode && (
                  <>
                    <span aria-hidden="true" className="text-[#8ab4f8]">
                      ·
                    </span>
                    <span>Code: {jobState.jobCode}</span>
                  </>
                )}
                {jobState.jobStatus && (
                  <>
                    <span aria-hidden="true" className="text-[#8ab4f8]">
                      ·
                    </span>
                    <span>{jobState.jobStatus}</span>
                  </>
                )}
                {jobState.pollCount > 0 && (
                  <>
                    <span aria-hidden="true" className="text-[#8ab4f8]">
                      ·
                    </span>
                    <span>Check #{jobState.pollCount}</span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => setShowLogs(true)}
                className="font-sans font-medium underline text-[#174ea6] hover:opacity-80 whitespace-nowrap shrink-0"
              >
                View logs
              </button>
            </div>
          )}

          {/* Sync Error Banner (retains last fetched data underneath + notes 5m retry) */}
          {syncError && (
            <div
              role="alert"
              className="shrink-0 px-4 py-2 bg-[#fce8e6] border-b border-[#f6aea9] flex items-center justify-between gap-3 text-xs text-[#c5221f]"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span className="truncate">
                  {sheetData ? 'Sync failed — showing last successfully fetched data. ' : ''}
                  {syncError}
                  {isRetryPending ? ' Automatic retry scheduled in 5 minutes.' : ''}
                </span>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowLogs(true)}
                  className="font-semibold underline whitespace-nowrap"
                >
                  API Logs
                </button>
                <button
                  type="button"
                  onClick={() => setSyncError(null)}
                  className="hover:opacity-75"
                  aria-label="Dismiss error"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Server-Backed Firestore Comments Loading / Error Notice */}
          {commentsLoading && !commentsError && (
            <div
              role="status"
              aria-live="polite"
              className="shrink-0 px-4 py-1.5 bg-[#f1f6fd] border-b border-[#c2d7fa] flex items-center gap-2 text-xs text-[#174ea6]"
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>Loading saved comments...</span>
            </div>
          )}

          {commentsError && (
            <div
              role="alert"
              className="shrink-0 px-4 py-2 bg-[#fef7e0] border-b border-[#fbbc04]/40 flex items-start justify-between gap-3 text-xs text-[#8a5300]"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="break-words leading-snug">
                  Comments database: {commentsError}
                </span>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setCommentsError(null)}
                  className="hover:opacity-75"
                  aria-label="Dismiss comments error"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Column Schema Change Notice */}
          {sheetData?.schemaChanges && !schemaNoticeDismissed && (
            <div className="shrink-0 px-4 py-2 bg-[#e8f0fe] border-b border-[#c2d7fa] flex items-center justify-between gap-3 text-xs text-[#1967d2]">
              <span className="truncate">
                Column schema updated from Zoho Analytics:
                {sheetData.schemaChanges.added.length > 0 && (
                  <> added {sheetData.schemaChanges.added.join(', ')}</>
                )}
                {sheetData.schemaChanges.added.length > 0 &&
                  sheetData.schemaChanges.removed.length > 0 &&
                  ' ·'}
                {sheetData.schemaChanges.removed.length > 0 && (
                  <> removed {sheetData.schemaChanges.removed.join(', ')}</>
                )}
              </span>
              <button
                type="button"
                onClick={() => setSchemaNoticeDismissed(true)}
                className="hover:opacity-75 shrink-0"
                aria-label="Dismiss schema notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Spreadsheet Body */}
          {!sheetData && configStatus && !configStatus.configured ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-white">
              <Table2 className="w-9 h-9 text-slate-300 mb-3" />
              <h2 className="text-base font-semibold text-slate-900 mb-1">
                Connect Zoho Analytics to load live data
              </h2>
              <p className="text-sm text-slate-600 max-w-md">
                Missing required credentials: {configStatus.missingFields.join(', ')}. Ask your
                administrator to configure Zoho Analytics server environment variables.
              </p>
            </div>
          ) : !sheetData && connectionStatus === 'error' ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-white">
              <AlertCircle className="w-9 h-9 text-[#c5221f] mb-3" />
              <h2 className="text-base font-semibold text-slate-900 mb-1">
                Unable to load Zoho Analytics data
              </h2>
              <p className="text-sm text-slate-600 max-w-md mb-5">{syncError}</p>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => void syncData('manual')}
                  className="h-9 px-4 text-xs font-medium text-white bg-[#188038] hover:bg-[#137333] rounded-md"
                >
                  Retry Bulk Export
                </button>
                <button
                  type="button"
                  onClick={() => setShowLogs(true)}
                  className="h-9 px-4 text-xs font-medium text-slate-700 border border-[#dadce0] rounded-md hover:bg-[#f8f9fa]"
                >
                  View API Logs
                </button>
              </div>
            </div>
          ) : (
            <SpreadsheetGrid
              columns={unifiedColumns}
              allRows={mergedMatrixForFilter}
              displayRows={displayRows}
              columnWidths={columnWidths}
              onResizeColumn={handleResizeColumn}
              onAutoFitColumn={handleAutoFitColumn}
              sortState={sortState}
              onSortColumn={(colIndex, direction) =>
                setSortState({ columnIndex: direction ? colIndex : null, direction })
              }
              columnTextFilters={columnTextFilters}
              columnValueFilters={columnValueFilters}
              onSetColumnTextFilter={(colIndex, value) =>
                setColumnTextFilters((prev) => ({ ...prev, [colIndex]: value }))
              }
              onSetColumnValueFilter={(colIndex, values) =>
                setColumnValueFilters((prev) => ({ ...prev, [colIndex]: values }))
              }
              onClearColumnFilter={(colIndex) => {
                setColumnTextFilters((prev) => {
                  const next = { ...prev };
                  delete next[colIndex];
                  return next;
                });
                setColumnValueFilters((prev) => {
                  const next = { ...prev };
                  delete next[colIndex];
                  return next;
                });
                if (sortState.columnIndex === colIndex) {
                  setSortState({ columnIndex: null, direction: null });
                }
              }}
              selection={selection}
              onSelectionChange={setSelection}
              isLoading={Boolean(jobState?.running) && !sheetData}
              onClearAllFilters={handleClearAllFilters}
              hasActiveFilters={hasActiveFilters}
              canEditCustomCells={commentsConfigured}
              cellStatuses={cellStatuses}
              onSaveCustomCell={handleSaveCustomCell}
            />
          )}

          {/* Collapsible Sanitized API Logs Panel */}
          {showLogs && (
            <ApiLogsPanel
              logs={apiLogs}
              onClear={() => void handleClearLogs()}
              onClose={() => setShowLogs(false)}
            />
          )}

          {/* Quiet Bottom Sheet Summary Bar */}
          <footer className="h-8 shrink-0 px-4 border-t border-[#e2e5e9] bg-[#f8f9fa] flex items-center justify-between gap-4 text-[11px] text-slate-600 tabular-nums">
            <div className="flex items-center gap-2 min-w-0 truncate">
              <span className="font-mono">
                {hasActiveFilters && sheetData
                  ? `${displayRows.length.toLocaleString()} of ${sheetData.rowCount.toLocaleString()} rows`
                  : `${(sheetData?.rowCount ?? 0).toLocaleString()} rows`}
              </span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="font-mono">
                {unifiedColumns.length} columns
              </span>
              {rowKeyInfo.strategyLabel && effectiveCustomColumns.length > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-300 hidden lg:inline">
                    ·
                  </span>
                  <span
                    className="hidden lg:inline truncate text-slate-500"
                    title="Stable record identifier used to preserve comments across refreshes, sorting, and filtering"
                  >
                    Key: {rowKeyInfo.strategyLabel}
                  </span>
                </>
              )}
              {sheetData && (
                <>
                  <span aria-hidden="true" className="text-slate-300 hidden sm:inline">
                    ·
                  </span>
                  <span className="hidden sm:inline truncate">
                    {getSyncMethodLabel(sheetData.syncMethod)}
                  </span>
                </>
              )}
              {(jobState?.jobId || sheetData?.jobId) && (
                <>
                  <span aria-hidden="true" className="text-slate-300 hidden md:inline">
                    ·
                  </span>
                  <span className="hidden md:inline font-mono text-slate-500">
                    Job {jobState?.jobId ?? sheetData?.jobId}
                  </span>
                </>
              )}
              {(jobState?.rateLimitNote || sheetData?.rateLimitNote) && (
                <>
                  <span aria-hidden="true" className="text-slate-300 hidden md:inline">
                    ·
                  </span>
                  <span className="text-[#b06000] hidden md:inline truncate">
                    {jobState?.rateLimitNote || sheetData?.rateLimitNote}
                  </span>
                </>
              )}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setShowLogs((prev) => !prev)}
                className={`inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap ${
                  showLogs ? 'text-[#1a73e8] font-medium' : 'text-slate-600'
                }`}
              >
                <ScrollText className="w-3 h-3" />
                <span>API Logs</span>
              </button>
              <span aria-hidden="true" className="text-slate-300 hidden sm:inline">
                ·
              </span>
              <span className="hidden sm:inline">
                View {configStatus?.viewId ?? '1700113000088101002'}
              </span>
            </div>
          </footer>
        </>
    </div>
  );
}
