import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Cloud,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  Table2,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { AccessGate } from './components/AccessGate';
import { ApiLogsPanel } from './components/ApiLogsPanel';
import { CommentsAccessModal } from './components/CommentsAccessModal';
import { ConnectionSettings } from './components/ConnectionSettings';
import { ColumnNameModal, DeleteColumnModal } from './components/CustomColumnModal';
import { SpreadsheetGrid } from './components/SpreadsheetGrid';
import { auth, extractFirestoreErrorMessage, googleProvider } from './lib/firebase';
import type {
  AppView,
  BootstrapMode,
  BulkJobSnapshot,
  CellRange,
  CellSaveState,
  CellValue,
  ConnectionStatus,
  CustomCellDoc,
  CustomColumnDef,
  DataCenterOption,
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
  fetchZohoConfig,
  logoutSession,
  setSessionToken,
  startBulkExportJob,
} from './utils/apiClient';
import {
  buildCellDocId,
  createCustomColumn,
  deleteCustomColumnWithCells,
  ensureWorkspaceInitialized,
  getAnnotationWorkspaceId,
  renameCustomColumn,
  saveCustomCellValue,
  subscribeCustomCells,
  subscribeCustomColumns,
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
  const [dataCenters, setDataCenters] = useState<DataCenterOption[]>([]);

  const [activeView, setActiveView] = useState<AppView>('sheet');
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

  // Firebase Firestore custom columns & comments state
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [firebaseAuthReady, setFirebaseAuthReady] = useState(false);
  const [isWorkspaceAdmin, setIsWorkspaceAdmin] = useState(false);
  const [commentsWorkspaceReady, setCommentsWorkspaceReady] = useState(false);
  const [commentsSigningIn, setCommentsSigningIn] = useState(false);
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

  // Custom column modals
  const [showAddColumnModal, setShowAddColumnModal] = useState(false);
  const [renamingColumnId, setRenamingColumnId] = useState<string | null>(null);
  const [deletingColumnId, setDeletingColumnId] = useState<string | null>(null);
  const [columnModalSubmitting, setColumnModalSubmitting] = useState(false);
  const [columnModalError, setColumnModalError] = useState<string | null>(null);
  const [showAccessModal, setShowAccessModal] = useState(false);

  const rootContainerRef = useRef<HTMLDivElement>(null);
  const lastLoadedSyncRef = useRef<string | null>(null);
  const fastPollTimerRef = useRef<number | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const serverlessModeRef = useRef<boolean>(false);
  const saveResetTimerRef = useRef<number | null>(null);
  const pendingSavesCountRef = useRef(0);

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

  // Check initial auth bootstrap state
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const state = await fetchAuthState();
        if (!active) return;
        setBootstrapMode(state.bootstrapMode);
        setDataCenters(state.dataCenters);
        setAuthenticated(state.authenticated);
      } catch {
        // Keep unauthenticated state
      } finally {
        if (active) setAuthLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Track Firebase Auth state for cross-device Firestore comments persistence
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setFirebaseAuthReady(true);
      if (!user) {
        setCommentsWorkspaceReady(false);
        setIsWorkspaceAdmin(false);
        setCustomColumns([]);
        setCustomCellsMap(new Map());
      }
    });
    return () => unsub();
  }, []);

  const activeZohoWorkspaceId = sheetData?.workspaceId ?? configStatus?.workspaceId ?? '1700113000001852001';
  const activeZohoViewId = sheetData?.viewId ?? configStatus?.viewId ?? '1700113000087725444';
  const annotationWorkspaceId = useMemo(
    () => getAnnotationWorkspaceId(activeZohoWorkspaceId, activeZohoViewId),
    [activeZohoWorkspaceId, activeZohoViewId],
  );

  // Initialize workspace & default "Comments" column once when user signs into Google
  useEffect(() => {
    if (!authenticated || !firebaseAuthReady || !firebaseUser?.email) {
      setCommentsWorkspaceReady(false);
      return;
    }
    let active = true;
    let unsubColumns: (() => void) | null = null;
    let unsubCells: (() => void) | null = null;

    setCommentsError(null);
    (async () => {
      try {
        const result = await ensureWorkspaceInitialized({
          workspaceId: annotationWorkspaceId,
          zohoWorkspaceId: activeZohoWorkspaceId,
          zohoViewId: activeZohoViewId,
          uid: firebaseUser.uid,
          email: firebaseUser.email!,
        });
        if (!active) return;
        setIsWorkspaceAdmin(result.isAdmin);
        setCommentsWorkspaceReady(true);

        unsubColumns = subscribeCustomColumns(
          annotationWorkspaceId,
          (cols) => setCustomColumns(cols),
          (msg) => setCommentsError(extractFirestoreErrorMessage(new Error(msg))),
        );
        unsubCells = subscribeCustomCells(
          annotationWorkspaceId,
          (cellsMap) => setCustomCellsMap(cellsMap),
          (msg) => setCommentsError(extractFirestoreErrorMessage(new Error(msg))),
        );
      } catch (err) {
        if (!active) return;
        setCommentsWorkspaceReady(false);
        setCommentsError(extractFirestoreErrorMessage(err));
      }
    })();

    return () => {
      active = false;
      unsubColumns?.();
      unsubCells?.();
    };
  }, [
    authenticated,
    firebaseAuthReady,
    firebaseUser,
    annotationWorkspaceId,
    activeZohoWorkspaceId,
    activeZohoViewId,
  ]);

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
    },
    [reconcileColumns],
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
          snapshot.completedSyncedAt &&
          snapshot.completedSyncedAt !== lastLoadedSyncRef.current
        ) {
          await loadCachedSnapshot();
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
        setConnectionStatus('connected');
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

  // Immediately after login: keep Spreadsheet View default, restore cached snapshot, and auto-fetch live data
  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    setActiveView('sheet');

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
          if (existingJob.hasCachedData) {
            await loadCachedSnapshot().catch(() => {});
          }
          if (existingJob.running) {
            setConnectionStatus('syncing');
            ensureFastPolling();
            return;
          }
        }

        if (!cfg.configured) {
          setConnectionStatus('disconnected');
          return;
        }

        // Automatically trigger a live Bulk Export sync right after successful login
        await syncData('login');
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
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

  // Passive observer to pick up server-side 90-minute background syncs and schedule updates (every 30s)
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
    stopFastPolling();
    await logoutSession();
    setAuthenticated(false);
    setSheetData(null);
    setJobState(null);
    setApiLogs([]);
    lastLoadedSyncRef.current = null;
    setConfigStatus(null);
    setSyncError(null);
    setConnectionStatus('disconnected');
    setActiveView('sheet');
    const state = await fetchAuthState().catch(() => null);
    if (state) setBootstrapMode(state.bootstrapMode);
  };

  const handleConfigSavedAndSync = (nextStatus: ZohoPublicConfigStatus) => {
    setConfigStatus(nextStatus);
    setActiveView('sheet');
    if (nextStatus.configured) {
      void syncData('manual');
    }
  };

  const handleClearLogs = async () => {
    try {
      await clearApiLogs();
      setApiLogs([]);
    } catch {
      // Ignore
    }
  };

  const handleCommentsSignIn = async () => {
    setCommentsError(null);
    setCommentsSigningIn(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in was canceled.';
      if (!msg.includes('popup-closed-by-user')) {
        setCommentsError(msg);
      }
    } finally {
      setCommentsSigningIn(false);
    }
  };

  const handleCommentsSignOut = async () => {
    setShowAccessModal(false);
    await signOut(auth).catch(() => {});
  };

  const handleOpenAddColumn = () => {
    if (!firebaseUser || !commentsWorkspaceReady) {
      void handleCommentsSignIn();
      return;
    }
    setColumnModalError(null);
    setShowAddColumnModal(true);
  };

  const handleCreateCustomColumn = async (name: string) => {
    if (!firebaseUser) return;
    setColumnModalSubmitting(true);
    setColumnModalError(null);
    try {
      const maxOrder = customColumns.reduce((max, col) => Math.max(max, col.order), -1);
      await createCustomColumn({
        workspaceId: annotationWorkspaceId,
        name,
        order: maxOrder + 1,
        uid: firebaseUser.uid,
      });
      setShowAddColumnModal(false);
    } catch (err) {
      setColumnModalError(extractFirestoreErrorMessage(err));
    } finally {
      setColumnModalSubmitting(false);
    }
  };

  const handleRenameCustomColumnSubmit = async (name: string) => {
    if (!renamingColumnId) return;
    setColumnModalSubmitting(true);
    setColumnModalError(null);
    try {
      await renameCustomColumn({
        workspaceId: annotationWorkspaceId,
        columnId: renamingColumnId,
        name,
      });
      setRenamingColumnId(null);
    } catch (err) {
      setColumnModalError(extractFirestoreErrorMessage(err));
    } finally {
      setColumnModalSubmitting(false);
    }
  };

  const handleConfirmDeleteCustomColumn = async () => {
    if (!deletingColumnId) return;
    setColumnModalSubmitting(true);
    setColumnModalError(null);
    try {
      const cellIds: string[] = [];
      customCellsMap.forEach((cell) => {
        if (cell.columnId === deletingColumnId) cellIds.push(cell.cellId);
      });
      await deleteCustomColumnWithCells({
        workspaceId: annotationWorkspaceId,
        columnId: deletingColumnId,
        cellIds,
      });
      setDeletingColumnId(null);
    } catch (err) {
      setColumnModalError(extractFirestoreErrorMessage(err));
    } finally {
      setColumnModalSubmitting(false);
    }
  };

  const handleSaveCustomCell = useCallback(
    async (params: {
      columnId: string;
      recordKey: string;
      recordIdLabel: string;
      value: string;
    }) => {
      if (!firebaseUser || !commentsWorkspaceReady) {
        setCommentsError('Sign in with Google to save custom column values.');
        return;
      }
      const cellId = buildCellDocId(params.columnId, params.recordKey);
      const existingCell = customCellsMap.get(cellId);

      pendingSavesCountRef.current += 1;
      setGlobalSaveState('saving');
      setGlobalSaveError(null);
      setCellStatuses((prev) => ({
        ...prev,
        [cellId]: { state: 'saving' },
      }));

      try {
        const result = await saveCustomCellValue({
          workspaceId: annotationWorkspaceId,
          columnId: params.columnId,
          recordKey: params.recordKey,
          recordIdLabel: params.recordIdLabel,
          value: params.value,
          uid: firebaseUser.uid,
          existingCell,
        });

        pendingSavesCountRef.current = Math.max(0, pendingSavesCountRef.current - 1);
        setCellStatuses((prev) => ({
          ...prev,
          [cellId]: { state: result === 'noop' ? 'idle' : 'saved' },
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
        const message = extractFirestoreErrorMessage(err);
        setGlobalSaveState('error');
        setGlobalSaveError(message);
        setCellStatuses((prev) => ({
          ...prev,
          [cellId]: { state: 'error', error: message },
        }));
      }
    },
    [firebaseUser, commentsWorkspaceReady, annotationWorkspaceId, customCellsMap],
  );

  // Merge original read-only Zoho columns with persistent custom editable columns
  const unifiedColumns = useMemo<UnifiedColumn[]>(() => {
    const zohoCols: UnifiedColumn[] = (sheetData?.columns ?? []).map((col, idx) => ({
      ...col,
      index: idx,
      source: 'zoho',
    }));
    const offset = zohoCols.length;
    const customCols: UnifiedColumn[] = customColumns.map((col, idx) => ({
      key: `custom_${col.id}`,
      name: col.name,
      index: offset + idx,
      dataType: 'text',
      source: 'custom',
      customColumnId: col.id,
      isDefault: col.isDefault,
    }));
    return [...zohoCols, ...customCols];
  }, [sheetData?.columns, customColumns]);

  // Merge Zoho rows with Firestore custom cell values matched strictly by stable recordKey
  const mergedRows = useMemo<IndexedDisplayRow[]>(() => {
    if (!sheetData) return [];
    const zohoCount = sheetData.columns.length;
    const customCount = customColumns.length;
    return sheetData.rows.map((zohoRow, rowIdx) => {
      const recordKey = rowKeyInfo.recordKeys[rowIdx] ?? '';
      const recordIdLabel = rowKeyInfo.recordIdLabels[rowIdx] ?? '';
      if (customCount === 0) {
        return {
          recordKey,
          recordIdLabel,
          values: zohoRow,
        };
      }
      const values: CellValue[] = new Array(zohoCount + customCount);
      for (let c = 0; c < zohoCount; c++) {
        values[c] = zohoRow[c] ?? null;
      }
      for (let k = 0; k < customCount; k++) {
        const col = customColumns[k];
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
  }, [sheetData, customColumns, customCellsMap, rowKeyInfo]);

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
      <div className="h-screen w-screen flex items-center justify-center bg-white text-sm text-slate-500">
        Loading Zoho Live Sheet...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <AccessGate
        bootstrapMode={bootstrapMode}
        onAuthenticated={() => setAuthenticated(true)}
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
          <span className="text-[16px] font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            Zoho Live Sheet
          </span>
        </div>

        <nav className="hidden md:flex items-center gap-5 text-xs font-medium text-slate-600 shrink-0">
          <button
            type="button"
            onClick={() => setActiveView('sheet')}
            className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors ${
              activeView === 'sheet'
                ? 'border-[#188038] text-slate-900'
                : 'border-transparent hover:text-slate-900'
            }`}
          >
            Spreadsheet
          </button>
          <button
            type="button"
            onClick={() => setActiveView('settings')}
            className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors ${
              activeView === 'settings'
                ? 'border-[#188038] text-slate-900'
                : 'border-transparent hover:text-slate-900'
            }`}
          >
            Connection Settings
          </button>
          {configStatus?.viewUrl && (
            <a
              href={configStatus.viewUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 py-1 hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Zoho View
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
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
            onClick={() => setActiveView((v) => (v === 'settings' ? 'sheet' : 'settings'))}
            className="md:hidden h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:bg-[#f1f3f4] rounded-md whitespace-nowrap"
            aria-label="Connection Settings"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>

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

      {activeView === 'settings' ? (
        <ConnectionSettings
          configStatus={configStatus}
          dataCenters={dataCenters}
          hasData={Boolean(sheetData)}
          onBackToSheet={() => setActiveView('sheet')}
          onConfigSavedAndSync={handleConfigSavedAndSync}
        />
      ) : (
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

              {firebaseUser && commentsWorkspaceReady ? (
                <button
                  type="button"
                  onClick={() => setShowAccessModal(true)}
                  className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-[#d0d7de] rounded-md hover:bg-[#f1f3f4] transition-colors whitespace-nowrap shrink-0"
                  title={`Firestore comments synced as ${firebaseUser.email ?? 'signed-in user'}`}
                >
                  <Users className="w-3.5 h-3.5 text-[#188038]" />
                  <span className="hidden lg:inline">Access</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleCommentsSignIn()}
                  disabled={commentsSigningIn}
                  className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-[#1a73e8] bg-white border border-[#c2d7fa] rounded-md hover:bg-[#e8f0fe] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
                  title="Sign in with Google to load and save permanent custom columns & comments"
                >
                  <Cloud className="w-3.5 h-3.5" />
                  <span>{commentsSigningIn ? 'Connecting...' : 'Sync Comments'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleOpenAddColumn}
                className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-800 bg-white border border-[#d0d7de] rounded-md hover:bg-[#f1f3f4] transition-colors whitespace-nowrap shrink-0"
                title="Add a permanent editable custom column"
              >
                <Plus className="w-3.5 h-3.5 text-[#188038]" />
                <span>Add Column</span>
              </button>

              <button
                type="button"
                onClick={() => void syncData('manual')}
                disabled={jobState?.running || !configStatus?.configured}
                className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-[#188038] hover:bg-[#137333] disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${jobState?.running ? 'animate-spin' : ''}`}
                />
                <span>{jobState?.running ? 'Syncing...' : 'Manual Refresh'}</span>
              </button>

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

          {/* Minimal Auto-Refresh Status Bar (90-minute server schedule) */}
          <div className="shrink-0 px-4 py-1.5 bg-white border-b border-[#e2e5e9] flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11.5px] text-slate-600 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
              <span className="font-medium text-slate-800 whitespace-nowrap">
                Auto Refresh: ON
              </span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="whitespace-nowrap">Refresh Interval: 90 Minutes</span>
              <span aria-hidden="true" className="text-slate-300 hidden sm:inline">
                ·
              </span>
              <span className="whitespace-nowrap">
                Last Successful Sync:{' '}
                <span className="text-slate-800">
                  {formatSyncTimestamp(lastSuccessfulSyncIso)}
                </span>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 shrink-0">
              <span className="whitespace-nowrap">
                {isRetryPending ? 'Next Retry:' : 'Next Scheduled Sync:'}{' '}
                <span className={isRetryPending ? 'text-[#b06000] font-medium' : 'text-slate-800'}>
                  {formatSyncTimestamp(nextScheduledSyncIso)}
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
                  onClick={() => setActiveView('settings')}
                  className="font-semibold underline whitespace-nowrap"
                >
                  Check settings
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

          {/* Firestore Comments Sync Error Notice */}
          {commentsError && (
            <div
              role="alert"
              className="shrink-0 px-4 py-2 bg-[#fef7e0] border-b border-[#fbbc04]/40 flex items-center justify-between gap-3 text-xs text-[#b06000]"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span className="truncate">Comments database: {commentsError}</span>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                {!firebaseUser && (
                  <button
                    type="button"
                    onClick={() => void handleCommentsSignIn()}
                    className="font-semibold underline whitespace-nowrap"
                  >
                    Sign in
                  </button>
                )}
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
              <p className="text-sm text-slate-600 max-w-md mb-5">
                Missing required credentials: {configStatus.missingFields.join(', ')}. Once
                configured, Zoho Live Sheet will automatically synchronize every 90 minutes.
              </p>
              <button
                type="button"
                onClick={() => setActiveView('settings')}
                className="h-9 px-4 text-xs font-medium text-white bg-[#188038] hover:bg-[#137333] rounded-md"
              >
                Open Connection Settings
              </button>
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
                <button
                  type="button"
                  onClick={() => setActiveView('settings')}
                  className="h-9 px-4 text-xs font-medium text-slate-700 border border-[#dadce0] rounded-md hover:bg-[#f8f9fa]"
                >
                  Connection Settings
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
              canEditCustomCells={Boolean(firebaseUser && commentsWorkspaceReady)}
              cellStatuses={cellStatuses}
              onSaveCustomCell={handleSaveCustomCell}
              onRequestCommentsAuth={() => void handleCommentsSignIn()}
              onRenameCustomColumn={(colId) => {
                setColumnModalError(null);
                setRenamingColumnId(colId);
              }}
              onDeleteCustomColumn={(colId) => {
                setColumnModalError(null);
                setDeletingColumnId(colId);
              }}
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
                {customColumns.length > 0 ? ` (${customColumns.length} custom)` : ''}
              </span>
              {rowKeyInfo.strategyLabel && customColumns.length > 0 && (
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
                View {configStatus?.viewId ?? '1700113000087725444'}
              </span>
            </div>
          </footer>
        </>
      )}

      {/* Custom Column Modals */}
      {showAddColumnModal && (
        <ColumnNameModal
          mode="create"
          existingNames={unifiedColumns.map((c) => c.name)}
          submitting={columnModalSubmitting}
          error={columnModalError}
          onSubmit={(name) => void handleCreateCustomColumn(name)}
          onClose={() => setShowAddColumnModal(false)}
        />
      )}

      {renamingColumnId && (
        <ColumnNameModal
          mode="rename"
          initialName={customColumns.find((c) => c.id === renamingColumnId)?.name ?? ''}
          existingNames={unifiedColumns.map((c) => c.name)}
          submitting={columnModalSubmitting}
          error={columnModalError}
          onSubmit={(name) => void handleRenameCustomColumnSubmit(name)}
          onClose={() => setRenamingColumnId(null)}
        />
      )}

      {deletingColumnId && (
        <DeleteColumnModal
          columnName={customColumns.find((c) => c.id === deletingColumnId)?.name ?? 'Custom Column'}
          savedCellCount={
            Array.from(customCellsMap.values()).filter((cell) => cell.columnId === deletingColumnId)
              .length
          }
          submitting={columnModalSubmitting}
          error={columnModalError}
          onConfirm={() => void handleConfirmDeleteCustomColumn()}
          onClose={() => setDeletingColumnId(null)}
        />
      )}

      {showAccessModal && firebaseUser && (
        <CommentsAccessModal
          workspaceId={annotationWorkspaceId}
          currentUid={firebaseUser.uid}
          currentEmail={firebaseUser.email ?? ''}
          isAdmin={isWorkspaceAdmin}
          onSignOut={() => void handleCommentsSignOut()}
          onClose={() => setShowAccessModal(false)}
        />
      )}
    </div>
  );
}
