// @vitest-environment node
import { forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3';
import { describe, expect, it } from 'vitest';
import { createGraphSimulation } from '../src/renderer/src/components/relationGraph/graphLayout';
import {
  PACKED_LINK_EDGE_THRESHOLD,
  packedLinkForce,
} from '../src/renderer/src/components/relationGraph/graphLinkForce';
import {
  preparedChargeForce,
  preparedCollisionForce,
} from '../src/renderer/src/components/relationGraph/graphTreeForces';
import type { GEdge, GNode } from '../src/renderer/src/components/relationGraph/types';
import { physicsFixture } from './support/relation-physics-fixtures';

function referenceLink(edges: GEdge[]) {
  const id = (value: string | GNode) => (typeof value === 'string' ? value : value.id);
  const degree = new Map<string, number>();
  for (const edge of edges)
    for (const value of [edge.source, edge.target]) {
      const key = id(value);
      degree.set(key, (degree.get(key) ?? 0) + 1);
    }
  return forceLink<GNode, GEdge>(edges)
    .id((node) => node.id)
    .distance((edge) => edge.dist)
    .strength(
      (edge) =>
        edge.strength ?? 1 / Math.min(degree.get(id(edge.source))!, degree.get(id(edge.target))!),
    );
}

function compare(nodes: GNode[], edges: GEdge[], ticks: number) {
  const other = structuredClone(nodes);
  const actual = forceSimulation(nodes).force('link', packedLinkForce(edges)).stop();
  const referenceEdges = structuredClone(edges);
  const reference = forceSimulation(other).force('link', referenceLink(referenceEdges)).stop();
  actual.tick(ticks);
  reference.tick(ticks);
  const positions = (input: GNode[]) => input.map((node) => [node.x, node.y, node.vx, node.vy]);
  expect(positions(nodes)).toEqual(positions(other));
}

describe('密集图双精度连线内核', () => {
  it.each(['star', 'clusters', 'complete'] as const)('%s 与 D3 原公式逐步相同', (shape) => {
    const graph = physicsFixture(40, shape);
    compare(graph.nodes, graph.edges, 301);
  });
  it('重合位置、零轴、自环、重复边、显式零强度和固定节点仍使用相同随机序列', () => {
    const graph = physicsFixture(8, 'star');
    graph.nodes[0]!.fx = 0;
    graph.nodes[0]!.fy = 0;
    const edges: GEdge[] = [
      { source: 'person-0', target: 'person-0', weight: 1, dist: 0 },
      { source: 'person-0', target: 'person-1', weight: 1, dist: 30, strength: 0 },
      { source: 'person-0', target: 'person-1', weight: 1, dist: 20, strength: 0.3 },
      { source: 'person-2', target: 'person-0', weight: 1, dist: 40 },
    ];
    compare(graph.nodes, edges, 120);
  });
  it('打乱节点与边顺序、已有速度和断连节点仍保持轨迹', () => {
    const graph = physicsFixture(40, 'clusters');
    graph.nodes.reverse().forEach((node, i) => {
      node.x = i % 3;
      node.y = i % 5;
      node.vx = i / 7;
      node.vy = -i / 9;
    });
    compare(graph.nodes, graph.edges.toReversed().slice(5), 120);
  });
  it('跨块重排遇到零位移时，恢复原边序和随机扰动', () => {
    const graph = physicsFixture(365, 'complete');
    const nodes = graph.nodes;
    nodes.forEach((node, i) => {
      node.x = i + 0.1;
      node.y = i * i + 0.2;
    });
    const anchor = { ...nodes[0]!, id: 'anchor', x: 0, y: 0, vx: 0, vy: 0 };
    nodes.push(anchor, { ...anchor, id: 'overlap' });
    graph.edges.push({ source: anchor.id, target: 'overlap', weight: 1, dist: 30 });
    compare(nodes, graph.edges, 3);
  });
  it('阈值以上完整布局仍与四种原 D3 力的结果一致', () => {
    const graph = physicsFixture(160, 'complete');
    expect(graph.edges.length).toBeGreaterThan(PACKED_LINK_EDGE_THRESHOLD);
    const other = structuredClone(graph);
    const actual = createGraphSimulation(graph).stop();
    const original = createGraphSimulation(other).stop();
    original.force('link', referenceLink(other.edges));
    actual.tick(120);
    original.tick(120);
    expect(graph.nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy])).toEqual(
      other.nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy]),
    );
  });
});

it.each([-300, -100])(
  '斥力为 %i 时，预排四叉树在重合叶、不同半径和拖动下与 D3 逐步相同',
  (strength) => {
    const { nodes } = physicsFixture(150, 'clusters');
    for (const [i, node] of nodes.entries()) {
      node.x = 16 * (i % 5);
      node.y = 11 * (i % 6);
      node.radius = 8 + (i % 19);
      node.vx = 0;
      node.vy = 0;
    }
    const other = structuredClone(nodes);
    const preparedCharge = preparedChargeForce(strength);
    const referenceCharge = forceManyBody<GNode>().strength(strength);
    const actual = forceSimulation(nodes)
      .stop()
      .force('charge', preparedCharge)
      .force('collide', preparedCollisionForce());
    const reference = forceSimulation(other)
      .stop()
      .force('charge', referenceCharge)
      .force(
        'collide',
        forceCollide<GNode>()
          .radius((node) => node.radius + 3)
          .iterations(2),
      );
    const positions = (input: GNode[]) => input.map(({ x, y, vx, vy }) => [x, y, vx, vy]);
    for (let i = 0; i < 80; i++) {
      if (i === 40) {
        preparedCharge.setStrength(strength * 2.5);
        referenceCharge.strength(strength * 2.5);
      }
      for (const sim of [actual, reference]) {
        const target = sim.nodes()[27]!;
        target.fx = i >= 20 && i < 50 ? i * 2 : null;
        target.fy = i >= 20 && i < 50 ? i : null;
        sim.alphaTarget(target.fx === null ? 0 : 0.3).tick();
      }
      expect(positions(nodes)).toEqual(positions(other));
    }
  },
);
