// @ts-nocheck
// Build the rendered graph (nodes + edges + communities) from the raw relation
// data and the current control-panel settings. Pure, no React / canvas.

import { cachedAvatarUrl } from '../../lib/avatarCache';
import { detectCommunities } from './graphCommunities';
import { buildGroups } from './graphGroups';
import {
  allowedGroupPredicate,
  makeSelfNode,
  peopleLinkDistance,
  peopleSelfLink,
  preparePeople,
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
      ...peopleSelfLink(weight),
    });
  }
  nodes.push(makeSelfNode(data.selfUin));
  for (const node of nodes) node.avatarUrl = personAvatar(node.uin ?? '');
  return { nodes, edges, communityCount, availableNodeCount };
}

export function buildGraph(
  data: RelationGraphData | undefined,
  settings: GraphSettings,
): GraphModel {
  if (!data) return { nodes: [], edges: [], communityCount: 0, availableNodeCount: 0 };
  if (settings.mode !== 'groups') return buildPeople(data, settings);
  const graph = buildGroups(data, settings);
  for (const node of graph.nodes) {
    node.avatarUrl = node.kind === 'self' ? personAvatar(data.selfUin) : groupAvatar(node.id);
  }
  return graph;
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
