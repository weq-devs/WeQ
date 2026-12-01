// @ts-nocheck
// Build the rendered graph (nodes + edges + communities) from the raw relation
// data and the current control-panel settings. Pure, no React / canvas.

import { cachedAvatarUrl } from '../../lib/avatarCache';
import {
  allowedGroupPredicate,
  clamp,
  makeSelfNode,
  peopleLinkDistance,
  peopleSelfLink,
  preparePeople,
  radiusBySqrt,
  SELF_ID,
} from './graphPeople';
import { forEachIntersection } from './intersections';
import type { BuiltGraph, GEdge, GNode, GraphSettings, RelationGraphData } from './types';

type GraphModel = BuiltGraph & { availableNodeCount: number };

export function graphNodeLabel(
  node: Pick<GNode, 'kind' | 'label' | 'remark'>,
  showRemarks: boolean,
): string {
  return node.kind !== 'self' && showRemarks ? node.remark?.trim() || node.label : node.label;
}

export { personWeight, SELF_ID } from './graphPeople';
const GROUP_HUB_MAX_DISTANCE = 165;
const GROUP_HUB_BASE_STRENGTH = 0.12;

// Avatars are routed through the `weq-avatar://` protocol (disk-cached in the
// main process) instead of hitting the QQ CDN directly on every render. The
// graph paints 100+ tiny (10–24px) avatars at once, so request the SMALL size
// (`s=100`) — `s=0` returns the full-res original (tens–hundreds of KB each),
// which is what made first load crawl.
export function personAvatar(uin: string): string | null {
  if (!uin || uin === '0') return null;
  return cachedAvatarUrl(`https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=${uin}`);
}

export function groupAvatar(code: string): string | null {
  return code ? cachedAvatarUrl(`https://p.qlogo.cn/gh/${code}/${code}/100`) : null;
}

/**
 * Group-node radius from my member level — same saturating shape as
 * {@link radiusByIntimacy} (group levels run in the tens, so a smaller scale).
 */
function radiusByLevel(level: number): number {
  const MIN_R = 17;
  const MAX_R = 31;
  const SCALE = 60;
  const t = 1 - Math.exp(-Math.max(level, 0) / SCALE);
  return MIN_R + t * (MAX_R - MIN_R);
}

function buildPeople(data: RelationGraphData, settings: GraphSettings): GraphModel {
  const { nodes, groups, availableNodeCount } = preparePeople(data, settings);
  const edges: GEdge[] = [];
  forEachIntersection(groups, settings.minCommon, (i, j, weight) => {
    edges.push({
      source: nodes[i].id,
      target: nodes[j].id,
      weight,
      dist: peopleLinkDistance(weight),
    });
  });
  const communityCount = detectCommunities(nodes, edges);
  for (const [i, node] of nodes.entries()) {
    const weight = groups[i].length;
    edges.push({
      source: SELF_ID,
      target: node.id,
      weight,
      ...peopleSelfLink(node.weight, weight, settings.intimacyPull),
    });
  }
  nodes.push(makeSelfNode(data.selfUin));
  for (const node of nodes) node.avatarUrl = personAvatar(node.uin ?? '');
  return { nodes, edges, communityCount, availableNodeCount };
}

/** Group mode: one node per group, edges = members shared between two groups. */
function buildGroups(data: RelationGraphData, settings: GraphSettings): GraphModel {
  const allow = allowedGroupPredicate(settings);
  const groups = data.groups.filter((g) => allow(g.code));
  groups.sort((a, b) => b.sharedCount - a.sharedCount);
  const top = groups.slice(0, settings.nodeLimit);
  const membersByGroup = new Map(top.map((g) => [g.code, [] as number[]]));

  const nodes: GNode[] = top.map((g) => ({
    id: g.code,
    kind: 'group',
    label: g.name || g.code,
    remark: g.remark,
    avatarUrl: groupAvatar(g.code),
    community: 0,
    weight: g.sharedCount,
    radius: settings.groupLevelSize
      ? radiusByLevel(g.myLevel)
      : radiusBySqrt(g.sharedCount, 8, 17, 29),
    code: g.code,
    memberCount: g.memberCount,
    sharedCount: g.sharedCount,
    myLevel: g.myLevel,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    fx: null,
    fy: null,
  }));

  data.nodes.forEach((person, i) => {
    for (const code of person.groupCodes) membersByGroup.get(code)?.push(i);
  });

  const edges: GEdge[] = [];
  const groupsWithOverlap = new Set<string>();
  forEachIntersection([...membersByGroup.values()], settings.minCommon, (i, j, weight) => {
    const source = top[i].code;
    const target = top[j].code;
    groupsWithOverlap.add(source);
    groupsWithOverlap.add(target);
    edges.push({ source, target, weight, dist: 220 / Math.sqrt(weight) });
  });

  const communityCount = detectCommunities(nodes, edges);

  // 孤立群靠「我」的连线收拢；已有群间连线时减弱这股拉力，给圈子之间留出空间。
  const self = makeSelfNode(data.selfUin);
  self.avatarUrl = personAvatar(data.selfUin);
  for (const g of top) {
    let dist: number;
    let strength = GROUP_HUB_BASE_STRENGTH;
    if (settings.groupLevelPull) {
      const t = 1 - Math.exp(-Math.max(g.myLevel, 0) / 60);
      dist = GROUP_HUB_MAX_DISTANCE - t * (GROUP_HUB_MAX_DISTANCE - 80);
      strength += t * 0.1;
    } else {
      dist = clamp(380 / Math.sqrt(g.sharedCount), 64, GROUP_HUB_MAX_DISTANCE);
    }
    if (groupsWithOverlap.has(g.code)) strength *= 0.5;
    edges.push({ source: SELF_ID, target: g.code, weight: g.sharedCount, dist, strength });
  }
  nodes.push(self);

  return { nodes, edges, communityCount, availableNodeCount: groups.length };
}

export function buildGraph(
  data: RelationGraphData | undefined,
  settings: GraphSettings,
): GraphModel {
  if (!data) return { nodes: [], edges: [], communityCount: 0, availableNodeCount: 0 };
  return settings.mode === 'groups' ? buildGroups(data, settings) : buildPeople(data, settings);
}

/* ──────────────────────────────────────────────────────────────────────
 * 群成员重合模型（和弦图 / 重叠矩阵共用）
 *
 * 数据源与力图的群模式完全一致：`nodes[].groupCodes` 就是「某个人在哪些群」，
 * 两个人同时出现在 A、B 两群，A↔B 的重合就 +1。这里只把它整理成两张图都直接
 * 好用的形状，不再重扫数据库、也不单独再算一套。
 * ──────────────────────────────────────────────────────────────────── */

/** 一个群在重合图里的位置（已按当前排序裁到前 N）。 */
export interface OverlapGroup {
  code: string;
  name: string;
  /** 群总人数（来自 groupDetail；缺数据时为 0）。 */
  memberCount: number;
  /** 参与本次计算的成员数（= 所有选中群里出现过的人数，用于算重合率）。 */
  poolSize: number;
  /** 与其它群的共同成员总量。 */
  overlapSum: number;
  avatarUrl: string | null;
}

export interface OverlapPair {
  a: string;
  b: string;
  /** 两个群共同成员的人数。 */
  weight: number;
  /** 共同成员 ÷ 较小群（重合率 0–1）。 */
  ratio: number;
}

export interface OverlapModel {
  groups: OverlapGroup[];
  pairs: OverlapPair[];
  /** 去掉阈值后的最大值（色阶 / 线宽的上限），至少 1。 */
  maxWeight: number;
  /** 所有选中群里出现过的人数（按人去重）。 */
  totalPeople: number;
}

/**
 * 按当前设置构建重合模型。`overlapDirection === 'small'` 时阈值是上限
 * （只留下「几乎不重合」的群对，用来找「你们可能该认识一下」的圈子）。
 */
export function buildOverlapModel(
  data: RelationGraphData | undefined,
  settings: GraphSettings,
): OverlapModel {
  const empty: OverlapModel = {
    groups: [],
    pairs: [],
    maxWeight: 1,
    totalPeople: 0,
  };
  if (!data) return empty;

  const allow = allowedGroupPredicate(settings);
  const groupMeta = new Map(data.groups.map((g) => [g.code, g]));

  // 1) 每个人的群列表先过白/黑名单，只用名单里的群参与共现。
  const people = data.nodes
    .map((n) => n.groupCodes.filter(allow))
    .filter((codes) => codes.length > 0);

  // 每人给所在群的重合总量贡献「群数 - 1」，无需先展开所有群对。
  const poolByGroup = new Map<string, number>();
  const overlapSum = new Map<string, number>();
  for (const codes of people) {
    for (const code of codes) {
      poolByGroup.set(code, (poolByGroup.get(code) ?? 0) + 1);
      overlapSum.set(code, (overlapSum.get(code) ?? 0) + codes.length - 1);
    }
  }

  let codes = [...poolByGroup.keys()];
  const sort = settings.overlapSort;
  codes.sort((a, b) => {
    if (sort === 'name') {
      const nameA = groupMeta.get(a)?.name ?? a;
      const nameB = groupMeta.get(b)?.name ?? b;
      return nameA.localeCompare(nameB, 'zh');
    }
    if (sort === 'size') {
      return (groupMeta.get(b)?.memberCount ?? 0) - (groupMeta.get(a)?.memberCount ?? 0);
    }
    return (overlapSum.get(b) ?? 0) - (overlapSum.get(a) ?? 0);
  });
  codes = codes.slice(0, settings.overlapGroupLimit);
  const keep = new Set(codes);

  let totalPeople = 0;
  for (const codesOfPerson of people) {
    if (codesOfPerson.some((code) => keep.has(code))) totalPeople += 1;
  }

  const groups: OverlapGroup[] = codes.map((code) => {
    const meta = groupMeta.get(code);
    return {
      code,
      name: meta?.name || code,
      memberCount: meta?.memberCount ?? 0,
      poolSize: poolByGroup.get(code) ?? 0,
      overlapSum: overlapSum.get(code) ?? 0,
      avatarUrl: groupAvatar(code),
    };
  });

  const minKeep = Math.max(1, settings.overlapThreshold);
  const pairs: OverlapPair[] = [];
  // 仅对已选中的 K 个群计数；小重叠模式的零交集直接从矩阵读取。
  const selected = new Map(codes.map((code, i) => [code, i]));
  const counts = new Uint32Array(codes.length * codes.length);
  const members = codes.map(() => [] as number[]);
  people.forEach((memberships, person) => {
    for (const code of memberships) {
      const index = selected.get(code);
      if (index !== undefined) members[index].push(person);
    }
  });
  forEachIntersection(members, 1, (i, j, weight) => {
    counts[i * codes.length + j] = weight;
  });
  let maxWeight = 1;
  for (let i = 0; i < codes.length; i++) {
    for (let j = i + 1; j < codes.length; j++) {
      const weight = counts[i * codes.length + j];
      if (
        settings.overlapDirection === 'small'
          ? weight > settings.overlapThreshold
          : weight < minKeep
      )
        continue;
      // 群对 ID 始终使用 code 顺序，不随显示排序变化。
      const [a, b] = codes[i] < codes[j] ? [codes[i], codes[j]] : [codes[j], codes[i]];
      const smaller = Math.min(poolByGroup.get(a) ?? 0, poolByGroup.get(b) ?? 0);
      pairs.push({ a, b, weight, ratio: smaller > 0 ? weight / smaller : 0 });
      maxWeight = Math.max(maxWeight, weight);
    }
  }

  return { groups, pairs, maxWeight, totalPeople };
}

/**
 * Weighted label-propagation community detection — assigns each node a
 * community id (0..k-1) by repeatedly adopting the strongest neighbour label.
 * Cheap and good enough for coloured clustering of a few hundred nodes.
 */
function detectCommunities(nodes: GNode[], edges: GEdge[]): number {
  if (nodes.length === 0) return 0;
  const adj = new Map<string, Array<{ id: string; w: number }>>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    adj.get(e.source)?.push({ id: e.target, w: e.weight });
    adj.get(e.target)?.push({ id: e.source, w: e.weight });
  }

  const label = new Map<string, number>();
  nodes.forEach((n, i) => {
    label.set(n.id, i);
  });

  for (let iter = 0; iter < 10; iter++) {
    let changed = false;
    for (const n of nodes) {
      const neighbours = adj.get(n.id);
      if (!neighbours || neighbours.length === 0) continue;
      const score = new Map<number, number>();
      for (const nb of neighbours) {
        const l = label.get(nb.id)!;
        score.set(l, (score.get(l) ?? 0) + nb.w);
      }
      let best = label.get(n.id)!;
      let bestScore = -1;
      for (const [l, s] of score) {
        if (s > bestScore || (s === bestScore && l < best)) {
          best = l;
          bestScore = s;
        }
      }
      if (best !== label.get(n.id)) {
        label.set(n.id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const remap = new Map<number, number>();
  let k = 0;
  for (const n of nodes) {
    const l = label.get(n.id)!;
    if (!remap.has(l)) remap.set(l, k++);
    n.community = remap.get(l)!;
  }
  return k;
}

/** A pleasant categorical palette for communities (cycled if exceeded). */
export const COMMUNITY_COLORS = [
  '#0099ff',
  '#36c08f',
  '#f6a23c',
  '#ef6f6c',
  '#9b6dff',
  '#2bb6d6',
  '#e072b8',
  '#7e8bd9',
  '#5bbf6a',
  '#d98c4a',
];

export function communityColor(community: number): string {
  return COMMUNITY_COLORS[community % COMMUNITY_COLORS.length];
}
