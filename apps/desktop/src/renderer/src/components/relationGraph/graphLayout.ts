import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force';
import { packSiblings } from 'd3-hierarchy';
import { graphCommunitySpacingForce } from './graphCommunitySpacing';
import {
  PACKED_LINK_EDGE_THRESHOLD,
  type PackedLinkEdges,
  packedLinkForce,
} from './graphLinkForce';
import {
  GRAPH_CHARGE_STRENGTH,
  GRAPH_COLLISION_ITERATIONS,
  graphCollisionRadius,
  createPreparedTreeForces,
} from './graphTreeForces';
import type { BuiltGraph, GEdge, GNode } from './types';

export interface GraphView {
  scale: number;
  x: number;
  y: number;
}

export type GraphPosition = Pick<GNode, 'id' | 'x' | 'y' | 'vx' | 'vy'>;
export type GraphSimulationGraph = Omit<BuiltGraph, 'edges'> & { edges: GEdge[] | PackedLinkEdges };
const PREPARED_TREE_NODE_THRESHOLD = 1000;
const GROUP_CHARGE_STRENGTH = -100;
export const GRAPH_REPULSION = { min: 25, max: 250, step: 5, defaultValue: 100 };

/** 先按圈子紧凑占位，再用 D3 模拟连续受力。 */
export function createGraphSimulation(
  graph: GraphSimulationGraph,
  previous: GraphPosition[] = [],
  repulsion = GRAPH_REPULSION.defaultValue,
) {
  const clusters = new Map<string, GNode[]>();
  for (const node of graph.nodes) {
    const key = node.kind === 'self' ? 'self' : `community-${node.community}`;
    const members = clusters.get(key) ?? [];
    members.push(node);
    clusters.set(key, members);
  }
  const circles = [...clusters.values()].map((members) => ({
    members,
    r: Math.sqrt(members.reduce((sum, node) => sum + (node.radius + 12) ** 2, 0)) * 1.35 + 20,
    x: 0,
    y: 0,
  }));
  packSiblings(circles);
  const positions = new Map(previous.map((node) => [node.id, node]));
  for (const circle of circles) {
    circle.members.forEach((node, i) => {
      const old = positions.get(node.id);
      if (old && Number.isFinite(old.x) && Number.isFinite(old.y)) {
        Object.assign(node, { x: old.x, y: old.y, vx: old.vx, vy: old.vy });
      } else {
        const angle = i * Math.PI * (3 - Math.sqrt(5));
        const radius = Math.sqrt(i + 0.5) * (node.radius * 2 + 12);
        Object.assign(node, {
          x: circle.x + Math.cos(angle) * radius,
          y: circle.y + Math.sin(angle) * radius,
          vx: 0,
          vy: 0,
        });
      }
    });
  }

  const id = (endpoint: string | GNode) => (typeof endpoint === 'string' ? endpoint : endpoint.id);
  const smallEdges =
    Array.isArray(graph.edges) && graph.edges.length < PACKED_LINK_EDGE_THRESHOLD
      ? graph.edges
      : null;
  // 群聊交集较少时，过强的斥力会把节点推远，导致自适应取景把头像缩得很小。
  let chargeStrength = graph.nodes.some((node) => node.kind === 'group')
    ? GROUP_CHARGE_STRENGTH
    : GRAPH_CHARGE_STRENGTH;
  let currentRepulsion = repulsion;
  const initialCharge = (chargeStrength * repulsion) / 100;
  const treeForces =
    graph.nodes.length >= PREPARED_TREE_NODE_THRESHOLD
      ? createPreparedTreeForces(initialCharge)
      : undefined;
  const charge = treeForces?.charge ?? forceManyBody<GNode>().strength(initialCharge);
  const degree = new Map<string, number>();
  for (const edge of smallEdges ?? []) {
    for (const endpoint of [edge.source, edge.target]) {
      const key = id(endpoint);
      degree.set(key, (degree.get(key) ?? 0) + 1);
    }
  }
  const simulation = forceSimulation(graph.nodes)
    .force(
      'link',
      smallEdges
        ? forceLink<GNode, GEdge>(smallEdges)
            .id((node) => node.id)
            .distance((edge) => edge.dist)
            .strength(
              (edge) =>
                edge.strength ??
                1 / Math.min(degree.get(id(edge.source)) ?? 1, degree.get(id(edge.target)) ?? 1),
            )
        : packedLinkForce(graph.edges),
    )
    .force('charge', charge)
    .force(
      'collide',
      treeForces?.collide ??
        forceCollide<GNode>().radius(graphCollisionRadius).iterations(GRAPH_COLLISION_ITERATIONS),
    )
    .force('center', forceCenter<GNode>(0, 0))
    .force('community-spacing', graphCommunitySpacingForce());
  function updateCharge() {
    const strength = (chargeStrength * currentRepulsion) / 100;
    if ('setStrength' in charge) charge.setStrength(strength);
    else charge.strength(strength);
  }
  return Object.assign(simulation, {
    setRepulsion(value: number) {
      currentRepulsion = value;
      updateCharge();
    },
    setGroupMode(groupMode: boolean) {
      chargeStrength = groupMode ? GROUP_CHARGE_STRENGTH : GRAPH_CHARGE_STRENGTH;
      updateCharge();
    },
  });
}

function measureGraphBounds(nodes: GNode[]) {
  let left = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  let upper = Infinity;
  for (const node of nodes) {
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
    left = Math.min(left, node.x - node.radius - 24);
    right = Math.max(right, node.x + node.radius + 24);
    bottom = Math.max(bottom, node.y + node.radius + 24);
    upper = Math.min(upper, node.y - node.radius);
  }
  return { left, right, upper, bottom };
}

/** 计算能完整容纳当前图谱的缩放比例，作为“适应全部”与缩小下限的统一口径。 */
export function fitGraphScale(nodes: GNode[], width: number, height: number, top = 96): number {
  const { left, right, upper, bottom } = measureGraphBounds(nodes);
  if (!Number.isFinite(left) || width <= 0 || height <= 0) return 1;
  const availableWidth = Math.max(1, width - 32);
  const availableHeight = Math.max(1, height - top - 40);
  return Math.min(
    1.4,
    availableWidth / Math.max(1, right - left),
    availableHeight / Math.max(1, bottom - upper),
  );
}

/** 预留顶部工具栏、底部操作钮及头像下方的标签，不依赖图形恰好在画布中心。 */
export function fitGraphView(nodes: GNode[], width: number, height: number, top = 96): GraphView {
  const { left, right, upper, bottom } = measureGraphBounds(nodes);
  if (!Number.isFinite(left) || width <= 0 || height <= 0) return { scale: 1, x: 0, y: 0 };
  const availableHeight = Math.max(1, height - top - 40);
  const scale = fitGraphScale(nodes, width, height, top);
  return {
    scale,
    x: width / 2 - ((left + right) / 2) * scale,
    y: top + availableHeight / 2 - ((upper + bottom) / 2) * scale,
  };
}
