import type { GNode, GraphSettings, RawNode, RelationGraphData } from './types';

export type PeopleGraphInput = Pick<RelationGraphData, 'nodes' | 'selfUin'>;

/** 含「我」的连线在共同群连线之后，位置与成员下标一一对应。 */
export const SELF_ID = '__self__';
const SELF_RADIUS = 26;

/** Friends carry a base intimacy of 100; non-friends a flat 80 (weight model). */
const NON_FRIEND_WEIGHT = 80;
const FRIEND_BASE_WEIGHT = 100;

/** Per-person importance weight (friend base 100, non-friend ~80). */
export function personWeight(node: Pick<RawNode, 'isFriend' | 'intimacy'>): number {
  if (node.isFriend) return Math.max(node.intimacy || 0, FRIEND_BASE_WEIGHT);
  return NON_FRIEND_WEIGHT;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Avatar radius from intimacy weight — a saturating exponential (1 − e^−x):
 * grows fast at low intimacy then flattens to a capped maximum, so a few very
 * close friends don't dwarf everyone. Avatars are kept small overall.
 */
function radiusByIntimacy(weight: number): number {
  const MIN_R = 10;
  const MAX_R = 24;
  const SCALE = 420;
  const t = 1 - Math.exp(-weight / SCALE);
  return MIN_R + t * (MAX_R - MIN_R);
}

export function radiusBySqrt(value: number, divisor: number, min: number, max: number): number {
  const t = Math.min(Math.sqrt(Math.max(value, 0)) / divisor, 1);
  return min + t * (max - min);
}

/** Which group codes are allowed under the current white/black-list filter. */
export function allowedGroupPredicate(settings: GraphSettings): (code: string) => boolean {
  if (settings.groupFilterMode === 'all' || settings.groupFilter.length === 0) {
    return () => true;
  }
  const set = new Set(settings.groupFilter);
  return settings.groupFilterMode === 'whitelist'
    ? (code) => set.has(code)
    : (code) => !set.has(code);
}

export function makeSelfNode(selfUin: string): GNode {
  return {
    id: SELF_ID,
    kind: 'self',
    label: '我',
    avatarUrl: null,
    community: 0,
    weight: 0,
    radius: SELF_RADIUS,
    uin: selfUin,
    isFriend: true,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    fx: null,
    fy: null,
  };
}

export function preparePeople(data: PeopleGraphInput, settings: GraphSettings) {
  const allow = allowedGroupPredicate(settings);

  const prepared: Array<{ raw: RawNode; groups: string[] }> = [];
  for (const raw of data.nodes) {
    if (settings.friendsOnly && !raw.isFriend) continue;
    const groups = raw.groupCodes.filter(allow);
    if (groups.length === 0) continue;
    prepared.push({ raw, groups });
  }

  prepared.sort((a, b) => b.groups.length - a.groups.length);
  const top = prepared.slice(0, settings.nodeLimit);

  const nodes: GNode[] = top.map((p) => {
    const intimacyWeight = personWeight(p.raw);
    return {
      id: p.raw.uid,
      kind: 'person',
      label: p.raw.nick || p.raw.card || p.raw.uin || p.raw.uid,
      remark: p.raw.remark,
      avatarUrl: null,
      community: 0,
      weight: intimacyWeight,
      radius: settings.intimacySize
        ? radiusByIntimacy(intimacyWeight)
        : radiusBySqrt(p.groups.length, 6, 9, 18),
      uin: p.raw.uin,
      isFriend: p.raw.isFriend,
      intimacy: p.raw.intimacy,
      groupCount: p.raw.groupCount,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: null,
      fy: null,
    };
  });

  return { nodes, groups: top.map((person) => person.groups), availableNodeCount: prepared.length };
}

export function peopleSelfLink(weight: number, shared: number, intimacyPull: boolean) {
  if (!intimacyPull) return { dist: clamp(360 / Math.sqrt(shared), 60, 360), strength: 0.006 };
  const t = 1 - Math.exp(-weight / 600);
  return { dist: 340 - t * 260, strength: 0.02 + t * 0.16 };
}

export function peopleLinkDistance(shared: number) {
  return 200 / Math.sqrt(shared);
}
