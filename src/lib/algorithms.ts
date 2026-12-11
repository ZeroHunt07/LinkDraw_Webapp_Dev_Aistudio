import type { GraphEdge, GraphNode } from '../types/linkdraw';

export interface GraphTelemetry {
  nodeCount: number;
  edgeCount: number;
  density: number;
  clusters: number;
  avgDegree: number;
  topHub: { id: string; label: string; degree: number } | null;
  cycleCount: number;
}

export interface AdjacencyMatrixData {
  nodes: GraphNode[];
  counts: number[][];
  weights: number[][];
  edgeLists: GraphEdge[][][];
  rowSums: number[];
  colSums: number[];
  density: number;
  sparsity: number;
  reciprocity: number;
  totalWeight: number;
  avgWeightedDegree: number;
  selfLoops: number;
}

export interface TimelineEntry {
  id: string;
  kind: 'node' | 'edge';
  title: string;
  subtitle: string;
  timestamp: number;
  source: 'createdAt' | 'updatedAt' | 'metadata';
  tags: string[];
  targetId: string;
}

export const CLUSTER_COLORS = [
  '#dbeafe',
  '#dcfce7',
  '#fef3c7',
  '#fce7f3',
  '#e0e7ff',
  '#ffedd5',
  '#cffafe',
  '#ede9fe',
  '#ecfccb',
  '#ffe4e6',
  '#fae8ff',
  '#ccfbf1',
];

export const CLUSTER_BORDER_COLORS = [
  '#2563eb',
  '#16a34a',
  '#d97706',
  '#db2777',
  '#4f46e5',
  '#ea580c',
  '#0891b2',
  '#7c3aed',
  '#65a30d',
  '#e11d48',
  '#c026d3',
  '#0d9488',
];

function buildAdj(nodes: GraphNode[], edges: GraphEdge[], directed: boolean) {
  const adj = new Map<string, { to: string; edge: GraphEdge; weight: number }[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    const w = Math.max(0.01, Number(e.weight) || 1);
    adj.get(e.a)?.push({ to: e.b, edge: e, weight: w });
    if (!directed && e.a !== e.b) {
      adj.get(e.b)?.push({ to: e.a, edge: e, weight: w });
    }
  }
  return adj;
}

export function computeGraphTelemetry(nodes: GraphNode[], edges: GraphEdge[]): GraphTelemetry {
  const n = nodes.length;
  const m = edges.length;
  if (n === 0) {
    return {
      nodeCount: 0,
      edgeCount: 0,
      density: 0,
      clusters: 0,
      avgDegree: 0,
      topHub: null,
      cycleCount: 0,
    };
  }
  const maxEdges = n > 1 ? n * (n - 1) : 1;
  const density = n > 1 ? Math.min(1, m / maxEdges) : 0;

  const deg = new Map<string, number>();
  for (const node of nodes) deg.set(node.id, 0);
  for (const e of edges) {
    deg.set(e.a, (deg.get(e.a) ?? 0) + 1);
    if (e.a !== e.b) deg.set(e.b, (deg.get(e.b) ?? 0) + 1);
  }

  let topHub: GraphTelemetry['topHub'] = null;
  let degSum = 0;
  for (const node of nodes) {
    const d = deg.get(node.id) ?? 0;
    degSum += d;
    if (!topHub || d > topHub.degree) {
      topHub = { id: node.id, label: node.text || node.id, degree: d };
    }
  }

  const comps = findConnectedComponents(nodes, edges);
  const cycles = detectCycles(nodes, edges);

  return {
    nodeCount: n,
    edgeCount: m,
    density,
    clusters: comps.components.length,
    avgDegree: degSum / n,
    topHub,
    cycleCount: cycles.cycles.length,
  };
}

export function solveDijkstra(
  nodes: GraphNode[],
  edges: GraphEdge[],
  sourceId: string,
  targetId: string,
  directed = false
): { nodePath: string[]; edgePath: string[]; totalCost: number } | null {
  const adj = buildAdj(nodes, edges, directed);
  const dist = new Map<string, number>();
  const prev = new Map<string, { node: string; edgeId: string } | null>();
  const visited = new Set<string>();

  for (const n of nodes) {
    dist.set(n.id, Infinity);
    prev.set(n.id, null);
  }
  dist.set(sourceId, 0);

  while (visited.size < nodes.length) {
    let u: string | null = null;
    let best = Infinity;
    for (const [id, d] of dist.entries()) {
      if (!visited.has(id) && d < best) {
        best = d;
        u = id;
      }
    }
    if (!u || best === Infinity) break;
    if (u === targetId) break;
    visited.add(u);

    for (const nbr of adj.get(u) ?? []) {
      const alt = best + nbr.weight;
      if (alt < (dist.get(nbr.to) ?? Infinity)) {
        dist.set(nbr.to, alt);
        prev.set(nbr.to, { node: u, edgeId: nbr.edge.id });
      }
    }
  }

  const totalCost = dist.get(targetId) ?? Infinity;
  if (!Number.isFinite(totalCost)) return null;

  const nodePath: string[] = [];
  const edgePath: string[] = [];
  let cur: string | undefined = targetId;
  while (cur) {
    nodePath.unshift(cur);
    const p = prev.get(cur);
    if (!p) break;
    edgePath.unshift(p.edgeId);
    cur = p.node;
  }
  return { nodePath, edgePath, totalCost };
}

export function solveBFS(
  nodes: GraphNode[],
  edges: GraphEdge[],
  sourceId: string,
  targetId?: string
): { visitedOrder: string[]; edgeIds: string[]; pathToTarget: string[] | null } {
  const adj = buildAdj(nodes, edges, false);
  const visited = new Set<string>([sourceId]);
  const parent = new Map<string, string | null>([[sourceId, null]]);
  const queue = [sourceId];
  const visitedOrder: string[] = [];
  const edgeIds: string[] = [];

  while (queue.length > 0) {
    const u = queue.shift()!;
    visitedOrder.push(u);
    if (targetId && u === targetId) break;

    for (const nbr of adj.get(u) ?? []) {
      if (!visited.has(nbr.to)) {
        visited.add(nbr.to);
        parent.set(nbr.to, u);
        edgeIds.push(nbr.edge.id);
        queue.push(nbr.to);
      }
    }
  }

  let pathToTarget: string[] | null = null;
  if (targetId && parent.has(targetId)) {
    pathToTarget = [];
    let cur: string | null | undefined = targetId;
    while (cur) {
      pathToTarget.unshift(cur);
      cur = parent.get(cur) ?? null;
    }
  }
  return { visitedOrder, edgeIds, pathToTarget };
}

export function solveDFS(
  nodes: GraphNode[],
  edges: GraphEdge[],
  sourceId: string,
  targetId?: string
): { visitedOrder: string[]; edgeIds: string[] } {
  const adj = buildAdj(nodes, edges, false);
  const visited = new Set<string>();
  const visitedOrder: string[] = [];
  const edgeIds: string[] = [];
  let foundTarget = false;

  function dfs(u: string) {
    if (foundTarget) return;
    visited.add(u);
    visitedOrder.push(u);
    if (targetId && u === targetId) {
      foundTarget = true;
      return;
    }
    for (const nbr of adj.get(u) ?? []) {
      if (!visited.has(nbr.to) && !foundTarget) {
        edgeIds.push(nbr.edge.id);
        dfs(nbr.to);
      }
    }
  }

  dfs(sourceId);
  return { visitedOrder, edgeIds };
}

export function solveKruskalMST(
  nodes: GraphNode[],
  edges: GraphEdge[]
): { mstEdges: GraphEdge[]; totalWeight: number } {
  const parent = new Map<string, string>();
  for (const n of nodes) parent.set(n.id, n.id);

  const find = (x: string): string => {
    let p = parent.get(x) ?? x;
    if (p !== x) {
      p = find(p);
      parent.set(x, p);
    }
    return p;
  };

  const sorted = [...edges]
    .filter((e) => e.a !== e.b)
    .sort((e1, e2) => (Number(e1.weight) || 1) - (Number(e2.weight) || 1));

  const mstEdges: GraphEdge[] = [];
  let totalWeight = 0;

  for (const e of sorted) {
    const ra = find(e.a);
    const rb = find(e.b);
    if (ra !== rb) {
      parent.set(ra, rb);
      mstEdges.push(e);
      totalWeight += Number(e.weight) || 1;
    }
  }
  return { mstEdges, totalWeight };
}

export function solveTopologicalSort(
  nodes: GraphNode[],
  edges: GraphEdge[]
): { order: string[]; ranks: Map<string, number>; hasCycle: boolean } {
  const inDeg = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const n of nodes) {
    inDeg.set(n.id, 0);
    out.set(n.id, []);
  }
  for (const e of edges) {
    if (e.a === e.b) continue;
    out.get(e.a)?.push(e.b);
    inDeg.set(e.b, (inDeg.get(e.b) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, d] of inDeg.entries()) {
    if (d === 0) queue.push(id);
  }

  const order: string[] = [];
  const ranks = new Map<string, number>();

  while (queue.length > 0) {
    const u = queue.shift()!;
    order.push(u);
    ranks.set(u, order.length);
    for (const v of out.get(u) ?? []) {
      const nextDeg = (inDeg.get(v) ?? 0) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }

  return { order, ranks, hasCycle: order.length < nodes.length };
}

export function detectCycles(
  nodes: GraphNode[],
  edges: GraphEdge[]
): { cycles: string[][]; cycleNodeIds: Set<string>; cycleEdgeIds: Set<string> } {
  const adj = buildAdj(nodes, edges, true);
  const state = new Map<string, number>(); // 0 unvisited, 1 visiting, 2 done
  const stack: string[] = [];
  const edgeStack: string[] = [];
  const cycles: string[][] = [];
  const cycleNodeIds = new Set<string>();
  const cycleEdgeIds = new Set<string>();

  function dfs(u: string) {
    state.set(u, 1);
    stack.push(u);
    for (const nbr of adj.get(u) ?? []) {
      const vState = state.get(nbr.to) ?? 0;
      if (vState === 1) {
        const idx = stack.indexOf(nbr.to);
        if (idx !== -1) {
          const cyc = stack.slice(idx);
          cycles.push(cyc);
          cyc.forEach((id) => cycleNodeIds.add(id));
          edgeStack.slice(idx).forEach((eid) => cycleEdgeIds.add(eid));
          cycleEdgeIds.add(nbr.edge.id);
        }
      } else if (vState === 0) {
        edgeStack.push(nbr.edge.id);
        dfs(nbr.to);
        edgeStack.pop();
      }
    }
    stack.pop();
    state.set(u, 2);
  }

  for (const n of nodes) {
    if ((state.get(n.id) ?? 0) === 0) dfs(n.id);
  }

  return { cycles, cycleNodeIds, cycleEdgeIds };
}

export function findConnectedComponents(
  nodes: GraphNode[],
  edges: GraphEdge[]
): { components: string[][]; nodeClusterMap: Map<string, number> } {
  const adj = buildAdj(nodes, edges, false);
  const visited = new Set<string>();
  const components: string[][] = [];
  const nodeClusterMap = new Map<string, number>();

  for (const n of nodes) {
    if (visited.has(n.id)) continue;
    const comp: string[] = [];
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const u = queue.shift()!;
      comp.push(u);
      nodeClusterMap.set(u, components.length);
      for (const nbr of adj.get(u) ?? []) {
        if (!visited.has(nbr.to)) {
          visited.add(nbr.to);
          queue.push(nbr.to);
        }
      }
    }
    components.push(comp);
  }

  return { components, nodeClusterMap };
}

export function computeCentrality(
  nodes: GraphNode[],
  edges: GraphEdge[]
): {
  id: string;
  label: string;
  pageRank: number;
  betweenness: number;
  degree: number;
}[] {
  const n = nodes.length;
  if (n === 0) return [];

  const out = new Map<string, string[]>();
  const undirected = new Map<string, Set<string>>();
  for (const node of nodes) {
    out.set(node.id, []);
    undirected.set(node.id, new Set());
  }
  for (const e of edges) {
    if (e.a !== e.b) {
      out.get(e.a)?.push(e.b);
      undirected.get(e.a)?.add(e.b);
      undirected.get(e.b)?.add(e.a);
    }
  }

  // PageRank (25 iterations, d=0.85)
  let pr = new Map<string, number>();
  for (const node of nodes) pr.set(node.id, 1 / n);
  const d = 0.85;
  for (let iter = 0; iter < 25; iter++) {
    const next = new Map<string, number>();
    let sinkSum = 0;
    for (const node of nodes) {
      if ((out.get(node.id)?.length ?? 0) === 0) {
        sinkSum += pr.get(node.id) ?? 0;
      }
      next.set(node.id, (1 - d) / n);
    }
    for (const node of nodes) {
      const nbrs = out.get(node.id) ?? [];
      if (nbrs.length > 0) {
        const share = (d * (pr.get(node.id) ?? 0)) / nbrs.length;
        for (const v of nbrs) {
          next.set(v, (next.get(v) ?? 0) + share);
        }
      }
    }
    const sinkShare = (d * sinkSum) / n;
    for (const node of nodes) {
      next.set(node.id, (next.get(node.id) ?? 0) + sinkShare);
    }
    pr = next;
  }

  // Brandes Betweenness Centrality
  const bet = new Map<string, number>();
  for (const node of nodes) bet.set(node.id, 0);

  for (const s of nodes) {
    const stack: string[] = [];
    const pred = new Map<string, string[]>();
    const sigma = new Map<string, number>();
    const dist = new Map<string, number>();
    for (const v of nodes) {
      pred.set(v.id, []);
      sigma.set(v.id, 0);
      dist.set(v.id, -1);
    }
    sigma.set(s.id, 1);
    dist.set(s.id, 0);
    const queue = [s.id];

    while (queue.length > 0) {
      const v = queue.shift()!;
      stack.push(v);
      for (const w of undirected.get(v) ?? []) {
        if ((dist.get(w) ?? -1) < 0) {
          queue.push(w);
          dist.set(w, (dist.get(v) ?? 0) + 1);
        }
        if (dist.get(w) === (dist.get(v) ?? 0) + 1) {
          sigma.set(w, (sigma.get(w) ?? 0) + (sigma.get(v) ?? 0));
          pred.get(w)?.push(v);
        }
      }
    }

    const delta = new Map<string, number>();
    for (const v of nodes) delta.set(v.id, 0);
    while (stack.length > 0) {
      const w = stack.pop()!;
      for (const v of pred.get(w) ?? []) {
        const c = ((sigma.get(v) ?? 0) / Math.max(1, sigma.get(w) ?? 1)) * (1 + (delta.get(w) ?? 0));
        delta.set(v, (delta.get(v) ?? 0) + c);
      }
      if (w !== s.id) {
        bet.set(w, (bet.get(w) ?? 0) + (delta.get(w) ?? 0));
      }
    }
  }

  const norm = n > 2 ? (n - 1) * (n - 2) : 1;
  return nodes
    .map((node) => ({
      id: node.id,
      label: node.text || node.id,
      pageRank: pr.get(node.id) ?? 0,
      betweenness: (bet.get(node.id) ?? 0) / norm,
      degree: undirected.get(node.id)?.size ?? 0,
    }))
    .sort((a, b) => b.pageRank - a.pageRank);
}

export function buildAdjacencyMatrix(
  nodes: GraphNode[],
  edges: GraphEdge[],
  directed: boolean
): AdjacencyMatrixData {
  const n = nodes.length;
  const idxMap = new Map<string, number>();
  nodes.forEach((node, i) => idxMap.set(node.id, i));

  const counts = Array.from({ length: n }, () => Array(n).fill(0));
  const weights = Array.from({ length: n }, () => Array(n).fill(0));
  const edgeLists: GraphEdge[][][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => [])
  );

  let selfLoops = 0;
  let totalWeight = 0;

  for (const e of edges) {
    const i = idxMap.get(e.a);
    const j = idxMap.get(e.b);
    if (i === undefined || j === undefined) continue;
    const w = Number(e.weight) || 1;
    totalWeight += w;
    if (i === j) selfLoops += 1;

    counts[i][j] += 1;
    weights[i][j] += w;
    edgeLists[i][j].push(e);

    if (!directed && i !== j) {
      counts[j][i] += 1;
      weights[j][i] += w;
      edgeLists[j][i].push(e);
    }
  }

  const rowSums = counts.map((row) => row.reduce((a, b) => a + b, 0));
  const colSums = Array.from({ length: n }, (_, j) =>
    counts.reduce((acc, row) => acc + row[j], 0)
  );

  let nonZeroPairs = 0;
  let reciprocalPairs = 0;
  let directedPairs = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j && counts[i][j] > 0) {
        nonZeroPairs++;
        directedPairs++;
        if (counts[j][i] > 0) reciprocalPairs++;
      }
    }
  }

  const possiblePairs = n > 1 ? n * (n - 1) : 1;
  const density = n > 1 ? nonZeroPairs / possiblePairs : 0;
  const sparsity = 1 - density;
  const reciprocity = directedPairs > 0 ? reciprocalPairs / directedPairs : 0;
  const avgWeightedDegree = n > 0 ? (directed ? totalWeight : totalWeight * 2) / n : 0;

  return {
    nodes,
    counts,
    weights,
    edgeLists,
    rowSums,
    colSums,
    density,
    sparsity,
    reciprocity,
    totalWeight,
    avgWeightedDegree,
    selfLoops,
  };
}

export function buildGraphTimeline(nodes: GraphNode[], edges: GraphEdge[]): TimelineEntry[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const entries: TimelineEntry[] = [];

  for (const n of nodes) {
    const metaTs = n.metadata?.timestamp ? Date.parse(n.metadata.timestamp) : NaN;
    const ts = !Number.isNaN(metaTs) ? metaTs : n.updatedAt || n.createdAt || Date.now();
    const source: TimelineEntry['source'] = !Number.isNaN(metaTs)
      ? 'metadata'
      : n.updatedAt
      ? 'updatedAt'
      : 'createdAt';
    entries.push({
      id: `tl_n_${n.id}`,
      kind: 'node',
      title: n.text || n.id,
      subtitle: `${n.shape} · ${n.tags.length > 0 ? n.tags.join(', ') : 'No tags'}`,
      timestamp: ts,
      source,
      tags: n.tags,
      targetId: n.id,
    });
  }

  for (const e of edges) {
    const srcName = nodeMap.get(e.a)?.text || e.a;
    const dstName = nodeMap.get(e.b)?.text || e.b;
    const ts = e.updatedAt || e.createdAt || Date.now();
    entries.push({
      id: `tl_e_${e.id}`,
      kind: 'edge',
      title: `${srcName} → ${dstName}`,
      subtitle: `${e.label || 'Connection'} · w=${e.weight}`,
      timestamp: ts,
      source: e.updatedAt ? 'updatedAt' : 'createdAt',
      tags: e.label ? [e.label] : [],
      targetId: e.id,
    });
  }

  return entries.sort((a, b) => b.timestamp - a.timestamp);
}

// --- Extended Graph Algorithms ---

/**
 * Tarjan's Bridges & Articulation Points (Cut Vertices) on undirected view
 */
export function findBridgesAndArticulationPoints(
  nodes: GraphNode[],
  edges: GraphEdge[]
): {
  bridges: GraphEdge[];
  articulationNodeIds: string[];
} {
  const adj = new Map<string, { to: string; edge: GraphEdge }[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (e.a === e.b) continue;
    adj.get(e.a)?.push({ to: e.b, edge: e });
    adj.get(e.b)?.push({ to: e.a, edge: e });
  }

  const disc = new Map<string, number>();
  const low = new Map<string, number>();
  const parent = new Map<string, string | null>();
  const parentEdge = new Map<string, string | null>();
  const articulationSet = new Set<string>();
  const bridgeMap = new Map<string, GraphEdge>();
  let time = 0;

  function dfs(u: string) {
    time += 1;
    disc.set(u, time);
    low.set(u, time);
    let children = 0;

    for (const nbr of adj.get(u) ?? []) {
      const v = nbr.to;
      if (!disc.has(v)) {
        children += 1;
        parent.set(v, u);
        parentEdge.set(v, nbr.edge.id);
        dfs(v);
        low.set(u, Math.min(low.get(u)!, low.get(v)!));

        if (!parent.get(u) && children > 1) {
          articulationSet.add(u);
        }
        if (parent.get(u) && low.get(v)! >= disc.get(u)!) {
          articulationSet.add(u);
        }
        if (low.get(v)! > disc.get(u)!) {
          bridgeMap.set(nbr.edge.id, nbr.edge);
        }
      } else if (v !== parent.get(u) || nbr.edge.id !== parentEdge.get(u)) {
        low.set(u, Math.min(low.get(u)!, disc.get(v)!));
      }
    }
  }

  for (const n of nodes) {
    if (!disc.has(n.id)) {
      parent.set(n.id, null);
      parentEdge.set(n.id, null);
      dfs(n.id);
    }
  }

  return {
    bridges: [...bridgeMap.values()],
    articulationNodeIds: [...articulationSet],
  };
}

/**
 * Tarjan's Strongly Connected Components (Directed)
 */
export function findStronglyConnectedComponents(
  nodes: GraphNode[],
  edges: GraphEdge[]
): {
  sccs: string[][];
  nonTrivialNodeIds: string[];
  internalEdgeIds: string[];
  nodeSccMap: Map<string, number>;
} {
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (e.a !== e.b) adj.get(e.a)?.push(e.b);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w = '';
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v && stack.length > 0);
      sccs.push(comp);
    }
  }

  for (const n of nodes) {
    if (!indices.has(n.id)) {
      strongConnect(n.id);
    }
  }

  const nodeSccMap = new Map<string, number>();
  const nonTrivialSet = new Set<string>();
  sccs.forEach((comp, idx) => {
    comp.forEach((id) => {
      nodeSccMap.set(id, idx);
      if (comp.length > 1) nonTrivialSet.add(id);
    });
  });

  const internalEdgeIds = edges
    .filter((e) => e.a !== e.b && nodeSccMap.get(e.a) === nodeSccMap.get(e.b))
    .map((e) => e.id);

  return {
    sccs,
    nonTrivialNodeIds: [...nonTrivialSet],
    internalEdgeIds,
    nodeSccMap,
  };
}

/**
 * Weighted Label Propagation Community Detection
 */
export function detectCommunitiesLabelPropagation(
  nodes: GraphNode[],
  edges: GraphEdge[]
): {
  communities: string[][];
  nodeCommunityMap: Map<string, number>;
} {
  const adj = buildAdj(nodes, edges, false);
  const labels = new Map<string, string>();
  nodes.forEach((n) => labels.set(n.id, n.id));

  for (let iter = 0; iter < 15; iter++) {
    let changed = false;
    const ordered = iter % 2 === 0 ? nodes : [...nodes].reverse();
    for (const n of ordered) {
      const nbrs = adj.get(n.id) ?? [];
      if (nbrs.length === 0) continue;
      const scores = new Map<string, number>();
      for (const nbr of nbrs) {
        const lbl = labels.get(nbr.to) ?? nbr.to;
        scores.set(lbl, (scores.get(lbl) ?? 0) + nbr.weight);
      }
      let bestLabel = labels.get(n.id)!;
      let bestScore = -1;
      for (const [lbl, sc] of scores.entries()) {
        if (sc > bestScore || (sc === bestScore && lbl < bestLabel)) {
          bestScore = sc;
          bestLabel = lbl;
        }
      }
      if (bestLabel !== labels.get(n.id)) {
        labels.set(n.id, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const groups = new Map<string, string[]>();
  for (const n of nodes) {
    const lbl = labels.get(n.id) ?? n.id;
    const list = groups.get(lbl) ?? [];
    list.push(n.id);
    groups.set(lbl, list);
  }
  const communities = [...groups.values()].sort((a, b) => b.length - a.length);
  const nodeCommunityMap = new Map<string, number>();
  communities.forEach((comm, idx) => comm.forEach((id) => nodeCommunityMap.set(id, idx)));

  return { communities, nodeCommunityMap };
}

/**
 * Edmonds-Karp Maximum Flow & Minimum Cut (using edge weights as capacities)
 */
export function solveEdmondsKarpMaxFlow(
  nodes: GraphNode[],
  edges: GraphEdge[],
  sourceId: string,
  targetId: string
): {
  maxFlow: number;
  flowEdgeIds: string[];
  minCutEdgeIds: string[];
  reachableSourceIds: string[];
} {
  if (sourceId === targetId || nodes.length === 0) {
    return { maxFlow: 0, flowEdgeIds: [], minCutEdgeIds: [], reachableSourceIds: [sourceId] };
  }

  const residual = new Map<string, Map<string, number>>();
  for (const n of nodes) residual.set(n.id, new Map());

  for (const e of edges) {
    if (e.a === e.b) continue;
    const cap = Math.max(0.01, Number(e.weight) || 1);
    const fwd = residual.get(e.a)!;
    fwd.set(e.b, (fwd.get(e.b) ?? 0) + cap);
    if (e.arrow === 'none' || e.arrow === 'both') {
      const bwd = residual.get(e.b)!;
      bwd.set(e.a, (bwd.get(e.a) ?? 0) + cap);
    }
  }

  let maxFlow = 0;
  const usedPairs = new Set<string>();

  while (true) {
    const parent = new Map<string, string | null>([[sourceId, null]]);
    const queue = [sourceId];
    let found = false;

    while (queue.length > 0 && !found) {
      const u = queue.shift()!;
      for (const [v, cap] of (residual.get(u) ?? new Map()).entries()) {
        if (!parent.has(v) && cap > 1e-6) {
          parent.set(v, u);
          if (v === targetId) {
            found = true;
            break;
          }
          queue.push(v);
        }
      }
    }

    if (!found) break;

    let pathFlow = Infinity;
    let cur = targetId;
    while (cur !== sourceId) {
      const prev = parent.get(cur)!;
      pathFlow = Math.min(pathFlow, residual.get(prev)!.get(cur) ?? 0);
      cur = prev;
    }

    maxFlow += pathFlow;
    cur = targetId;
    while (cur !== sourceId) {
      const prev = parent.get(cur)!;
      usedPairs.add(`${prev}->${cur}`);
      const prevMap = residual.get(prev)!;
      const curMap = residual.get(cur)!;
      prevMap.set(cur, (prevMap.get(cur) ?? 0) - pathFlow);
      curMap.set(prev, (curMap.get(prev) ?? 0) + pathFlow);
      cur = prev;
    }
  }

  // BFS in final residual graph from source to identify Min-Cut S-partition
  const reachable = new Set<string>([sourceId]);
  const bfsQ = [sourceId];
  while (bfsQ.length > 0) {
    const u = bfsQ.shift()!;
    for (const [v, cap] of (residual.get(u) ?? new Map()).entries()) {
      if (!reachable.has(v) && cap > 1e-6) {
        reachable.add(v);
        bfsQ.push(v);
      }
    }
  }

  const flowEdgeIds: string[] = [];
  const minCutEdgeIds: string[] = [];
  for (const e of edges) {
    if (usedPairs.has(`${e.a}->${e.b}`) || ((e.arrow === 'none' || e.arrow === 'both') && usedPairs.has(`${e.b}->${e.a}`))) {
      flowEdgeIds.push(e.id);
    }
    if (reachable.has(e.a) && !reachable.has(e.b)) {
      minCutEdgeIds.push(e.id);
    } else if ((e.arrow === 'none' || e.arrow === 'both') && reachable.has(e.b) && !reachable.has(e.a)) {
      minCutEdgeIds.push(e.id);
    }
  }

  return {
    maxFlow,
    flowEdgeIds,
    minCutEdgeIds,
    reachableSourceIds: [...reachable],
  };
}

/**
 * A* Euclidean-Guided Shortest Path
 */
export function solveAStarPath(
  nodes: GraphNode[],
  edges: GraphEdge[],
  sourceId: string,
  targetId: string
): { nodePath: string[]; edgePath: string[]; totalCost: number; exploredCount: number } | null {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const srcNode = nodeMap.get(sourceId);
  const dstNode = nodeMap.get(targetId);
  if (!srcNode || !dstNode) return null;

  const adj = buildAdj(nodes, edges, false);
  // Normalize spatial heuristic by typical unit edge length so admissibility holds on weighted graphs
  const minW = edges.length > 0 ? Math.min(...edges.map((e) => Math.max(0.01, Number(e.weight) || 1))) : 1;
  const maxSpan = Math.max(1, Math.hypot(dstNode.x - srcNode.x, dstNode.y - srcNode.y));
  const heuristic = (id: string) => {
    const n = nodeMap.get(id);
    if (!n) return 0;
    return (Math.hypot(dstNode.x - n.x, dstNode.y - n.y) / maxSpan) * minW * 0.5;
  };

  const gScore = new Map<string, number>();
  const fScore = new Map<string, number>();
  const prev = new Map<string, { node: string; edgeId: string } | null>();
  for (const n of nodes) {
    gScore.set(n.id, Infinity);
    fScore.set(n.id, Infinity);
    prev.set(n.id, null);
  }
  gScore.set(sourceId, 0);
  fScore.set(sourceId, heuristic(sourceId));

  const open = new Set<string>([sourceId]);
  const closed = new Set<string>();

  while (open.size > 0) {
    let current = '';
    let bestF = Infinity;
    for (const id of open) {
      const f = fScore.get(id) ?? Infinity;
      if (f < bestF) {
        bestF = f;
        current = id;
      }
    }
    if (!current || bestF === Infinity) break;
    if (current === targetId) {
      const nodePath: string[] = [];
      const edgePath: string[] = [];
      let cur: string | undefined = targetId;
      while (cur) {
        nodePath.unshift(cur);
        const p = prev.get(cur);
        if (!p) break;
        edgePath.unshift(p.edgeId);
        cur = p.node;
      }
      return {
        nodePath,
        edgePath,
        totalCost: gScore.get(targetId) ?? 0,
        exploredCount: closed.size + 1,
      };
    }

    open.delete(current);
    closed.add(current);

    for (const nbr of adj.get(current) ?? []) {
      if (closed.has(nbr.to)) continue;
      const tentativeG = (gScore.get(current) ?? Infinity) + nbr.weight;
      if (tentativeG < (gScore.get(nbr.to) ?? Infinity)) {
        prev.set(nbr.to, { node: current, edgeId: nbr.edge.id });
        gScore.set(nbr.to, tentativeG);
        fScore.set(nbr.to, tentativeG + heuristic(nbr.to));
        open.add(nbr.to);
      }
    }
  }

  return null;
}

/**
 * Top-K Alternative Simple Shortest Paths (Yen-style Edge Exclusion)
 */
export function solveKShortestPaths(
  nodes: GraphNode[],
  edges: GraphEdge[],
  sourceId: string,
  targetId: string,
  k = 3
): { nodePath: string[]; edgePath: string[]; totalCost: number }[] {
  const first = solveDijkstra(nodes, edges, sourceId, targetId, false);
  if (!first) return [];
  const results = [first];
  const seenKeys = new Set<string>([first.nodePath.join('->')]);
  const candidates: { nodePath: string[]; edgePath: string[]; totalCost: number }[] = [];

  for (let ki = 1; ki < k; ki++) {
    const prevPath = results[ki - 1];
    for (let i = 0; i < prevPath.nodePath.length - 1; i++) {
      const spurNode = prevPath.nodePath[i];
      const rootNodes = prevPath.nodePath.slice(0, i + 1);
      const rootEdges = prevPath.edgePath.slice(0, i);

      const blockedEdges = new Set<string>();
      for (const p of results) {
        if (
          p.nodePath.length > i &&
          p.nodePath.slice(0, i + 1).every((id, idx) => id === rootNodes[idx])
        ) {
          if (p.edgePath[i]) blockedEdges.add(p.edgePath[i]);
        }
      }
      const blockedNodes = new Set<string>(rootNodes.slice(0, -1));
      const filteredNodes = nodes.filter((n) => !blockedNodes.has(n.id));
      const filteredEdges = edges.filter(
        (e) => !blockedEdges.has(e.id) && !blockedNodes.has(e.a) && !blockedNodes.has(e.b)
      );

      const spurRes = solveDijkstra(filteredNodes, filteredEdges, spurNode, targetId, false);
      if (!spurRes) continue;

      const totalNodes = [...rootNodes.slice(0, -1), ...spurRes.nodePath];
      const key = totalNodes.join('->');
      if (seenKeys.has(key)) continue;

      const edgeCostMap = new Map(edges.map((e) => [e.id, Math.max(0.01, Number(e.weight) || 1)]));
      const rootCost = rootEdges.reduce((sum, eid) => sum + (edgeCostMap.get(eid) ?? 1), 0);
      candidates.push({
        nodePath: totalNodes,
        edgePath: [...rootEdges, ...spurRes.edgePath],
        totalCost: rootCost + spurRes.totalCost,
      });
    }

    candidates.sort((a, b) => a.totalCost - b.totalCost);
    let added = false;
    while (candidates.length > 0) {
      const nextBest = candidates.shift()!;
      const key = nextBest.nodePath.join('->');
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        results.push(nextBest);
        added = true;
        break;
      }
    }
    if (!added) break;
  }

  return results;
}

/**
 * Bipartite Check (2-Coloring) + Greedy DSATUR Graph Coloring
 */
export function analyzeBipartiteAndColoring(
  nodes: GraphNode[],
  edges: GraphEdge[]
): {
  isBipartite: boolean;
  chromaticCount: number;
  nodeColorIndexMap: Map<string, number>;
  oddCycleEdgeIds: string[];
} {
  const adj = new Map<string, Set<string>>();
  for (const n of nodes) adj.set(n.id, new Set());
  for (const e of edges) {
    if (e.a !== e.b) {
      adj.get(e.a)?.add(e.b);
      adj.get(e.b)?.add(e.a);
    }
  }

  // BFS Bipartite Check
  const twoColor = new Map<string, number>();
  let isBipartite = true;
  const oddCycleEdgeIds: string[] = [];

  for (const n of nodes) {
    if (twoColor.has(n.id)) continue;
    twoColor.set(n.id, 0);
    const q = [n.id];
    while (q.length > 0) {
      const u = q.shift()!;
      const c = twoColor.get(u)!;
      for (const v of adj.get(u) ?? []) {
        if (!twoColor.has(v)) {
          twoColor.set(v, 1 - c);
          q.push(v);
        } else if (twoColor.get(v) === c) {
          isBipartite = false;
        }
      }
    }
  }

  if (!isBipartite) {
    for (const e of edges) {
      if (e.a !== e.b && twoColor.get(e.a) === twoColor.get(e.b)) {
        oddCycleEdgeIds.push(e.id);
      }
    }
  }

  // DSATUR greedy vertex coloring
  const colors = new Map<string, number>();
  const neighborColors = new Map<string, Set<number>>();
  for (const n of nodes) neighborColors.set(n.id, new Set());

  const uncolored = new Set(nodes.map((n) => n.id));
  while (uncolored.size > 0) {
    let pick = '';
    let bestSat = -1;
    let bestDeg = -1;
    for (const id of uncolored) {
      const sat = neighborColors.get(id)?.size ?? 0;
      const deg = adj.get(id)?.size ?? 0;
      if (sat > bestSat || (sat === bestSat && deg > bestDeg)) {
        bestSat = sat;
        bestDeg = deg;
        pick = id;
      }
    }
    const used = neighborColors.get(pick) ?? new Set<number>();
    let c = 0;
    while (used.has(c)) c += 1;
    colors.set(pick, c);
    uncolored.delete(pick);
    for (const v of adj.get(pick) ?? []) {
      neighborColors.get(v)?.add(c);
    }
  }

  const maxColor = colors.size > 0 ? Math.max(...colors.values()) + 1 : 0;
  return {
    isBipartite,
    chromaticCount: maxColor,
    nodeColorIndexMap: colors,
    oddCycleEdgeIds,
  };
}

/**
 * Extended Structural Topology Metrics: Diameter, Radius, Avg Path Length, Global Clustering Coeff, Isolated Count
 */
export function computeExtendedTopologyMetrics(
  nodes: GraphNode[],
  edges: GraphEdge[]
): {
  diameter: number;
  radius: number;
  avgShortestPath: number;
  clusteringCoeff: number;
  isolatedCount: number;
} {
  const n = nodes.length;
  if (n === 0) {
    return { diameter: 0, radius: 0, avgShortestPath: 0, clusteringCoeff: 0, isolatedCount: 0 };
  }

  const adj = new Map<string, Set<string>>();
  for (const node of nodes) adj.set(node.id, new Set());
  for (const e of edges) {
    if (e.a !== e.b) {
      adj.get(e.a)?.add(e.b);
      adj.get(e.b)?.add(e.a);
    }
  }

  let isolatedCount = 0;
  let localClusteringSum = 0;

  for (const node of nodes) {
    const nbrs = [...(adj.get(node.id) ?? [])];
    const k = nbrs.length;
    if (k === 0) isolatedCount += 1;
    if (k >= 2) {
      let linksBetweenNbrs = 0;
      for (let i = 0; i < k; i++) {
        for (let j = i + 1; j < k; j++) {
          if (adj.get(nbrs[i])?.has(nbrs[j])) {
            linksBetweenNbrs += 1;
          }
        }
      }
      localClusteringSum += (2 * linksBetweenNbrs) / (k * (k - 1));
    }
  }

  let diameter = 0;
  let radius = Infinity;
  let pathSum = 0;
  let pathPairs = 0;

  for (const s of nodes) {
    const dist = new Map<string, number>([[s.id, 0]]);
    const q = [s.id];
    let maxDistForNode = 0;

    while (q.length > 0) {
      const u = q.shift()!;
      const du = dist.get(u)!;
      for (const v of adj.get(u) ?? []) {
        if (!dist.has(v)) {
          const dv = du + 1;
          dist.set(v, dv);
          q.push(v);
          maxDistForNode = Math.max(maxDistForNode, dv);
          pathSum += dv;
          pathPairs += 1;
        }
      }
    }

    diameter = Math.max(diameter, maxDistForNode);
    if (maxDistForNode > 0 && maxDistForNode < radius) {
      radius = maxDistForNode;
    }
  }

  return {
    diameter,
    radius: Number.isFinite(radius) ? radius : 0,
    avgShortestPath: pathPairs > 0 ? pathSum / pathPairs : 0,
    clusteringCoeff: localClusteringSum / n,
    isolatedCount,
  };
}
