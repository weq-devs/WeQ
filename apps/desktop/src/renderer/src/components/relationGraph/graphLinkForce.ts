import type { Force } from 'd3';
import type { GEdge, GNode } from './types';

export const PACKED_LINK_EDGE_THRESHOLD = 10000;

export interface PackedLinkEdges {
  source: Uint32Array<ArrayBuffer>;
  target: Uint32Array<ArrayBuffer>;
  distances: Float64Array<ArrayBuffer>;
  strengths: Float64Array<ArrayBuffer>;
  biases: Float64Array<ArrayBuffer>;
}

export function packLinkEdges(nodes: GNode[], edges: readonly GEdge[]): PackedLinkEdges {
  const source = new Uint32Array(edges.length);
  const target = new Uint32Array(edges.length);
  const distances = new Float64Array(edges.length);
  const strengths = new Float64Array(edges.length);
  const biases = new Float64Array(edges.length);
  const indices = new Map(nodes.map((node, i) => [node.id, i]));
  const degree = new Uint32Array(nodes.length);
  const endpoint = (value: string | GNode) => {
    const id = typeof value === 'string' ? value : value.id;
    const index = indices.get(id);
    if (index === undefined) throw new Error(`node not found: ${id}`);
    return index;
  };
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    const s = endpoint(edge.source);
    const t = endpoint(edge.target);
    source[i] = s * 4;
    target[i] = t * 4;
    degree[s] = degree[s]! + 1;
    degree[t] = degree[t]! + 1;
    distances[i] = edge.dist;
  }
  for (let i = 0; i < edges.length; i++) {
    const s = degree[source[i]! / 4]!;
    const t = degree[target[i]! / 4]!;
    biases[i] = s / (s + t);
    strengths[i] = edges[i]!.strength ?? 1 / Math.min(s, t);
  }
  return { source, target, distances, strengths, biases };
}

const LINK_BLOCK_SIZE = 0x10000;

/**
 * 同一节点参与的连线按原顺序更新速度。分块把端点互不依赖的边排在一起，
 * 让处理器能同时推进多条弹簧的开方和除法，同时限制间接读取的工作集。
 */
function independentLinkOrder(edges: PackedLinkEdges, nodeCount: number): Uint16Array | undefined {
  const count = edges.source.length;
  if (count < PACKED_LINK_EDGE_THRESHOLD) return undefined;
  const blockSize = Math.min(LINK_BLOCK_SIZE, count);
  const order = new Uint16Array(count);
  const nextLevel = new Uint32Array(nodeCount);
  const levels = new Uint16Array(blockSize);
  const offsets = new Uint32Array(blockSize);
  for (let start = 0; start < count; start += blockSize) {
    const size = Math.min(blockSize, count - start);
    // 用块起点作为层号基数，上一块的层号自然过期。
    let maxLevel = 0;
    for (let j = 0; j < size; j++) {
      const s = edges.source[start + j]! / 4;
      const t = edges.target[start + j]! / 4;
      const level = Math.max(start, nextLevel[s]!, nextLevel[t]!) - start;
      nextLevel[s] = start + level + 1;
      nextLevel[t] = start + level + 1;
      levels[j] = level;
      offsets[level]!++;
      maxLevel = Math.max(maxLevel, level);
    }
    let pos = start;
    for (let level = 0; level <= maxLevel; level++) {
      const length = offsets[level]!;
      offsets[level] = pos;
      pos += length;
    }
    for (let j = 0; j < size; j++) {
      const level = levels[j]!;
      const slot = offsets[level]!;
      order[slot] = j;
      offsets[level] = slot + 1;
    }
    offsets.fill(0, 0, maxLevel + 1);
  }
  return order;
}

/** 密集图保留每个节点的 D3 受力顺序，用连续双精度状态求解。 */
export function packedLinkForce(edges: GEdge[] | PackedLinkEdges): Force<GNode, undefined> {
  let nodes: GNode[] = [];
  let random = Math.random;
  let state = new Float64Array(0);
  let packed: PackedLinkEdges;

  let order: Uint16Array | undefined;

  function readNodes() {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      const offset = i * 4;
      state[offset] = node.x;
      state[offset + 1] = node.y;
      state[offset + 2] = node.vx;
      state[offset + 3] = node.vy;
    }
  }

  function applyLinks(alpha: number, traversal?: Uint16Array): boolean {
    const { source, target, distances, strengths, biases } = packed;
    for (let j = 0; j < source.length; j++) {
      const i = traversal ? j - (j % LINK_BLOCK_SIZE) + traversal[j]! : j;
      const s = source[i]!;
      const t = target[i]!;
      let x = state[t]! + state[t + 2]! - state[s]! - state[s + 2]!;
      let y = state[t + 1]! + state[t + 3]! - state[s + 1]! - state[s + 3]!;
      // D3 的随机扰动依赖全局边序，需要时由调用方按原顺序重算这一步。
      if (!x || !y) {
        if (traversal) return false;
        x ||= (random() - 0.5) * 1e-6;
        y ||= (random() - 0.5) * 1e-6;
      }
      const length = Math.sqrt(x * x + y * y);
      const pull = ((length - distances[i]!) / length) * alpha * strengths[i]!;
      x *= pull;
      y *= pull;
      const bias = biases[i]!;
      state[t + 2] = state[t + 2]! - x * bias;
      state[t + 3] = state[t + 3]! - y * bias;
      const opposite = 1 - bias;
      state[s + 2] = state[s + 2]! + x * opposite;
      state[s + 3] = state[s + 3]! + y * opposite;
    }
    return true;
  }

  function force(alpha: number) {
    readNodes();
    if (!applyLinks(alpha, order)) {
      readNodes();
      applyLinks(alpha);
    }
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      node.vx = state[i * 4 + 2]!;
      node.vy = state[i * 4 + 3]!;
    }
  }
  force.initialize = (next: GNode[], randomSource: () => number) => {
    nodes = next;
    random = randomSource;
    state = new Float64Array(nodes.length * 4);
    packed = Array.isArray(edges) ? packLinkEdges(nodes, edges) : edges;
    order = independentLinkOrder(packed, nodes.length);
  };
  return force;
}
