import { quadtree } from 'd3';
import type { BuiltGraph, CompactPeopleGraph, GNode, RenderableGraph } from './types';

export const GRAPH_LABEL_MIN_SCREEN_RADIUS = 14;
export function graphLabelVisible(
  node: Pick<GNode, 'kind' | 'radius'>,
  scale: number,
  focused: boolean,
  neighbour: boolean,
) {
  return (
    node.kind === 'self' ||
    focused ||
    (node.radius * scale >= GRAPH_LABEL_MIN_SCREEN_RADIUS &&
      (neighbour || node.radius >= 22 || scale >= 1.1))
  );
}

export interface RenderEdge {
  source: GNode;
  target: GNode;
  weight: number;
}

export interface EdgeBatch {
  self: boolean;
  width: number;
  edges: RenderEdge[];
}

interface CompactEdgeBatch {
  self: boolean;
  width: number;
  edges: Uint32Array;
}

function edgeWidth(self: boolean, weight: number) {
  return self ? 0.5 : Math.min(0.6 + weight * 0.25, 2.4);
}

function indexCompactRender(graph: CompactPeopleGraph) {
  const { endpoints, weights, offsets, incidentEdges } = graph.topology;
  const nodes = graph.nodes;
  const indices = new Map(nodes.map((node, i) => [node.id, i]));
  let focus: string | null = null;
  let neighbours = new Set<string>();
  let edges: RenderEdge[] = [];
  let batches: CompactEdgeBatch[] | undefined;
  function select(id: string | null) {
    if (focus === id) return;
    focus = id;
    neighbours = new Set();
    edges = [];
    const node = id === null ? undefined : indices.get(id);
    if (node === undefined) return;
    for (let i = offsets[node]!; i < offsets[node + 1]!; i++) {
      const edge = incidentEdges[i]!;
      const source = nodes[endpoints[2 * edge]!]!;
      const target = nodes[endpoints[2 * edge + 1]!]!;
      neighbours.add((source.id === id ? target : source).id);
      edges.push({ source, target, weight: weights[edge]! });
    }
  }

  return {
    adjacent: {
      get(id: string | null) {
        select(id);
        return neighbours;
      },
    },
    incident: {
      get(id: string | null) {
        select(id);
        return edges;
      },
    },
    get batches() {
      if (batches) return batches;
      // WebGL 回退时才分组。仅保存边编号，避免把完整拓扑再展开为对象。
      const selfIndex = nodes.length - 1;
      const groups = new Map<number, { self: boolean; width: number; indices: number[] }>();
      for (let i = 0; i < weights.length; i++) {
        const self = endpoints[2 * i] === selfIndex;
        const width = edgeWidth(self, weights[i]!);
        let batch = groups.get(width);
        if (!batch) {
          batch = { self, width, indices: [] };
          groups.set(width, batch);
        }
        batch.indices.push(i);
      }
      batches = [...groups.values()].map(({ self, width, indices }) => ({
        self,
        width,
        edges: Uint32Array.from(indices),
      }));
      return batches;
    },
  };
}

/** 拓扑随图构建一次，坐标直接引用模拟节点。 */
export function indexGraphRender(graph: BuiltGraph): ReturnType<typeof indexObjectRender>;
export function indexGraphRender(
  graph: RenderableGraph,
): ReturnType<typeof indexObjectRender> | ReturnType<typeof indexCompactRender>;
export function indexGraphRender(graph: RenderableGraph) {
  return 'topology' in graph ? indexCompactRender(graph) : indexObjectRender(graph);
}

function indexObjectRender(graph: BuiltGraph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const adjacent = new Map(graph.nodes.map((node) => [node.id, new Set<string>()]));
  const incident = new Map(graph.nodes.map((node) => [node.id, [] as RenderEdge[]]));
  const batches = new Map<string, EdgeBatch>();
  // d3-force 会原地将端点 ID 替换为节点。
  const endpoint = (value: string | GNode) =>
    typeof value === 'string' ? nodes.get(value) : value;
  for (const edge of graph.edges) {
    const source = endpoint(edge.source);
    const target = endpoint(edge.target);
    if (!source || !target) continue;
    const resolved = { source, target, weight: edge.weight };
    adjacent.get(source.id)!.add(target.id);
    adjacent.get(target.id)!.add(source.id);
    incident.get(source.id)!.push(resolved);
    incident.get(target.id)!.push(resolved);
    const self = source.kind === 'self' || target.kind === 'self';
    const width = edgeWidth(self, edge.weight);
    const key = `${self}:${width}`;
    let batch = batches.get(key);
    if (!batch) {
      batch = { self, width, edges: [] };
      batches.set(key, batch);
    }
    batch.edges.push(resolved);
  }
  return { adjacent, incident, batches: [...batches.values()] };
}

/** 惰性重建；可固定在已绘制位置，保留画布后画节点优先的命中语义。 */
export function indexGraphHit(nodes: GNode[], positions?: Float64Array) {
  const order = new Map(nodes.map((node, i) => [node, i]));
  const x = (node: GNode) => (positions ? positions[order.get(node)! * 2]! : node.x);
  const y = (node: GNode) => (positions ? positions[order.get(node)! * 2 + 1]! : node.y);
  const tree = quadtree<GNode>().x(x).y(y).addAll(nodes);
  let radius = 0;
  for (const node of nodes) radius = Math.max(radius, node.radius + 2);
  return (px: number, py: number): GNode | null => {
    let hit: GNode | null = null;
    let top = -1;
    tree.visit((quad, x0, y0, x1, y1) => {
      if (x0 > px + radius || x1 < px - radius || y0 > py + radius || y1 < py - radius) return true;
      if (!quad.length) {
        let leaf: typeof quad | undefined = quad;
        do {
          const node = leaf.data;
          const index = order.get(node)!;
          if (index > top && (x(node) - px) ** 2 + (y(node) - py) ** 2 <= (node.radius + 2) ** 2) {
            hit = node;
            top = index;
          }
          leaf = leaf.next;
        } while (leaf);
      }
      return false;
    });
    return hit;
  };
}
