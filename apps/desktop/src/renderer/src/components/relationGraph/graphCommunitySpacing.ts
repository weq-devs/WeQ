import type { Force } from 'd3';
import type { GNode } from './types';

const COMMUNITY_GAP = 42;
const COMPACTION_STRENGTH = 0.16;
const COMPACTION_ALPHA = 0.0025;

type Axis = 'x' | 'y';
type Extent = { nodes: GNode[]; min: number; max: number; shift: number };

function compactAxis(communities: GNode[][], axis: Axis, nodeCount: number) {
  const extents: Extent[] = communities.map((nodes) => {
    let min = Infinity;
    let max = -Infinity;
    for (const node of nodes) {
      min = Math.min(min, node[axis] - node.radius);
      max = Math.max(max, node[axis] + node.radius);
    }
    return { nodes, min, max, shift: 0 };
  });
  extents.sort((a, b) => a.min - b.min);
  let edge = -Infinity;
  let shift = 0;
  let total = 0;
  for (const extent of extents) {
    if (Number.isFinite(edge)) {
      shift -= Math.max(0, extent.min - edge - COMMUNITY_GAP) * COMPACTION_STRENGTH;
    }
    edge = Math.max(edge, extent.max);
    extent.shift = shift;
    total += shift * extent.nodes.length;
  }
  if (!shift) return;

  // 从两侧收拢并保留全图质心，圈内各头像使用同一个位移。
  const mean = total / nodeCount;
  for (const extent of extents) {
    for (const node of extent.nodes) node[axis] += extent.shift - mean;
  }
}

/** 接近冷却时收拢圈子投影之间的空带，圈内的相对坐标交给原有力模拟。 */
export function graphCommunitySpacingForce(): Force<GNode, undefined> {
  let communities: GNode[][] = [];
  let nodes: GNode[] = [];
  const force: Force<GNode, undefined> = (alpha) => {
    if (alpha > COMPACTION_ALPHA || !communities.length) return;
    if (nodes.some((node) => node.fx != null || node.fy != null)) return;
    compactAxis(communities, 'x', nodes.length);
    compactAxis(communities, 'y', nodes.length);
  };
  force.initialize = (next) => {
    nodes = next;
    const people = new Map<number, GNode[]>();
    let self: GNode | undefined;
    communities = [];
    for (const node of nodes) {
      if (node.kind === 'group') return;
      if (node.kind === 'self') {
        self = node;
        continue;
      }
      const members = people.get(node.community);
      if (members) members.push(node);
      else people.set(node.community, [node]);
    }
    if (people.size < 2) return;
    communities = [...people.values()];
    if (self) communities.push([self]);
  };
  return force;
}
