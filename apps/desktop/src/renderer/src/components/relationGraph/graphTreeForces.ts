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
type QuadBounds = QuadtreeInternalNode<SimNode> | QuadtreeLeaf<SimNode>;
type Charge = { x: number; y: number; value: number };
type QuadVisitor = (quad: QuadBounds, x0: number, y0: number, x1: number, y1: number) => boolean;

/** 复用一棵树的 D3 深度优先顺序；剪枝直接跳到子树末尾。 */
function prepareWalk(tree: Quadtree<SimNode>, collision: boolean) {
  const cells: QuadBounds[] = [];
  const left: number[] = [];
  const top: number[] = [];
  const right: number[] = [];
  const bottom: number[] = [];
  const end: number[] = [];
  const maxIndex: number[] = [];

  function append(quad: QuadBounds, x0: number, y0: number, x1: number, y1: number): number {
    const index = cells.length;
    cells.push(quad);
    left.push(x0);
    top.push(y0);
    right.push(x1);
    bottom.push(y1);
    let highest = collision && !quad.length ? quad.data.index! : -1;
    if (quad.length) {
      const xm = (x0 + x1) / 2;
      const ym = (y0 + y1) / 2;
      if (quad[0]) highest = Math.max(highest, append(quad[0], x0, y0, xm, ym));
      if (quad[1]) highest = Math.max(highest, append(quad[1], xm, y0, x1, ym));
      if (quad[2]) highest = Math.max(highest, append(quad[2], x0, ym, xm, y1));
      if (quad[3]) highest = Math.max(highest, append(quad[3], xm, ym, x1, y1));
    }
    end[index] = cells.length;
    if (collision) maxIndex[index] = highest;
    return highest;
  }

  const root = tree.root();
  const bounds = tree.extent();
  if (root && bounds) append(root, ...bounds[0], ...bounds[1]);

  return collision
    ? (visit: QuadVisitor, index = -1) => {
        // D3 只处理编号更大的叶节点，重合叶只检查链首。
        for (let i = 0; i < cells.length; )
          i =
            maxIndex[i]! <= index || visit(cells[i]!, left[i]!, top[i]!, right[i]!, bottom[i]!)
              ? end[i]!
              : i + 1;
      }
    : (visit: QuadVisitor) => {
        for (let i = 0; i < cells.length; )
          i = visit(cells[i]!, left[i]!, top[i]!, right[i]!, bottom[i]!) ? end[i]! : i + 1;
      };
}

const jiggle = (random: () => number) => (random() - 0.5) * 1e-6;
export const GRAPH_CHARGE_STRENGTH = -300;
const CHARGE_THETA_SQUARED = 0.81;
export const GRAPH_COLLISION_ITERATIONS = 2;
export const graphCollisionRadius = (node: GNode) => node.radius + 3;

export function preparedChargeForce(): Force<GNode, undefined> {
  let nodes: GNode[] = [];
  let random = Math.random;
  let node: GNode;
  let alpha: number;

  function accumulate(quad: QuadBounds) {
    const cell = quad as QuadBounds & Charge;
    let value = 0;
    if (quad.length) {
      let x = 0;
      let y = 0;
      let weight = 0;
      for (let i = 0; i < 4; i++) {
        const child = quad[i] as (QuadBounds & Charge) | undefined;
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
        value += GRAPH_CHARGE_STRENGTH;
    }
    cell.value = value;
  }

  function apply(quad: QuadBounds, x0: number, _y0: number, x1: number) {
    const cell = quad as QuadBounds & Charge;
    if (!cell.value) return true;
    let x = cell.x - node.x;
    let y = cell.y - node.y;
    const width = x1 - x0;
    let l = x * x + y * y;
    if ((width * width) / CHARGE_THETA_SQUARED < l) {
      if (l < Infinity) {
        if (x === 0) {
          x = jiggle(random);
          l += x * x;
        }
        if (y === 0) {
          y = jiggle(random);
          l += y * y;
        }
        if (l < 1) l = Math.sqrt(l);
        node.vx += (x * cell.value * alpha) / l;
        node.vy += (y * cell.value * alpha) / l;
      }
      return true;
    }
    if (quad.length || l >= Infinity) return false;
    if (quad.data !== node || quad.next) {
      if (x === 0) {
        x = jiggle(random);
        l += x * x;
      }
      if (y === 0) {
        y = jiggle(random);
        l += y * y;
      }
      if (l < 1) l = Math.sqrt(l);
    }
    for (let leaf: QuadtreeLeaf<SimNode> | undefined = quad; leaf; leaf = leaf.next) {
      if (leaf.data === node) continue;
      const w = (GRAPH_CHARGE_STRENGTH * alpha) / l;
      node.vx += x * w;
      node.vy += y * w;
    }
    return false;
  }

  function force(value: number) {
    alpha = value;
    const visit = prepareWalk(
      quadtree(
        nodes,
        (d) => d.x,
        (d) => d.y,
      ).visitAfter(accumulate),
      false,
    );
    for (const current of nodes) {
      node = current;
      visit(apply);
    }
  }
  force.initialize = (next: GNode[], randomSource: () => number) => {
    nodes = next;
    random = randomSource;
  };
  return force;
}

export function preparedCollisionForce(): Force<GNode, undefined> {
  let nodes: SimNode[] = [];
  let radii: number[] = [];
  let random = Math.random;

  function prepare(quad: QuadBounds) {
    let r = 0;
    if (quad.length) {
      for (let i = 0; i < 4; i++) {
        const child = quad[i] as (QuadBounds & { r: number }) | undefined;
        if (child && child.r > r) r = child.r;
      }
    } else r = radii[quad.data.index!]!;
    (quad as QuadBounds & { r: number }).r = r;
  }

  function force() {
    let node: SimNode;
    let xi: number;
    let yi: number;
    let ri: number;
    let ri2: number;

    function apply(quad: QuadBounds, x0: number, y0: number, x1: number, y1: number) {
      let rj = (quad as QuadBounds & { r: number }).r;
      const radius = ri + rj;
      if (quad.length)
        return x0 > xi + radius || x1 < xi - radius || y0 > yi + radius || y1 < yi - radius;
      const data = quad.data;
      // prepareWalk 已排除编号不大于当前节点的叶节点。
      let x = xi - data.x - data.vx;
      let y = yi - data.y - data.vy;
      let l = x * x + y * y;
      if (l < radius * radius) {
        if (x === 0) {
          x = jiggle(random);
          l += x * x;
        }
        if (y === 0) {
          y = jiggle(random);
          l += y * y;
        }
        l = Math.sqrt(l);
        l = (radius - l) / l;
        rj *= rj;
        const bias = rj / (ri2 + rj);
        x *= l;
        y *= l;
        node.vx += x * bias;
        node.vy += y * bias;
        const opposite = 1 - bias;
        data.vx -= x * opposite;
        data.vy -= y * opposite;
      }
      return false;
    }

    for (let k = 0; k < GRAPH_COLLISION_ITERATIONS; k++) {
      const tree = quadtree(
        nodes,
        (d) => d.x + d.vx,
        (d) => d.y + d.vy,
      ).visitAfter(prepare);
      const visit = prepareWalk(tree, true);
      for (const current of nodes) {
        node = current;
        ri = radii[node.index!]!;
        ri2 = ri * ri;
        xi = node.x + node.vx;
        yi = node.y + node.vy;
        visit(apply, node.index!);
      }
    }
  }
  force.initialize = (next: SimNode[], randomSource: () => number) => {
    nodes = next;
    radii = [];
    for (const node of next) radii[node.index!] = graphCollisionRadius(node);
    random = randomSource;
  };
  return force;
}
