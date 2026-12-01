/*!
 * Force calculations adapted from d3-force 3.0.0 (manyBody.js and collide.js).
 * Copyright 2010-2021 Mike Bostock
 *
 * Permission to use, copy, modify, and/or distribute this software for any purpose
 * with or without fee is hereby granted, provided that the above copyright notice
 * and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
 * REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
 * FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
 * INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
 * OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
 * TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
 * THIS SOFTWARE.
 */
import {
  type Force,
  type Quadtree,
  type QuadtreeInternalNode,
  type QuadtreeLeaf,
  quadtree,
  type SimulationNodeDatum,
} from 'd3';
import type { GNode } from './types';

type SimNode = GNode & SimulationNodeDatum;
type Quad = QuadtreeInternalNode<SimNode> | QuadtreeLeaf<SimNode>;
type ChargeQuad = Quad & { x: number; y: number; value: number };
type CollisionQuad = Quad & { radius: number };

export const GRAPH_CHARGE_STRENGTH = -300;
const CHARGE_THETA_SQUARED = 0.81;
export const GRAPH_COLLISION_ITERATIONS = 2;
export const graphCollisionRadius = (node: GNode) => node.radius + 3;

function createTreeBuffers() {
  return {
    // 节点为 x、y、vx、vy、半径，每个值保持双精度。
    node: new Float64Array(0),
    // 斥力为质心、剪枝阈值与合力，碰撞为四边界及最大半径。
    cells: new Float64Array(0),
    // 每格记录子树末尾、叶节点下标及碰撞所需的最大节点下标。
    visits: new Int32Array(0),
    next: new Int32Array(0),
  };
}
type TreeBuffers = ReturnType<typeof createTreeBuffers>;

function initializeBuffers(buffers: TreeBuffers, nodes: SimNode[]) {
  if (buffers.node.length !== nodes.length * 5) {
    buffers.node = new Float64Array(nodes.length * 5);
    buffers.next = new Int32Array(nodes.length);
  }
  for (const n of nodes) buffers.node[n.index! * 5 + 4] = graphCollisionRadius(n);
}

function readPositions(state: Float64Array, nodes: SimNode[]) {
  for (const n of nodes) {
    const i = n.index! * 5;
    state[i] = n.x;
    state[i + 1] = n.y;
    state[i + 2] = n.vx;
    state[i + 3] = n.vy;
  }
}

function writeVelocities(state: Float64Array, nodes: SimNode[]) {
  for (const n of nodes) {
    const i = n.index! * 5;
    n.vx = state[i + 2]!;
    n.vy = state[i + 3]!;
  }
}

/** 树按 D3 的深度优先顺序展开，剪枝时直接跳到子树末尾。 */
function flattenTree(tree: Quadtree<SimNode>, buffers: TreeBuffers, collision: boolean) {
  let length = 0;
  function append(quad: Quad, x0: number, y0: number, x1: number, y1: number): number {
    const index = length++;
    if (index * 5 >= buffers.cells.length) {
      const capacity = Math.max(256, index * 2);
      const cells = new Float64Array(capacity * 5);
      const visits = new Int32Array(capacity * 3);
      cells.set(buffers.cells);
      visits.set(buffers.visits);
      buffers.cells = cells;
      buffers.visits = visits;
    }
    const f = index * 5;
    const v = index * 3;
    const { cells, visits, next } = buffers;
    let highest = quad.length ? -1 : quad.data.index!;
    visits[v + 1] = highest;
    if (collision) {
      cells[f] = x0;
      cells[f + 1] = y0;
      cells[f + 2] = x1;
      cells[f + 3] = y1;
      cells[f + 4] = (quad as CollisionQuad).radius;
    } else {
      const cell = quad as ChargeQuad;
      const width = x1 - x0;
      cells[f] = cell.x;
      cells[f + 1] = cell.y;
      cells[f + 2] = (width * width) / CHARGE_THETA_SQUARED;
      cells[f + 3] = cell.value;
    }
    if (quad.length) {
      const xm = (x0 + x1) / 2;
      const ym = (y0 + y1) / 2;
      if (quad[0]) highest = Math.max(highest, append(quad[0], x0, y0, xm, ym));
      if (quad[1]) highest = Math.max(highest, append(quad[1], xm, y0, x1, ym));
      if (quad[2]) highest = Math.max(highest, append(quad[2], x0, ym, xm, y1));
      if (quad[3]) highest = Math.max(highest, append(quad[3], xm, ym, x1, y1));
    } else if (!collision) {
      for (let leaf: QuadtreeLeaf<SimNode> | undefined = quad; leaf; leaf = leaf.next)
        next[leaf.data.index!] = leaf.next?.data.index ?? -1;
    }
    // 递归中可能增长数组，祖先写回使用当前缓冲区。
    buffers.visits[v] = length;
    if (collision) buffers.visits[v + 2] = highest;
    return highest;
  }
  const root = tree.root();
  const bounds = tree.extent();
  if (root && bounds) append(root, ...bounds[0], ...bounds[1]);
  return length;
}

function chargeFlat(
  b: TreeBuffers,
  count: number,
  length: number,
  alpha: number,
  strength: number,
  random: () => number,
) {
  const { node, cells, visits, next } = b;
  for (let i = 0; i < count; i++) {
    const pos = i * 5;
    const xi = node[pos]!;
    const yi = node[pos + 1]!;
    let vx = node[pos + 2]!;
    let vy = node[pos + 3]!;
    for (let index = 0; index < length; ) {
      const f = index * 5;
      const v = index * 3;
      const value = cells[f + 3]!;
      if (!value) {
        index = visits[v]!;
        continue;
      }
      let x = cells[f]! - xi;
      let y = cells[f + 1]! - yi;
      let l = x * x + y * y;
      if (cells[f + 2]! < l) {
        if (l < Infinity) {
          if (x === 0) {
            x = (random() - 0.5) * 1e-6;
            l += x * x;
          }
          if (y === 0) {
            y = (random() - 0.5) * 1e-6;
            l += y * y;
          }
          if (l < 1) l = Math.sqrt(l);
          vx += (x * value * alpha) / l;
          vy += (y * value * alpha) / l;
        }
        index = visits[v]!;
        continue;
      }
      const leaf = visits[v + 1]!;
      if (leaf >= 0 && l < Infinity) {
        if (leaf !== i || next[leaf]! >= 0) {
          if (x === 0) {
            x = (random() - 0.5) * 1e-6;
            l += x * x;
          }
          if (y === 0) {
            y = (random() - 0.5) * 1e-6;
            l += y * y;
          }
          if (l < 1) l = Math.sqrt(l);
        }
        for (let member = leaf; member >= 0; member = next[member]!) {
          if (member === i) continue;
          const weight = (strength * alpha) / l;
          vx += x * weight;
          vy += y * weight;
        }
      }
      index++;
    }
    node[pos + 2] = vx;
    node[pos + 3] = vy;
  }
}

function collideFlat(b: TreeBuffers, count: number, length: number, random: () => number) {
  const { node, cells, visits } = b;
  for (let i = 0; i < count; i++) {
    const pos = i * 5;
    const ri = node[pos + 4]!;
    const ri2 = ri * ri;
    let vx = node[pos + 2]!;
    let vy = node[pos + 3]!;
    const xi = node[pos]! + vx;
    const yi = node[pos + 1]! + vy;
    for (let index = 0; index < length; ) {
      const v = index * 3;
      if (visits[v + 2]! <= i) {
        index = visits[v]!;
        continue;
      }
      const f = index * 5;
      const leaf = visits[v + 1]!;
      const rj = cells[f + 4]!;
      const radius = ri + rj;
      if (leaf < 0) {
        if (
          cells[f]! > xi + radius ||
          cells[f + 2]! < xi - radius ||
          cells[f + 1]! > yi + radius ||
          cells[f + 3]! < yi - radius
        ) {
          index = visits[v]!;
          continue;
        }
      } else {
        const j = leaf * 5;
        let x = xi - node[j]! - node[j + 2]!;
        let y = yi - node[j + 1]! - node[j + 3]!;
        let l = x * x + y * y;
        if (l < radius * radius) {
          if (x === 0) {
            x = (random() - 0.5) * 1e-6;
            l += x * x;
          }
          if (y === 0) {
            y = (random() - 0.5) * 1e-6;
            l += y * y;
          }
          l = Math.sqrt(l);
          l = (radius - l) / l;
          const rj2 = rj * rj;
          const bias = rj2 / (ri2 + rj2);
          x *= l;
          y *= l;
          vx += x * bias;
          vy += y * bias;
          const opposite = 1 - bias;
          node[j + 2]! -= x * opposite;
          node[j + 3]! -= y * opposite;
        }
      }
      index++;
    }
    node[pos + 2] = vx;
    node[pos + 3] = vy;
  }
}

export function preparedChargeForce(strength: number, buffers = createTreeBuffers()) {
  let nodes: SimNode[] = [];
  let random = Math.random;

  function accumulate(quad: Quad) {
    const cell = quad as ChargeQuad;
    let value = 0;
    if (quad.length) {
      let x = 0;
      let y = 0;
      let weight = 0;
      for (let i = 0; i < 4; i++) {
        const child = quad[i] as ChargeQuad | undefined;
        if (!child) continue;
        const mass = Math.abs(child.value);
        if (!mass) continue;
        value += child.value;
        weight += mass;
        x += mass * child.x;
        y += mass * child.y;
      }
      cell.x = x / weight;
      cell.y = y / weight;
    } else {
      cell.x = quad.data.x;
      cell.y = quad.data.y;
      for (let leaf: QuadtreeLeaf<SimNode> | undefined = quad; leaf; leaf = leaf.next)
        value += strength;
    }
    cell.value = value;
  }

  function force(alpha: number) {
    readPositions(buffers.node, nodes);
    const tree = quadtree(
      nodes,
      (n) => n.x,
      (n) => n.y,
    ).visitAfter(accumulate);
    const length = flattenTree(tree, buffers, false);
    chargeFlat(buffers, nodes.length, length, alpha, strength, random);
    writeVelocities(buffers.node, nodes);
  }

  force.initialize = (next: SimNode[], randomSource: () => number) => {
    nodes = next;
    random = randomSource;
    initializeBuffers(buffers, next);
  };
  return Object.assign(force, {
    setStrength(value: number) {
      strength = value;
    },
  });
}

export function preparedCollisionForce(buffers = createTreeBuffers()): Force<GNode, undefined> {
  let nodes: SimNode[] = [];
  let random = Math.random;

  function prepare(quad: Quad) {
    let r = 0;
    if (quad.length) {
      for (let i = 0; i < 4; i++) {
        const child = quad[i] as CollisionQuad | undefined;
        if (child && child.radius > r) r = child.radius;
      }
    } else r = buffers.node[quad.data.index! * 5 + 4]!;
    (quad as CollisionQuad).radius = r;
  }

  function force() {
    const state = buffers.node;
    readPositions(state, nodes);
    for (let k = 0; k < GRAPH_COLLISION_ITERATIONS; k++) {
      const tree = quadtree(
        nodes,
        (n) => state[n.index! * 5]! + state[n.index! * 5 + 2]!,
        (n) => state[n.index! * 5 + 1]! + state[n.index! * 5 + 3]!,
      ).visitAfter(prepare);
      const length = flattenTree(tree, buffers, true);
      collideFlat(buffers, nodes.length, length, random);
    }
    writeVelocities(state, nodes);
  }

  force.initialize = (next: SimNode[], randomSource: () => number) => {
    nodes = next;
    random = randomSource;
    initializeBuffers(buffers, next);
  };
  return force;
}

export function createPreparedTreeForces(strength: number) {
  const buffers = createTreeBuffers();
  return {
    charge: preparedChargeForce(strength, buffers),
    collide: preparedCollisionForce(buffers),
  };
}
