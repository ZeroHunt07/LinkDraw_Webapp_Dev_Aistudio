import type { GraphEdge, GraphNode, StickyNote } from '../types/linkdraw';
import { makeSafeId } from './firestoreSync';

/**
 * Deep-clones a GraphNode preserving all visual styles, dimensions, typography,
 * icons, tags, metadata, table data, chart data, media settings, and progress.
 */
export function cloneGraphNodeWithFeatures(
  source: GraphNode,
  opts: {
    dx?: number;
    dy?: number;
    pageId?: string;
    keepLocked?: boolean;
  } = {}
): GraphNode {
  const now = Date.now();
  const dx = opts.dx ?? 36;
  const dy = opts.dy ?? 36;

  return {
    ...source,
    id: makeSafeId('n'),
    pageId: opts.pageId !== undefined ? opts.pageId : source.pageId,
    x: Math.round((source.x + dx) * 10) / 10,
    y: Math.round((source.y + dy) * 10) / 10,
    tags: source.tags ? [...source.tags] : [],
    metadata: source.metadata ? { ...source.metadata } : {},
    tableData: source.tableData
      ? {
          headers: [...source.tableData.headers],
          rows: source.tableData.rows.map((r) => [...r]),
          ...(source.tableData.colWidths ? { colWidths: [...source.tableData.colWidths] } : {}),
        }
      : source.tableData,
    chartData: source.chartData
      ? {
          ...source.chartData,
          points: source.chartData.points.map((pt) => ({ ...pt })),
        }
      : source.chartData,
    calendarData: source.calendarData
      ? {
          month: source.calendarData.month,
          events: source.calendarData.events.map((ev) => ({ ...ev })),
        }
      : source.calendarData,
    mapData: source.mapData
      ? {
          center: { ...source.mapData.center },
          zoom: source.mapData.zoom,
          ...(source.mapData.mapType ? { mapType: source.mapData.mapType } : {}),
          locations: source.mapData.locations.map((loc) => ({ ...loc })),
        }
      : source.mapData,
    locked: opts.keepLocked ? source.locked : false,
    createdAt: now,
    updatedAt: now,
  };
}

export function cloneStickyNote(
  source: StickyNote,
  opts: { dx?: number; dy?: number; pageId?: string } = {}
): StickyNote {
  const now = Date.now();
  const dx = opts.dx ?? 36;
  const dy = opts.dy ?? 36;
  return {
    ...source,
    id: makeSafeId('s'),
    pageId: opts.pageId !== undefined ? opts.pageId : source.pageId,
    x: Math.round((source.x + dx) * 10) / 10,
    y: Math.round((source.y + dy) * 10) / 10,
    tags: source.tags ? [...source.tags] : undefined,
    createdAt: now,
    updatedAt: now,
  };
}

export function cloneSubgraphSelection(
  sourceNodes: GraphNode[],
  sourceEdges: GraphEdge[],
  sourceStickies: StickyNote[],
  opts: { dx?: number; dy?: number; pageId?: string } = {}
): {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stickies: StickyNote[];
} {
  const now = Date.now();
  const dx = opts.dx ?? 36;
  const dy = opts.dy ?? 36;
  const idMap = new Map<string, string>();

  const nodes = sourceNodes.map((n) => {
    const cloned = cloneGraphNodeWithFeatures(n, { dx, dy, pageId: opts.pageId });
    idMap.set(n.id, cloned.id);
    return cloned;
  });

  const stickies = sourceStickies.map((s) => {
    const cloned = cloneStickyNote(s, { dx, dy, pageId: opts.pageId });
    idMap.set(s.id, cloned.id);
    return cloned;
  });

  const edges = sourceEdges
    .filter((e) => idMap.has(e.a) && idMap.has(e.b))
    .map((e) => ({
      ...e,
      id: makeSafeId('e'),
      pageId: opts.pageId !== undefined ? opts.pageId : e.pageId,
      a: idMap.get(e.a)!,
      b: idMap.get(e.b)!,
      createdAt: now,
      updatedAt: now,
    }));

  return { nodes, edges, stickies };
}
