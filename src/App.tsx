import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Calculator,
  FileText,
  FolderKanban,
  Network,
  Radar,
  Settings,
  Sliders,
  Workflow,
} from 'lucide-react';
import type {
  AppSection,
  BoardComment,
  CollabPresence,
  FormulaSheetRecord,
  FreehandStroke,
  GraphDocument,
  GraphEdge,
  GraphNode,
  GraphPage,
  NoteRecord,
  StarterTemplateId,
  StickyNote,
  ThemeMode,
  UtilitySubTab,
  WorkspaceBoard,
  WorkspacePrivacyConfig,
} from './types/linkdraw';
import { auth, signInWithGoogle, signOutUser, testConnection } from './lib/firebase';
import {
  addBoardComment,
  buildCollabMetaFromGraph,
  type CollabElementMeta,
  createCollabBoard,
  createPersonalBoard,
  deleteBoardComment,
  deleteUserFormulaSheet,
  deleteUserNote,
  deleteWorkspaceBoard,
  deleteWorkspaceLockConfig,
  fetchCollabBoardGraph,
  joinCollabBoardByCode,
  leaveCollabBoard,
  makeSafeId,
  removeCollabMember,
  renameCollabBoard,
  savePersonalBoardGraph,
  saveUserFormulaSheet,
  saveUserNote,
  saveWorkspaceLockConfig,
  subscribeBoardComments,
  subscribeCollabBoards,
  subscribeCollabElements,
  subscribePersonalBoards,
  subscribePresence,
  subscribeUserFormulaSheets,
  subscribeUserNotes,
  subscribeWorkspaceLocks,
  syncCollabElementDiff,
  updateCollabBoardSettings,
  upsertPresence,
} from './lib/firestoreSync';
import { cloneGraphNodeWithFeatures } from './lib/nodeClone';
import {
  createStarterTemplate,
  DEFAULT_LAYERS,
  DEFAULT_PAGE_ID,
  DEFAULT_SETTINGS,
  filterGraphByPage,
  makeDefaultPages,
  normalizePages,
  resolveElementPageId,
} from './lib/templates';
import { ErrorBoundary } from './components/ErrorBoundary';
import { WorkspacesHome } from './components/WorkspacesHome';
import { CanvasWorkspace } from './components/CanvasWorkspace';
import {
  EdgeInspectorModal,
  NodeInspectorModal,
  StickyInspectorModal,
} from './components/Inspectors';
import { CollaboratorsModal, CommentsDrawer } from './components/CollabModals';
import { NotesStudio } from './components/NotesStudio';
import { UtilitiesSuite } from './components/UtilitiesSuite';
import {
  LockedWorkspaceGate,
  UnlockWorkspaceModal,
  WorkspaceLockSetupModal,
} from './components/WorkspaceLockModal';

const EMPTY_GRAPH: GraphDocument = {
  pages: makeDefaultPages(),
  nodes: [],
  edges: [],
  stickies: [],
  strokes: [],
  layers: DEFAULT_LAYERS.map((l) => ({ ...l })),
  settings: { ...DEFAULT_SETTINGS },
};

function cloneGraph(g: GraphDocument): GraphDocument {
  return JSON.parse(JSON.stringify(g)) as GraphDocument;
}

export default function App() {
  return (
    <ErrorBoundary>
      <LinkDrawApp />
    </ErrorBoundary>
  );
}

function LinkDrawApp() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState('');
  const [signingIn, setSigningIn] = useState(false);

  const [section, setSection] = useState<AppSection>('workspaces');
  const [utilitySubTab, setUtilitySubTab] = useState<UtilitySubTab>('algos');
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('linkdraw_theme');
    return saved === 'dark' || saved === 'high_contrast' ? saved : 'light';
  });
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);

  useEffect(() => {
    const handleQuota = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', handleQuota);
  }, []);

  // Workspaces & Notes from Firestore
  const [collabBoards, setCollabBoards] = useState<WorkspaceBoard[]>([]);
  const [personalBoards, setPersonalBoards] = useState<WorkspaceBoard[]>([]);
  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [formulaSheets, setFormulaSheets] = useState<Record<string, FormulaSheetRecord>>({});
  const [workspaceLocks, setWorkspaceLocks] = useState<Record<string, WorkspacePrivacyConfig>>({});
  const [unlockedBoardIds, setUnlockedBoardIds] = useState<Set<string>>(() => new Set());
  const [lockSetupBoard, setLockSetupBoard] = useState<WorkspaceBoard | null>(null);
  const [unlockPrompt, setUnlockPrompt] = useState<{
    board: WorkspaceBoard;
    actionLabel: string;
    onUnlocked: () => void;
  } | null>(null);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);

  // Active Canvas Graph + Pages + Undo/Redo
  const [graph, setGraph] = useState<GraphDocument>(EMPTY_GRAPH);
  const [activePageId, setActivePageId] = useState<string>(DEFAULT_PAGE_ID);
  const [undoStack, setUndoStack] = useState<{ graph: GraphDocument; pageId: string }[]>([]);
  const [redoStack, setRedoStack] = useState<{ graph: GraphDocument; pageId: string }[]>([]);

  // Collaboration state
  const [presence, setPresence] = useState<CollabPresence[]>([]);
  const [comments, setComments] = useState<BoardComment[]>([]);
  const [showCommentsDrawer, setShowCommentsDrawer] = useState(false);
  const [showCollaboratorsModal, setShowCollaboratorsModal] = useState(false);

  // Selection, Highlights & Inspectors
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [selectedStickyId, setSelectedStickyId] = useState<string | null>(null);
  const [highlightedNodeIds, setHighlightedNodeIds] = useState<Set<string>>(new Set());
  const [highlightedEdgeIds, setHighlightedEdgeIds] = useState<Set<string>>(new Set());
  const [focusRequest, setFocusRequest] = useState<{ x: number; y: number; ts: number } | null>(null);

  const [inspectedNode, setInspectedNode] = useState<GraphNode | null>(null);
  const [inspectedEdge, setInspectedEdge] = useState<GraphEdge | null>(null);
  const [inspectedSticky, setInspectedSticky] = useState<StickyNote | null>(null);
  const [notesTargetNodeId, setNotesTargetNodeId] = useState<string | null>(null);
  const [pendingOsintSeed, setPendingOsintSeed] = useState<{
    text: string;
    sourceLabel?: string;
    ts: number;
  } | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Sync tracking refs
  const lastCollabMetaRef = useRef<Map<string, CollabElementMeta>>(new Map());
  const collabPendingCountRef = useRef(0);
  const collabSyncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const activeBoardIdRef = useRef<string | null>(activeBoardId);
  activeBoardIdRef.current = activeBoardId;
  const activeBoardSettingsRef = useRef<GraphDocument['settings']>({ ...DEFAULT_SETTINGS });
  const latestCollabSnapshotRef = useRef<{
    boardId: string;
    pages: GraphPage[];
    nodes: GraphNode[];
    edges: GraphEdge[];
    stickies: StickyNote[];
    strokes: FreehandStroke[];
    elementMeta: Map<string, CollabElementMeta>;
  } | null>(null);
  const personalSaveTimerRef = useRef<number | null>(null);
  const pendingPersonalSaveRef = useRef<{
    uid: string;
    boardId: string;
    title: string;
    description: string;
    graph: GraphDocument;
  } | null>(null);
  const graphRef = useRef<GraphDocument>(graph);
  graphRef.current = graph;
  const pages = useMemo(() => normalizePages(graph.pages), [graph.pages]);
  const effectivePageId = useMemo(
    () => (pages.some((p) => p.id === activePageId) ? activePageId : pages[0].id),
    [pages, activePageId]
  );
  const effectivePageIdRef = useRef<string>(effectivePageId);
  effectivePageIdRef.current = effectivePageId;
  const activePageGraph = useMemo(
    () => filterGraphByPage(graph, effectivePageId),
    [graph, effectivePageId]
  );
  const pageNodeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const p of pages) counts[p.id] = 0;
    for (const n of graph.nodes) {
      const pid = resolveElementPageId(n.pageId, pages);
      counts[pid] = (counts[pid] ?? 0) + 1;
    }
    return counts;
  }, [graph.nodes, pages]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const flushPersonalSave = useCallback(() => {
    if (personalSaveTimerRef.current) {
      window.clearTimeout(personalSaveTimerRef.current);
      personalSaveTimerRef.current = null;
    }
    const pending = pendingPersonalSaveRef.current;
    if (!pending) return;
    pendingPersonalSaveRef.current = null;
    const safeTitle = pending.title.trim() || 'Untitled Board';
    void savePersonalBoardGraph(
      pending.uid,
      pending.boardId,
      safeTitle,
      pending.description,
      pending.graph
    ).catch((err) => {
      const msg = err instanceof Error ? err.message : 'Unable to save board.';
      notify(`Save failed: ${msg}`);
    });
  }, [notify]);

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushPersonalSave();
    };
    window.addEventListener('pagehide', flushPersonalSave);
    window.addEventListener('beforeunload', flushPersonalSave);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushPersonalSave);
      window.removeEventListener('beforeunload', flushPersonalSave);
      document.removeEventListener('visibilitychange', handleVisibility);
      flushPersonalSave();
    };
  }, [flushPersonalSave]);

  // Theme class sync
  useEffect(() => {
    localStorage.setItem('linkdraw_theme', theme);
    const root = document.documentElement;
    root.classList.remove('dark', 'high-contrast');
    if (theme === 'dark') {
      root.classList.add('dark');
    } else if (theme === 'high_contrast') {
      root.classList.add('dark', 'high-contrast');
    }
  }, [theme]);

  // Boot connection check & Auth listener
  useEffect(() => {
    testConnection();
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  // Subscribe to boards, notes & workspace privacy locks when authenticated
  useEffect(() => {
    if (!user) {
      setCollabBoards([]);
      setPersonalBoards([]);
      setNotes([]);
      setFormulaSheets({});
      setWorkspaceLocks({});
      setUnlockedBoardIds(new Set());
      setLockSetupBoard(null);
      setUnlockPrompt(null);
      return;
    }
    const unsubCollab = subscribeCollabBoards(user.uid, setCollabBoards);
    const unsubPersonal = subscribePersonalBoards(user.uid, setPersonalBoards);
    const unsubNotes = subscribeUserNotes(user.uid, setNotes);
    const unsubSheets = subscribeUserFormulaSheets(user.uid, setFormulaSheets);
    const unsubLocks = subscribeWorkspaceLocks(user.uid, setWorkspaceLocks);
    return () => {
      unsubCollab();
      unsubPersonal();
      unsubNotes();
      unsubSheets();
      unsubLocks();
    };
  }, [user]);

  const allBoards = useMemo(
    () => [...collabBoards, ...personalBoards],
    [collabBoards, personalBoards]
  );

  const activeBoard = useMemo(
    () => allBoards.find((b) => b.id === activeBoardId) ?? null,
    [allBoards, activeBoardId]
  );

  if (activeBoard?.kind === 'shared') {
    activeBoardSettingsRef.current = {
      gridSnap: activeBoard.gridSnap,
      gridSize: activeBoard.gridSize,
      flowAnimation: activeBoard.flowAnimation,
    };
  }

  // Handle ?join=INVITE_CODE query parameter on boot
  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('join');
    if (code && /^[A-Z0-9]{6}$/i.test(code.trim())) {
      window.history.replaceState({}, '', window.location.pathname);
      joinCollabBoardByCode(code, user.uid, user.displayName || user.email || 'Collaborator')
        .then((boardId) => {
          lastCollabMetaRef.current = new Map();
          latestCollabSnapshotRef.current = null;
          collabPendingCountRef.current = 0;
          setUndoStack([]);
          setRedoStack([]);
          clearCanvasSelection();
          setActivePageId(DEFAULT_PAGE_ID);
          setActiveBoardId(boardId);
          setSection('canvas');
          notify(`Joined shared board (${code.toUpperCase()}).`);
        })
        .catch((err) => notify(err instanceof Error ? err.message : 'Unable to join board.'));
    }
  }, [user, notify]);

  // Subscribe to active shared board's elements, presence & comments
  useEffect(() => {
    if (!user || !activeBoard) {
      setPresence([]);
      setComments([]);
      return;
    }

    if (activeBoard.kind === 'personal') {
      if (activeBoard.graphData) {
        setGraph(activeBoard.graphData);
      }
      setPresence([]);
      setComments([]);
      return;
    }

    // Shared Live Board
    const targetBoardId = activeBoard.id;
    latestCollabSnapshotRef.current = null;
    const unsubElems = subscribeCollabElements(
      targetBoardId,
      ({ pages: nextPages, nodes, edges, stickies, strokes, elementMeta }) => {
        if (activeBoardIdRef.current !== targetBoardId) return;
        if (collabPendingCountRef.current > 0) {
          latestCollabSnapshotRef.current = {
            boardId: targetBoardId,
            pages: nextPages,
            nodes,
            edges,
            stickies,
            strokes,
            elementMeta,
          };
          return;
        }
        lastCollabMetaRef.current = elementMeta;
        setGraph((prev) => ({
          ...prev,
          pages: nextPages,
          nodes,
          edges,
          stickies,
          strokes,
          settings: activeBoardSettingsRef.current,
        }));
      }
    );

    const unsubPresence = subscribePresence(targetBoardId, setPresence);
    const unsubComments = subscribeBoardComments(targetBoardId, setComments);

    return () => {
      unsubElems();
      unsubPresence();
      unsubComments();
    };
  }, [user, activeBoard?.id, activeBoard?.kind]);

  // Keep shared board settings synced when board metadata updates
  useEffect(() => {
    if (activeBoard?.kind === 'shared') {
      const nextSettings = {
        gridSnap: activeBoard.gridSnap,
        gridSize: activeBoard.gridSize,
        flowAnimation: activeBoard.flowAnimation,
      };
      activeBoardSettingsRef.current = nextSettings;
      setGraph((prev) => ({
        ...prev,
        settings: nextSettings,
      }));
    }
  }, [activeBoard?.gridSnap, activeBoard?.gridSize, activeBoard?.flowAnimation, activeBoard?.kind]);

  // Presence heartbeat & selection sync
  useEffect(() => {
    if (!user || !activeBoard || activeBoard.kind !== 'shared') return;
    const displayName = user.displayName || user.email || 'Collaborator';
    const selId = selectedNodeIds[0] ?? null;
    upsertPresence(activeBoard.id, user.uid, displayName, selId, section).catch(() => {});

    const timer = window.setInterval(() => {
      upsertPresence(activeBoard.id, user.uid, displayName, selId, section).catch(() => {});
    }, 25000);
    return () => window.clearInterval(timer);
  }, [user, activeBoard?.id, activeBoard?.kind, selectedNodeIds, section]);

  // Persist graph changes (Undo/Redo + Firestore sync)
  const commitGraph = useCallback(
    (nextGraph: GraphDocument, recordUndo = true) => {
      const prev = graphRef.current;
      if (recordUndo) {
        setUndoStack((stk) => [
          ...stk.slice(-59),
          { graph: cloneGraph(prev), pageId: effectivePageIdRef.current },
        ]);
        setRedoStack([]);
      }
      setGraph(nextGraph);

      if (!user || !activeBoard) return;
      if (activeBoard.kind === 'shared') {
        const targetBoardId = activeBoard.id;
        const displayName = user.displayName || user.email || 'Collaborator';
        const graphSnapshot = nextGraph;
        collabPendingCountRef.current += 1;

        collabSyncQueueRef.current = collabSyncQueueRef.current
          .catch(() => {})
          .then(async () => {
            if (activeBoardIdRef.current !== targetBoardId) return;
            const updatedMeta = await syncCollabElementDiff(
              targetBoardId,
              user.uid,
              displayName,
              graphSnapshot,
              lastCollabMetaRef.current
            );
            if (activeBoardIdRef.current === targetBoardId) {
              lastCollabMetaRef.current = updatedMeta;
            }
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : 'Unable to save board changes.';
            notify(`Shared sync failed: ${msg}`);
          })
          .finally(() => {
            collabPendingCountRef.current = Math.max(0, collabPendingCountRef.current - 1);
            const deferred = latestCollabSnapshotRef.current;
            if (
              collabPendingCountRef.current === 0 &&
              deferred &&
              deferred.boardId === activeBoardIdRef.current
            ) {
              latestCollabSnapshotRef.current = null;
              lastCollabMetaRef.current = deferred.elementMeta;
              setGraph((curr) => ({
                ...curr,
                pages: deferred.pages,
                nodes: deferred.nodes,
                edges: deferred.edges,
                stickies: deferred.stickies,
                strokes: deferred.strokes,
                settings: activeBoardSettingsRef.current,
              }));
            }
          });

        if (
          nextGraph.settings.gridSnap !== prev.settings.gridSnap ||
          nextGraph.settings.gridSize !== prev.settings.gridSize ||
          nextGraph.settings.flowAnimation !== prev.settings.flowAnimation
        ) {
          activeBoardSettingsRef.current = { ...nextGraph.settings };
          updateCollabBoardSettings(targetBoardId, nextGraph.settings).catch((err) => {
            const msg = err instanceof Error ? err.message : 'Unable to save board settings.';
            notify(`Settings sync failed: ${msg}`);
          });
        }
      } else {
        if (personalSaveTimerRef.current) window.clearTimeout(personalSaveTimerRef.current);
        const targetBoardId = activeBoard.id;
        const targetTitle = activeBoard.title.trim() || 'Untitled Board';
        const targetDesc = activeBoard.description;
        pendingPersonalSaveRef.current = {
          uid: user.uid,
          boardId: targetBoardId,
          title: targetTitle,
          description: targetDesc,
          graph: nextGraph,
        };
        personalSaveTimerRef.current = window.setTimeout(() => {
          flushPersonalSave();
        }, 80);
      }
    },
    [user, activeBoard, notify, flushPersonalSave]
  );

  const commitPageGraph = useCallback(
    (nextPageGraph: GraphDocument, recordUndo = true) => {
      const prev = graphRef.current;
      const prevPages = normalizePages(prev.pages);
      const pageId = prevPages.some((p) => p.id === effectivePageIdRef.current)
        ? effectivePageIdRef.current
        : prevPages[0].id;
      const prevNodePageMap = new Map<string, string>();
      for (const n of prev.nodes) {
        prevNodePageMap.set(n.id, resolveElementPageId(n.pageId, prevPages));
      }
      for (const s of prev.stickies) {
        prevNodePageMap.set(s.id, resolveElementPageId(s.pageId, prevPages));
      }

      const otherNodes = prev.nodes.filter(
        (n) => resolveElementPageId(n.pageId, prevPages) !== pageId
      );
      const otherEdges = prev.edges.filter((e) => {
        const pid = e.pageId
          ? resolveElementPageId(e.pageId, prevPages)
          : prevNodePageMap.get(e.a) ?? prevNodePageMap.get(e.b) ?? resolveElementPageId(undefined, prevPages);
        return pid !== pageId;
      });
      const otherStickies = prev.stickies.filter(
        (s) => resolveElementPageId(s.pageId, prevPages) !== pageId
      );
      const otherStrokes = prev.strokes.filter(
        (st) => resolveElementPageId(st.pageId, prevPages) !== pageId
      );

      const stamp = pageId === DEFAULT_PAGE_ID ? undefined : pageId;
      const stampedNodes = nextPageGraph.nodes.map((n) => ({ ...n, pageId: stamp ?? n.pageId }));
      const stampedEdges = nextPageGraph.edges.map((e) => ({ ...e, pageId: stamp ?? e.pageId }));
      const stampedStickies = nextPageGraph.stickies.map((s) => ({
        ...s,
        pageId: stamp ?? s.pageId,
      }));
      const stampedStrokes = nextPageGraph.strokes.map((st) => ({
        ...st,
        pageId: stamp ?? st.pageId,
      }));

      commitGraph(
        {
          pages: prevPages,
          nodes: [...otherNodes, ...stampedNodes],
          edges: [...otherEdges, ...stampedEdges],
          stickies: [...otherStickies, ...stampedStickies],
          strokes: [...otherStrokes, ...stampedStrokes],
          layers: nextPageGraph.layers,
          settings: nextPageGraph.settings,
        },
        recordUndo
      );
    },
    [commitGraph]
  );

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    const prevEntry = undoStack[undoStack.length - 1];
    setUndoStack((stk) => stk.slice(0, -1));
    setRedoStack((stk) => [
      ...stk,
      { graph: cloneGraph(graphRef.current), pageId: effectivePageIdRef.current },
    ]);
    setActivePageId(prevEntry.pageId);
    commitGraph(prevEntry.graph, false);
  }, [undoStack, commitGraph]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const nextEntry = redoStack[redoStack.length - 1];
    setRedoStack((stk) => stk.slice(0, -1));
    setUndoStack((stk) => [
      ...stk,
      { graph: cloneGraph(graphRef.current), pageId: effectivePageIdRef.current },
    ]);
    setActivePageId(nextEntry.pageId);
    commitGraph(nextEntry.graph, false);
  }, [redoStack, commitGraph]);

  // Multi-Page Handlers
  const clearCanvasSelection = useCallback(() => {
    setSelectedNodeIds([]);
    setSelectedEdgeId(null);
    setSelectedStickyId(null);
    setHighlightedNodeIds(new Set());
    setHighlightedEdgeIds(new Set());
  }, []);

  const isBoardLocked = useCallback(
    (boardId: string | null | undefined) =>
      Boolean(boardId && workspaceLocks[boardId]?.locked && !unlockedBoardIds.has(boardId)),
    [workspaceLocks, unlockedBoardIds]
  );

  const unlockBoardForSession = useCallback((boardId: string) => {
    setUnlockedBoardIds((prev) => {
      if (prev.has(boardId)) return prev;
      const next = new Set(prev);
      next.add(boardId);
      return next;
    });
  }, []);

  const lockBoardForSession = useCallback(
    (board: WorkspaceBoard) => {
      setUnlockedBoardIds((prev) => {
        if (!prev.has(board.id)) return prev;
        const next = new Set(prev);
        next.delete(board.id);
        return next;
      });
      if (activeBoardIdRef.current === board.id) {
        clearCanvasSelection();
        setInspectedNode(null);
        setInspectedEdge(null);
        setInspectedSticky(null);
        setShowCommentsDrawer(false);
        setShowCollaboratorsModal(false);
      }
      notify(`Locked "${board.title}".`);
    },
    [clearCanvasSelection, notify]
  );

  const requireUnlock = useCallback(
    (board: WorkspaceBoard, actionLabel: string, onUnlocked: () => void) => {
      if (!isBoardLocked(board.id)) {
        onUnlocked();
        return;
      }
      setUnlockPrompt({ board, actionLabel, onUnlocked });
    },
    [isBoardLocked]
  );

  const handleToggleBlurAllImages = useCallback(
    async (board: WorkspaceBoard) => {
      if (!user) return;
      const existing = workspaceLocks[board.id];
      const nextBlur = !Boolean(existing?.blurImages);
      try {
        await saveWorkspaceLockConfig(user.uid, board.id, {
          locked: Boolean(existing?.locked),
          passcodeHash: existing?.passcodeHash ?? null,
          blurImages: nextBlur,
        });
        notify(
          nextBlur
            ? 'All images & video thumbnails blurred in this workspace.'
            : 'Workspace-wide image blur disabled.'
        );
      } catch (err) {
        notify(err instanceof Error ? err.message : 'Unable to update image blur setting.');
      }
    },
    [user, workspaceLocks, notify]
  );

  const visibleNotes = useMemo(
    () => notes.filter((n) => !n.boardId || !isBoardLocked(n.boardId)),
    [notes, isBoardLocked]
  );

  const handleSelectPage = useCallback(
    (pageId: string) => {
      clearCanvasSelection();
      setActivePageId(pageId);
    },
    [clearCanvasSelection]
  );

  const handleAddPage = useCallback(() => {
    const curr = graphRef.current;
    const currPages = normalizePages(curr.pages);
    const usedTitles = new Set(currPages.map((p) => p.title.toLowerCase()));
    let num = currPages.length + 1;
    while (usedTitles.has(`page ${num}`)) num += 1;
    const newPage: GraphPage = {
      id: makeSafeId('pg'),
      title: `Page ${num}`,
      order: currPages.length,
      createdAt: Date.now(),
    };
    const nextPages = [...currPages, newPage];
    clearCanvasSelection();
    setActivePageId(newPage.id);
    commitGraph({ ...curr, pages: nextPages }, true);
    notify(`Added "${newPage.title}".`);
  }, [clearCanvasSelection, commitGraph, notify]);

  const handleRenamePage = useCallback(
    (pageId: string, title: string) => {
      const trimmed = title.trim().slice(0, 120);
      if (!trimmed) return;
      const curr = graphRef.current;
      const currPages = normalizePages(curr.pages);
      const nextPages = currPages.map((p) => (p.id === pageId ? { ...p, title: trimmed } : p));
      commitGraph({ ...curr, pages: nextPages }, true);
    },
    [commitGraph]
  );

  const handleDuplicatePage = useCallback(
    (pageId: string) => {
      const curr = graphRef.current;
      const currPages = normalizePages(curr.pages);
      const sourceIdx = currPages.findIndex((p) => p.id === pageId);
      const sourcePage = currPages[sourceIdx] ?? currPages[0];
      const sourceGraph = filterGraphByPage(curr, sourcePage.id);
      const newPageId = makeSafeId('pg');
      const newPage: GraphPage = {
        id: newPageId,
        title: `${sourcePage.title} (Copy)`.slice(0, 120),
        order: sourceIdx + 1,
        createdAt: Date.now(),
      };
      const now = Date.now();
      const nodeIdMap = new Map<string, string>();
      const clonedNodes = sourceGraph.nodes.map((n) => {
        const nextId = makeSafeId('n');
        nodeIdMap.set(n.id, nextId);
        return { ...cloneGraph({ ...sourceGraph, nodes: [n], edges: [], stickies: [], strokes: [] }).nodes[0], id: nextId, pageId: newPageId, createdAt: now, updatedAt: now };
      });
      const clonedStickies = sourceGraph.stickies.map((s) => {
        const nextId = makeSafeId('s');
        nodeIdMap.set(s.id, nextId);
        return {
          ...s,
          id: nextId,
          pageId: newPageId,
          tags: s.tags ? [...s.tags] : undefined,
          createdAt: now,
          updatedAt: now,
        };
      });
      const clonedEdges = sourceGraph.edges
        .filter((e) => nodeIdMap.has(e.a) && nodeIdMap.has(e.b))
        .map((e) => ({
          ...e,
          id: makeSafeId('e'),
          pageId: newPageId,
          a: nodeIdMap.get(e.a)!,
          b: nodeIdMap.get(e.b)!,
          createdAt: now,
          updatedAt: now,
        }));
      const clonedStrokes = sourceGraph.strokes.map((st) => ({
        ...st,
        id: makeSafeId('st'),
        pageId: newPageId,
        points: st.points.map((pt) => ({ ...pt })),
        createdAt: now,
      }));

      const nextPages = [
        ...currPages.slice(0, sourceIdx + 1),
        newPage,
        ...currPages.slice(sourceIdx + 1),
      ].map((p, idx) => ({ ...p, order: idx }));

      clearCanvasSelection();
      setActivePageId(newPageId);
      commitGraph(
        {
          ...curr,
          pages: nextPages,
          nodes: [...curr.nodes, ...clonedNodes],
          edges: [...curr.edges, ...clonedEdges],
          stickies: [...curr.stickies, ...clonedStickies],
          strokes: [...curr.strokes, ...clonedStrokes],
        },
        true
      );
      notify(`Duplicated "${sourcePage.title}".`);
    },
    [clearCanvasSelection, commitGraph, notify]
  );

  const handleMovePage = useCallback(
    (pageId: string, direction: -1 | 1) => {
      const curr = graphRef.current;
      const currPages = normalizePages(curr.pages);
      const idx = currPages.findIndex((p) => p.id === pageId);
      const targetIdx = idx + direction;
      if (idx < 0 || targetIdx < 0 || targetIdx >= currPages.length) return;
      const reordered = [...currPages];
      const [moved] = reordered.splice(idx, 1);
      reordered.splice(targetIdx, 0, moved);
      const nextPages = reordered.map((p, i) => ({ ...p, order: i }));
      commitGraph({ ...curr, pages: nextPages }, true);
    },
    [commitGraph]
  );

  const handleDeletePage = useCallback(
    (pageId: string) => {
      const curr = graphRef.current;
      const currPages = normalizePages(curr.pages);
      if (currPages.length <= 1) {
        notify('At least one page is required.');
        return;
      }
      const delIdx = currPages.findIndex((p) => p.id === pageId);
      const removed = currPages[delIdx];
      const remainingPages = currPages
        .filter((p) => p.id !== pageId)
        .map((p, idx) => ({ ...p, order: idx }));

      const prevNodePageMap = new Map<string, string>();
      for (const n of curr.nodes) {
        prevNodePageMap.set(n.id, resolveElementPageId(n.pageId, currPages));
      }
      for (const s of curr.stickies) {
        prevNodePageMap.set(s.id, resolveElementPageId(s.pageId, currPages));
      }

      const nextNodes = curr.nodes.filter(
        (n) => resolveElementPageId(n.pageId, currPages) !== pageId
      );
      const nextEdges = curr.edges.filter((e) => {
        const pid = e.pageId
          ? resolveElementPageId(e.pageId, currPages)
          : prevNodePageMap.get(e.a) ?? prevNodePageMap.get(e.b) ?? resolveElementPageId(undefined, currPages);
        return pid !== pageId;
      });
      const nextStickies = curr.stickies.filter(
        (s) => resolveElementPageId(s.pageId, currPages) !== pageId
      );
      const nextStrokes = curr.strokes.filter(
        (st) => resolveElementPageId(st.pageId, currPages) !== pageId
      );

      const nextActive = remainingPages[Math.max(0, Math.min(delIdx, remainingPages.length - 1))];
      clearCanvasSelection();
      setActivePageId(nextActive.id);
      commitGraph(
        {
          ...curr,
          pages: remainingPages,
          nodes: nextNodes,
          edges: nextEdges,
          stickies: nextStickies,
          strokes: nextStrokes,
        },
        true
      );
      notify(`Deleted "${removed?.title ?? 'page'}".`);
    },
    [clearCanvasSelection, commitGraph, notify]
  );

  const handleMoveSelectionToPage = useCallback(
    (targetPageId: string) => {
      const curr = graphRef.current;
      const currPages = normalizePages(curr.pages);
      const targetPg = currPages.find((p) => p.id === targetPageId);
      if (!targetPg) return;

      const selectedNodeSet = new Set(selectedNodeIds);
      const stamp = targetPageId === DEFAULT_PAGE_ID ? DEFAULT_PAGE_ID : targetPageId;
      const nextNodes = curr.nodes.map((n) =>
        selectedNodeSet.has(n.id) ? { ...n, pageId: stamp, updatedAt: Date.now() } : n
      );
      const nextStickies = curr.stickies.map((s) =>
        s.id === selectedStickyId ? { ...s, pageId: stamp, updatedAt: Date.now() } : s
      );
      const entityPageAfter = new Map<string, string>();
      for (const n of nextNodes) {
        entityPageAfter.set(n.id, resolveElementPageId(n.pageId, currPages));
      }
      for (const s of nextStickies) {
        entityPageAfter.set(s.id, resolveElementPageId(s.pageId, currPages));
      }
      const nextEdges = curr.edges.map((e) => {
        const bothMovedOnTarget =
          entityPageAfter.get(e.a) === targetPageId && entityPageAfter.get(e.b) === targetPageId;
        const touchesSelection =
          selectedNodeSet.has(e.a) ||
          selectedNodeSet.has(e.b) ||
          e.a === selectedStickyId ||
          e.b === selectedStickyId;
        if (e.id === selectedEdgeId || (bothMovedOnTarget && touchesSelection)) {
          return { ...e, pageId: stamp, updatedAt: Date.now() };
        }
        return e;
      });

      clearCanvasSelection();
      setActivePageId(targetPageId);
      commitGraph(
        {
          ...curr,
          nodes: nextNodes,
          edges: nextEdges,
          stickies: nextStickies,
        },
        true
      );
      notify(`Moved selection to "${targetPg.title}".`);
    },
    [clearCanvasSelection, commitGraph, notify, selectedEdgeId, selectedNodeIds, selectedStickyId]
  );

  // Workspace Handlers
  const handleSelectBoard = (board: WorkspaceBoard) => {
    flushPersonalSave();
    setUndoStack([]);
    setRedoStack([]);
    clearCanvasSelection();
    lastCollabMetaRef.current = new Map();
    latestCollabSnapshotRef.current = null;
    collabPendingCountRef.current = 0;
    setActiveBoardId(board.id);
    if (board.kind === 'personal' && board.graphData) {
      const normPages = normalizePages(board.graphData.pages);
      setActivePageId(normPages[0].id);
      setGraph({ ...board.graphData, pages: normPages });
    } else {
      activeBoardSettingsRef.current = {
        gridSnap: board.gridSnap,
        gridSize: board.gridSize,
        flowAnimation: board.flowAnimation,
      };
      setActivePageId(DEFAULT_PAGE_ID);
      setGraph(EMPTY_GRAPH);
    }
    setSection('canvas');
  };

  const handleCreateBoard = async (opts: {
    title: string;
    description: string;
    shared: boolean;
    template: StarterTemplateId;
    customGraph?: GraphDocument;
  }) => {
    if (!user) return;
    flushPersonalSave();
    const rawInitial = opts.customGraph ?? createStarterTemplate(opts.template);
    const normPages = normalizePages(rawInitial.pages);
    const initialGraph: GraphDocument = { ...rawInitial, pages: normPages };
    const displayName = user.displayName || user.email || 'User';
    const created = opts.shared
      ? await createCollabBoard(user.uid, displayName, opts.title, opts.description, initialGraph)
      : await createPersonalBoard(user.uid, opts.title, opts.description, initialGraph);
    setUndoStack([]);
    setRedoStack([]);
    latestCollabSnapshotRef.current = null;
    collabPendingCountRef.current = 0;
    lastCollabMetaRef.current = opts.shared
      ? buildCollabMetaFromGraph(initialGraph)
      : new Map();
    if (opts.shared) {
      activeBoardSettingsRef.current = { ...initialGraph.settings };
    }
    setActiveBoardId(created.id);
    setActivePageId(normPages[0].id);
    setGraph(initialGraph);
    setSection('canvas');
    notify(
      opts.shared && created.inviteCode
        ? `Created shared board "${created.title}" · Code ${created.inviteCode}`
        : `Created personal board "${created.title}".`
    );
  };

  const handleJoinBoard = async (code: string) => {
    if (!user) return;
    const boardId = await joinCollabBoardByCode(
      code,
      user.uid,
      user.displayName || user.email || 'Collaborator'
    );
    lastCollabMetaRef.current = new Map();
    latestCollabSnapshotRef.current = null;
    collabPendingCountRef.current = 0;
    setUndoStack([]);
    setRedoStack([]);
    clearCanvasSelection();
    setActivePageId(DEFAULT_PAGE_ID);
    setActiveBoardId(boardId);
    setSection('canvas');
    notify(`Joined shared board (${code}).`);
  };

  const handleDuplicateBoard = async (board: WorkspaceBoard) => {
    if (!user) return;
    const sourceGraph = board.graphData ?? (await fetchCollabBoardGraph(board));
    await createPersonalBoard(
      user.uid,
      `${board.title} (Copy)`,
      board.description,
      cloneGraph(sourceGraph)
    );
    notify(`Duplicated "${board.title}" as a personal board.`);
  };

  const handlePromoteToShared = async (board: WorkspaceBoard) => {
    if (!user) return;
    flushPersonalSave();
    const sourceGraph = cloneGraph(board.graphData ?? EMPTY_GRAPH);
    const displayName = user.displayName || user.email || 'User';
    const created = await createCollabBoard(
      user.uid,
      displayName,
      board.title,
      board.description,
      sourceGraph
    );
    setUndoStack([]);
    setRedoStack([]);
    latestCollabSnapshotRef.current = null;
    collabPendingCountRef.current = 0;
    lastCollabMetaRef.current = buildCollabMetaFromGraph(sourceGraph);
    activeBoardSettingsRef.current = { ...sourceGraph.settings };
    setActiveBoardId(created.id);
    setGraph(sourceGraph);
    setSection('canvas');
    notify(
      created.inviteCode
        ? `Published "${created.title}" as Shared Live · Code ${created.inviteCode}`
        : `Published "${created.title}" as Shared Live.`
    );
  };

  const handleDeleteOrLeaveBoard = async (board: WorkspaceBoard) => {
    if (!user) return;
    const isOwner = board.ownerId === user.uid;
    if (board.kind === 'shared' && !isOwner) {
      await leaveCollabBoard(board.id, user.uid, board.memberNames ?? {});
      notify(`Left shared board "${board.title}".`);
    } else {
      await deleteWorkspaceBoard(user.uid, board);
      notify(`Deleted "${board.title}".`);
    }
    if (workspaceLocks[board.id]) {
      deleteWorkspaceLockConfig(user.uid, board.id).catch(() => {});
    }
    if (activeBoardId === board.id) {
      setActiveBoardId(null);
      setGraph(EMPTY_GRAPH);
    }
  };

  const focusNodeOrEdgeOnCanvas = (targetId: string, kind: 'node' | 'edge') => {
    setSection('canvas');
    if (kind === 'node') {
      const node = graph.nodes.find((n) => n.id === targetId);
      if (node) {
        const targetPage = resolveElementPageId(node.pageId, pages);
        if (targetPage !== effectivePageId) setActivePageId(targetPage);
        setSelectedNodeIds([node.id]);
        setSelectedEdgeId(null);
        setSelectedStickyId(null);
        setFocusRequest({ x: node.x, y: node.y, ts: Date.now() });
        return;
      }
      const sticky = graph.stickies.find((s) => s.id === targetId);
      if (sticky) {
        const targetPage = resolveElementPageId(sticky.pageId, pages);
        if (targetPage !== effectivePageId) setActivePageId(targetPage);
        setSelectedNodeIds([]);
        setSelectedEdgeId(null);
        setSelectedStickyId(sticky.id);
        setFocusRequest({ x: sticky.x, y: sticky.y, ts: Date.now() });
      }
    } else {
      const edge = graph.edges.find((e) => e.id === targetId);
      if (edge) {
        const a = graph.nodes.find((n) => n.id === edge.a) ?? graph.stickies.find((s) => s.id === edge.a);
        const b = graph.nodes.find((n) => n.id === edge.b) ?? graph.stickies.find((s) => s.id === edge.b);
        const targetPage = resolveElementPageId(edge.pageId ?? a?.pageId, pages);
        if (targetPage !== effectivePageId) setActivePageId(targetPage);
        setSelectedNodeIds([]);
        setSelectedEdgeId(edge.id);
        setSelectedStickyId(null);
        if (a && b) {
          setFocusRequest({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, ts: Date.now() });
        }
      }
    }
  };

  // Sign-In Screen
  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-500 text-sm">
        Initializing LinkDraw Studio...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-6">
        <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 space-y-6">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center">
                <Workflow className="w-5 h-5" />
              </div>
              <span className="text-xl font-bold tracking-tight">LinkDraw</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight pt-2">
              Collaborative Graph Studio &amp; OSINT Workbench
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Sign in with Google to access real-time collaborative workspaces, graph algorithms, Notes Studio, and Formula Engine synced with LinkDraw Android.
            </p>
          </div>

          {authError && (
            <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 p-3 rounded-lg border border-red-200 dark:border-red-900">
              {authError}
            </p>
          )}

          <button
            onClick={async () => {
              setAuthError('');
              setSigningIn(true);
              try {
                await signInWithGoogle();
              } catch (err) {
                const msg = err instanceof Error ? err.message : 'Google Sign-In failed.';
                if (msg.includes('auth/unauthorized-domain')) {
                  setAuthError(
                    `Domain "${window.location.hostname}" is not in Firebase Auth Authorized Domains yet. Add it in Firebase Console → Authentication → Settings → Authorized domains.`
                  );
                } else {
                  setAuthError(msg);
                }
              } finally {
                setSigningIn(false);
              }
            }}
            disabled={signingIn}
            className="w-full py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium transition-colors disabled:opacity-50"
          >
            {signingIn ? 'Signing in...' : 'Continue with Google'}
          </button>
        </div>
      </div>
    );
  }

  const navItems: {
    id: string;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    active: boolean;
    onClick: () => void;
    disabled?: boolean;
  }[] = [
    {
      id: 'workspaces',
      label: 'Workspaces',
      icon: FolderKanban,
      active: section === 'workspaces',
      onClick: () => setSection('workspaces'),
    },
    {
      id: 'canvas',
      label: 'Canvas',
      icon: Workflow,
      active: section === 'canvas',
      onClick: () => setSection('canvas'),
      disabled: !activeBoard,
    },
    {
      id: 'notes',
      label: 'Notes',
      icon: FileText,
      active: section === 'notes',
      onClick: () => {
        setNotesTargetNodeId(null);
        setSection('notes');
      },
    },
    {
      id: 'algos',
      label: 'Algos',
      icon: Network,
      active: section === 'utilities' && utilitySubTab === 'algos',
      onClick: () => {
        setUtilitySubTab('algos');
        setSection('utilities');
      },
      disabled: !activeBoard,
    },
    {
      id: 'osint',
      label: 'OSINT',
      icon: Radar,
      active: section === 'utilities' && utilitySubTab === 'osint',
      onClick: () => {
        setUtilitySubTab('osint');
        setSection('utilities');
      },
      disabled: !activeBoard,
    },
    {
      id: 'formulas',
      label: 'Formulas',
      icon: Calculator,
      active: section === 'utilities' && utilitySubTab === 'formulas',
      onClick: () => {
        setUtilitySubTab('formulas');
        setSection('utilities');
      },
      disabled: !activeBoard,
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: Settings,
      active: section === 'utilities' && utilitySubTab === 'settings',
      onClick: () => {
        setUtilitySubTab('settings');
        setSection('utilities');
      },
    },
  ];

  const selectedSingleNode =
    selectedNodeIds.length > 0
      ? graph.nodes.find((n) => n.id === selectedNodeIds[0]) ?? null
      : null;

  const activeBoardLockConfig = activeBoard ? workspaceLocks[activeBoard.id] ?? null : null;
  const activeBoardLocked = Boolean(activeBoard && isBoardLocked(activeBoard.id));

  return (
    <div className="h-screen w-screen flex flex-col md:flex-row bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 overflow-hidden">
      {/* Desktop Navigation Rail */}
      <aside className="hidden md:flex flex-col w-20 lg:w-48 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
        <div className="h-14 px-4 flex items-center gap-2.5 border-b border-slate-200 dark:border-slate-800">
          <div className="w-7 h-7 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0">
            <Workflow className="w-4 h-4" />
          </div>
          <span className="hidden lg:inline font-bold text-sm tracking-tight truncate">
            LinkDraw
          </span>
        </div>

        <nav className="flex-1 p-2.5 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                disabled={item.disabled}
                onClick={item.onClick}
                className={`w-full flex items-center justify-center lg:justify-start gap-2.5 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  item.active
                    ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                } disabled:opacity-35 disabled:pointer-events-none`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="hidden lg:inline">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-200 dark:border-slate-800">
          <div className="text-xs font-medium truncate hidden lg:block">
            {user.displayName || 'Analyst'}
          </div>
          <div className="text-[11px] text-slate-400 truncate hidden lg:block">
            {user.email}
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="flex-1 min-w-0 min-h-0 relative overflow-hidden flex flex-col">
        {gmpQuotaExceeded && (
          <div
            role="status"
            className="sticky top-0 z-50 px-4 py-2 bg-amber-100 dark:bg-amber-950 border-b border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100 text-xs flex items-center justify-between gap-3 shrink-0"
          >
            <span>
              Google Maps Platform quota reached. If you are the app owner, visit{' '}
              <a
                href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                target="_blank"
                rel="noopener noreferrer"
                className="underline font-semibold hover:text-amber-800 dark:hover:text-amber-200"
              >
                maps developer site
              </a>{' '}
              for instructions to update your account.
            </span>
            <button
              type="button"
              onClick={() => setGmpQuotaExceeded(false)}
              className="px-2 py-0.5 rounded border border-amber-400/60 hover:bg-amber-200/60 dark:hover:bg-amber-900/60 text-[11px] font-medium shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}
        <div className="flex-1 min-w-0 min-h-0 relative overflow-hidden">
        {section === 'workspaces' && (
          <WorkspacesHome
            uid={user.uid}
            displayName={user.displayName || user.email || 'User'}
            boards={allBoards}
            activeBoardId={activeBoardId}
            onSelectBoard={handleSelectBoard}
            onCreateBoard={handleCreateBoard}
            onJoinBoard={handleJoinBoard}
            onDuplicateBoard={handleDuplicateBoard}
            onPromoteToShared={handlePromoteToShared}
            onDeleteOrLeaveBoard={handleDeleteOrLeaveBoard}
            workspaceLocks={workspaceLocks}
            unlockedBoardIds={unlockedBoardIds}
            onOpenLockSetup={(b) => setLockSetupBoard(b)}
            onQuickRelockBoard={lockBoardForSession}
            onRequireUnlock={requireUnlock}
            onNotify={notify}
          />
        )}

        {section === 'canvas' && activeBoard && activeBoardLocked && (
          <LockedWorkspaceGate
            board={activeBoard}
            hasPasscode={Boolean(activeBoardLockConfig?.passcodeHash)}
            onRequestUnlock={() =>
              requireUnlock(activeBoard, 'Open Workspace', () => setSection('canvas'))
            }
            onBackToWorkspaces={() => setSection('workspaces')}
          />
        )}

        {section === 'canvas' && activeBoard && !activeBoardLocked && (
          <CanvasWorkspace
            board={activeBoard}
            uid={user.uid}
            graph={activePageGraph}
            fullGraph={graph}
            pages={pages}
            activePageId={effectivePageId}
            pageNodeCounts={pageNodeCounts}
            theme={theme}
            presence={presence}
            commentCount={comments.length}
            selectedNodeIds={selectedNodeIds}
            selectedEdgeId={selectedEdgeId}
            selectedStickyId={selectedStickyId}
            highlightedNodeIds={highlightedNodeIds}
            highlightedEdgeIds={highlightedEdgeIds}
            focusRequest={focusRequest}
            canUndo={undoStack.length > 0}
            canRedo={redoStack.length > 0}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onSelectPage={handleSelectPage}
            onAddPage={handleAddPage}
            onRenamePage={handleRenamePage}
            onDuplicatePage={handleDuplicatePage}
            onDeletePage={handleDeletePage}
            onMovePage={handleMovePage}
            onMoveSelectionToPage={handleMoveSelectionToPage}
            onCommitGraph={commitPageGraph}
            onSelectionChange={(nIds, eId, sId) => {
              setSelectedNodeIds(nIds);
              setSelectedEdgeId(eId);
              setSelectedStickyId(sId);
            }}
            onInspectNode={(n) => setInspectedNode(n)}
            onInspectEdge={(e) => setInspectedEdge(e)}
            onInspectSticky={(s) => setInspectedSticky(s)}
            onOpenComments={() => setShowCommentsDrawer(true)}
            onOpenCollaborators={() => setShowCollaboratorsModal(true)}
            blurAllImages={Boolean(activeBoardLockConfig?.blurImages)}
            hasWorkspaceLock={Boolean(activeBoardLockConfig?.locked)}
            onToggleBlurAllImages={() => void handleToggleBlurAllImages(activeBoard)}
            onLockWorkspaceNow={() => lockBoardForSession(activeBoard)}
            onOpenWorkspaceLockSetup={() => setLockSetupBoard(activeBoard)}
            onSendToOsint={(text, sourceLabel) => {
              setPendingOsintSeed({ text, sourceLabel, ts: Date.now() });
              setUtilitySubTab('osint');
              setSection('utilities');
            }}
            onNotify={notify}
          />
        )}

        {section === 'canvas' && !activeBoard && (
          <div className="h-full flex flex-col items-center justify-center p-6 text-center space-y-3">
            <p className="text-base font-medium">No workspace open</p>
            <button
              onClick={() => setSection('workspaces')}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white"
            >
              Open Workspaces
            </button>
          </div>
        )}

        {section === 'notes' && activeBoard && activeBoardLocked && (
          <LockedWorkspaceGate
            board={activeBoard}
            hasPasscode={Boolean(activeBoardLockConfig?.passcodeHash)}
            onRequestUnlock={() => requireUnlock(activeBoard, 'View Workspace Notes', () => {})}
            onBackToWorkspaces={() => setSection('workspaces')}
          />
        )}

        {section === 'notes' && (!activeBoard || !activeBoardLocked) && (
          <NotesStudio
            uid={user.uid}
            boardId={activeBoardId}
            boardTitle={activeBoard?.title}
            nodes={graph.nodes}
            notes={visibleNotes}
            initialSelectedNodeId={notesTargetNodeId}
            onSaveNote={async (note, isNew, silent) => {
              await saveUserNote(user.uid, note, isNew);
              if (!silent) {
                notify('Note saved & synced.');
              }
            }}
            onDeleteNote={async (noteId) => {
              await deleteUserNote(user.uid, noteId);
              notify('Note deleted.');
            }}
            onJumpToNode={(nodeId) => {
              setNotesTargetNodeId(null);
              focusNodeOrEdgeOnCanvas(nodeId, 'node');
            }}
            onCreateNodeFromNote={async (note) => {
              if (!activeBoard) {
                notify('Open a workspace first to spawn a node on its canvas.');
                return;
              }
              const now = Date.now();
              const newNode: GraphNode = {
                id: makeSafeId('n'),
                pageId: effectivePageId,
                x: Math.round((Math.random() - 0.5) * 160),
                y: Math.round((Math.random() - 0.5) * 120),
                w: 170,
                h: 64,
                text: note.title.slice(0, 60),
                shape: 'rounded',
                color: '#dbeafe',
                icon: '📝',
                iconPosition: 'left',
                tags: [...note.tags],
                metadata: { note_type: note.noteType, priority: note.priority },
                layer: 'Data',
                createdAt: now,
                updatedAt: now,
              };
              const nextPageGraph = { ...activePageGraph, nodes: [...activePageGraph.nodes, newNode] };
              commitPageGraph(nextPageGraph, true);
              try {
                const noteExists = notes.some((existing) => existing.id === note.id);
                await saveUserNote(
                  user.uid,
                  { ...note, linkedNodeId: newNode.id, linkedNodeName: newNode.text },
                  !noteExists
                );
                setNotesTargetNodeId(null);
                focusNodeOrEdgeOnCanvas(newNode.id, 'node');
                notify(`Created node "${newNode.text}" from note.`);
              } catch {
                notify('Node created, but linking note failed to sync.');
              }
            }}
            onSpawnAiNodes={(specs) => {
              if (!activeBoard) {
                notify('Open a workspace first to add extracted nodes onto its canvas.');
                return;
              }
              const now = Date.now();
              const spawned: GraphNode[] = specs.map((spec, idx) => {
                const angle = (2 * Math.PI * idx) / Math.max(1, specs.length);
                const radius = 160 + (idx % 2) * 50;
                return {
                  id: makeSafeId('ain'),
                  pageId: effectivePageId,
                  x: Math.round(Math.cos(angle) * radius),
                  y: Math.round(Math.sin(angle) * radius),
                  w: Math.max(150, Math.min(230, spec.label.length * 7 + 44)),
                  h: 58,
                  text: spec.label,
                  shape: (spec.shape || 'rounded') as GraphNode['shape'],
                  color: '#dbeafe',
                  tags: spec.tags ?? [],
                  metadata: { source: 'Notes AI Extraction' },
                  layer: 'Data',
                  createdAt: now,
                  updatedAt: now,
                };
              });
              commitPageGraph(
                { ...activePageGraph, nodes: [...activePageGraph.nodes, ...spawned] },
                true
              );
              setSelectedNodeIds(spawned.map((n) => n.id));
              setSection('canvas');
              notify(`Added ${spawned.length} extracted node(s) to canvas.`);
            }}
          />
        )}

        {section === 'utilities' && utilitySubTab !== 'settings' && activeBoard && activeBoardLocked && (
          <LockedWorkspaceGate
            board={activeBoard}
            hasPasscode={Boolean(activeBoardLockConfig?.passcodeHash)}
            onRequestUnlock={() => requireUnlock(activeBoard, 'Open Workspace Tools', () => {})}
            onBackToWorkspaces={() => setSection('workspaces')}
          />
        )}

        {section === 'utilities' &&
          (utilitySubTab === 'settings' || !activeBoard || !activeBoardLocked) && (() => {
            const activeSheetBoardId = activeBoardId ?? 'none';
            const activeSheetKey = `${activeSheetBoardId}::${effectivePageId}`;
            const savedCells = formulaSheets[activeSheetKey]?.cells ?? {};
            return (
              <UtilitiesSuite
                activeSubTab={utilitySubTab}
                onSubTabChange={setUtilitySubTab}
                boardId={activeSheetBoardId}
                pageId={effectivePageId}
                boardTitle={activeBoard?.title ?? 'No Active Board'}
                worksheetKey={activeSheetKey}
                savedFormulaCells={savedCells}
                onSaveFormulaSheet={async (sBoardId, sPageId, sKey, cells) => {
                  await saveUserFormulaSheet(user.uid, {
                    boardId: sBoardId,
                    pageId: sPageId,
                    sheetKey: sKey,
                    cells,
                  });
                }}
                onDeleteFormulaSheet={async (sBoardId, sPageId) => {
                  await deleteUserFormulaSheet(user.uid, sBoardId, sPageId);
                }}
                graph={activePageGraph}
                fullGraph={graph}
                theme={theme}
                userId={user.uid}
                userEmail={user.email || ''}
                userName={user.displayName || 'LinkDraw Analyst'}
                onChangeTheme={setTheme}
                onUpdateGraph={commitPageGraph}
                onHighlightElements={(nIds, eIds) => {
                  setHighlightedNodeIds(new Set(nIds));
                  setHighlightedEdgeIds(new Set(eIds));
                  if (nIds.length > 0) {
                    const first = activePageGraph.nodes.find((n) => n.id === nIds[0]);
                    if (first) setFocusRequest({ x: first.x, y: first.y, ts: Date.now() });
                  }
                }}
                onFocusNodeOrEdge={focusNodeOrEdgeOnCanvas}
                pendingOsintSeed={pendingOsintSeed}
                onSignOut={() => {
                  flushPersonalSave();
                  return signOutUser();
                }}
                onNotify={notify}
              />
            );
          })()}
        </div>
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <nav className="md:hidden h-14 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 grid grid-cols-4 shrink-0">
        {[
          {
            id: 'workspaces',
            label: 'Boards',
            icon: FolderKanban,
            active: section === 'workspaces',
            onClick: () => setSection('workspaces'),
          },
          {
            id: 'canvas',
            label: 'Canvas',
            icon: Workflow,
            active: section === 'canvas',
            onClick: () => activeBoard && setSection('canvas'),
          },
          {
            id: 'notes',
            label: 'Notes',
            icon: FileText,
            active: section === 'notes',
            onClick: () => setSection('notes'),
          },
          {
            id: 'utilities',
            label: 'Suite',
            icon: Sliders,
            active: section === 'utilities',
            onClick: () => setSection('utilities'),
          },
        ].map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              onClick={item.onClick}
              className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                item.active ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Modals & Drawers */}
      {inspectedNode && (
        <NodeInspectorModal
          node={inspectedNode}
          onUpdate={(updated) => {
            commitPageGraph(
              {
                ...activePageGraph,
                nodes: activePageGraph.nodes.map((n) => (n.id === updated.id ? updated : n)),
              },
              true
            );
          }}
          onDuplicate={(source) => {
            const duplicate = cloneGraphNodeWithFeatures(source, {
              dx: 40,
              dy: 40,
              pageId: effectivePageId,
            });
            commitPageGraph(
              {
                ...activePageGraph,
                nodes: [...activePageGraph.nodes, duplicate],
              },
              true
            );
            setSelectedNodeIds([duplicate.id]);
            setSelectedEdgeId(null);
            setSelectedStickyId(null);
            notify(`Duplicated "${duplicate.text || 'node'}" with all features.`);
          }}
          onDelete={(id) => {
            commitPageGraph(
              {
                ...activePageGraph,
                nodes: activePageGraph.nodes.filter((n) => n.id !== id),
                edges: activePageGraph.edges.filter((e) => e.a !== id && e.b !== id),
              },
              true
            );
            setSelectedNodeIds([]);
          }}
          onOpenLinkedNote={(node) => {
            setInspectedNode(null);
            setNotesTargetNodeId(node.id);
            setSection('notes');
          }}
          onClose={() => setInspectedNode(null)}
        />
      )}

      {inspectedEdge && (
        <EdgeInspectorModal
          edge={inspectedEdge}
          onUpdate={(updated) => {
            commitPageGraph(
              {
                ...activePageGraph,
                edges: activePageGraph.edges.map((e) => (e.id === updated.id ? updated : e)),
              },
              true
            );
          }}
          onDelete={(id) => {
            commitPageGraph(
              { ...activePageGraph, edges: activePageGraph.edges.filter((e) => e.id !== id) },
              true
            );
            setSelectedEdgeId(null);
          }}
          onClose={() => setInspectedEdge(null)}
        />
      )}

      {inspectedSticky && (
        <StickyInspectorModal
          sticky={inspectedSticky}
          onUpdate={(updated) => {
            commitPageGraph(
              {
                ...activePageGraph,
                stickies: activePageGraph.stickies.map((s) => (s.id === updated.id ? updated : s)),
              },
              true
            );
          }}
          onDelete={(id) => {
            commitPageGraph(
              {
                ...activePageGraph,
                stickies: activePageGraph.stickies.filter((s) => s.id !== id),
                edges: activePageGraph.edges.filter((e) => e.a !== id && e.b !== id),
              },
              true
            );
            setSelectedStickyId(null);
          }}
          onClose={() => setInspectedSticky(null)}
        />
      )}

      {showCommentsDrawer && activeBoard && activeBoard.kind === 'shared' && (
        <CommentsDrawer
          board={activeBoard}
          uid={user.uid}
          comments={comments}
          selectedNode={selectedSingleNode}
          onAddComment={async (text, linkedNode) => {
            await addBoardComment(
              activeBoard.id,
              user.uid,
              user.displayName || user.email || 'Collaborator',
              text,
              linkedNode?.id ?? null,
              linkedNode?.text ?? null
            );
          }}
          onDeleteComment={async (commentId) => {
            await deleteBoardComment(activeBoard.id, commentId);
          }}
          onFocusNode={(nodeId) => focusNodeOrEdgeOnCanvas(nodeId, 'node')}
          onClose={() => setShowCommentsDrawer(false)}
        />
      )}

      {showCollaboratorsModal && activeBoard && activeBoard.kind === 'shared' && (
        <CollaboratorsModal
          board={activeBoard}
          uid={user.uid}
          presence={presence}
          onRenameBoard={(title, desc) => renameCollabBoard(activeBoard.id, title, desc)}
          onRemoveMember={(memberUid) =>
            removeCollabMember(activeBoard.id, memberUid, activeBoard.memberNames ?? {})
          }
          onLeaveBoard={async () => {
            await leaveCollabBoard(activeBoard.id, user.uid, activeBoard.memberNames ?? {});
            setActiveBoardId(null);
            setGraph(EMPTY_GRAPH);
            setSection('workspaces');
          }}
          onDeleteBoard={async () => {
            await deleteWorkspaceBoard(user.uid, activeBoard);
            if (workspaceLocks[activeBoard.id]) {
              deleteWorkspaceLockConfig(user.uid, activeBoard.id).catch(() => {});
            }
            setActiveBoardId(null);
            setGraph(EMPTY_GRAPH);
            setSection('workspaces');
          }}
          onNotify={notify}
          onClose={() => setShowCollaboratorsModal(false)}
        />
      )}

      {lockSetupBoard && (
        <WorkspaceLockSetupModal
          board={lockSetupBoard}
          config={workspaceLocks[lockSetupBoard.id] ?? null}
          onSaveConfig={async (opts) => {
            await saveWorkspaceLockConfig(user.uid, lockSetupBoard.id, {
              locked: opts.locked,
              passcodeHash: opts.passcodeHash,
              blurImages: opts.blurImages,
            });
            if (opts.locked && opts.lockNow) {
              lockBoardForSession(lockSetupBoard);
            } else if (!opts.locked) {
              setUnlockedBoardIds((prev) => {
                if (!prev.has(lockSetupBoard.id)) return prev;
                const next = new Set(prev);
                next.delete(lockSetupBoard.id);
                return next;
              });
            }
          }}
          onNotify={notify}
          onClose={() => setLockSetupBoard(null)}
        />
      )}

      {unlockPrompt && workspaceLocks[unlockPrompt.board.id] && (
        <UnlockWorkspaceModal
          board={unlockPrompt.board}
          config={workspaceLocks[unlockPrompt.board.id]}
          actionLabel={unlockPrompt.actionLabel}
          onUnlockSession={() => {
            unlockBoardForSession(unlockPrompt.board.id);
            unlockPrompt.onUnlocked();
          }}
          onRemoveLockPermanently={async () => {
            const existing = workspaceLocks[unlockPrompt.board.id];
            await saveWorkspaceLockConfig(user.uid, unlockPrompt.board.id, {
              locked: false,
              passcodeHash: null,
              blurImages: Boolean(existing?.blurImages),
            });
            notify(`Lock removed from "${unlockPrompt.board.title}".`);
          }}
          onClose={() => setUnlockPrompt(null)}
        />
      )}

      {/* Offline Mode Indicator */}
      {!isOnline && (
        <div className="fixed bottom-16 md:bottom-4 left-4 z-[65] flex items-center gap-2 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
          <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
          Offline Mode — Cached app loaded. Cloud sync will resume online.
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-16 md:bottom-5 left-1/2 -translate-x-1/2 z-[70] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-medium shadow-lg pointer-events-none">
          {toast}
        </div>
      )}
    </div>
  );
}
