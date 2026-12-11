import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  GitBranch,
  Globe,
  Grid,
  KeyRound,
  Loader2,
  LogOut,
  Network,
  Play,
  Radar,
  RefreshCw,
  Save,
  ScanSearch,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Table2,
  X,
} from 'lucide-react';
import type {
  GraphDocument,
  GraphEdge,
  GraphNode,
  ThemeMode,
  UtilitySubTab,
} from '../types/linkdraw';
import {
  analyzeBipartiteAndColoring,
  buildAdjacencyMatrix,
  buildGraphTimeline,
  CLUSTER_COLORS,
  computeCentrality,
  computeExtendedTopologyMetrics,
  computeGraphTelemetry,
  detectCommunitiesLabelPropagation,
  detectCycles,
  findBridgesAndArticulationPoints,
  findConnectedComponents,
  findStronglyConnectedComponents,
  solveAStarPath,
  solveBFS,
  solveDFS,
  solveDijkstra,
  solveEdmondsKarpMaxFlow,
  solveKShortestPaths,
  solveKruskalMST,
  solveTopologicalSort,
} from '../lib/algorithms';
import {
  computeClusteredLayout,
  computeLayoutPositions,
  type ClusterLayoutGroup,
  type ClusterLayoutMode,
  type LayoutName,
} from '../lib/layouts';
import {
  detectOsintIndicatorType,
  ENTITY_STYLES,
  extractOsintEntities,
  fetchOsintProviders,
  isSafeExternalUrl,
  OSINT_LOOKUP_SUPPORTED_TYPES,
  runMultiServiceOsintLookup,
  runOsintStructuralDerivation,
  scanGraphForEntities,
  type OsintEntity,
  type OsintIndicatorType,
  type OsintLookupResponse,
  type OsintProviderInfo,
  type OsintRiskLevel,
} from '../lib/osint';
import { evaluateSheetCell, type SheetGrid } from '../lib/formulaEngine';
import {
  exportCSVBundle,
  exportGraphML,
  exportGraphvizDOT,
  exportLinkDrawJSON,
  exportSVG,
  triggerFileDownload,
} from '../lib/exportEngine';
import { makeSafeId } from '../lib/firestoreSync';
import {
  assistFormulasWithAi,
  assistOsintWithAi,
  type OsintAssistResponse,
} from '../lib/aiClient';
import { firebaseProjectId, firestoreDatabaseId } from '../lib/firebase';
import { PWAInstallButton } from './PWAInstallButton';

interface UtilitiesSuiteProps {
  activeSubTab: UtilitySubTab;
  onSubTabChange: (tab: UtilitySubTab) => void;
  boardId?: string;
  pageId?: string;
  boardTitle: string;
  worksheetKey?: string;
  savedFormulaCells?: Record<string, string>;
  onSaveFormulaSheet?: (
    boardId: string,
    pageId: string,
    sheetKey: string,
    cells: Record<string, string>
  ) => Promise<void>;
  onDeleteFormulaSheet?: (boardId: string, pageId: string) => Promise<void>;
  graph: GraphDocument;
  fullGraph?: GraphDocument;
  theme: ThemeMode;
  userId: string;
  userEmail: string;
  userName: string;
  onChangeTheme: (t: ThemeMode) => void;
  onUpdateGraph: (next: GraphDocument, recordUndo?: boolean) => void;
  onHighlightElements: (nodeIds: string[], edgeIds: string[]) => void;
  onFocusNodeOrEdge: (targetId: string, kind: 'node' | 'edge') => void;
  pendingOsintSeed?: { text: string; sourceLabel?: string; ts: number } | null;
  onSignOut: () => void;
  onNotify: (msg: string) => void;
}

type SheetSyncState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

function compactSheetCells(grid: SheetGrid): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(grid)) {
    if (typeof v === 'string' && v.length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function sheetsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a).filter((k) => a[k] !== '');
  const keysB = Object.keys(b).filter((k) => b[k] !== '');
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

export const UtilitiesSuite: React.FC<UtilitiesSuiteProps> = ({
  activeSubTab,
  onSubTabChange,
  boardId = 'none',
  pageId = 'default',
  boardTitle,
  worksheetKey,
  savedFormulaCells,
  onSaveFormulaSheet,
  onDeleteFormulaSheet,
  graph,
  fullGraph,
  theme,
  userId,
  userEmail,
  userName,
  onChangeTheme,
  onUpdateGraph,
  onHighlightElements,
  onFocusNodeOrEdge,
  pendingOsintSeed,
  onSignOut,
  onNotify,
}) => {
  // Solver Source/Target state preserved across node drags
  const [sourceNodeId, setSourceNodeId] = useState<string>('');
  const [targetNodeId, setTargetNodeId] = useState<string>('');
  const [solverSummary, setSolverSummary] = useState<string>('');
  const [showMatrixModal, setShowMatrixModal] = useState(false);
  const [showTimelineModal, setShowTimelineModal] = useState(false);

  // Automatic Node Clustering Layout state
  const [clusterMode, setClusterMode] = useState<ClusterLayoutMode>('auto');
  const [clusterGap, setClusterGap] = useState<number>(120);
  const [clusterColorCode, setClusterColorCode] = useState<boolean>(true);
  const [lastClusterGroups, setLastClusterGroups] = useState<ClusterLayoutGroup[] | null>(null);
  const [lastClusterStats, setLastClusterStats] = useState<{
    interEdges: number;
    modularity: number;
    nodeCount: number;
  } | null>(null);

  useEffect(() => {
    setLastClusterGroups(null);
    setLastClusterStats(null);
  }, [boardId, pageId]);

  // OSINT state
  const [osintInput, setOsintInput] = useState('');
  const [osintEntities, setOsintEntities] = useState<OsintEntity[]>([]);
  const [osintProviders, setOsintProviders] = useState<OsintProviderInfo[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [selectedProviderIds, setSelectedProviderIds] = useState<string[]>([]);
  const providersInFlightRef = useRef(false);
  const providersAutoFetchedUserRef = useRef<string | null>(null);
  const knownProviderIdsRef = useRef<Set<string>>(new Set());
  const [lookupValue, setLookupValue] = useState('');
  const [lookupType, setLookupType] = useState<'auto' | OsintIndicatorType>('auto');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [activeLookupResult, setActiveLookupResult] = useState<OsintLookupResponse | null>(null);
  const [investigatingEntityId, setInvestigatingEntityId] = useState<string | null>(null);
  const [providerFilterMode, setProviderFilterMode] = useState<
    'all' | 'free' | 'keyed' | 'active'
  >('all');
  const [aiOsintPrompt, setAiOsintPrompt] = useState('');
  const [aiOsintUseWebSearch, setAiOsintUseWebSearch] = useState(true);
  const [aiOsintLoading, setAiOsintLoading] = useState(false);
  const [aiOsintError, setAiOsintError] = useState<string | null>(null);
  const [aiOsintResult, setAiOsintResult] = useState<OsintAssistResponse | null>(null);
  const lastSeedTsRef = useRef<number>(0);

  // Formula Data Sheet state (persisted per workspace & page in Firestore)
  const resolvedSheetKey = worksheetKey || `${boardId}::${pageId}`;
  const [sheetGrid, setSheetGrid] = useState<SheetGrid>(() => ({ ...(savedFormulaCells ?? {}) }));
  const [selectedCell, setSelectedCell] = useState<string>('A1');
  const [sheetSyncState, setSheetSyncState] = useState<SheetSyncState>(() =>
    savedFormulaCells && Object.keys(savedFormulaCells).length > 0 ? 'saved' : 'idle'
  );
  const [sheetSaveError, setSheetSaveError] = useState<string | null>(null);

  // Formula AI Assistant state
  const [formulaAiPrompt, setFormulaAiPrompt] = useState('');
  const [formulaAiLoading, setFormulaAiLoading] = useState(false);
  const [formulaAiNote, setFormulaAiNote] = useState<string | null>(null);
  const [formulaAiError, setFormulaAiError] = useState<string | null>(null);

  const loadedKeyRef = useRef<string>(resolvedSheetKey);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const onSaveSheetRef = useRef(onSaveFormulaSheet);
  const onDeleteSheetRef = useRef(onDeleteFormulaSheet);
  const latestSheetRef = useRef<{
    grid: SheetGrid;
    boardId: string;
    pageId: string;
    sheetKey: string;
  }>({
    grid: { ...(savedFormulaCells ?? {}) },
    boardId,
    pageId,
    sheetKey: resolvedSheetKey,
  });

  onSaveSheetRef.current = onSaveFormulaSheet;
  onDeleteSheetRef.current = onDeleteFormulaSheet;

  const clearSheetSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const persistFormulaSheet = useCallback(
    async (
      target: { grid: SheetGrid; boardId: string; pageId: string; sheetKey: string },
      silent = true
    ): Promise<boolean> => {
      if (!onSaveSheetRef.current) return true;
      const compacted = compactSheetCells(target.grid);
      savingRef.current = true;
      if (mountedRef.current) {
        setSheetSyncState('saving');
        setSheetSaveError(null);
      }
      try {
        if (Object.keys(compacted).length === 0 && onDeleteSheetRef.current) {
          await onDeleteSheetRef.current(target.boardId, target.pageId);
          if (mountedRef.current && loadedKeyRef.current === target.sheetKey) {
            dirtyRef.current = false;
            setSheetSyncState('idle');
          }
        } else {
          await onSaveSheetRef.current(target.boardId, target.pageId, target.sheetKey, compacted);
          if (mountedRef.current && loadedKeyRef.current === target.sheetKey) {
            dirtyRef.current = false;
            setSheetSyncState(Object.keys(compacted).length > 0 ? 'saved' : 'idle');
          }
        }
        if (!silent) onNotify('Formula sheet saved to cloud.');
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to save formula sheet.';
        if (mountedRef.current) {
          setSheetSyncState('error');
          setSheetSaveError(msg);
        }
        return false;
      } finally {
        savingRef.current = false;
      }
    },
    [onNotify]
  );

  // Hydrate & flush across worksheet switches
  useEffect(() => {
    if (loadedKeyRef.current !== resolvedSheetKey) {
      clearSheetSaveTimer();
      if (dirtyRef.current && onSaveSheetRef.current) {
        const prev = latestSheetRef.current;
        void onSaveSheetRef.current(
          prev.boardId,
          prev.pageId,
          prev.sheetKey,
          compactSheetCells(prev.grid)
        ).catch(() => {});
      }
      loadedKeyRef.current = resolvedSheetKey;
      dirtyRef.current = false;
      const hydrated = { ...(savedFormulaCells ?? {}) };
      latestSheetRef.current = { grid: hydrated, boardId, pageId, sheetKey: resolvedSheetKey };
      setSheetGrid(hydrated);
      setSelectedCell('A1');
      setSheetSaveError(null);
      setSheetSyncState(Object.keys(hydrated).length > 0 ? 'saved' : 'idle');
      setFormulaAiNote(null);
      setFormulaAiError(null);
      return;
    }

    latestSheetRef.current.boardId = boardId;
    latestSheetRef.current.pageId = pageId;
    latestSheetRef.current.sheetKey = resolvedSheetKey;

    if (!dirtyRef.current && !savingRef.current) {
      const incoming = { ...(savedFormulaCells ?? {}) };
      setSheetGrid((prev) => {
        if (sheetsEqual(prev, incoming)) return prev;
        latestSheetRef.current.grid = incoming;
        return incoming;
      });
      setSheetSyncState(Object.keys(incoming).length > 0 ? 'saved' : 'idle');
    }
  }, [resolvedSheetKey, boardId, pageId, savedFormulaCells, clearSheetSaveTimer]);

  // Flush unsaved formula sheet edits on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearSheetSaveTimer();
      if (dirtyRef.current && onSaveSheetRef.current) {
        const snap = latestSheetRef.current;
        void onSaveSheetRef.current(
          snap.boardId,
          snap.pageId,
          snap.sheetKey,
          compactSheetCells(snap.grid)
        ).catch(() => {});
      }
    };
  }, [clearSheetSaveTimer]);

  const updateSheetGrid = useCallback(
    (updater: SheetGrid | ((prev: SheetGrid) => SheetGrid), immediate = false) => {
      clearSheetSaveTimer();
      setSheetGrid((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        dirtyRef.current = true;
        latestSheetRef.current = {
          grid: next,
          boardId,
          pageId,
          sheetKey: resolvedSheetKey,
        };
        setSheetSyncState('dirty');
        setSheetSaveError(null);
        if (immediate) {
          void persistFormulaSheet(latestSheetRef.current, true);
        } else {
          saveTimerRef.current = window.setTimeout(() => {
            saveTimerRef.current = null;
            if (dirtyRef.current) {
              void persistFormulaSheet(latestSheetRef.current, true);
            }
          }, 450);
        }
        return next;
      });
    },
    [boardId, pageId, resolvedSheetKey, clearSheetSaveTimer, persistFormulaSheet]
  );

  const handleManualSaveSheet = async () => {
    clearSheetSaveTimer();
    await persistFormulaSheet(
      {
        grid: sheetGrid,
        boardId,
        pageId,
        sheetKey: resolvedSheetKey,
      },
      false
    );
  };

  const handleClearSheet = async () => {
    clearSheetSaveTimer();
    dirtyRef.current = false;
    setSheetGrid({});
    setSelectedCell('A1');
    setSheetSaveError(null);
    latestSheetRef.current = {
      grid: {},
      boardId,
      pageId,
      sheetKey: resolvedSheetKey,
    };
    if (onDeleteFormulaSheet) {
      try {
        setSheetSyncState('saving');
        await onDeleteFormulaSheet(boardId, pageId);
        setSheetSyncState('idle');
      } catch (err) {
        setSheetSyncState('error');
        setSheetSaveError(err instanceof Error ? err.message : 'Unable to clear cloud sheet.');
      }
    } else if (onSaveFormulaSheet) {
      await persistFormulaSheet(latestSheetRef.current, true);
    } else {
      setSheetSyncState('idle');
    }
    onNotify('Data sheet cleared.');
  };

  const handleFormulaAiAssist = async () => {
    const prompt = formulaAiPrompt.trim();
    if (!prompt || formulaAiLoading) return;
    setFormulaAiLoading(true);
    setFormulaAiError(null);
    setFormulaAiNote(null);
    try {
      const res = await assistFormulasWithAi({
        prompt,
        selectedCell,
        existingCells: compactSheetCells(sheetGrid),
        graphNodes: graph.nodes.map((n) => n.text).filter(Boolean),
      });
      if (res.updates.length > 0) {
        updateSheetGrid((prev) => {
          const next = { ...prev };
          for (const u of res.updates) {
            if (u.value) next[u.cell] = u.value;
            else delete next[u.cell];
          }
          return next;
        }, true);
      }
      setFormulaAiNote(
        res.explanation ||
          `Applied ${res.updates.length} cell update${res.updates.length === 1 ? '' : 's'}.`
      );
      setFormulaAiPrompt('');
      onNotify(`Formula AI updated ${res.updates.length} cell(s).`);
    } catch (err) {
      setFormulaAiError(err instanceof Error ? err.message : 'Formula AI request failed.');
    } finally {
      setFormulaAiLoading(false);
    }
  };

  useEffect(() => {
    if (graph.nodes.length > 0) {
      if (!sourceNodeId || !graph.nodes.some((n) => n.id === sourceNodeId)) {
        setSourceNodeId(graph.nodes[0].id);
      }
      if (!targetNodeId || !graph.nodes.some((n) => n.id === targetNodeId)) {
        setTargetNodeId(graph.nodes[Math.min(1, graph.nodes.length - 1)].id);
      }
    }
  }, [graph.nodes, sourceNodeId, targetNodeId]);

  const telemetry = useMemo(
    () => computeGraphTelemetry(graph.nodes, graph.edges),
    [graph.nodes, graph.edges]
  );

  const extendedMetrics = useMemo(
    () => computeExtendedTopologyMetrics(graph.nodes, graph.edges),
    [graph.nodes, graph.edges]
  );

  const centralityList = useMemo(
    () => computeCentrality(graph.nodes, graph.edges),
    [graph.nodes, graph.edges]
  );

  // Apply automated layout cleanly (single atomic commit)
  const applyLayout = (layoutName: LayoutName) => {
    if (graph.nodes.length === 0) return;
    if (layoutName === 'clustered') {
      applyClusterLayout();
      return;
    }
    const targets = computeLayoutPositions(layoutName, graph.nodes, graph.edges);
    const now = Date.now();
    const nextNodes = graph.nodes.map((n) => {
      const dst = targets.get(n.id);
      if (!dst) return n;
      return {
        ...n,
        x: Math.round(dst.x * 10) / 10,
        y: Math.round(dst.y * 10) / 10,
        updatedAt: now,
      };
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    onNotify(`Applied ${layoutName} layout.`);
  };

  const applyClusterLayout = () => {
    if (graph.nodes.length === 0) return;
    const preserveBgShapes = new Set([
      'table',
      'calendar',
      'map',
      'image',
      'video',
      'bar_chart',
      'line_chart',
      'pie_chart',
      'scatter_plot',
      'box_plot',
    ]);
    const result = computeClusteredLayout(graph.nodes, graph.edges, {
      mode: clusterMode,
      clusterGap,
      nodeSpacing: 30,
    });
    const now = Date.now();
    const nextNodes = graph.nodes.map((n) => {
      const dst = result.positions.get(n.id);
      const cIdx = result.nodeClusterMap.get(n.id);
      const cluster = cIdx !== undefined ? result.clusters[cIdx] : undefined;
      let nextNode: GraphNode = dst
        ? {
            ...n,
            x: n.locked ? n.x : Math.round(dst.x * 10) / 10,
            y: n.locked ? n.y : Math.round(dst.y * 10) / 10,
            updatedAt: now,
          }
        : n;

      if (clusterColorCode && cluster && n.shape !== 'text') {
        if (preserveBgShapes.has(n.shape)) {
          nextNode = {
            ...nextNode,
            borderColor: cluster.borderColor,
            borderWidth: Math.max(2.5, n.borderWidth ?? 2.5),
          };
        } else {
          nextNode = {
            ...nextNode,
            color: cluster.color,
            borderColor: cluster.borderColor,
            borderWidth: Math.max(2, n.borderWidth ?? 2),
          };
        }
      }
      return nextNode;
    });

    setLastClusterGroups(result.clusters);
    setLastClusterStats({
      interEdges: result.interClusterEdgeCount,
      modularity: result.modularity,
      nodeCount: graph.nodes.length,
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    onNotify(
      `Grouped ${graph.nodes.length} node(s) into ${result.clusters.length} distinct visual cluster(s).`
    );
  };

  // Graph Solvers
  const runDijkstra = () => {
    if (!sourceNodeId || !targetNodeId) return;
    const res = solveDijkstra(graph.nodes, graph.edges, sourceNodeId, targetNodeId, false);
    if (!res) {
      setSolverSummary('No path found between selected nodes.');
      onHighlightElements([], []);
      return;
    }
    onHighlightElements(res.nodePath, res.edgePath);
    setSolverSummary(
      `Dijkstra Shortest Path: ${res.nodePath.length} nodes (${res.edgePath.length} hops), total weight ${res.totalCost.toFixed(2)}.`
    );
  };

  const runAStar = () => {
    if (!sourceNodeId || !targetNodeId) return;
    const res = solveAStarPath(graph.nodes, graph.edges, sourceNodeId, targetNodeId);
    if (!res) {
      setSolverSummary('A*: No path found between selected nodes.');
      onHighlightElements([], []);
      return;
    }
    onHighlightElements(res.nodePath, res.edgePath);
    setSolverSummary(
      `A* Euclidean Path: ${res.nodePath.length} nodes (${res.edgePath.length} hops), cost ${res.totalCost.toFixed(2)} (explored ${res.exploredCount} node(s)).`
    );
  };

  const runKShortest = () => {
    if (!sourceNodeId || !targetNodeId) return;
    const paths = solveKShortestPaths(graph.nodes, graph.edges, sourceNodeId, targetNodeId, 3);
    if (paths.length === 0) {
      setSolverSummary('Top-3 Alt Paths: No route connects the selected nodes.');
      onHighlightElements([], []);
      return;
    }
    const allNodes = new Set<string>();
    const allEdges = new Set<string>();
    paths.forEach((p) => {
      p.nodePath.forEach((id) => allNodes.add(id));
      p.edgePath.forEach((id) => allEdges.add(id));
    });
    onHighlightElements([...allNodes], [...allEdges]);
    const labelMap = new Map(graph.nodes.map((n) => [n.id, n.text || n.id]));
    const summaryLines = paths.map(
      (p, idx) =>
        `#${idx + 1} (w=${p.totalCost.toFixed(2)}): ${p.nodePath.map((id) => labelMap.get(id) ?? id).join(' → ')}`
    );
    setSolverSummary(`Found ${paths.length} alternative simple route(s):\n${summaryLines.join('\n')}`);
  };

  const runMaxFlow = () => {
    if (!sourceNodeId || !targetNodeId) return;
    if (sourceNodeId === targetNodeId) {
      setSolverSummary('Max Flow / Min-Cut: Select two different nodes for Source and Target.');
      return;
    }
    const res = solveEdmondsKarpMaxFlow(graph.nodes, graph.edges, sourceNodeId, targetNodeId);
    const highlightEdges = res.minCutEdgeIds.length > 0 ? res.minCutEdgeIds : res.flowEdgeIds;
    onHighlightElements(res.reachableSourceIds, highlightEdges);
    const edgeLabelMap = new Map(
      graph.edges.map((e) => [
        e.id,
        e.label || `${graph.nodes.find((n) => n.id === e.a)?.text ?? e.a}→${graph.nodes.find((n) => n.id === e.b)?.text ?? e.b}`,
      ])
    );
    const cutList = res.minCutEdgeIds.map((id) => edgeLabelMap.get(id) ?? id).slice(0, 6);
    setSolverSummary(
      `Edmonds-Karp Max Flow: ${res.maxFlow.toFixed(2)} capacity units across ${res.flowEdgeIds.length} active edge(s). Min-Cut highlights ${res.minCutEdgeIds.length} bottleneck edge(s)${
        cutList.length > 0 ? ` (${cutList.join(', ')})` : ''
      }.`
    );
  };

  const runBFS = () => {
    if (!sourceNodeId) return;
    const res = solveBFS(graph.nodes, graph.edges, sourceNodeId, targetNodeId || undefined);
    onHighlightElements(res.pathToTarget ?? res.visitedOrder, res.edgeIds);
    setSolverSummary(`BFS visited ${res.visitedOrder.length} nodes.`);
  };

  const runDFS = () => {
    if (!sourceNodeId) return;
    const res = solveDFS(graph.nodes, graph.edges, sourceNodeId, targetNodeId || undefined);
    onHighlightElements(res.visitedOrder, res.edgeIds);
    setSolverSummary(`DFS visited ${res.visitedOrder.length} nodes.`);
  };

  const runMST = () => {
    const res = solveKruskalMST(graph.nodes, graph.edges);
    const nodeIds = new Set<string>();
    res.mstEdges.forEach((e) => {
      nodeIds.add(e.a);
      nodeIds.add(e.b);
    });
    onHighlightElements([...nodeIds], res.mstEdges.map((e) => e.id));
    setSolverSummary(
      `Kruskal MST: ${res.mstEdges.length} edges, total weight ${res.totalWeight.toFixed(2)}.`
    );
  };

  const runTopoSort = () => {
    const res = solveTopologicalSort(graph.nodes, graph.edges);
    const nextNodes = graph.nodes.map((n) => {
      const rank = res.ranks.get(n.id);
      return { ...n, badge: rank ? String(rank) : null };
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    onHighlightElements(res.order, []);
    setSolverSummary(
      res.hasCycle
        ? `Partial topological order (${res.order.length}/${graph.nodes.length}); graph contains cycles.`
        : `Topological order assigned rank badges 1..${res.order.length}.`
    );
  };

  const runCycles = () => {
    const res = detectCycles(graph.nodes, graph.edges);
    onHighlightElements([...res.cycleNodeIds], [...res.cycleEdgeIds]);
    setSolverSummary(
      res.cycles.length > 0
        ? `Detected ${res.cycles.length} directed cycle(s) involving ${res.cycleNodeIds.size} nodes.`
        : 'No directed cycles detected (DAG).'
    );
  };

  const runBridgesAndCuts = () => {
    const res = findBridgesAndArticulationPoints(graph.nodes, graph.edges);
    onHighlightElements(
      res.articulationNodeIds,
      res.bridges.map((b) => b.id)
    );
    setSolverSummary(
      res.bridges.length === 0 && res.articulationNodeIds.length === 0
        ? 'Network is biconnected: no single-point-of-failure cut vertices or bridge edges.'
        : `Found ${res.articulationNodeIds.length} articulation point(s) (cut vertices) and ${res.bridges.length} critical bridge edge(s).`
    );
  };

  const runSCC = () => {
    const res = findStronglyConnectedComponents(graph.nodes, graph.edges);
    const nonTrivialCount = res.sccs.filter((c) => c.length > 1).length;
    onHighlightElements(res.nonTrivialNodeIds, res.internalEdgeIds);
    setSolverSummary(
      `Tarjan SCC: ${res.sccs.length} strongly connected component(s) (${nonTrivialCount} multi-node cyclic cluster(s) with ${res.nonTrivialNodeIds.length} nodes highlighted).`
    );
  };

  const runComponents = () => {
    const res = findConnectedComponents(graph.nodes, graph.edges);
    const nextNodes = graph.nodes.map((n) => {
      const cIdx = res.nodeClusterMap.get(n.id) ?? 0;
      return { ...n, color: CLUSTER_COLORS[cIdx % CLUSTER_COLORS.length] };
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    setSolverSummary(`Colored ${res.components.length} connected component cluster(s).`);
  };

  const runCommunities = () => {
    const res = detectCommunitiesLabelPropagation(graph.nodes, graph.edges);
    const nextNodes = graph.nodes.map((n) => {
      const cIdx = res.nodeCommunityMap.get(n.id) ?? 0;
      return { ...n, color: CLUSTER_COLORS[cIdx % CLUSTER_COLORS.length] };
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    setSolverSummary(
      `Label Propagation detected and colored ${res.communities.length} weighted community cluster(s).`
    );
  };

  const runBipartiteColoring = () => {
    const res = analyzeBipartiteAndColoring(graph.nodes, graph.edges);
    const nextNodes = graph.nodes.map((n) => {
      const cIdx = res.nodeColorIndexMap.get(n.id) ?? 0;
      return { ...n, color: CLUSTER_COLORS[cIdx % CLUSTER_COLORS.length] };
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    if (!res.isBipartite && res.oddCycleEdgeIds.length > 0) {
      onHighlightElements([], res.oddCycleEdgeIds);
    } else {
      onHighlightElements([], []);
    }
    setSolverSummary(
      `${
        res.isBipartite
          ? 'Graph is Bipartite (2-colorable).'
          : `Graph is NOT Bipartite (${res.oddCycleEdgeIds.length} odd-cycle edge(s) highlighted).`
      } Applied DSATUR greedy vertex coloring using ${res.chromaticCount} distinct color(s).`
    );
  };

  const autoSizeByCentrality = () => {
    if (centralityList.length === 0) return;
    const maxPr = Math.max(...centralityList.map((c) => c.pageRank), 0.001);
    const prMap = new Map(centralityList.map((c) => [c.id, c.pageRank / maxPr]));
    const nextNodes = graph.nodes.map((n) => {
      const norm = prMap.get(n.id) ?? 0.2;
      return {
        ...n,
        w: Math.round(126 + norm * 110),
        h: Math.round(52 + norm * 38),
        updatedAt: Date.now(),
      };
    });
    onUpdateGraph({ ...graph, nodes: nextNodes }, true);
    onNotify('Auto-sized nodes proportionally to PageRank centrality.');
  };

  // OSINT Handlers
  const loadOsintProviders = useCallback(
    async (forceRefresh = false) => {
      if (providersInFlightRef.current) return;
      providersInFlightRef.current = true;
      setProvidersLoading(true);
      setProvidersError(null);
      try {
        const list = await fetchOsintProviders();
        if (!mountedRef.current) return;
        setOsintProviders(list);

        const activeIds = list.filter((p) => p.configured).map((p) => p.id);
        const isFirstLoad = knownProviderIdsRef.current.size === 0;
        const newlyDiscoveredActive = activeIds.filter(
          (id) => !knownProviderIdsRef.current.has(id)
        );
        knownProviderIdsRef.current = new Set(list.map((p) => p.id));

        setSelectedProviderIds((prev) => {
          if (isFirstLoad || prev.length === 0) {
            return activeIds;
          }
          if (newlyDiscoveredActive.length === 0) {
            return prev;
          }
          const merged = new Set([...prev, ...newlyDiscoveredActive]);
          return list.map((p) => p.id).filter((id) => merged.has(id));
        });

        if (forceRefresh) {
          onNotify(
            `Refreshed ${list.length} OSINT service(s): ${activeIds.length} active.`
          );
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg =
          err instanceof Error ? err.message : 'Unable to load OSINT intelligence services.';
        setProvidersError(msg);
        if (forceRefresh) {
          onNotify(msg);
        }
      } finally {
        providersInFlightRef.current = false;
        if (mountedRef.current) {
          setProvidersLoading(false);
        }
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (
      (activeSubTab === 'osint' || activeSubTab === 'settings') &&
      userId &&
      providersAutoFetchedUserRef.current !== userId
    ) {
      providersAutoFetchedUserRef.current = userId;
      void loadOsintProviders(false);
    }
  }, [activeSubTab, userId, loadOsintProviders]);

  const toggleProviderSelection = (providerId: string) => {
    setSelectedProviderIds((prev) =>
      prev.includes(providerId) ? prev.filter((id) => id !== providerId) : [...prev, providerId]
    );
  };

  const handleExtractFromText = () => {
    const extracted = extractOsintEntities(osintInput);
    setOsintEntities(extracted);
    onNotify(`Extracted ${extracted.length} OSINT indicator(s).`);
  };

  const handleScanGraph = () => {
    const extracted = scanGraphForEntities(graph.nodes);
    setOsintEntities(extracted);
    onNotify(`Scanned graph: found ${extracted.length} indicator(s).`);
  };

  const riskBadgeStyle = (risk: OsintRiskLevel): { label: string; className: string } => {
    if (risk === 'high') {
      return {
        label: 'High Risk',
        className:
          'bg-red-100 text-red-800 border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-900',
      };
    }
    if (risk === 'medium') {
      return {
        label: 'Medium Risk',
        className:
          'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-900',
      };
    }
    if (risk === 'low') {
      return {
        label: 'Low Risk',
        className:
          'bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-900',
      };
    }
    if (risk === 'clean') {
      return {
        label: 'Clean',
        className:
          'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-900',
      };
    }
    return {
      label: 'Informational',
      className:
        'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
    };
  };

  const mergeLookupResponseIntoEntities = useCallback(
    (response: OsintLookupResponse, parentEntity?: OsintEntity): number => {
      const summaryMeta: Record<string, string> = {
        risk_level: response.aggregateRisk,
        checked_at: response.checkedAt,
      };
      for (const r of response.results) {
        if (r.status === 'ok') {
          summaryMeta[`osint_${r.providerId}`] = r.summary.slice(0, 140);
        }
      }

      const canonicalValue = response.indicator.value;
      const canonicalType = response.indicator.type;
      const structural = runOsintStructuralDerivation({
        id: parentEntity?.id ?? `root_${Date.now()}`,
        type: canonicalType,
        value: canonicalValue,
        sourceNodeId: parentEntity?.sourceNodeId,
      });

      const discoveredItems: OsintEntity[] = [
        ...response.discoveredEntities.map((d, idx) => ({
          id: `osint_api_${Date.now()}_${idx}`,
          type: d.type,
          value: d.value,
          parentValue: canonicalValue,
          relationLabel: d.relation,
          metadata: {
            discovered_from: canonicalValue,
            relation: d.relation,
            checked_at: response.checkedAt,
          },
        })),
        ...structural.derivedEntities.map((d) => ({
          ...d,
          sourceNodeId: undefined,
          parentValue: canonicalValue,
        })),
      ];

      let addedCount = 0;
      setOsintEntities((prev) => {
        const next = [...prev];
        const existingIdx = next.findIndex(
          (item) =>
            item.type === canonicalType &&
            item.value.toLowerCase() === canonicalValue.toLowerCase()
        );
        if (existingIdx >= 0) {
          next[existingIdx] = {
            ...next[existingIdx],
            riskLevel: response.aggregateRisk,
            metadata: {
              ...(next[existingIdx].metadata ?? {}),
              ...summaryMeta,
            },
          };
        } else {
          next.unshift({
            id: `osint_root_${Date.now()}`,
            type: canonicalType,
            value: canonicalValue,
            sourceNodeId: parentEntity?.sourceNodeId,
            riskLevel: response.aggregateRisk,
            metadata: summaryMeta,
          });
        }

        for (const item of discoveredItems) {
          const dup = next.some(
            (m) =>
              m.type === item.type &&
              m.value.toLowerCase() === item.value.toLowerCase()
          );
          if (!dup) {
            next.push(item);
            addedCount += 1;
          }
        }
        return next;
      });
      return addedCount;
    },
    []
  );

  const executeMultiLookup = async (
    indicatorType: OsintIndicatorType,
    rawValue: string,
    parentEntity?: OsintEntity
  ) => {
    setLookupError(null);
    setLookupLoading(true);
    if (parentEntity) setInvestigatingEntityId(parentEntity.id);
    try {
      const providerFilter =
        selectedProviderIds.length > 0 ? selectedProviderIds : undefined;
      const response = await runMultiServiceOsintLookup(
        indicatorType,
        rawValue,
        providerFilter
      );
      setActiveLookupResult(response);
      const addedCount = mergeLookupResponseIntoEntities(response, parentEntity);
      const okProviders = response.results.filter((r) => r.status === 'ok').length;
      onNotify(
        `Investigated ${response.indicator.value}: ${okProviders} service(s) responded, +${addedCount} discovered indicator(s).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OSINT lookup failed.';
      setLookupError(msg);
      onNotify(msg);
    } finally {
      setLookupLoading(false);
      setInvestigatingEntityId(null);
    }
  };

  const handleDirectLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = lookupValue.trim();
    if (!trimmed) {
      setLookupError('Enter an IPv4 address, CIDR subnet, domain, URL, email, or SHA-256 hash.');
      return;
    }
    const resolvedType =
      lookupType === 'auto' ? detectOsintIndicatorType(trimmed) : lookupType;
    if (!resolvedType) {
      setLookupError(
        'Could not auto-detect indicator format. Select a specific indicator type or enter a valid IPv4, CIDR, domain, https:// URL, email, or SHA-256 hash.'
      );
      return;
    }
    await executeMultiLookup(resolvedType, trimmed);
  };

  const handleInvestigateEntity = async (entity: OsintEntity) => {
    if (!OSINT_LOOKUP_SUPPORTED_TYPES.has(entity.type)) {
      onNotify(
        `${ENTITY_STYLES[entity.type].label} requires an external specialized service or manual verification.`
      );
      return;
    }
    setLookupValue(entity.value);
    setLookupType(entity.type as OsintIndicatorType);
    await executeMultiLookup(entity.type as OsintIndicatorType, entity.value, entity);
  };

  useEffect(() => {
    if (!pendingOsintSeed || pendingOsintSeed.ts <= lastSeedTsRef.current) return;
    lastSeedTsRef.current = pendingOsintSeed.ts;
    const text = pendingOsintSeed.text.trim();
    if (!text) return;
    setOsintInput(text);
    const extracted = extractOsintEntities(text);
    if (extracted.length > 0) {
      setOsintEntities((prev) => {
        const next = [...prev];
        for (const ent of extracted) {
          if (
            !next.some(
              (m) => m.type === ent.type && m.value.toLowerCase() === ent.value.toLowerCase()
            )
          ) {
            next.push(ent);
          }
        }
        return next;
      });
      const firstLookupable = extracted.find((e) => OSINT_LOOKUP_SUPPORTED_TYPES.has(e.type));
      if (firstLookupable) {
        setLookupValue(firstLookupable.value);
        setLookupType(firstLookupable.type as OsintIndicatorType);
      }
    }
    setAiOsintResult(null);
    onNotify(
      `Loaded ${extracted.length} indicator(s) from ${pendingOsintSeed.sourceLabel || 'Photo OCR'} into OSINT Lab.`
    );
  }, [pendingOsintSeed, onNotify]);

  const handleRunAiOsint = async (presetQuestion?: string) => {
    const question = (presetQuestion ?? aiOsintPrompt).trim();
    if (
      !question &&
      !osintInput.trim() &&
      !activeLookupResult &&
      !lookupValue.trim() &&
      graph.nodes.length === 0
    ) {
      setAiOsintError(
        'Enter an IP, domain, URL, hash, or investigation question above, paste logs below, or add nodes to the canvas first.'
      );
      return;
    }
    setAiOsintError(null);
    setAiOsintLoading(true);
    try {
      const questionEntity = extractOsintEntities(question).find((e) =>
        OSINT_LOOKUP_SUPPORTED_TYPES.has(e.type)
      );
      const inputIndicator = lookupValue.trim()
        ? (() => {
            const t =
              lookupType === 'auto'
                ? detectOsintIndicatorType(lookupValue.trim())
                : lookupType;
            return t ? { type: t, value: lookupValue.trim() } : null;
          })()
        : null;

      const preferredTarget = questionEntity
        ? { type: questionEntity.type, value: questionEntity.value }
        : inputIndicator;

      const matchesActiveDossier =
        Boolean(activeLookupResult) &&
        (!preferredTarget ||
          preferredTarget.value.toLowerCase() ===
            activeLookupResult!.indicator.value.toLowerCase());

      const resp = await assistOsintWithAi({
        question:
          question ||
          'Correlate findings across services, evaluate threat indicators, and propose next lookup pivots & search queries.',
        extractedText: osintInput.trim().slice(0, 8000),
        indicator: matchesActiveDossier
          ? activeLookupResult?.indicator ?? null
          : preferredTarget ?? activeLookupResult?.indicator ?? null,
        providerResults: matchesActiveDossier ? activeLookupResult?.results ?? [] : [],
        graphNodes: graph.nodes.map((n) => n.text).filter(Boolean).slice(0, 40),
        useWebSearch: aiOsintUseWebSearch,
      });

      if (resp.autoLookup) {
        setActiveLookupResult(resp.autoLookup);
        setLookupValue(resp.autoLookup.indicator.value);
        setLookupType(resp.autoLookup.indicator.type);
        mergeLookupResponseIntoEntities(resp.autoLookup);
      }

      setAiOsintResult(resp);
      onNotify(
        resp.autoLookup
          ? `AI analyzed ${resp.autoLookup.indicator.value} with live OSINT telemetry & next pivots.`
          : 'AI OSINT analysis & next-step pivots ready.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'AI OSINT request failed.';
      setAiOsintError(msg);
      onNotify(msg);
    } finally {
      setAiOsintLoading(false);
    }
  };

  const handleSpawnAiOsintNodes = () => {
    if (!aiOsintResult || aiOsintResult.suggestedNodes.length === 0) return;
    const now = Date.now();
    const existingByText = new Map(graph.nodes.map((n) => [n.text.toLowerCase(), n]));
    const anchor = activeLookupResult
      ? existingByText.get(activeLookupResult.indicator.value.toLowerCase())
      : undefined;
    const cx = anchor?.x ?? 0;
    const cy = anchor?.y ?? 0;
    const createdNodes: GraphNode[] = [];
    const createdEdges: GraphEdge[] = [];

    aiOsintResult.suggestedNodes.forEach((spec, idx) => {
      if (existingByText.has(spec.label.toLowerCase())) return;
      const angle = (2 * Math.PI * idx) / Math.max(1, aiOsintResult.suggestedNodes.length);
      const radius = 210 + (idx % 2) * 45;
      const nid = makeSafeId('aios');
      createdNodes.push({
        id: nid,
        x: Math.round(cx + Math.cos(angle) * radius),
        y: Math.round(cy + Math.sin(angle) * radius),
        w: Math.max(165, Math.min(250, spec.label.length * 7 + 44)),
        h: 60,
        text: spec.label,
        shape: (spec.shape || 'rounded') as GraphNode['shape'],
        color: '#e0e7ff',
        icon: '🤖',
        iconPosition: 'left',
        tags: Array.from(new Set(['osint', 'ai-lead', ...(spec.tags ?? [])])).slice(0, 6),
        metadata: { ai_reason: spec.reason },
        layer: 'Data',
        createdAt: now,
        updatedAt: now,
      });
      if (anchor) {
        createdEdges.push({
          id: makeSafeId('e'),
          a: anchor.id,
          b: nid,
          label: 'AI LEAD',
          color: '#6366f1',
          width: 1.6,
          arrow: 'forward',
          type: 'curved',
          lineStyle: 'dashed',
          weight: 1,
          layer: 'Data',
          createdAt: now,
          updatedAt: now,
        });
      }
    });

    if (createdNodes.length === 0) {
      onNotify('All suggested AI lead nodes are already on this page.');
      return;
    }

    onUpdateGraph(
      {
        ...graph,
        nodes: [...graph.nodes, ...createdNodes],
        edges: [...graph.edges, ...createdEdges],
      },
      true
    );
    onHighlightElements(
      createdNodes.map((n) => n.id),
      createdEdges.map((e) => e.id)
    );
    onNotify(`Added ${createdNodes.length} AI OSINT lead node(s) to canvas.`);
  };

  const spawnEntitiesToCanvas = () => {
    if (osintEntities.length === 0) return;
    const now = Date.now();
    const newNodes: GraphNode[] = [];
    const newEdges: GraphEdge[] = [];
    const existingByText = new Map(graph.nodes.map((n) => [n.text.toLowerCase(), n]));
    const nodeIdByValue = new Map<string, string>();
    graph.nodes.forEach((n) => nodeIdByValue.set(n.text.toLowerCase(), n.id));
    const existingUpdatedMeta = new Map<string, Record<string, string>>();

    // Pass 1: Create nodes (or register existing nodes + updated OSINT metadata)
    osintEntities.forEach((ent, idx) => {
      const key = ent.value.toLowerCase();
      const existing = existingByText.get(key);
      if (existing) {
        nodeIdByValue.set(key, existing.id);
        if (ent.metadata && Object.keys(ent.metadata).length > 0) {
          existingUpdatedMeta.set(existing.id, {
            ...(existing.metadata ?? {}),
            ...ent.metadata,
          });
        }
        return;
      }

      const style = ENTITY_STYLES[ent.type];
      const angle = (2 * Math.PI * idx) / Math.max(1, osintEntities.length);
      const radius = 190 + (idx % 3) * 50;
      const anchorNode = ent.sourceNodeId
        ? graph.nodes.find((n) => n.id === ent.sourceNodeId)
        : ent.parentValue
        ? existingByText.get(ent.parentValue.toLowerCase())
        : null;
      const cx = anchorNode?.x ?? 0;
      const cy = anchorNode?.y ?? 0;
      const nid = makeSafeId('os');
      const riskColor =
        ent.riskLevel === 'high'
          ? '#fee2e2'
          : ent.riskLevel === 'medium'
          ? '#fef3c7'
          : style.color;
      newNodes.push({
        id: nid,
        x: Math.round(cx + Math.cos(angle) * radius),
        y: Math.round(cy + Math.sin(angle) * radius),
        w: Math.max(164, Math.min(260, ent.value.length * 8 + 48)),
        h: 58,
        text: ent.value,
        shape: style.shape,
        color: riskColor,
        icon: style.icon,
        iconPosition: 'left',
        tags: [
          'osint',
          ent.type,
          ...(ent.riskLevel && ent.riskLevel !== 'unknown' ? [`risk:${ent.riskLevel}`] : []),
        ],
        metadata: {
          indicator_type: style.label,
          timestamp: new Date().toISOString(),
          ...(ent.metadata ?? {}),
        },
        layer: 'Data',
        createdAt: now,
        updatedAt: now,
      });
      nodeIdByValue.set(key, nid);
    });

    // Pass 2: Connect hierarchical / source edges without duplicating existing pairs
    const existingEdgePairs = new Set(
      graph.edges.map((e) => `${e.a}->${e.b}:${e.label || ''}`)
    );
    osintEntities.forEach((ent) => {
      const targetId = nodeIdByValue.get(ent.value.toLowerCase());
      if (!targetId) return;
      const parentId = ent.sourceNodeId
        ? ent.sourceNodeId
        : ent.parentValue
        ? nodeIdByValue.get(ent.parentValue.toLowerCase())
        : undefined;
      if (!parentId || parentId === targetId) return;

      const label = ent.relationLabel || ent.type.toUpperCase();
      const pairKey = `${parentId}->${targetId}:${label}`;
      if (existingEdgePairs.has(pairKey)) return;
      existingEdgePairs.add(pairKey);

      newEdges.push({
        id: makeSafeId('oe'),
        a: parentId,
        b: targetId,
        label,
        color: ent.riskLevel === 'high' ? '#dc2626' : '#475569',
        width: 1.8,
        arrow: 'forward',
        type: 'curved',
        lineStyle: 'solid',
        weight: 1,
        layer: 'Data',
        createdAt: now,
        updatedAt: now,
      });
    });

    if (newNodes.length === 0 && newEdges.length === 0 && existingUpdatedMeta.size === 0) {
      onNotify('All detected indicators are already on canvas.');
      return;
    }

    const updatedExistingNodes =
      existingUpdatedMeta.size > 0
        ? graph.nodes.map((n) =>
            existingUpdatedMeta.has(n.id)
              ? { ...n, metadata: existingUpdatedMeta.get(n.id)!, updatedAt: now }
              : n
          )
        : graph.nodes;

    onUpdateGraph(
      {
        ...graph,
        nodes: [...updatedExistingNodes, ...newNodes],
        edges: [...graph.edges, ...newEdges],
      },
      true
    );
    onNotify(
      `Spawned ${newNodes.length} OSINT node(s) and ${newEdges.length} link(s) onto canvas.`
    );
  };

  // Export Helpers
  const handleExport = (fmt: 'json' | 'svg' | 'dot' | 'graphml' | 'csv', copyOnly = false) => {
    const slug = boardTitle.replace(/\s+/g, '_').toLowerCase() || 'linkdraw_graph';
    let content = '';
    let filename = `${slug}.json`;
    let mime = 'application/json';

    if (fmt === 'json') {
      content = exportLinkDrawJSON(fullGraph ?? graph, boardTitle);
    } else if (fmt === 'svg') {
      content = exportSVG(graph);
      filename = `${slug}.svg`;
      mime = 'image/svg+xml';
    } else if (fmt === 'dot') {
      content = exportGraphvizDOT(graph, boardTitle);
      filename = `${slug}.dot`;
      mime = 'text/plain';
    } else if (fmt === 'graphml') {
      content = exportGraphML(graph);
      filename = `${slug}.graphml`;
      mime = 'application/xml';
    } else {
      content = exportCSVBundle(graph);
      filename = `${slug}.csv`;
      mime = 'text/csv';
    }

    if (copyOnly) {
      navigator.clipboard.writeText(content).then(
        () => onNotify(`Copied ${fmt.toUpperCase()} to clipboard.`),
        () => onNotify('Clipboard copy failed.')
      );
    } else {
      triggerFileDownload(filename, content, mime);
      onNotify(`Exported ${filename}.`);
    }
  };

  const cols = ['A', 'B', 'C', 'D', 'E'];
  const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  return (
    <div className="h-full overflow-y-auto bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Sub-tab Navigation */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">Utilities &amp; Intelligence Suite</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Active Graph: {boardTitle}
            </p>
          </div>
          <div className="inline-flex items-center p-1 bg-slate-200/70 dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 self-start overflow-x-auto max-w-full">
            {(
              [
                { id: 'algos', label: 'Algos & Layouts' },
                { id: 'osint', label: 'OSINT Lab' },
                { id: 'formulas', label: 'Formulas' },
                { id: 'settings', label: 'Export & Settings' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                onClick={() => onSubTabChange(t.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  activeSubTab === t.id
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* SUB-TAB 1: ALGOS & LAYOUTS */}
        {activeSubTab === 'algos' && (
          <div className="space-y-6">
            {/* Telemetry Summary Card */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Activity className="w-4 h-4 text-blue-600" />
                  <h2 className="text-sm font-semibold">Graph Telemetry Summary</h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => setShowMatrixModal(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Table2 className="w-3.5 h-3.5" />
                    Adjacency Matrix &amp; Metrics
                  </button>
                  <button
                    onClick={() => setShowTimelineModal(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    Live Graph Timeline
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-xs">
                {[
                  { label: 'Nodes', val: telemetry.nodeCount },
                  { label: 'Edges', val: telemetry.edgeCount },
                  { label: 'Density', val: telemetry.density.toFixed(3) },
                  { label: 'Clusters', val: telemetry.clusters },
                  { label: 'Avg Degree', val: telemetry.avgDegree.toFixed(2) },
                  {
                    label: 'Top Hub',
                    val: telemetry.topHub ? `${telemetry.topHub.label} (${telemetry.topHub.degree})` : '—',
                  },
                  { label: 'Cycles', val: telemetry.cycleCount },
                ].map((m) => (
                  <div
                    key={m.label}
                    className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                  >
                    <div className="text-slate-500 dark:text-slate-400">{m.label}</div>
                    <div className="font-mono text-sm font-semibold mt-1 truncate tabular-nums">
                      {m.val}
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs pt-1">
                {[
                  { label: 'Diameter (hops)', val: extendedMetrics.diameter },
                  { label: 'Radius (hops)', val: extendedMetrics.radius },
                  { label: 'Avg Shortest Path', val: extendedMetrics.avgShortestPath.toFixed(2) },
                  { label: 'Clustering Coeff', val: extendedMetrics.clusteringCoeff.toFixed(3) },
                  { label: 'Isolated Nodes', val: extendedMetrics.isolatedCount },
                ].map((m) => (
                  <div
                    key={m.label}
                    className="p-2.5 rounded-lg bg-slate-50/70 dark:bg-slate-950/70 border border-slate-200/80 dark:border-slate-800/80"
                  >
                    <div className="text-slate-500 dark:text-slate-400">{m.label}</div>
                    <div className="font-mono text-xs font-semibold mt-0.5 tabular-nums">
                      {m.val}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Automated Layouts */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Grid className="w-4 h-4 text-blue-600" />
                <h2 className="text-sm font-semibold">Automated Graph Layouts</h2>
              </div>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { id: 'force', label: 'Force-Directed' },
                    { id: 'hierarchical', label: 'Hierarchical / Tree' },
                    { id: 'radial', label: 'Radial Concentric' },
                    { id: 'grid', label: 'Grid Matrix' },
                    { id: 'circular', label: 'Circular Ring' },
                    { id: 'clustered', label: 'Clustered Islands' },
                  ] as const
                ).map((l) => (
                  <button
                    key={l.id}
                    onClick={() => applyLayout(l.id)}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
                  >
                    {l.label}
                  </button>
                ))}
              </div>

              <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Automatic Node Clustering Layout
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Separates connected subgraphs and dense communities into non-overlapping visual clusters.
                    </p>
                  </div>
                  <button
                    onClick={applyClusterLayout}
                    disabled={graph.nodes.length === 0}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Network className="w-3.5 h-3.5" />
                    Group into Visual Clusters
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                    <span>Strategy</span>
                    <select
                      value={clusterMode}
                      onChange={(e) => setClusterMode(e.target.value as ClusterLayoutMode)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="auto">Auto (Hybrid)</option>
                      <option value="components">Connected Components</option>
                      <option value="communities">Modularity Communities</option>
                    </select>
                  </label>

                  <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                    <span>Island Gap</span>
                    <select
                      value={clusterGap}
                      onChange={(e) => setClusterGap(Number(e.target.value))}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value={80}>Compact (80px)</option>
                      <option value={120}>Balanced (120px)</option>
                      <option value={180}>Spacious (180px)</option>
                    </select>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer text-slate-600 dark:text-slate-300 select-none">
                    <input
                      type="checkbox"
                      checked={clusterColorCode}
                      onChange={(e) => setClusterColorCode(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-600 text-blue-600 focus:ring-blue-500"
                    />
                    <span>Color-code visual clusters</span>
                  </label>
                </div>

                {lastClusterGroups && lastClusterGroups.length > 0 && graph.nodes.length > 0 && (
                  <div className="pt-1 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
                      <span className="font-mono tabular-nums">
                        {lastClusterStats?.nodeCount ?? graph.nodes.length} nodes ·{' '}
                        {lastClusterGroups.length} cluster{lastClusterGroups.length === 1 ? '' : 's'}
                        {lastClusterStats && lastClusterStats.interEdges > 0
                          ? ` · ${lastClusterStats.interEdges} inter-cluster edge${lastClusterStats.interEdges === 1 ? '' : 's'}`
                          : ''}
                        {lastClusterStats && lastClusterStats.modularity > 0.01
                          ? ` · Q=${lastClusterStats.modularity.toFixed(2)}`
                          : ''}
                      </span>
                      <button
                        onClick={() => onHighlightElements([], [])}
                        className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 whitespace-nowrap shrink-0"
                      >
                        Clear highlight
                      </button>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
                      {lastClusterGroups.map((cluster) => (
                        <button
                          key={cluster.clusterIndex}
                          onClick={() => {
                            onHighlightElements(cluster.nodeIds, cluster.internalEdgeIds);
                            if (cluster.nodeIds[0]) {
                              onFocusNodeOrEdge(cluster.nodeIds[0], 'node');
                            }
                          }}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60 text-left text-xs transition-colors"
                          title="Click to highlight and focus this cluster on canvas"
                        >
                          <span className="inline-flex items-center gap-2 min-w-0">
                            <span
                              className="w-2.5 h-2.5 rounded-sm shrink-0 border"
                              style={{
                                backgroundColor: cluster.color,
                                borderColor: cluster.borderColor,
                              }}
                            />
                            <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                              Cluster {cluster.clusterIndex + 1}
                            </span>
                          </span>
                          <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                            {cluster.nodeIds.length}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Solvers & Pathfinding */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <GitBranch className="w-4 h-4 text-blue-600" />
                    <h2 className="text-sm font-semibold">Graph Solvers &amp; Traversals</h2>
                  </div>
                  <button
                    onClick={() => {
                      onHighlightElements([], []);
                      setSolverSummary('');
                    }}
                    className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
                  >
                    Clear Highlights
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-slate-500 mb-1">Source Node</label>
                    <select
                      value={sourceNodeId}
                      onChange={(e) => setSourceNodeId(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                    >
                      {graph.nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.text}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-500 mb-1">Target Node</label>
                    <select
                      value={targetNodeId}
                      onChange={(e) => setTargetNodeId(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                    >
                      {graph.nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.text}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={runDijkstra}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
                  >
                    Dijkstra Shortest Path
                  </button>
                  <button
                    onClick={runAStar}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700"
                  >
                    A* Shortest Path
                  </button>
                  <button
                    onClick={runKShortest}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Top-3 Alt Paths
                  </button>
                  <button
                    onClick={runMaxFlow}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Max Flow / Min-Cut
                  </button>
                  <button
                    onClick={runBFS}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    BFS Traversal
                  </button>
                  <button
                    onClick={runDFS}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    DFS Traversal
                  </button>
                  <button
                    onClick={runMST}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Kruskal MST
                  </button>
                  <button
                    onClick={runTopoSort}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Topological Sort (Kahn)
                  </button>
                  <button
                    onClick={runCycles}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Detect Cycles
                  </button>
                  <button
                    onClick={runBridgesAndCuts}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Bridges &amp; Cut Vertices
                  </button>
                  <button
                    onClick={runSCC}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Tarjan SCC (Directed)
                  </button>
                  <button
                    onClick={runComponents}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Color Components
                  </button>
                  <button
                    onClick={runCommunities}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Detect Communities (Color)
                  </button>
                  <button
                    onClick={runBipartiteColoring}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Bipartite &amp; DSATUR Coloring
                  </button>
                </div>

                {solverSummary && (
                  <p className="text-xs font-medium whitespace-pre-line text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/30 p-3 rounded-lg border border-blue-200 dark:border-blue-900">
                    {solverSummary}
                  </p>
                )}
              </div>

              {/* Centrality Leaderboard */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Network className="w-4 h-4 text-blue-600" />
                    <h2 className="text-sm font-semibold">PageRank &amp; Betweenness Centrality</h2>
                  </div>
                  <button
                    onClick={autoSizeByCentrality}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Auto-Size Nodes
                  </button>
                </div>

                <div className="max-h-60 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <tr>
                        <th className="text-left px-3 py-2 font-medium">Node</th>
                        <th className="text-right px-3 py-2 font-medium">PageRank</th>
                        <th className="text-right px-3 py-2 font-medium">Betweenness</th>
                        <th className="text-right px-3 py-2 font-medium">Deg</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {centralityList.map((row) => (
                        <tr
                          key={row.id}
                          onClick={() => onFocusNodeOrEdge(row.id, 'node')}
                          className="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer"
                        >
                          <td className="px-3 py-2 font-medium truncate max-w-[160px]">{row.label}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {row.pageRank.toFixed(3)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {row.betweenness.toFixed(3)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">{row.degree}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* SUB-TAB 2: OSINT LAB */}
        {activeSubTab === 'osint' && (
          <div className="space-y-5">
            {/* 1. Connected Third-Party OSINT Services Matrix */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <Globe className="w-4 h-4 text-blue-600" />
                    <h2 className="text-sm font-semibold">
                      Connected Third-Party Intelligence Services
                    </h2>
                    <span className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                      {osintProviders.filter((p) => p.configured).length} /{' '}
                      {osintProviders.length || 30} Active
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {osintProviders.filter((p) => !p.requiresKey).length || 23} free resolvers work
                    immediately with no key. Enable additional API-keyed threat services in{' '}
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      Settings &gt; Secrets
                    </span>
                    .
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedProviderIds(
                        osintProviders.filter((p) => p.configured).map((p) => p.id)
                      )
                    }
                    className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Select Active Only
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedProviderIds(osintProviders.map((p) => p.id))}
                    className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    disabled={providersLoading}
                    onClick={() => void loadOsintProviders(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${providersLoading ? 'animate-spin' : ''}`}
                    />
                    Refresh Services
                  </button>
                </div>
              </div>

              {/* Provider Filter Tabs */}
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'all', label: `All (${osintProviders.length || 30})` },
                    {
                      id: 'free',
                      label: `Free / No Key (${osintProviders.filter((p) => !p.requiresKey).length || 23})`,
                    },
                    {
                      id: 'keyed',
                      label: `API-Keyed (${osintProviders.filter((p) => p.requiresKey).length || 7})`,
                    },
                    {
                      id: 'active',
                      label: `Active Only (${osintProviders.filter((p) => p.configured).length})`,
                    },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setProviderFilterMode(tab.id)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors ${
                      providerFilterMode === tab.id
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {providersError && (
                <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {providersError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-[380px] overflow-y-auto pr-1">
                {osintProviders
                  .filter((prov) => {
                    if (providerFilterMode === 'free') return !prov.requiresKey;
                    if (providerFilterMode === 'keyed') return prov.requiresKey;
                    if (providerFilterMode === 'active') return prov.configured;
                    return true;
                  })
                  .map((prov) => {
                  const selected = selectedProviderIds.includes(prov.id);
                  return (
                    <div
                      key={prov.id}
                      onClick={() => toggleProviderSelection(prov.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleProviderSelection(prov.id);
                        }
                      }}
                      className={`p-3 rounded-lg border text-left transition-colors cursor-pointer space-y-1.5 ${
                        selected
                          ? 'border-blue-500/70 bg-blue-50/40 dark:bg-blue-950/20'
                          : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 opacity-80 hover:opacity-100'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={selected}
                            readOnly
                            aria-label={`Include ${prov.name}`}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 shrink-0 pointer-events-none"
                          />
                          <span className="text-xs font-semibold truncate">{prov.name}</span>
                        </div>
                        {prov.configured ? (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 shrink-0">
                            <CheckCircle2 className="w-3 h-3" />
                            {prov.requiresKey ? 'Connected' : 'No Key'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 shrink-0">
                            <KeyRound className="w-3 h-3" />
                            Key Needed
                          </span>
                        )}
                      </div>

                      <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-snug">
                        {prov.description}
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10px]">
                        <span className="font-mono text-slate-500 dark:text-slate-400 uppercase">
                          {prov.supportedTypes.join(' · ')}
                        </span>
                        {!prov.configured && prov.envVarName && (
                          <div className="flex items-center gap-2">
                            <code className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono">
                              {prov.envVarName}
                            </code>
                            {isSafeExternalUrl(prov.docsUrl) && (
                              <a
                                href={prov.docsUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400 hover:underline"
                              >
                                Docs
                                <ExternalLink className="w-2.5 h-2.5" />
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 2. Direct Multi-Service Indicator Lookup */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Search className="w-4 h-4 text-blue-600" />
                <h2 className="text-sm font-semibold">Direct Multi-Service Indicator Lookup</h2>
              </div>

              <form onSubmit={handleDirectLookup} className="flex flex-col sm:flex-row gap-2.5">
                <select
                  value={lookupType}
                  onChange={(e) =>
                    setLookupType(e.target.value as 'auto' | OsintIndicatorType)
                  }
                  className="sm:w-44 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                >
                  <option value="auto">Auto-Detect Type</option>
                  <option value="ipv4">IPv4 Address</option>
                  <option value="domain">Domain</option>
                  <option value="url">URL (http/https)</option>
                  <option value="email">Email Address</option>
                  <option value="sha256">SHA-256 Hash</option>
                  <option value="bitcoin">Bitcoin Wallet</option>
                  <option value="cidr">CIDR Subnet</option>
                </select>
                <input
                  type="text"
                  value={lookupValue}
                  onChange={(e) => setLookupValue(e.target.value)}
                  placeholder="Enter IPv4 (8.8.8.8), domain (cloudflare.com), https:// URL, email, BTC wallet, or SHA-256..."
                  className="flex-1 px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                />
                <button
                  type="submit"
                  disabled={lookupLoading}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {lookupLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Radar className="w-3.5 h-3.5" />
                  )}
                  Investigate
                </button>
              </form>

              {lookupError && (
                <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {lookupError}
                </div>
              )}
            </div>

            {/* 3. Multi-Provider Intelligence Dossier */}
            {activeLookupResult && (
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {activeLookupResult.aggregateRisk === 'high' ||
                    activeLookupResult.aggregateRisk === 'medium' ? (
                      <ShieldAlert className="w-4 h-4 text-red-600" />
                    ) : (
                      <ShieldCheck className="w-4 h-4 text-emerald-600" />
                    )}
                    <h2 className="text-sm font-semibold">Intelligence Dossier</h2>
                    <span className="px-2 py-0.5 text-xs font-mono rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                      {activeLookupResult.indicator.type.toUpperCase()}:{' '}
                      {activeLookupResult.indicator.value}
                    </span>
                    <span
                      className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${
                        riskBadgeStyle(activeLookupResult.aggregateRisk).className
                      }`}
                    >
                      {riskBadgeStyle(activeLookupResult.aggregateRisk).label}
                    </span>
                  </div>

                  <div className="flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                    <span>
                      Checked {new Date(activeLookupResult.checkedAt).toLocaleTimeString()}
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveLookupResult(null)}
                      className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                      aria-label="Close dossier"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {activeLookupResult.results.map((res) => {
                    const risk = riskBadgeStyle(res.riskLevel);
                    const detailEntries = Object.entries(res.details || {});
                    return (
                      <div
                        key={res.providerId}
                        className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold">{res.providerName}</span>
                          <div className="flex items-center gap-1.5">
                            {res.status === 'ok' ? (
                              <span
                                className={`px-2 py-0.5 text-[10px] font-semibold rounded border ${risk.className}`}
                              >
                                {risk.label}
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 text-[10px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 uppercase">
                                {res.status.replace('_', ' ')}
                              </span>
                            )}
                          </div>
                        </div>

                        <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                          {res.summary}
                        </p>

                        {detailEntries.length > 0 && (
                          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-2 border-t border-slate-200/80 dark:border-slate-800/80 text-[11px]">
                            {detailEntries.map(([k, v]) => (
                              <div key={k} className="min-w-0">
                                <span className="text-slate-500 dark:text-slate-400 block truncate">
                                  {k}
                                </span>
                                <span className="font-mono text-slate-800 dark:text-slate-200 break-all">
                                  {String(v)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        {res.discoveredEntities.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {res.discoveredEntities.slice(0, 6).map((ent, idx) => (
                              <span
                                key={`${ent.type}:${ent.value}:${idx}`}
                                className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 text-blue-700 dark:text-blue-300"
                              >
                                {ent.relation}: {ent.value}
                              </span>
                            ))}
                          </div>
                        )}

                        {isSafeExternalUrl(res.referenceUrl) && (
                          <div className="pt-1">
                            <a
                              href={res.referenceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                            >
                              View External Report
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 3b. AI OSINT Investigation Copilot */}
            <div className="bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-900/70 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  <h2 className="text-sm font-semibold">AI OSINT Investigation Copilot</h2>
                  {activeLookupResult && (
                    <span className="px-2 py-0.5 text-[10px] font-medium rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                      Grounded in {activeLookupResult.indicator.value} dossier
                    </span>
                  )}
                </div>
                {aiOsintResult && (
                  <button
                    type="button"
                    onClick={() => setAiOsintResult(null)}
                    className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                    title="Clear AI report"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <p className="text-xs text-slate-500 dark:text-slate-400">
                Ask Gemini to research targets with optional Google Search grounding, auto-run live
                OSINT telemetry on detected indicators, and propose 1-click follow-up pivots.
              </p>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {[
                    {
                      label: 'Analyze Active Dossier',
                      q: 'Synthesize the active OSINT dossier across providers, highlight anomalies or shared infrastructure, and rank the highest-value next lookups.',
                    },
                    {
                      label: 'Find Pivots & Dorks',
                      q: 'Identify concrete infrastructure pivots (domains, IPs, CIDRs, hashes) and generate targeted Google, Shodan, Censys, and GitHub search queries.',
                    },
                    {
                      label: 'Triage Threat Risk',
                      q: 'Assess defensive risk posture from all gathered telemetry and list evidence-backed findings.',
                    },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={aiOsintLoading}
                      onClick={() => {
                        setAiOsintPrompt(preset.q);
                        void handleRunAiOsint(preset.q);
                      }}
                      className="px-2.5 py-1 text-[11px] font-medium rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50/50 dark:bg-indigo-950/30 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100/80 dark:hover:bg-indigo-900/40 disabled:opacity-50"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={aiOsintUseWebSearch}
                    onChange={(e) => setAiOsintUseWebSearch(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  Include Google Search Grounding
                </label>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={aiOsintPrompt}
                  onChange={(e) => setAiOsintPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleRunAiOsint();
                    }
                  }}
                  placeholder="Ask AI about any domain, IP, hash, org, or active dossier (e.g. 'Investigate cloudflare.com hosting & security advisories')..."
                  className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                />
                <button
                  type="button"
                  disabled={aiOsintLoading}
                  onClick={() => void handleRunAiOsint()}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {aiOsintLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  Analyze with AI
                </button>
              </div>

              {aiOsintError && (
                <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {aiOsintError}
                </div>
              )}

              {aiOsintResult && (
                <div className="space-y-4 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold">Executive Intelligence Brief</span>
                      {aiOsintResult.riskAssessment && (
                        <span className="px-2 py-0.5 text-[11px] font-medium rounded bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                          {aiOsintResult.riskAssessment}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                      {aiOsintResult.executiveBrief}
                    </p>
                  </div>

                  {aiOsintResult.corroboratedFindings.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        Key Corroborated Findings
                      </h3>
                      <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-300 list-disc pl-5">
                        {aiOsintResult.corroboratedFindings.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {aiOsintResult.recommendedPivots.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        Recommended Follow-Up Lookups (1-Click Investigate)
                      </h3>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {aiOsintResult.recommendedPivots.map((pivot, idx) => (
                          <div
                            key={`${pivot.indicatorType}:${pivot.value}:${idx}`}
                            className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-start justify-between gap-2.5"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-1.5">
                                <span className="px-1.5 py-0.5 text-[10px] font-mono uppercase rounded bg-blue-100 dark:bg-blue-950 text-blue-800 dark:text-blue-300">
                                  {pivot.indicatorType}
                                </span>
                                <span className="text-xs font-mono font-semibold break-all">
                                  {pivot.value}
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                                {pivot.reason}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={lookupLoading}
                              onClick={() => {
                                setLookupType(pivot.indicatorType);
                                setLookupValue(pivot.value);
                                void executeMultiLookup(pivot.indicatorType, pivot.value);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-lg bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 shrink-0"
                            >
                              <Search className="w-3 h-3" />
                              Run
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {aiOsintResult.searchQueries.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        Suggested Search Queries &amp; Dorks
                      </h3>
                      <div className="space-y-1.5">
                        {aiOsintResult.searchQueries.map((sq, idx) => (
                          <div
                            key={idx}
                            className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/60 flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                  {sq.platform}
                                </span>
                                <code className="text-xs font-mono text-indigo-700 dark:text-indigo-300 break-all">
                                  {sq.query}
                                </code>
                              </div>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                {sq.purpose}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(sq.query).catch(() => {});
                                onNotify(`Copied ${sq.platform} query.`);
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                            >
                              <Copy className="w-3 h-3" />
                              Copy
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {aiOsintResult.webSources && aiOsintResult.webSources.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        Web Grounding Sources
                      </h3>
                      <div className="flex flex-wrap gap-2">
                        {aiOsintResult.webSources
                          .filter((src) => isSafeExternalUrl(src.url))
                          .map((src, idx) => (
                            <a
                              key={`${src.url}:${idx}`}
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-blue-600 dark:text-blue-400 hover:underline max-w-full"
                            >
                              <Globe className="w-3 h-3 shrink-0" />
                              <span className="truncate max-w-[240px]">{src.title}</span>
                              <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                            </a>
                          ))}
                      </div>
                    </div>
                  )}

                  {aiOsintResult.suggestedNodes.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                      <span className="text-xs text-slate-600 dark:text-slate-400">
                        {aiOsintResult.suggestedNodes.length} structured AI lead node(s) ready to map
                      </span>
                      <button
                        type="button"
                        onClick={handleSpawnAiOsintNodes}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Add AI Leads to Canvas ({aiOsintResult.suggestedNodes.length})
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 4. OSINT Indicator Extractor & Canvas Graph Spawner */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Radar className="w-4 h-4 text-blue-600" />
                  <h2 className="text-sm font-semibold">
                    Indicator Extractor &amp; Graph Spawner
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={handleScanGraph}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <ScanSearch className="w-3.5 h-3.5" />
                  Scan Active Graph
                </button>
              </div>

              <textarea
                rows={4}
                value={osintInput}
                onChange={(e) => setOsintInput(e.target.value)}
                placeholder="Paste threat report, logs, IPs (185.220.101.44), CIDR (10.24.0.0/16), URLs (https://...), domains, emails, BTC wallets, SHA-256 hashes, or phone numbers..."
                className="w-full p-3 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleExtractFromText}
                  disabled={!osintInput.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                >
                  <Play className="w-3.5 h-3.5" />
                  Extract Entities from Text
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  {osintEntities.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setOsintEntities([])}
                      className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      Clear List
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={spawnEntitiesToCanvas}
                    disabled={osintEntities.length === 0}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 disabled:opacity-40"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Spawn Entities onto Canvas ({osintEntities.length})
                  </button>
                </div>
              </div>
            </div>

            {osintEntities.length > 0 && (
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <tr>
                      <th className="text-left px-4 py-2.5 font-medium">Type</th>
                      <th className="text-left px-4 py-2.5 font-medium">Indicator Value</th>
                      <th className="text-left px-4 py-2.5 font-medium hidden md:table-cell">
                        Source / Findings
                      </th>
                      <th className="text-right px-4 py-2.5 font-medium">Multi-API Lookup</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {osintEntities.map((ent) => {
                      const style = ENTITY_STYLES[ent.type];
                      const supported = OSINT_LOOKUP_SUPPORTED_TYPES.has(ent.type);
                      const isRowLoading = lookupLoading && investigatingEntityId === ent.id;
                      const riskBadge = ent.riskLevel ? riskBadgeStyle(ent.riskLevel) : null;
                      return (
                        <tr key={ent.id}>
                          <td className="px-4 py-2.5 whitespace-nowrap font-medium">
                            {style.icon} {style.label}
                          </td>
                          <td className="px-4 py-2.5 font-mono break-all">
                            <div>{ent.value}</div>
                            {ent.parentValue && (
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                {ent.relationLabel || 'LINKED'} from {ent.parentValue}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 hidden md:table-cell">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {riskBadge && (
                                <span
                                  className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${riskBadge.className}`}
                                >
                                  {riskBadge.label}
                                </span>
                              )}
                              {ent.relationLabel && (
                                <span className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                  {ent.relationLabel}
                                </span>
                              )}
                              {!riskBadge && !ent.relationLabel && (
                                <span className="text-[11px] text-slate-400">—</span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              disabled={lookupLoading || !supported}
                              onClick={() => void handleInvestigateEntity(ent)}
                              title={
                                supported
                                  ? `Query enabled OSINT services for ${ent.value}`
                                  : `${style.label} is not supported by automated lookups`
                              }
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                            >
                              {isRowLoading ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Search className="w-3 h-3" />
                              )}
                              {supported ? 'Investigate' : 'Local Only'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* SUB-TAB 3: FORMULAS */}
        {activeSubTab === 'formulas' && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-sm font-semibold">Data Sheet &amp; Formula Engine</h2>
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                    {sheetSyncState === 'saving' && (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin text-blue-600" />
                        <span>Saving...</span>
                      </>
                    )}
                    {sheetSyncState === 'saved' && (
                      <>
                        <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                        <span className="text-emerald-700 dark:text-emerald-400">Saved to cloud</span>
                      </>
                    )}
                    {sheetSyncState === 'dirty' && (
                      <>
                        <Cloud className="w-3 h-3 text-amber-500" />
                        <span>Unsaved edits...</span>
                      </>
                    )}
                    {sheetSyncState === 'idle' && (
                      <>
                        <Cloud className="w-3 h-3" />
                        <span>Auto-sync enabled</span>
                      </>
                    )}
                    {sheetSyncState === 'error' && (
                      <>
                        <AlertCircle className="w-3 h-3 text-red-500" />
                        <span className="text-red-600 dark:text-red-400">Save failed</span>
                      </>
                    )}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Persisted per workspace &amp; page. Supports =SUM(A1:B4), =AVERAGE(...), =IF(...), =NODE(&quot;Name&quot;,&quot;progress&quot;), =GRAPH(&quot;nodes&quot;)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-mono font-semibold px-2 py-1 rounded bg-slate-100 dark:bg-slate-800">
                  {selectedCell}
                </span>
                <input
                  type="text"
                  value={sheetGrid[selectedCell] ?? ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateSheetGrid((prev) => ({ ...prev, [selectedCell]: val }));
                  }}
                  placeholder="Enter value or =FORMULA..."
                  className="w-48 sm:w-64 px-3 py-1.5 font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                />
                <button
                  type="button"
                  disabled={sheetSyncState === 'saving'}
                  onClick={handleManualSaveSheet}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Save className="w-3.5 h-3.5" />
                  Save Sheet
                </button>
                <button
                  type="button"
                  disabled={Object.values(sheetGrid).every((v) => !v)}
                  onClick={handleClearSheet}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-red-50 dark:hover:bg-red-950/30 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  Clear Sheet
                </button>
              </div>
            </div>

            {sheetSaveError && (
              <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                <span className="truncate">Formula save error: {sheetSaveError}</span>
                <button
                  type="button"
                  onClick={handleManualSaveSheet}
                  className="px-2.5 py-1 rounded bg-red-600 text-white font-medium shrink-0 hover:bg-red-700"
                >
                  Retry
                </button>
              </div>
            )}

            {/* AI Formula Assistant Bar */}
            <div className="p-3 rounded-xl border border-indigo-200/80 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 space-y-2">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300 shrink-0">
                  <Sparkles className="w-3.5 h-3.5" />
                  AI Formula Assistant
                </div>
                <input
                  type="text"
                  value={formulaAiPrompt}
                  onChange={(e) => setFormulaAiPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleFormulaAiAssist();
                    }
                  }}
                  placeholder="Describe formulas or metrics to populate (e.g., Track progress of all canvas nodes in A1:B8 with average)..."
                  className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-indigo-200 dark:border-indigo-800 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                />
                <button
                  type="button"
                  disabled={!formulaAiPrompt.trim() || formulaAiLoading}
                  onClick={handleFormulaAiAssist}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  {formulaAiLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  Generate Formulas
                </button>
              </div>
              {formulaAiNote && (
                <p className="text-xs text-indigo-800 dark:text-indigo-200">{formulaAiNote}</p>
              )}
              {formulaAiError && (
                <p className="text-xs text-red-600 dark:text-red-400">{formulaAiError}</p>
              )}
            </div>

            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-800 text-slate-500">
                    <th className="w-10 p-2 border-b border-r border-slate-200 dark:border-slate-700" />
                    {cols.map((c) => (
                      <th
                        key={c}
                        className="p-2 border-b border-r border-slate-200 dark:border-slate-700 font-mono"
                      >
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r} className="border-b border-slate-100 dark:border-slate-800">
                      <td className="p-2 text-center font-mono text-slate-400 bg-slate-50 dark:bg-slate-950 border-r border-slate-200 dark:border-slate-800">
                        {r}
                      </td>
                      {cols.map((c) => {
                        const cellId = `${c}${r}`;
                        const isSel = selectedCell === cellId;
                        const evaluated = evaluateSheetCell(cellId, sheetGrid, graph.nodes, graph.edges);
                        return (
                          <td
                            key={cellId}
                            onClick={() => setSelectedCell(cellId)}
                            className={`p-0 border-r border-slate-100 dark:border-slate-800 min-w-[120px] cursor-cell ${
                              isSel ? 'ring-2 ring-inset ring-blue-600' : ''
                            }`}
                          >
                            {isSel ? (
                              <input
                                type="text"
                                autoFocus
                                value={sheetGrid[cellId] ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  updateSheetGrid((prev) => ({ ...prev, [cellId]: val }));
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    const nextRow = Math.min(10, r + 1);
                                    setSelectedCell(`${c}${nextRow}`);
                                  }
                                }}
                                className="w-full px-2.5 py-2 font-mono bg-blue-50/40 dark:bg-blue-950/20 focus:outline-none"
                              />
                            ) : (
                              <div className="px-2.5 py-2 font-mono tabular-nums truncate">
                                {String(evaluated)}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SUB-TAB 4: EXPORT & SETTINGS */}
        {activeSubTab === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Exports */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <h2 className="text-sm font-semibold">Export Active Graph</h2>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {(
                  [
                    { id: 'json', label: 'LinkDraw JSON', desc: 'Full fidelity nodes, edges, tables & layers' },
                    { id: 'svg', label: 'Vector SVG', desc: 'Scalable publication graphic' },
                    { id: 'dot', label: 'Graphviz DOT', desc: 'Digraph specification for CLI tools' },
                    { id: 'graphml', label: 'GraphML XML', desc: 'Compatible with Gephi & Cytoscape' },
                    { id: 'csv', label: 'CSV Bundle', desc: 'Nodes and Edges tabular export' },
                  ] as const
                ).map((item) => (
                  <div key={item.id} className="py-3 flex items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-medium">{item.label}</div>
                      <div className="text-xs text-slate-500">{item.desc}</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => handleExport(item.id, true)}
                        title="Copy to clipboard"
                        className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleExport(item.id, false)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Download
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Canvas & Account Settings */}
            <div className="space-y-6">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
                <h2 className="text-sm font-semibold">Canvas &amp; Theme Settings</h2>

                <div>
                  <label className="block text-xs font-medium text-slate-500 mb-1.5">Theme</label>
                  <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
                    {(
                      [
                        { id: 'light', label: 'Light' },
                        { id: 'dark', label: 'Dark' },
                        { id: 'high_contrast', label: 'High Contrast' },
                      ] as const
                    ).map((t) => (
                      <button
                        key={t.id}
                        onClick={() => onChangeTheme(t.id)}
                        className={`py-1.5 text-xs font-medium rounded-md transition-colors ${
                          theme === t.id
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex items-center justify-between py-2 cursor-pointer">
                  <span className="text-sm">Snap Nodes to Grid</span>
                  <input
                    type="checkbox"
                    checked={graph.settings.gridSnap}
                    onChange={(e) =>
                      onUpdateGraph(
                        {
                          ...graph,
                          settings: { ...graph.settings, gridSnap: e.target.checked },
                        },
                        false
                      )
                    }
                    className="w-4 h-4 accent-blue-600"
                  />
                </label>

                <div>
                  <div className="flex justify-between text-xs text-slate-500 mb-1">
                    <span>Grid Size</span>
                    <span className="font-mono tabular-nums">{graph.settings.gridSize}px</span>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={60}
                    step={5}
                    value={graph.settings.gridSize}
                    onChange={(e) =>
                      onUpdateGraph(
                        {
                          ...graph,
                          settings: { ...graph.settings, gridSize: Number(e.target.value) },
                        },
                        false
                      )
                    }
                    className="w-full accent-blue-600"
                  />
                </div>

                <label className="flex items-center justify-between py-2 cursor-pointer">
                  <span className="text-sm">Animated Edge Flow Particles</span>
                  <input
                    type="checkbox"
                    checked={graph.settings.flowAnimation}
                    onChange={(e) =>
                      onUpdateGraph(
                        {
                          ...graph,
                          settings: { ...graph.settings, flowAnimation: e.target.checked },
                        },
                        false
                      )
                    }
                    className="w-4 h-4 accent-blue-600"
                  />
                </label>
              </div>

              {/* User Account & Android Sync Card */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold truncate">{userName}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      {userEmail}
                    </div>
                  </div>
                  <button
                    onClick={onSignOut}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 shrink-0"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Sign Out
                  </button>
                </div>

                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2 text-xs">
                  <div className="font-medium text-slate-700 dark:text-slate-300">
                    Android &amp; Cross-Device Cloud Sync Target
                  </div>
                  <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                    Projects sync automatically across LinkDraw Android and Web when both apps sign in with the same Google account and target the same Firebase Project and Firestore Database ID below:
                  </p>
                  <div className="space-y-1.5 pt-1 font-mono text-[11px]">
                    {[
                      { label: 'Project ID', value: firebaseProjectId },
                      { label: 'Database ID', value: firestoreDatabaseId },
                      { label: 'User UID', value: userId },
                    ].map((row) => (
                      <div
                        key={row.label}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                      >
                        <span className="text-slate-500 shrink-0">{row.label}</span>
                        <span className="truncate text-slate-800 dark:text-slate-200">{row.value}</span>
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(row.value).then(
                              () => onNotify(`Copied ${row.label}.`),
                              () => onNotify('Clipboard copy failed.')
                            );
                          }}
                          title={`Copy ${row.label}`}
                          className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 shrink-0"
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="pt-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Install LinkDraw as a PWA (or wrap in an Android TWA) so mobile always shares 100% of Web features with zero separate APK updates.
                    </span>
                    <PWAInstallButton />
                  </div>
                </div>
              </div>
            </div>

            {/* OSINT Third-Party Service Secrets Reference Card */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 lg:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-blue-600" />
                    <h2 className="text-sm font-semibold">
                      Third-Party OSINT Service Secrets
                    </h2>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Add these secret names in <span className="font-medium text-slate-700 dark:text-slate-300">Settings &gt; Secrets</span> so your third-party API keys stay encrypted on the server.
                  </p>
                </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={providersLoading}
                      onClick={() => void loadOsintProviders(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${providersLoading ? 'animate-spin' : ''}`}
                      />
                      Check Status
                    </button>
                    <button
                      type="button"
                      onClick={() => onSubTabChange('osint')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
                    >
                      <Radar className="w-3.5 h-3.5" />
                      Open OSINT Lab
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {osintProviders
                    .filter((p) => p.requiresKey)
                    .map((prov) => (
                      <div
                        key={prov.id}
                        className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold truncate">{prov.name}</span>
                            <span
                              className={`px-1.5 py-0.5 text-[10px] font-medium rounded ${
                                prov.configured
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                  : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                              }`}
                            >
                              {prov.configured ? 'Active' : 'Missing'}
                            </span>
                          </div>
                          <div className="font-mono text-[11px] text-slate-600 dark:text-slate-400 truncate">
                            {prov.envVarName}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {isSafeExternalUrl(prov.docsUrl) && (
                            <a
                              href={prov.docsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={`${prov.name} API key docs`}
                              className="p-1.5 rounded-md text-slate-400 hover:text-blue-600 dark:hover:text-blue-400"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard.writeText(prov.envVarName).then(
                                () => onNotify(`Copied ${prov.envVarName}.`),
                                () => onNotify('Clipboard copy failed.')
                              );
                            }}
                            title={`Copy ${prov.envVarName}`}
                            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              </div>
          </div>
        )}
      </div>

      {/* Real Adjacency Matrix & Metrics Modal */}
      {showMatrixModal && (
        <AdjacencyMatrixModal
          graph={graph}
          onFocusEdge={(edgeId) => {
            setShowMatrixModal(false);
            onFocusNodeOrEdge(edgeId, 'edge');
          }}
          onClose={() => setShowMatrixModal(false)}
        />
      )}

      {/* Real Live Graph Timeline Modal */}
      {showTimelineModal && (
        <GraphTimelineModal
          graph={graph}
          onFocusEntry={(targetId, kind) => {
            setShowTimelineModal(false);
            onFocusNodeOrEdge(targetId, kind);
          }}
          onClose={() => setShowTimelineModal(false)}
        />
      )}
    </div>
  );
};

// --- Modal 1: Adjacency Matrix & Metrics ---
const AdjacencyMatrixModal: React.FC<{
  graph: GraphDocument;
  onFocusEdge: (edgeId: string) => void;
  onClose: () => void;
}> = ({ graph, onFocusEdge, onClose }) => {
  const [directed, setDirected] = useState(true);
  const [mode, setMode] = useState<'weight' | 'count'>('weight');
  const [inspectedCell, setInspectedCell] = useState<{
    src: string;
    dst: string;
    edges: GraphEdge[];
  } | null>(null);

  const matrix = useMemo(
    () => buildAdjacencyMatrix(graph.nodes, graph.edges, directed),
    [graph.nodes, graph.edges, directed]
  );

  const maxVal = useMemo(() => {
    const grid = mode === 'weight' ? matrix.weights : matrix.counts;
    let m = 1;
    for (const row of grid) for (const v of row) if (v > m) m = v;
    return m;
  }, [matrix, mode]);

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="w-full max-w-5xl max-h-[90vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden text-slate-900 dark:text-slate-100">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold">Adjacency Matrix &amp; Network Metrics</h2>
            <p className="text-xs text-slate-500">Click any non-zero cell to inspect parallel edges and focus on canvas.</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setDirected((d) => !d)}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700"
            >
              {directed ? 'Directed' : 'Undirected'}
            </button>
            <button
              onClick={() => setMode((m) => (m === 'weight' ? 'count' : 'weight'))}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700"
            >
              Heatmap: {mode === 'weight' ? 'Weight' : 'Count'}
            </button>
            <button onClick={onClose} className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-5 overflow-auto space-y-4">
          {/* Metrics Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-xs">
            {[
              { label: 'Density', val: matrix.density.toFixed(3) },
              { label: 'Sparsity', val: matrix.sparsity.toFixed(3) },
              { label: 'Reciprocity', val: matrix.reciprocity.toFixed(3) },
              { label: 'Total Weight', val: matrix.totalWeight.toFixed(2) },
              { label: 'Avg W. Deg', val: matrix.avgWeightedDegree.toFixed(2) },
              { label: 'Self-Loops', val: matrix.selfLoops },
            ].map((item) => (
              <div
                key={item.label}
                className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
              >
                <div className="text-slate-500">{item.label}</div>
                <div className="font-mono font-semibold mt-0.5 tabular-nums">{item.val}</div>
              </div>
            ))}
          </div>

          {matrix.nodes.length === 0 ? (
            <p className="text-xs text-slate-500 py-8 text-center">No nodes in graph.</p>
          ) : (
            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
              <table className="text-xs border-collapse w-full">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-800">
                    <th className="p-2 border-b border-r border-slate-200 dark:border-slate-700 text-left">
                      From \ To
                    </th>
                    {matrix.nodes.map((colNode) => (
                      <th
                        key={colNode.id}
                        className="p-2 border-b border-r border-slate-200 dark:border-slate-700 font-medium max-w-[90px] truncate"
                        title={colNode.text}
                      >
                        {colNode.text}
                      </th>
                    ))}
                    <th className="p-2 border-b border-slate-200 dark:border-slate-700 font-mono">
                      OutDeg
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {matrix.nodes.map((rowNode, i) => (
                    <tr key={rowNode.id} className="border-b border-slate-100 dark:border-slate-800">
                      <td
                        className="p-2 border-r border-slate-200 dark:border-slate-800 font-medium max-w-[130px] truncate bg-slate-50 dark:bg-slate-950"
                        title={rowNode.text}
                      >
                        {rowNode.text}
                      </td>
                      {matrix.nodes.map((colNode, j) => {
                        const val = mode === 'weight' ? matrix.weights[i][j] : matrix.counts[i][j];
                        const cellEdges = matrix.edgeLists[i][j];
                        const intensity = val > 0 ? Math.max(0.15, Math.min(0.85, val / maxVal)) : 0;
                        return (
                          <td
                            key={colNode.id}
                            onClick={() => {
                              if (cellEdges.length > 0) {
                                setInspectedCell({
                                  src: rowNode.text,
                                  dst: colNode.text,
                                  edges: cellEdges,
                                });
                              }
                            }}
                            style={
                              val > 0
                                ? { backgroundColor: `rgba(37, 99, 235, ${intensity})` }
                                : undefined
                            }
                            className={`p-2 text-center font-mono tabular-nums border-r border-slate-100 dark:border-slate-800 ${
                              val > 0
                                ? 'text-white font-semibold cursor-pointer hover:ring-2 hover:ring-blue-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {val > 0 ? (mode === 'weight' ? Number(val.toFixed(1)) : val) : '0'}
                          </td>
                        );
                      })}
                      <td className="p-2 text-center font-mono font-semibold tabular-nums bg-slate-50 dark:bg-slate-950">
                        {matrix.rowSums[i]}
                      </td>
                    </tr>
                  ))}
                  <tr className="bg-slate-50 dark:bg-slate-950 font-mono font-semibold">
                    <td className="p-2 border-r border-slate-200 dark:border-slate-800">InDeg</td>
                    {matrix.colSums.map((sum, j) => (
                      <td key={j} className="p-2 text-center border-r border-slate-100 dark:border-slate-800 tabular-nums">
                        {sum}
                      </td>
                    ))}
                    <td className="p-2 text-center tabular-nums">{graph.edges.length}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {inspectedCell && (
            <div className="p-3.5 rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/30 space-y-2 text-xs">
              <div className="font-semibold">
                {inspectedCell.src} → {inspectedCell.dst} ({inspectedCell.edges.length} edge
                {inspectedCell.edges.length > 1 ? 's' : ''})
              </div>
              <div className="flex flex-wrap gap-2">
                {inspectedCell.edges.map((e) => (
                  <button
                    key={e.id}
                    onClick={() => onFocusEdge(e.id)}
                    className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:border-blue-500"
                  >
                    {e.label || 'Connection'} · w={e.weight} · Focus
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// --- Modal 2: Live Graph Timeline ---
const GraphTimelineModal: React.FC<{
  graph: GraphDocument;
  onFocusEntry: (targetId: string, kind: 'node' | 'edge') => void;
  onClose: () => void;
}> = ({ graph, onFocusEntry, onClose }) => {
  const [filter, setFilter] = useState<'all' | 'nodes' | 'edges' | 'tagged'>('all');

  const entries = useMemo(() => {
    const all = buildGraphTimeline(graph.nodes, graph.edges);
    return all.filter((e) => {
      if (filter === 'nodes') return e.kind === 'node';
      if (filter === 'edges') return e.kind === 'edge';
      if (filter === 'tagged') return e.tags.length > 0;
      return true;
    });
  }, [graph.nodes, graph.edges, filter]);

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="w-full max-w-2xl max-h-[85vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden text-slate-900 dark:text-slate-100">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold">Live Graph Timeline</h2>
            <p className="text-xs text-slate-500">Derived from node/edge timestamps and metadata events.</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap gap-1.5">
          {(
            [
              { id: 'all', label: 'All Activity' },
              { id: 'nodes', label: 'Nodes' },
              { id: 'edges', label: 'Connections' },
              { id: 'tagged', label: 'Tagged Events' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              onClick={() => setFilter(f.id)}
              className={`px-3 py-1 text-xs font-medium rounded-md ${
                filter === f.id
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-2.5">
          {entries.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-8">No timeline events match this filter.</p>
          ) : (
            entries.map((entry) => (
              <button
                key={entry.id}
                onClick={() => onFocusEntry(entry.targetId, entry.kind)}
                className="w-full text-left p-3 rounded-lg border border-slate-200 dark:border-slate-800 hover:border-blue-500 transition-colors flex items-center justify-between gap-4"
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate">{entry.title}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                    {entry.subtitle}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                    {new Date(entry.timestamp).toLocaleString()}
                  </div>
                  <div className="text-[11px] text-slate-400 capitalize">{entry.source}</div>
                </div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
