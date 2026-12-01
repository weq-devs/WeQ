import { detectCommunities } from './graphCommunities';
import { allowedGroupPredicate, clamp, makeSelfNode, radiusBySqrt, SELF_ID } from './graphPeople';
import { forEachIntersection } from './intersections';
import type { GEdge, GNode, GraphSettings, RawGroup, RelationGraphData } from './types';

export type GroupGraphInput = Pick<RelationGraphData, 'selfUin' | 'groups'> & {
  nodes: Array<Pick<RelationGraphData['nodes'][number], 'groupCodes'>>;
};

const GROUP_HUB_MAX_DISTANCE = 165;
const GROUP_HUB_BASE_STRENGTH = 0.12;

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

export function rankGroups(
  data: Pick<GroupGraphInput, 'groups'>,
  settings: Pick<GraphSettings, 'groupFilterMode' | 'groupFilter'>,
) {
  const allow = allowedGroupPredicate(settings);
  return data.groups
    .filter((group) => allow(group.code))
    .sort((a, b) => b.sharedCount - a.sharedCount);
}

export function makeGroupNode(g: RawGroup, groupLevelSize: boolean): GNode {
  return {
    id: g.code,
    kind: 'group',
    label: g.name || g.code,
    remark: g.remark,
    avatarUrl: null,
    community: 0,
    weight: g.sharedCount,
    radius: groupLevelSize ? radiusByLevel(g.myLevel) : radiusBySqrt(g.sharedCount, 8, 17, 29),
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
  };
}

export function groupSelfLink(sharedCount: number, hasOverlap: boolean) {
  return {
    dist: clamp(380 / Math.sqrt(sharedCount), 64, GROUP_HUB_MAX_DISTANCE),
    strength: hasOverlap ? GROUP_HUB_BASE_STRENGTH * 0.5 : GROUP_HUB_BASE_STRENGTH,
  };
}

export function groupLinkDistance(weight: number) {
  return 220 / Math.sqrt(weight);
}

export function groupMemberRows(data: Pick<GroupGraphInput, 'nodes'>, groups: RawGroup[]) {
  const membersByGroup = new Map(groups.map((group) => [group.code, [] as number[]]));
  if (groups.length > 1) {
    data.nodes.forEach((person, i) => {
      for (const code of person.groupCodes) membersByGroup.get(code)?.push(i);
    });
  }
  return [...membersByGroup.values()];
}

/** Group mode: one node per group, edges = members shared between two groups. */
export function buildGroups(data: GroupGraphInput, settings: GraphSettings) {
  const groups = rankGroups(data, settings);
  const top = groups.slice(0, settings.nodeLimit);
  const nodes = top.map((group) => makeGroupNode(group, settings.groupLevelSize));
  const edges: GEdge[] = [];
  const groupsWithOverlap = new Set<string>();
  forEachIntersection(groupMemberRows(data, top), settings.minCommon, (i, j, weight) => {
    const source = top[i]!.code;
    const target = top[j]!.code;
    groupsWithOverlap.add(source);
    groupsWithOverlap.add(target);
    edges.push({ source, target, weight, dist: groupLinkDistance(weight) });
  });

  const communityCount = detectCommunities(nodes, edges);

  // 孤立群靠「我」的连线收拢；已有群间连线时减弱这股拉力，给圈子之间留出空间。
  const self = makeSelfNode(data.selfUin);
  for (const g of top) {
    edges.push({
      source: SELF_ID,
      target: g.code,
      weight: g.sharedCount,
      ...groupSelfLink(g.sharedCount, groupsWithOverlap.has(g.code)),
    });
  }
  nodes.push(self);

  return { nodes, edges, communityCount, availableNodeCount: groups.length };
}
