import type { GraphEdge, GraphNode } from '../types/linkdraw';
import { CLUSTER_BORDER_COLORS, CLUSTER_COLORS } from './algorithms';

export type LayoutName = 'force' | 'hierarchical' | 'radial' | 'grid' | 'circular' | 'clustered';

export type ClusterLayoutMode = 'auto' | 'components' | 'communities';

export interface ClusterLayoutOptions {
  mode?: ClusterLayoutMode;
  nodeSpacing?: number;
  clusterGap?: number;
}

export interface ClusterLayoutGroup {
  clusterIndex: number;
  nodeIds: string[];
  internalEdgeIds: string[];
  centroid: { x: number; y: number };
  bounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
  };
  color: string;
  borderColor: string;
  isSingleton: boolean;
}

export interface ClusterLayoutResult {
  positions: Map<string, { x: number; y: number }>;
  clusters: ClusterLayoutGroup[];
  nodeClusterMap: Map<string, number>;
  interClusterEdgeCount: number;
  modularity: number;
}

interface WeightedNeighbor {
  to: string;
  weight: number;
}

function getNodeDims(node: GraphNode): { w: number; h: number } {
  const w = Number.isFinite(node.w) && node.w > 0 ? node.w : 156;
  const h = Number.isFinite(node.h) && node.h > 0 ? node.h : 60;
  return { w, h };
}

function buildUndirectedWeightedAdj(
  nodes: GraphNode[],
  edges: GraphEdge[]
): Map<string, Map<string, number>> {
  const adj = new Map<string, Map<string, number>>();
  for (const n of nodes) adj.set(n.id, new Map());
  for (const e of edges) {
    if (e.a === e.b) continue;
    const mapA = adj.get(e.a);
    const mapB = adj.get(e.b);
    if (!mapA || !mapB) continue;
    const w = Math.max(0.05, Number(e.weight) || 1);
    mapA.set(e.b, (mapA.get(e.b) ?? 0) + w);
    mapB.set(e.a, (mapB.get(e.a) ?? 0) + w);
  }
  return adj;
}

/**
 * Deterministic Greedy Modularity (Louvain Phase-1) community detection on a connected subgraph.
 * Splits dense internal sub-clusters when modularity gain is meaningful, while keeping small/uniform
 * components intact.
 */
function detectModularityCommunitiesInComponent(
  componentIds: string[],
  adj: Map<string, Map<string, number>>
): { communities: string[][]; modularity: number } {
  const n = componentIds.length;
  if (n <= 3) {
    return { communities: [componentIds], modularity: 0 };
  }

  const compSet = new Set(componentIds);
  const neighbors = new Map<string, WeightedNeighbor[]>();
  const strength = new Map<string, number>();
  let twoM = 0;

  for (const id of componentIds) {
    const nbrMap = adj.get(id);
    const list: WeightedNeighbor[] = [];
    let k = 0;
    if (nbrMap) {
      for (const [to, w] of nbrMap.entries()) {
        if (compSet.has(to)) {
          list.push({ to, weight: w });
          k += w;
        }
      }
    }
    neighbors.set(id, list);
    strength.set(id, k);
    twoM += k;
  }

  if (twoM <= 0) {
    return { communities: [componentIds], modularity: 0 };
  }

  // Deterministic ordering: highest weighted degree first, then ID
  const orderedIds = [...componentIds].sort((a, b) => {
    const diff = (strength.get(b) ?? 0) - (strength.get(a) ?? 0);
    return diff !== 0 ? diff : a.localeCompare(b);
  });

  // Initial singleton communities
  const commOf = new Map<string, string>();
  const commTotalStrength = new Map<string, number>();
  for (const id of orderedIds) {
    commOf.set(id, id);
    commTotalStrength.set(id, strength.get(id) ?? 0);
  }

  for (let pass = 0; pass < 24; pass++) {
    let movedAny = false;
    for (const id of orderedIds) {
      const curComm = commOf.get(id)!;
      const ki = strength.get(id) ?? 0;
      const nbrList = neighbors.get(id) ?? [];

      // Remove node from current community temporarily
      commTotalStrength.set(curComm, (commTotalStrength.get(curComm) ?? 0) - ki);

      const weightToComm = new Map<string, number>();
      for (const nbr of nbrList) {
        const nc = commOf.get(nbr.to)!;
        weightToComm.set(nc, (weightToComm.get(nc) ?? 0) + nbr.weight);
      }

      let bestComm = curComm;
      let bestGain = (weightToComm.get(curComm) ?? 0) - ((commTotalStrength.get(curComm) ?? 0) * ki) / twoM;

      for (const [candComm, kIn] of weightToComm.entries()) {
        const sigmaTot = commTotalStrength.get(candComm) ?? 0;
        const gain = kIn - (sigmaTot * ki) / twoM;
        if (gain > bestGain + 1e-9 || (Math.abs(gain - bestGain) <= 1e-9 && candComm < bestComm)) {
          bestGain = gain;
          bestComm = candComm;
        }
      }

      commOf.set(id, bestComm);
      commTotalStrength.set(bestComm, (commTotalStrength.get(bestComm) ?? 0) + ki);
      if (bestComm !== curComm) movedAny = true;
    }
    if (!movedAny) break;
  }

  // Group into communities and absorb stray degree-1 leaves if isolated into tiny fragments?
  // Note: Louvain naturally attaches single leaves to their neighbor's community because kIn > 0 and penalty is tiny.
  const groups = new Map<string, string[]>();
  for (const id of componentIds) {
    const c = commOf.get(id)!;
    const arr = groups.get(c) ?? [];
    arr.push(id);
    groups.set(c, arr);
  }

  const communities = [...groups.values()].sort((a, b) => b.length - a.length);

  // Compute modularity Q of the partition
  let q = 0;
  for (const group of communities) {
    const gSet = new Set(group);
    let internalTwo = 0;
    let totalDeg = 0;
    for (const id of group) {
      totalDeg += strength.get(id) ?? 0;
      for (const nbr of neighbors.get(id) ?? []) {
        if (gSet.has(nbr.to)) internalTwo += nbr.weight;
      }
    }
    q += internalTwo / twoM - Math.pow(totalDeg / twoM, 2);
  }

  return { communities, modularity: q };
}

/**
 * Resolves axis-aligned bounding-box overlaps among positioned boxes using minimum-penetration pushes.
 */
function resolveBoxOverlaps(
  items: { x: number; y: number; w: number; h: number; locked?: boolean }[],
  padding: number,
  iterations = 45
) {
  const n = items.length;
  if (n < 2) return;

  for (let iter = 0; iter < iterations; iter++) {
    let anyOverlap = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = items[i];
        const b = items[j];
        if (a.locked && b.locked) continue;

        let dx = b.x - a.x;
        let dy = b.y - a.y;
        const reqX = (a.w + b.w) / 2 + padding;
        const reqY = (a.h + b.h) / 2 + padding;

        const overlapX = reqX - Math.abs(dx);
        const overlapY = reqY - Math.abs(dy);

        if (overlapX > 0 && overlapY > 0) {
          anyOverlap = true;
          if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) {
            dx = (i % 2 === 0 ? 1 : -1) * 0.5;
            dy = (j % 2 === 0 ? 1 : -1) * 0.5;
          }

          let pushX = 0;
          let pushY = 0;
          if (overlapX < overlapY) {
            pushX = (dx >= 0 ? 1 : -1) * overlapX;
          } else {
            pushY = (dy >= 0 ? 1 : -1) * overlapY;
          }

          if (a.locked) {
            b.x += pushX;
            b.y += pushY;
          } else if (b.locked) {
            a.x -= pushX;
            a.y -= pushY;
          } else {
            a.x -= pushX * 0.5;
            a.y -= pushY * 0.5;
            b.x += pushX * 0.5;
            b.y += pushY * 0.5;
          }
        }
      }
    }
    if (!anyOverlap) break;
  }
}

/**
 * Lays out nodes inside a single cluster around local origin (0, 0),
 * respecting each node's bounding dimensions so intra-cluster cards never overlap.
 */
function layoutIntraCluster(
  clusterNodes: GraphNode[],
  internalEdges: GraphEdge[],
  nodeSpacing: number
): {
  localPos: Map<string, { x: number; y: number }>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
} {
  const m = clusterNodes.length;
  const localPos = new Map<string, { x: number; y: number }>();

  if (m === 0) {
    return {
      localPos,
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
    };
  }

  if (m === 1) {
    const only = clusterNodes[0];
    const { w, h } = getNodeDims(only);
    localPos.set(only.id, { x: 0, y: 0 });
    return {
      localPos,
      bounds: { minX: -w / 2, minY: -h / 2, maxX: w / 2, maxY: h / 2, width: w, height: h },
    };
  }

  if (m === 2) {
    const [a, b] = clusterNodes;
    const da = getNodeDims(a);
    const db = getNodeDims(b);
    const span = (da.w + db.w) / 2 + nodeSpacing;
    const xa = -span / 2;
    const xb = span / 2;
    localPos.set(a.id, { x: xa, y: 0 });
    localPos.set(b.id, { x: xb, y: 0 });
    const minX = xa - da.w / 2;
    const maxX = xb + db.w / 2;
    const maxHh = Math.max(da.h, db.h) / 2;
    return {
      localPos,
      bounds: {
        minX,
        minY: -maxHh,
        maxX,
        maxY: maxHh,
        width: maxX - minX,
        height: maxHh * 2,
      },
    };
  }

  // Degree calculation for hub-centered initialization
  const deg = new Map<string, number>();
  clusterNodes.forEach((n) => deg.set(n.id, 0));
  internalEdges.forEach((e) => {
    deg.set(e.a, (deg.get(e.a) ?? 0) + 1);
    deg.set(e.b, (deg.get(e.b) ?? 0) + 1);
  });

  const sorted = [...clusterNodes].sort((a, b) => {
    const d = (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0);
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });

  const avgDiag =
    clusterNodes.reduce((sum, nd) => {
      const { w, h } = getNodeDims(nd);
      return sum + Math.hypot(w, h);
    }, 0) / m;

  const initRadius = Math.max(avgDiag * 0.9, (m * (avgDiag * 0.48)) / (2 * Math.PI));
  const items = sorted.map((nd, idx) => {
    const { w, h } = getNodeDims(nd);
    if (idx === 0 && (deg.get(nd.id) ?? 0) > 1) {
      return { id: nd.id, x: 0, y: 0, w, h };
    }
    const angle = (2 * Math.PI * idx) / m - Math.PI / 2;
    return {
      id: nd.id,
      x: Math.cos(angle) * initRadius,
      y: Math.sin(angle) * initRadius,
      w,
      h,
    };
  });

  const idxMap = new Map(items.map((it, i) => [it.id, i]));
  const idealLen = Math.max(150, avgDiag * 0.72 + nodeSpacing);
  let temp = idealLen * 0.9;

  for (let iter = 0; iter < 85; iter++) {
    const disp = items.map(() => ({ x: 0, y: 0 }));

    // Size-aware repulsion
    for (let i = 0; i < m; i++) {
      for (let j = i + 1; j < m; j++) {
        let dx = items[i].x - items[j].x;
        let dy = items[i].y - items[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist < 1) {
          dx = (i % 2 === 0 ? 1 : -1) * 2;
          dy = (j % 2 === 0 ? 1 : -1) * 2;
          dist = Math.hypot(dx, dy);
        }
        const pairScale =
          (Math.hypot(items[i].w, items[i].h) + Math.hypot(items[j].w, items[j].h)) * 0.5 +
          nodeSpacing;
        const kPair = Math.max(idealLen, pairScale);
        const force = (kPair * kPair) / dist;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        disp[i].x += fx;
        disp[i].y += fy;
        disp[j].x -= fx;
        disp[j].y -= fy;
      }
    }

    // Intra-cluster edge attraction
    for (const e of internalEdges) {
      const i = idxMap.get(e.a);
      const j = idxMap.get(e.b);
      if (i === undefined || j === undefined || i === j) continue;
      const dx = items[i].x - items[j].x;
      const dy = items[i].y - items[j].y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const wFactor = Math.min(2.2, Math.max(0.7, Math.sqrt(Math.max(0.1, Number(e.weight) || 1))));
      const force = ((dist * dist) / idealLen) * wFactor;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      disp[i].x -= fx;
      disp[i].y -= fy;
      disp[j].x += fx;
      disp[j].y += fy;
    }

    // Compact cluster gravity toward (0, 0)
    for (let i = 0; i < m; i++) {
      disp[i].x -= items[i].x * 0.22;
      disp[i].y -= items[i].y * 0.22;
      const dLen = Math.max(1, Math.hypot(disp[i].x, disp[i].y));
      const step = Math.min(dLen, temp);
      items[i].x += (disp[i].x / dLen) * step;
      items[i].y += (disp[i].y / dLen) * step;
    }
    temp *= 0.94;
  }

  // Enforce zero intra-cluster bounding-box overlap
  resolveBoxOverlaps(items, nodeSpacing, 50);

  // Center cluster bounding box around (0, 0)
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    minX = Math.min(minX, it.x - it.w / 2);
    minY = Math.min(minY, it.y - it.h / 2);
    maxX = Math.max(maxX, it.x + it.w / 2);
    maxY = Math.max(maxY, it.y + it.h / 2);
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  for (const it of items) {
    localPos.set(it.id, { x: it.x - cx, y: it.y - cy });
  }

  return {
    localPos,
    bounds: {
      minX: minX - cx,
      minY: minY - cy,
      maxX: maxX - cx,
      maxY: maxY - cy,
      width: maxX - minX,
      height: maxY - minY,
    },
  };
}

/**
 * Automatic Node Clustering Layout Algorithm:
 * 1. Partitions the graph into distinct clusters using Connected Components, Modularity Communities,
 *    or an automatic hybrid of both (isolating disconnected subgraphs and splitting large dense components).
 * 2. Lays out nodes cohesively inside each cluster with box-overlap avoidance.
 * 3. Packs clusters into spatially separated visual islands with clear inter-cluster whitespace,
 *    keeping inter-cluster connected communities near one another and preserving locked nodes.
 */
export function computeClusteredLayout(
  nodes: GraphNode[],
  edges: GraphEdge[],
  options: ClusterLayoutOptions = {}
): ClusterLayoutResult {
  const positions = new Map<string, { x: number; y: number }>();
  const nodeClusterMap = new Map<string, number>();

  if (nodes.length === 0) {
    return {
      positions,
      clusters: [],
      nodeClusterMap,
      interClusterEdgeCount: 0,
      modularity: 0,
    };
  }

  const mode: ClusterLayoutMode = options.mode ?? 'auto';
  const nodeSpacing = Math.max(16, options.nodeSpacing ?? 28);
  const clusterGap = Math.max(60, options.clusterGap ?? 120);

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const adj = buildUndirectedWeightedAdj(nodes, edges);

  // Step 1: Connected components via BFS
  const visited = new Set<string>();
  const rawComponents: string[][] = [];
  for (const n of nodes) {
    if (visited.has(n.id)) continue;
    const comp: string[] = [];
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const u = queue.shift()!;
      comp.push(u);
      const nbrs = adj.get(u);
      if (nbrs) {
        for (const v of nbrs.keys()) {
          if (!visited.has(v)) {
            visited.add(v);
            queue.push(v);
          }
        }
      }
    }
    rawComponents.push(comp);
  }

  // Step 2: Partition into final clusters according to mode
  let finalGroups: string[][] = [];
  let totalModularity = 0;
  let modularitySamples = 0;

  if (mode === 'components') {
    finalGroups = rawComponents;
  } else {
    for (const comp of rawComponents) {
      if (comp.length <= 3) {
        finalGroups.push(comp);
        continue;
      }
      const { communities, modularity } = detectModularityCommunitiesInComponent(comp, adj);
      totalModularity += modularity;
      modularitySamples += 1;

      if (mode === 'communities') {
        if (communities.length > 1 && modularity > 0.02) {
          finalGroups.push(...communities);
        } else {
          finalGroups.push(comp);
        }
      } else {
        // 'auto': split large connected components when modularity reveals clear sub-communities
        const multiNodeSubs = communities.filter((c) => c.length >= 2).length;
        if (comp.length >= 6 && communities.length >= 2 && multiNodeSubs >= 2 && modularity >= 0.1) {
          finalGroups.push(...communities);
        } else {
          finalGroups.push(comp);
        }
      }
    }
  }

  // Sort clusters: multi-node clusters largest-first, then singletons sorted by label/id
  finalGroups.sort((a, b) => {
    if (a.length !== b.length) return b.length - a.length;
    const na = nodeById.get(a[0])?.text ?? a[0];
    const nb = nodeById.get(b[0])?.text ?? b[0];
    return na.localeCompare(nb);
  });

  finalGroups.forEach((group, cIdx) => {
    group.forEach((id) => nodeClusterMap.set(id, cIdx));
  });

  // Partition edges into internal vs inter-cluster
  const internalEdgesByCluster: GraphEdge[][] = finalGroups.map(() => []);
  const interClusterWeights = new Map<string, number>();
  let interClusterEdgeCount = 0;

  for (const e of edges) {
    const ca = nodeClusterMap.get(e.a);
    const cb = nodeClusterMap.get(e.b);
    if (ca === undefined || cb === undefined) continue;
    if (ca === cb) {
      internalEdgesByCluster[ca].push(e);
    } else {
      interClusterEdgeCount += 1;
      const key = ca < cb ? `${ca}:${cb}` : `${cb}:${ca}`;
      interClusterWeights.set(key, (interClusterWeights.get(key) ?? 0) + Math.max(0.1, Number(e.weight) || 1));
    }
  }

  // Step 3: Intra-cluster layout
  const intraLayouts = finalGroups.map((group, idx) => {
    const cNodes = group.map((id) => nodeById.get(id)!).filter(Boolean);
    return layoutIntraCluster(cNodes, internalEdgesByCluster[idx], nodeSpacing);
  });

  // Step 4: Pack cluster bounding boxes into distinct non-overlapping visual islands
  const numClusters = finalGroups.length;
  const clusterBoxes = intraLayouts.map((layout, idx) => ({
    idx,
    x: 0,
    y: 0,
    w: Math.max(120, layout.bounds.width),
    h: Math.max(60, layout.bounds.height),
    isSingleton: finalGroups[idx].length === 1,
  }));

  if (numClusters > 1) {
    // Seed initial positions in a balanced squarish grid / shelf layout (multi-node islands first, singletons grouped cleanly)
    const multiBoxes = clusterBoxes.filter((b) => !b.isSingleton);
    const singleBoxes = clusterBoxes.filter((b) => b.isSingleton);

    const placeRowShelf = (boxes: typeof clusterBoxes, startY: number, maxRowWidth: number): number => {
      if (boxes.length === 0) return startY;
      const rows: (typeof clusterBoxes)[] = [];
      let curRow: typeof clusterBoxes = [];
      let curW = 0;

      for (const box of boxes) {
        const nextW = curRow.length === 0 ? box.w : curW + clusterGap + box.w;
        if (curRow.length > 0 && nextW > maxRowWidth) {
          rows.push(curRow);
          curRow = [box];
          curW = box.w;
        } else {
          curRow.push(box);
          curW = nextW;
        }
      }
      if (curRow.length > 0) rows.push(curRow);

      let cursorY = startY;
      for (const row of rows) {
        const rowH = Math.max(...row.map((b) => b.h));
        const rowTotalW = row.reduce((acc, b) => acc + b.w, 0) + Math.max(0, row.length - 1) * clusterGap;
        let cursorX = -rowTotalW / 2;
        for (const box of row) {
          box.x = cursorX + box.w / 2;
          box.y = cursorY + rowH / 2;
          cursorX += box.w + clusterGap;
        }
        cursorY += rowH + clusterGap;
      }
      return cursorY;
    };

    const totalArea = clusterBoxes.reduce(
      (sum, b) => sum + (b.w + clusterGap) * (b.h + clusterGap),
      0
    );
    const maxSingleW = Math.max(...clusterBoxes.map((b) => b.w));
    const targetRowWidth = Math.max(maxSingleW * 1.4, Math.sqrt(totalArea) * 1.35);

    let nextY = 0;
    if (multiBoxes.length > 0) {
      nextY = placeRowShelf(multiBoxes, 0, targetRowWidth);
    }
    if (singleBoxes.length > 0) {
      placeRowShelf(singleBoxes, multiBoxes.length > 0 ? nextY + clusterGap * 0.25 : 0, targetRowWidth);
    }

    // If there are inter-cluster edges (e.g., community split inside a connected component),
    // attract connected clusters toward each other while strictly maintaining inter-cluster separation
    if (interClusterWeights.size > 0 && numClusters > 2) {
      const pairList: { a: number; b: number; w: number }[] = [];
      for (const [key, w] of interClusterWeights.entries()) {
        const [sa, sb] = key.split(':');
        pairList.push({ a: Number(sa), b: Number(sb), w });
      }

      for (let iter = 0; iter < 55; iter++) {
        const disp = clusterBoxes.map(() => ({ x: 0, y: 0 }));

        // Weak attraction along inter-cluster bridges
        for (const link of pairList) {
          const ca = clusterBoxes[link.a];
          const cb = clusterBoxes[link.b];
          const dx = cb.x - ca.x;
          const dy = cb.y - ca.y;
          const dist = Math.max(1, Math.hypot(dx, dy));
          const ideal = (ca.w + cb.w) * 0.38 + (ca.h + cb.h) * 0.38 + clusterGap;
          if (dist > ideal) {
            const pull = Math.min(28, (dist - ideal) * 0.14 * Math.min(2, link.w));
            const fx = (dx / dist) * pull;
            const fy = (dy / dist) * pull;
            disp[link.a].x += fx;
            disp[link.a].y += fy;
            disp[link.b].x -= fx;
            disp[link.b].y -= fy;
          }
        }

        for (let i = 0; i < numClusters; i++) {
          clusterBoxes[i].x += disp[i].x;
          clusterBoxes[i].y += disp[i].y;
        }

        // Strict bounding-box non-overlap between cluster islands
        resolveBoxOverlaps(clusterBoxes, clusterGap, 12);
      }
    }

    // Final guarantee that no two cluster bounding boxes touch or overlap
    resolveBoxOverlaps(clusterBoxes, clusterGap, 60);
  }

  // Center the whole graph around (0, 0)
  let globalMinX = Infinity;
  let globalMinY = Infinity;
  let globalMaxX = -Infinity;
  let globalMaxY = -Infinity;
  for (const box of clusterBoxes) {
    globalMinX = Math.min(globalMinX, box.x - box.w / 2);
    globalMinY = Math.min(globalMinY, box.y - box.h / 2);
    globalMaxX = Math.max(globalMaxX, box.x + box.w / 2);
    globalMaxY = Math.max(globalMaxY, box.y + box.h / 2);
  }
  const globalCx = (globalMinX + globalMaxX) / 2;
  const globalCy = (globalMinY + globalMaxY) / 2;

  // Step 5: Compute final node positions, respecting locked nodes per cluster
  const clusters: ClusterLayoutGroup[] = [];

  for (let cIdx = 0; cIdx < numClusters; cIdx++) {
    const group = finalGroups[cIdx];
    const intra = intraLayouts[cIdx];
    const box = clusterBoxes[cIdx];
    let offsetX = box.x - globalCx;
    let offsetY = box.y - globalCy;

    // If this cluster has locked nodes, anchor the cluster translation to preserve locked positions
    const lockedNodes = group
      .map((id) => nodeById.get(id)!)
      .filter((nd) => nd && nd.locked);

    if (lockedNodes.length > 0) {
      let shiftX = 0;
      let shiftY = 0;
      for (const lnd of lockedNodes) {
        const lp = intra.localPos.get(lnd.id) ?? { x: 0, y: 0 };
        shiftX += lnd.x - lp.x;
        shiftY += lnd.y - lp.y;
      }
      offsetX = shiftX / lockedNodes.length;
      offsetY = shiftY / lockedNodes.length;
    }

    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;

    for (const id of group) {
      const nd = nodeById.get(id)!;
      const lp = intra.localPos.get(id) ?? { x: 0, y: 0 };
      const finalX = nd.locked ? nd.x : offsetX + lp.x;
      const finalY = nd.locked ? nd.y : offsetY + lp.y;
      positions.set(id, { x: finalX, y: finalY });

      const { w, h } = getNodeDims(nd);
      cMinX = Math.min(cMinX, finalX - w / 2);
      cMinY = Math.min(cMinY, finalY - h / 2);
      cMaxX = Math.max(cMaxX, finalX + w / 2);
      cMaxY = Math.max(cMaxY, finalY + h / 2);
    }

    clusters.push({
      clusterIndex: cIdx,
      nodeIds: group,
      internalEdgeIds: internalEdgesByCluster[cIdx].map((e) => e.id),
      centroid: { x: (cMinX + cMaxX) / 2, y: (cMinY + cMaxY) / 2 },
      bounds: {
        minX: cMinX,
        minY: cMinY,
        maxX: cMaxX,
        maxY: cMaxY,
        width: cMaxX - cMinX,
        height: cMaxY - cMinY,
      },
      color: CLUSTER_COLORS[cIdx % CLUSTER_COLORS.length],
      borderColor: CLUSTER_BORDER_COLORS[cIdx % CLUSTER_BORDER_COLORS.length],
      isSingleton: group.length === 1,
    });
  }

  return {
    positions,
    clusters,
    nodeClusterMap,
    interClusterEdgeCount,
    modularity: modularitySamples > 0 ? totalModularity / modularitySamples : 0,
  };
}

export function computeLayoutPositions(
  layout: LayoutName,
  nodes: GraphNode[],
  edges: GraphEdge[]
): Map<string, { x: number; y: number }> {
  if (layout === 'clustered') {
    return computeClusteredLayout(nodes, edges, { mode: 'auto' }).positions;
  }

  const positions = new Map<string, { x: number; y: number }>();
  const n = nodes.length;
  if (n === 0) return positions;

  if (layout === 'grid') {
    const cols = Math.ceil(Math.sqrt(n));
    const stepX = 210;
    const stepY = 140;
    const rows = Math.ceil(n / cols);
    const offsetX = ((cols - 1) * stepX) / 2;
    const offsetY = ((rows - 1) * stepY) / 2;
    nodes.forEach((node, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      positions.set(node.id, {
        x: node.locked ? node.x : col * stepX - offsetX,
        y: node.locked ? node.y : row * stepY - offsetY,
      });
    });
    return positions;
  }

  if (layout === 'circular') {
    const r = Math.max(160, n * 38);
    nodes.forEach((node, i) => {
      const theta = (2 * Math.PI * i) / n - Math.PI / 2;
      positions.set(node.id, {
        x: node.locked ? node.x : Math.cos(theta) * r,
        y: node.locked ? node.y : Math.sin(theta) * r,
      });
    });
    return positions;
  }

  if (layout === 'hierarchical') {
    const out = new Map<string, string[]>();
    const inDeg = new Map<string, number>();
    nodes.forEach((node) => {
      out.set(node.id, []);
      inDeg.set(node.id, 0);
    });
    edges.forEach((e) => {
      if (e.a !== e.b) {
        out.get(e.a)?.push(e.b);
        inDeg.set(e.b, (inDeg.get(e.b) ?? 0) + 1);
      }
    });

    const roots = nodes.filter((nd) => (inDeg.get(nd.id) ?? 0) === 0).map((nd) => nd.id);
    if (roots.length === 0) roots.push(nodes[0].id);

    const level = new Map<string, number>();
    const queue = [...roots];
    roots.forEach((r) => level.set(r, 0));

    while (queue.length > 0) {
      const u = queue.shift()!;
      const lu = level.get(u) ?? 0;
      for (const v of out.get(u) ?? []) {
        if (!level.has(v)) {
          level.set(v, lu + 1);
          queue.push(v);
        }
      }
    }
    nodes.forEach((nd) => {
      if (!level.has(nd.id)) level.set(nd.id, 0);
    });

    const layers = new Map<number, GraphNode[]>();
    nodes.forEach((nd) => {
      const lv = level.get(nd.id) ?? 0;
      const arr = layers.get(lv) ?? [];
      arr.push(nd);
      layers.set(lv, arr);
    });

    const sortedLevels = [...layers.keys()].sort((a, b) => a - b);
    const totalH = (sortedLevels.length - 1) * 145;
    sortedLevels.forEach((lv, rowIdx) => {
      const rowNodes = layers.get(lv) ?? [];
      const rowW = (rowNodes.length - 1) * 205;
      rowNodes.forEach((nd, colIdx) => {
        positions.set(nd.id, {
          x: nd.locked ? nd.x : colIdx * 205 - rowW / 2,
          y: nd.locked ? nd.y : rowIdx * 145 - totalH / 2,
        });
      });
    });
    return positions;
  }

  if (layout === 'radial') {
    const deg = new Map<string, number>();
    const adj = new Map<string, string[]>();
    nodes.forEach((nd) => {
      deg.set(nd.id, 0);
      adj.set(nd.id, []);
    });
    edges.forEach((e) => {
      if (e.a !== e.b) {
        deg.set(e.a, (deg.get(e.a) ?? 0) + 1);
        deg.set(e.b, (deg.get(e.b) ?? 0) + 1);
        adj.get(e.a)?.push(e.b);
        adj.get(e.b)?.push(e.a);
      }
    });

    const root = [...nodes].sort((a, b) => (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0))[0];
    const depth = new Map<string, number>([[root.id, 0]]);
    const queue = [root.id];
    while (queue.length > 0) {
      const u = queue.shift()!;
      const d = depth.get(u) ?? 0;
      for (const v of adj.get(u) ?? []) {
        if (!depth.has(v)) {
          depth.set(v, d + 1);
          queue.push(v);
        }
      }
    }
    nodes.forEach((nd) => {
      if (!depth.has(nd.id)) depth.set(nd.id, 1);
    });

    const rings = new Map<number, GraphNode[]>();
    nodes.forEach((nd) => {
      const d = depth.get(nd.id) ?? 0;
      const arr = rings.get(d) ?? [];
      arr.push(nd);
      rings.set(d, arr);
    });

    for (const [d, ringNodes] of rings.entries()) {
      if (d === 0 && ringNodes.length === 1) {
        const nd = ringNodes[0];
        positions.set(nd.id, { x: nd.locked ? nd.x : 0, y: nd.locked ? nd.y : 0 });
        continue;
      }
      const radius = d * 185;
      ringNodes.forEach((nd, i) => {
        const angle = (2 * Math.PI * i) / ringNodes.length - Math.PI / 2;
        positions.set(nd.id, {
          x: nd.locked ? nd.x : Math.cos(angle) * radius,
          y: nd.locked ? nd.y : Math.sin(angle) * radius,
        });
      });
    }
    return positions;
  }

  // Fruchterman-Reingold Force-Directed Layout
  const area = Math.max(900 * 700, n * 58000);
  const k = Math.sqrt(area / n);
  const pos = nodes.map((nd, i) => ({
    id: nd.id,
    locked: Boolean(nd.locked),
    x: nd.x || Math.cos((2 * Math.PI * i) / n) * 180,
    y: nd.y || Math.sin((2 * Math.PI * i) / n) * 180,
  }));
  const idxMap = new Map(pos.map((p, i) => [p.id, i]));
  let temp = 180;

  for (let iter = 0; iter < 90; iter++) {
    const disp = pos.map(() => ({ x: 0, y: 0 }));

    // Repulsion
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x;
        let dy = pos[i].y - pos[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist < 1) {
          dx = (i % 2 === 0 ? 1 : -1) * 2;
          dy = (j % 2 === 0 ? 1 : -1) * 2;
          dist = Math.hypot(dx, dy);
        }
        const force = (k * k) / dist;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        disp[i].x += fx;
        disp[i].y += fy;
        disp[j].x -= fx;
        disp[j].y -= fy;
      }
    }

    // Attraction
    for (const e of edges) {
      const i = idxMap.get(e.a);
      const j = idxMap.get(e.b);
      if (i === undefined || j === undefined || i === j) continue;
      const dx = pos[i].x - pos[j].x;
      const dy = pos[i].y - pos[j].y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const force = (dist * dist) / k;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      disp[i].x -= fx;
      disp[i].y -= fy;
      disp[j].x += fx;
      disp[j].y += fy;
    }

    // Center gravity + apply
    for (let i = 0; i < n; i++) {
      if (pos[i].locked) continue;
      disp[i].x -= pos[i].x * 0.04;
      disp[i].y -= pos[i].y * 0.04;
      const dLen = Math.max(1, Math.hypot(disp[i].x, disp[i].y));
      const step = Math.min(dLen, temp);
      pos[i].x += (disp[i].x / dLen) * step;
      pos[i].y += (disp[i].y / dLen) * step;
    }
    temp *= 0.95;
  }

  pos.forEach((p) => positions.set(p.id, { x: p.x, y: p.y }));
  return positions;
}
