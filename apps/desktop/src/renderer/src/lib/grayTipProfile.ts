import { createContext } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { profileTargetUser, type ProfileTarget } from './profileNavigation';
import { selfIdentityValues } from './selfIdentity';

/** 复用会话已批量读取的本地昵称与备注。 */
export const GrayTipNamesContext = createContext<ReadonlyMap<string, string> | null>(null);

/** 群头衔通知实测用 url/jp=5 指定个人资料，param[0] 装的是 QQ 号。 */
export function grayTipJsonPersonParam(item: { type?: string; jp?: string; param?: unknown }) {
  const identity = Array.isArray(item.param) ? item.param[0] : undefined;
  if (typeof identity !== 'string') return '';
  if (item.type === 'qq') return identity;
  if (item.type !== 'url') return '';
  return identity.startsWith('u_') || (item.jp === '5' && /^[1-9]\d{4,19}$/.test(identity))
    ? identity
    : '';
}

/** 人名按全部身份别名精确匹配；UID、QQ 号占位不能挡住后面的可读昵称。 */
export function createGrayTipNameResolver(
  conversation?: Conversation,
  message?: Message,
  user?: User,
  fallbackNames?: ReadonlyMap<string, string> | null,
) {
  const people = [
    ...(conversation?.type === 'group'
      ? conversation.members
      : conversation?.type === 'direct'
        ? [conversation.otherUser]
        : []),
    ...(message?.sender ? [message.sender] : []),
  ];
  const byIdentity = new Map<string, User>();
  for (const person of people) {
    for (const identity of selfIdentityValues(person)) {
      if (!byIdentity.has(identity)) byIdentity.set(identity, person);
    }
  }
  const self = new Set(selfIdentityValues(user));
  return (identities: readonly string[], labels: readonly string[]): string => {
    const names = identities.flatMap((identity) => {
      const person = byIdentity.get(identity);
      return person ? [person.displayName, person.username] : [];
    });
    const selfName = identities.some((identity) => self.has(identity)) ? user?.displayName : '';
    const profiles = fallbackNames ? identities.map((identity) => fallbackNames.get(identity)) : [];
    const candidates = [...names, ...labels, selfName, ...profiles]
      .map((value) => value?.trim() || '')
      .filter(Boolean);
    return (
      candidates.find(
        (value) => !value.startsWith('u_') && !/^\d+$/.test(value) && !identities.includes(value),
      ) ||
      candidates.find((value) => /^\d+$/.test(value)) ||
      candidates[0] ||
      identities.find(Boolean) ||
      ''
    );
  };
}

/** 同一人可在同条灰条里重复出现，按身份内的出现次数区分，不依赖全局数组位置。 */
export function createGrayTipPersonKey() {
  const occurrences = new Map<string, number>();
  return (identities: readonly unknown[], name: string) => {
    const base = JSON.stringify(identities.some(Boolean) ? identities : [name]);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return `${base}:${occurrence}`;
  };
}

/** 只合并节点的明确身份与精确命中的成员资料，不拿昵称或行发送者补空身份。 */
export function grayTipProfileTarget(
  identities: readonly unknown[],
  name: string,
  conversation?: Conversation,
  message?: Message,
  user?: User,
): ProfileTarget | undefined {
  const keys = identities
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(
      (identity) =>
        Boolean(profileTargetUser({ identity, name })) ||
        (identity.startsWith('self:') &&
          selfIdentityValues(user).includes(identity) &&
          Boolean(profileTargetUser({ identity: identity.slice(5), name }))),
    );
  if (!keys.length) return;
  const people = [
    ...(conversation?.type === 'group'
      ? conversation.members
      : conversation?.type === 'direct'
        ? [conversation.otherUser]
        : []),
    ...(user ? [user] : []),
    ...(message?.sender ? [message.sender] : []),
  ];
  const values = (person: User) => [
    ...selfIdentityValues(person),
    ...('uin' in person && typeof person.uin === 'string' ? [person.uin] : []),
  ];
  const matches = people.filter((person) => values(person).some((value) => keys.includes(value)));
  const users = [...keys, ...matches.flatMap(values)]
    .map((identity) => profileTargetUser({ identity, name }))
    .filter((person) => person !== null);
  const uids = new Set(users.map((person) => person.id).filter(Boolean));
  const uins = new Set(
    users.filter((person) => person.identityLabel === 'QQ').map((person) => person.identityValue),
  );
  if (uids.size > 1 || uins.size > 1) return;
  const identity = [...uids][0] || [...uins][0];
  if (!identity) return;
  const code =
    conversation?.type === 'group' ? conversation.group.identityValue || conversation.id : '';
  return {
    identity,
    uin: [...uins][0],
    name,
    avatarUrl: matches[0]?.avatarUrl,
    ...(conversation?.type === 'group' && /^[1-9]\d*$/.test(code)
      ? {
          group: { code, name: conversation.group.name },
          member: conversation.members.find((person) =>
            values(person).some((value) => keys.includes(value)),
          ),
        }
      : {}),
  };
}
