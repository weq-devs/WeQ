import type { FRIEND_SORTS, FRIEND_GROUPS, GROUP_SORTS } from '@weq/service/client-preferences';
import type { Contact, Conversation } from '../im-template/template/types';
import type { ContactMetric, ContactMetricRows } from '@weq/service';
import { intimateRelationOf } from './profileRelations';
import { birthReference, contactBirth } from './contactBirth';
import { constellationFromBirthday } from './contactConstellation';
import { occupationText, profileTimeSeconds } from '@weqbot/protocol/profile-values';
import { personRelationship, type RelationshipDirectory } from './contactRelationship';
import {
  isCommonRelationshipMetric,
  isNonPersonalContact,
} from '../../../shared/contact_metric_policy';

export type DirectoryMetric =
  | ContactMetric
  | 'lastMessageAt'
  | 'lastSpokeAt'
  | 'affinity'
  | 'maxSeq';
export type DirectoryRows = Record<
  string,
  Partial<
    Record<
      DirectoryMetric,
      NonNullable<ContactMetricRows[string][ContactMetric]> & { partial?: boolean }
    >
  >
>;

/** 本地本人记录只补缺失值，不用较大的旧值覆盖协议更新后的统一指标。 */
export function withLocalGroupJoinTimes(
  rows: DirectoryRows,
  times: Record<string, number>,
): DirectoryRows {
  const result = { ...rows };
  for (const [id, value] of Object.entries(times)) {
    const key = `group:${id}`;
    const known = rows[key]?.joinedAt?.value;
    if (typeof known === 'number' && Number.isInteger(known) && known > 1 && known <= 0xffffffff)
      continue;
    if (!Number.isInteger(value) || value <= 1 || value > 0xffffffff) continue;
    result[key] = { ...rows[key], joinedAt: { value, state: 'ready', attemptedAt: 0 } };
  }
  return result;
}

export function directoryTimeSeeds(
  items: readonly Conversation[],
  selfUid?: string,
): DirectoryRows {
  const rows: DirectoryRows = {};
  for (const row of items) {
    if (row.generated) continue;
    if (row.type === 'direct' && (row.otherUser.identityLabel === '设备' || row.otherUser.clone))
      continue;
    const message = row.lastMessage;
    if (!message) continue;
    const time = message.directoryTime;
    if (typeof time !== 'number' || !Number.isFinite(time)) continue;
    if (!(time > 0)) continue;
    const key =
      row.type === 'group'
        ? `group:${row.group.id}`
        : row.type === 'direct'
          ? `friend:${row.otherUser.id}`
          : null;
    if (!key) continue;
    const cell = { value: time, state: 'stale' as const, attemptedAt: 0 };
    rows[key] = {
      lastMessageAt: cell,
      ...(selfUid && message.senderId === selfUid ? { lastSpokeAt: cell } : {}),
    };
  }
  return rows;
}

export {
  FRIEND_SORTS,
  FRIEND_GROUPS,
  GROUP_SORTS,
  GROUP_GROUPS,
} from '@weq/service/client-preferences';
export type FriendSort = keyof typeof FRIEND_SORTS;
export type FriendGrouping = keyof typeof FRIEND_GROUPS;
export type GroupSort = keyof typeof GROUP_SORTS;
export interface DirectoryPreferences {
  sort: string;
  grouping: string;
  descending: boolean;
}
export interface RegionNode {
  code: string;
  name: string;
  children: RegionNode[];
}
const collator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', {
  numeric: true,
  sensitivity: 'base',
});
const text = (value?: string | null) => value?.trim() || null;
const positive = (value?: number) =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
export function defaultDescending(sort: string) {
  return !['remark', 'nick', 'name', 'birthday', 'uin', 'groupCode'].includes(sort);
}
export function directoryNumber(value: string) {
  const number = value.trim();
  return /^[1-9]\d*$/.test(number) ? number : null;
}
export function friendDirectoryNumber(contact: Contact) {
  return contact.identityLabel === 'QQ' ? directoryNumber(contact.identityValue) : null;
}
export function metricValue(rows: DirectoryRows, id: string, metric: DirectoryMetric) {
  return rows[id]?.[metric]?.value ?? null;
}
export function friendMetric(rows: DirectoryRows, contact: Contact, metric: DirectoryMetric) {
  if (
    (metric === 'likeCount' || isCommonRelationshipMetric(metric)) &&
    isNonPersonalContact(contact)
  )
    return null;
  return (
    metricValue(rows, `friend:${contact.identityValue}`, metric) ??
    metricValue(rows, `friend:${contact.id}`, metric)
  );
}
function compareValue(a: number | string | null, b: number | string | null, descending: boolean) {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return (
    (typeof a === 'number' && typeof b === 'number'
      ? a - b
      : collator.compare(String(a), String(b))) * (descending ? -1 : 1)
  );
}
export function zodiac(month?: number, day?: number) {
  return constellationFromBirthday(month, day)?.name ?? null;
}
export function sortFriends(
  items: readonly Contact[],
  sort: FriendSort,
  descending: boolean,
  rows: DirectoryRows,
) {
  const now = birthReference();
  const births = new Map(
    sort === 'age' || sort === 'birthday'
      ? items.map((contact) => [contact, contactBirth(contact, now)] as const)
      : [],
  );
  const value = (contact: Contact): string | number | null => {
    if (
      (contact.identityLabel === '设备' || contact.clone) &&
      ['energy', 'affinity', 'lastMessageAt', 'maxSeq'].includes(sort)
    )
      return null;
    if (sort === 'remark') return text(contact.remark) ?? text(contact.nick);
    if (sort === 'nick') return text(contact.nick);
    if (sort === 'uin') return friendDirectoryNumber(contact);
    if (sort === 'age') return births.get(contact)!.ageOrder;
    if (sort === 'intimacy') return positive(contact.intimacy);
    if (sort === 'sigUpdateTime') return profileTimeSeconds(contact.sigUpdateTime);
    if (sort === 'lastMessageAt') {
      const time = friendMetric(rows, contact, sort);
      return typeof time === 'number' && time > 0 ? time : null;
    }
    if (sort === 'birthday') return births.get(contact)!.birthdayOrder;
    if (sort === 'maxSeq') {
      const seq = metricValue(rows, `friend:${contact.id}`, sort);
      return typeof seq === 'string' ? directoryNumber(seq) : null;
    }
    const result = friendMetric(rows, contact, sort);
    return Array.isArray(result) ? result.length : typeof result === 'number' ? result : null;
  };
  return items
    .map((contact) => ({
      contact,
      value: value(contact),
      age: sort === 'birthday' ? births.get(contact)!.ageOrder : null,
      inferred: births.get(contact)?.ranges.length ? 0 : 1,
      name: contact.remark || contact.nick || contact.displayName,
      id: contact.id,
    }))
    .sort(
      (a, b) =>
        compareValue(a.value, b.value, descending) ||
        a.inferred - b.inferred ||
        compareValue(a.age, b.age, descending) ||
        collator.compare(a.name, b.name) ||
        a.id.localeCompare(b.id),
    )
    .map(({ contact }) => contact);
}
type GroupRow = Extract<Conversation, { type: 'group' }>;
export function sortGroups(
  items: readonly GroupRow[],
  sort: GroupSort,
  descending: boolean,
  rows: DirectoryRows,
  rawNames?: ReadonlyMap<string, string>,
) {
  const value = ({ group }: GroupRow): string | number | null => {
    const name = rawNames?.has(group.id)
      ? text(rawNames.get(group.id))
      : group.unnamed || group.name === group.id
        ? null
        : text(group.name);
    if (sort === 'remark') return text(group.remark) ?? name;
    if (sort === 'name') return name;
    if (sort === 'groupCode') return directoryNumber(group.identityValue);
    if (sort === 'memberCount') return positive(group.memberCount);
    if (sort === 'createTime') {
      const time = Date.parse(group.createTime ?? '');
      return time > 0 ? time : null;
    }
    const result = metricValue(rows, `group:${group.id}`, sort);
    if (sort === 'maxSeq') return typeof result === 'string' ? directoryNumber(result) : null;
    if (sort === 'joinedAt' && (typeof result !== 'number' || result <= 1 || result > 0xffffffff))
      return null;
    return typeof result === 'number' ? result : null;
  };
  return items
    .map((row) => ({
      row,
      value: value(row),
      name: row.group.remark || row.group.name,
      id: row.id,
    }))
    .sort(
      (a, b) =>
        compareValue(a.value, b.value, descending) ||
        collator.compare(a.name, b.name) ||
        a.id.localeCompare(b.id),
    )
    .map(({ row }) => row);
}
export function locationGroup(ext: Contact['extInfo'], regions: RegionNode[]) {
  const country = text(ext?.country),
    province = text(ext?.province);
  const match = (nodes: RegionNode[], value: string | null) =>
    nodes.find((row) => row.code === value || row.name === value);
  const china = regions.find((row) => row.name === '中国' || row.code === '1');
  const countryNode = match(regions, country);
  const isChina =
    (countryNode === china && Boolean(china)) ||
    ['中国', '中华人民共和国', 'China', 'CN', '156', '86', '1'].includes(country ?? '');
  if (isChina || (!country && province)) {
    const node = match(china?.children ?? [], province);
    if (node) return node.name;
    if (province && !/^\d+$/.test(province)) return province;
    return '所在地未知';
  }
  if (countryNode) return countryNode.name;
  if (country && !/^\d+$/.test(country))
    return ['境外', '海外', '国外'].includes(country) ? '境外（国家未知）' : country;
  return country && country !== '0' ? '境外（国家未知）' : '所在地未知';
}
export function groupFriends(
  items: Contact[],
  basis: Exclude<FriendGrouping, 'qq' | 'none'>,
  rows: ContactMetricRows,
  regions: RegionNode[] = [],
  relationships: RelationshipDirectory | null = null,
) {
  const map = new Map<string, Contact[]>();
  const schoolIdentities = new Map<string, Set<string>>();
  const now = birthReference();
  for (const contact of items) {
    let name: string;
    switch (basis) {
      case 'type': {
        const relation = personRelationship(contact, relationships);
        name =
          relation === 'self'
            ? '我自己'
            : contact.identityLabel === '设备'
              ? '我的设备'
              : contact.kind === 'bot'
                ? '机器人'
                : relation === 'friend'
                  ? '当前好友'
                  : relation === 'nonfriend'
                    ? '非好友'
                    : '关系待确认';
        break;
      }
      case 'source': {
        const source = friendMetric(rows, contact, 'source');
        const groupCode = friendMetric(rows, contact, 'sourceGroup');
        const wording = typeof source === 'string' ? source.trim() : '';
        const fromGroup =
          (typeof groupCode === 'string' && /^[1-9]\d*$/.test(groupCode)) ||
          /QQ\s*群|群聊|群号/i.test(wording);
        name = fromGroup ? 'QQ 群' : wording || '添加来源未知';
        break;
      }
      case 'school': {
        const cached = friendMetric(rows, contact, 'schools');
        const schools = [
          ...new Set(
            [
              contact.extInfo?.school,
              ...(Array.isArray(cached)
                ? cached.filter((item): item is string => typeof item === 'string')
                : []),
            ]
              .map((item) => item?.trim())
              .filter((item): item is string => Boolean(item)),
          ),
        ];
        for (const school of schools.length ? schools : ['学校未知']) {
          const list = map.get(school) ?? [];
          const seen = schoolIdentities.get(school) ?? new Set<string>();
          if (!seen.has(contact.id)) list.push(contact);
          seen.add(contact.id);
          schoolIdentities.set(school, seen);
          map.set(school, list);
        }
        continue;
      }
      case 'birthYear':
        {
          const birth = contactBirth(contact, now);
          const year = birth.year ?? birth.inferredYear;
          name = year !== null && year <= now.year ? `${year} 年` : '出生年份未知';
        }
        break;
      case 'constellation':
        name = contactBirth(contact, now).constellation?.name ?? '星座未知';
        break;
      case 'gender':
        name = contact.gender === 1 ? '男' : contact.gender === 2 ? '女' : '性别未知';
        break;
      case 'occupation':
        name = occupationText(contact.extInfo?.occupation) ?? '职业未知';
        break;
      case 'location':
        name = locationGroup(contact.extInfo, regions);
        break;
      case 'relation':
        name = intimateRelationOf(contact)?.label ?? '无亲密关系';
        break;
      case 'direction': {
        const value = friendMetric(rows, contact, 'direction');
        name =
          value === 'incoming'
            ? '对方添加我'
            : value === 'outgoing'
              ? '我添加对方'
              : '添加方向未知';
        break;
      }
    }
    const list = map.get(name) ?? [];
    list.push(contact);
    map.set(name, list);
  }
  return [...map]
    .sort(([a], [b]) => {
      if (basis === 'type') {
        const types = ['我自己', '我的设备', '机器人', '当前好友', '非好友', '关系待确认'];
        return types.indexOf(a) - types.indexOf(b);
      }
      const unknownA = /未知|无亲密关系/.test(a),
        unknownB = /未知|无亲密关系/.test(b);
      return (
        Number(unknownA) - Number(unknownB) ||
        (basis === 'birthYear' ? Number.parseInt(b, 10) - Number.parseInt(a, 10) : 0) ||
        collator.compare(a, b)
      );
    })
    .map(([name, members]) => ({ id: `derived:${basis}:${name}`, name, items: members }));
}

export function groupExtendedGroups<T extends { group: { id: string } }>(
  items: T[],
  basis: 'freezeState' | 'grade',
  rows: DirectoryRows,
) {
  const grouped = new Map<number | null, T[]>();
  for (const row of items) {
    const raw = metricValue(rows, `group:${row.group.id}`, basis);
    const value = typeof raw === 'number' && raw >= 0 ? raw : null;
    const list = grouped.get(value) ?? [];
    list.push(row);
    grouped.set(value, list);
  }
  return [...grouped]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a - b))
    .map(([value, list]) => ({
      mode: `${basis}:${value ?? 'unknown'}`,
      label:
        basis === 'grade'
          ? value === null
            ? '群等级未知'
            : `群等级：${value}`
          : value === null
            ? '冻结状态未知'
            : value === 0
              ? '正常'
              : value === 1
                ? '已冻结'
                : `冻结状态：${value}`,
      items: list,
    }));
}
