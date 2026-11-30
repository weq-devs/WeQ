import { formatDate, formatUnixTime, preciseTimeFormatter } from '@weq/time';
import type { ContactMetric, ContactMetricRows } from '@weq/service';
import { profileTimeText } from '@weqbot/protocol/profile-values';
import {
  isNonPersonalContact,
  isPersonalContactMetric,
} from '../../../shared/contact_metric_policy';
import type { Contact, GroupConversation } from '../im-template/template/types';
import { displayGroupName, displayUserName } from '../im-template/template/user';
import { birthRangeText, contactBirthdayText, contactBirth } from './contactBirth';
import {
  directoryNumber,
  friendDirectoryNumber,
  type FriendSort,
  type GroupSort,
  type DirectoryRows,
} from './contactListOrder';

type SortDetail = { text: string; title?: string; qqLevel?: number };
type MetricCell = NonNullable<ContactMetricRows[string][ContactMetric]> & { partial?: boolean };
const numbers = new Intl.NumberFormat('zh-CN');

function dateLabel(milliseconds: number) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) return null;
  return formatDate(date);
}
function numericValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
function metricDetail(
  label: string,
  cell: MetricCell | undefined,
  format: (value: MetricCell['value']) => string | null,
): SortDetail {
  const text = format(cell?.value);
  if (text === null)
    return {
      text: `${label}${cell?.partial ? '补齐中' : cell?.state === 'failed' ? '读取失败' : cell?.state === 'ready' ? '未提供' : '未读取'}`,
      title: cell?.error,
    };
  const updatedAt = cell?.updatedAt;
  const title = [
    cell?.partial
      ? '本地时间仍在逐步补齐'
      : cell?.state === 'stale'
        ? '缓存已过期'
        : cell?.state === 'failed'
          ? '上次更新失败'
          : '',
    updatedAt && dateLabel(updatedAt)
      ? `更新于 ${preciseTimeFormatter.format(updatedAt)}（北京时间）`
      : '',
  ]
    .filter(Boolean)
    .join('；');
  return { text, title: title || undefined };
}
function countDetail(label: string, value: unknown, unit = '') {
  const number = numericValue(value);
  return number === null ? null : `${label}：${numbers.format(number)}${unit}`;
}
function maxSeqDetail(cell: MetricCell | undefined, emptyText: string): SortDetail {
  if (cell?.state === 'ready' && cell.value === undefined) return { text: emptyText };
  return metricDetail('最大 seq', cell, (value) => {
    const seq = typeof value === 'string' ? directoryNumber(value) : null;
    return seq ? `最大 seq：${numbers.format(BigInt(seq))}` : null;
  });
}

export function friendDirectoryTitle(contact: Contact, sort: FriendSort) {
  if (sort === 'nick') return contact.nick?.trim() || '昵称未读取';
  if (sort === 'remark')
    return contact.remark?.trim() || contact.nick?.trim() || displayUserName(contact);
  return displayUserName(contact);
}

export function groupDirectoryTitle(
  group: GroupConversation['group'],
  sort: GroupSort,
  rawNames?: ReadonlyMap<string, string>,
) {
  if (sort !== 'name') return displayGroupName(group);
  const name = rawNames?.has(group.id)
    ? rawNames.get(group.id)
    : group.unnamed || group.name === group.id
      ? undefined
      : group.name;
  return name?.trim() || '群名未读取';
}

function birthDetail(contact: Contact): SortDetail {
  const birth = contactBirth(contact);
  const date = contactBirthdayText(birth);
  const age = birth.age === null ? '' : `${birth.age} 岁`;
  return {
    text: date ? (age ? `${date}（${age}）` : date) : age || '生日与年龄未读取',
    title: birthRangeText(birth) ?? undefined,
  };
}

export function friendSortDetail(
  contact: Contact,
  sort: FriendSort,
  rows: DirectoryRows,
): SortDetail | null {
  if (sort === 'maxSeq') {
    if (contact.identityLabel === '设备' || contact.clone) return { text: '最大 seq 不适用' };
    return maxSeqDetail(rows[`friend:${contact.id}`]?.maxSeq, '无本地私聊消息序号');
  }
  if (
    (contact.identityLabel === '设备' || contact.clone) &&
    ['energy', 'affinity', 'lastMessageAt'].includes(sort)
  )
    return {
      text: `${{ energy: 'QQ 能量值', affinity: 'AI 好感度', lastMessageAt: '私聊联系时间' }[sort as 'energy' | 'affinity' | 'lastMessageAt']}不适用`,
    };
  if (isPersonalContactMetric(sort) && isNonPersonalContact(contact)) return null;
  if (sort === 'remark' || sort === 'nick') return null;
  if (sort === 'sigUpdateTime') {
    const time = profileTimeText(contact.sigUpdateTime);
    return {
      text: time ? `签名更新于 ${time}` : '签名更新时间未记录',
      title: time ? '北京时间' : undefined,
    };
  }
  if (sort === 'uin') {
    const number = friendDirectoryNumber(contact);
    return { text: number ? `QQ 号：${number}` : 'QQ 号未读取' };
  }
  if (sort === 'age' || sort === 'birthday') return birthDetail(contact);
  if (sort === 'intimacy') {
    const intimacy = numericValue(contact.intimacy);
    return {
      text:
        intimacy !== null && intimacy > 0 ? `亲密度：${numbers.format(intimacy)}` : '亲密度未读取',
    };
  }
  if (sort === 'lastMessageAt') {
    const cell = rows[`friend:${contact.id}`]?.lastMessageAt;
    if (cell?.state === 'ready' && cell.value === undefined) return { text: '无本地私聊消息记录' };
    return metricDetail('最近联系时间', cell, (value) =>
      typeof value === 'number' && value > 0 ? profileTimeText(value) : null,
    );
  }
  const cell =
    rows[`friend:${contact.identityValue}`]?.[sort]?.value != null
      ? rows[`friend:${contact.identityValue}`]?.[sort]
      : (rows[`friend:${contact.id}`]?.[sort] ?? rows[`friend:${contact.identityValue}`]?.[sort]);
  if (sort === 'affinity' && cell?.value === undefined) return { text: 'AI 好感度未分析' };
  if (sort === 'addedAt')
    return metricDetail('添加时间', cell, (value) =>
      typeof value === 'number' && value > 0 ? formatUnixTime(value) || null : null,
    );
  const label = {
    level: 'QQ 等级',
    likeCount: '获赞',
    commonFriends: '共同好友',
    commonGroups: '共同群聊',
    energy: 'QQ 能量值',
    affinity: 'AI 好感度',
  }[sort];
  const detail = metricDetail(label, cell, (value) =>
    countDetail(
      label,
      sort === 'commonGroups' && Array.isArray(value) ? value.length : value,
      sort === 'commonFriends' ? ' 人' : sort === 'commonGroups' ? ' 个' : '',
    ),
  );
  const qqLevel = sort === 'level' ? numericValue(cell?.value) : null;
  return qqLevel === null ? detail : { ...detail, qqLevel };
}

export function groupSortDetail(
  group: GroupConversation['group'],
  sort: GroupSort,
  rows: DirectoryRows,
): SortDetail | null {
  if (sort === 'remark' || sort === 'name') return null;
  if (sort === 'groupCode') {
    const number = directoryNumber(group.identityValue);
    return { text: number ? `群号：${number}` : '群号未读取' };
  }
  if (sort === 'memberCount')
    return {
      text: group.memberCount > 0 ? `${numbers.format(group.memberCount)} 位成员` : '人数未读取',
    };
  if (sort === 'createTime') {
    const date = dateLabel(Date.parse(group.createTime ?? ''));
    return { text: date ? `创建于 ${date}` : '创建时间未读取' };
  }
  if (sort === 'maxSeq') return maxSeqDetail(rows[`group:${group.id}`]?.maxSeq, '无本地群消息序号');
  if (sort === 'lastMessageAt' || sort === 'lastSpokeAt' || sort === 'joinedAt') {
    const label = {
      lastMessageAt: '最近消息',
      lastSpokeAt: '我最近发言',
      joinedAt: '我的入群时间',
    }[sort];
    const cell = rows[`group:${group.id}`]?.[sort];
    if (sort !== 'joinedAt' && cell?.state === 'ready' && cell.value === undefined)
      return { text: sort === 'lastSpokeAt' ? '无本地本人发言记录' : '无本地群消息记录' };
    return metricDetail(label, cell, (value) =>
      typeof value === 'number' && value > (sort === 'joinedAt' ? 1 : 0)
        ? profileTimeText(value)
        : null,
    );
  }
  return metricDetail(
    sort === 'friendCount' ? '群内好友数' : '活跃度',
    rows[`group:${group.id}`]?.[sort],
    (value) => {
      const number = numericValue(value);
      if (number === null) return null;
      return sort === 'friendCount'
        ? `群内好友：${numbers.format(number)} / ${group.memberCount > 0 ? numbers.format(group.memberCount) : '未知'} 人`
        : `活跃度：${numbers.format(number)}`;
    },
  );
}
