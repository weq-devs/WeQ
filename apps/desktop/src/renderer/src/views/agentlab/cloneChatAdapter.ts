import type { Conversation, GroupMember, Message, User } from '../../im-template/template/types';
import { qqAvatarUrl } from '../../components/QqAvatar.shared';
import { parseMessageParts } from '../../im-template/template/emojiPacks';
import { tokenToElement } from '../../im-template/template/draftElements';
import type { GeneratedContentIdentity } from '../../../../shared/content_selection';
import type { AiImageRef } from '@weq/agentlab';

/** 只投影数据，不定义另一套聊天页面或伪造 QQ 消息序号。 */
export function cloneChatUser(
  id: string,
  name: string,
  uin?: string,
  clone = false,
): User & { nick: string } {
  return {
    id: `virtual:${id}`,
    identityLabel: clone ? '克隆体' : '',
    identityValue: clone ? `virtual:${id}` : uin || `virtual:${id}`,
    username: name,
    displayName: name,
    nick: name,
    avatarUrl: uin ? qqAvatarUrl(uin) : null,
    clone,
  };
}

export function cloneChatConversation({
  target,
  viewId,
  name,
  peer,
  members = [],
}: {
  target: GeneratedContentIdentity;
  viewId: string;
  name: string;
  peer: User;
  members?: User[];
}): Conversation {
  const base = { id: viewId, generated: target, updatedAt: '', lastMessage: null };
  return target.kind === 'group'
    ? {
        ...base,
        type: 'group',
        otherUser: null,
        group: {
          id: viewId,
          identityLabel: '',
          identityValue: viewId,
          name,
          avatarUrl: null,
          announcement: null,
          memberCount: members.length,
          role: 'member',
        },
        members: members.map(
          (member): GroupMember => ({
            ...member,
            nick: member.displayName,
            role: 'member',
            joinedAt: '',
          }),
        ),
      }
    : { ...base, type: 'direct', otherUser: peer, group: null, members: [] };
}

export function cloneChatMessages(
  rows: readonly ({ id?: string; text: string; ts: number; images?: AiImageRef[] } & Pick<
    Message,
    'optimistic' | 'outgoingToHost' | 'optimisticError'
  >)[],
  conversationId: string,
  senderFor: (index: number) => User,
): Message[] {
  return rows.map((row, index) => {
    const sender = senderFor(index);
    const date = new Date(row.ts);
    return {
      id: row.id || `pending-clone:${index}`,
      generatedPending: !row.id || Boolean(row.optimistic),
      optimistic: row.optimistic,
      outgoingToHost: row.outgoingToHost,
      optimisticError: row.optimisticError,
      conversationId,
      senderId: sender.id,
      sender,
      body: row.text || (row.images?.length ? '[图片]' : ''),
      createdAt: Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString(),
    };
  });
}

/** 普通输入框的结构化文本、表情和提及转换为克隆后端当前接受的文本。 */
export function cloneChatInput(body: string, faceNames: ReadonlyMap<string, number>): string {
  return parseCloneChatInput(body, faceNames).text;
}

/** 提及 token 的目标 ID 不随改名变化，纯文字 @ 只匹配完整名称。 */
export function cloneGroupChatInput(
  body: string,
  faceNames: ReadonlyMap<string, number>,
  members: readonly { memberId: string; displayName: string }[],
): { text: string; mentions: string[] } {
  return parseCloneChatInput(body, faceNames, members);
}

function parseCloneChatInput(
  body: string,
  faceNames: ReadonlyMap<string, number>,
  members?: readonly { memberId: string; displayName: string }[],
): { text: string; mentions: string[] } {
  const names = new Map([...faceNames].map(([name, id]) => [String(id), name]));
  const byId = new Map(members?.map((member) => [`virtual:${member.memberId}`, member]));
  const mentions = new Set<string>();
  const byName = new Map<string, string[]>();
  for (const member of members ?? []) {
    const ids = byName.get(member.displayName) ?? [];
    ids.push(member.memberId);
    byName.set(member.displayName, ids);
  }
  const alternatives = [...byName.keys()]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const plainMention = alternatives.length
    ? new RegExp(`(^|[\\s\\p{P}])@(${alternatives.join('|')})(?=$|[\\s\\p{P}])`, 'gu')
    : null;
  const text = parseMessageParts(body)
    .map((part) => {
      if (part.type === 'text') {
        if (plainMention) {
          for (const match of part.value.matchAll(plainMention)) {
            for (const id of byName.get(match[2]!) ?? []) mentions.add(id);
          }
        }
        return part.value;
      }
      if (part.type === 'emoji' && part.item.kind === 'system' && !part.item.large)
        return `/${names.get(part.item.id) || part.item.name}`;
      if (part.type === 'emoji' && part.item.kind === 'unicode')
        return part.item.glyph || part.item.name;
      if (part.type === 'element') {
        const element = tokenToElement(part.raw);
        if (
          element &&
          typeof element === 'object' &&
          'kind' in element &&
          element.kind === 'at' &&
          'textContent' in element &&
          typeof element.textContent === 'string'
        ) {
          if (members) {
            const target = 'atTargetUid' in element ? element.atTargetUid : undefined;
            const member = typeof target === 'string' ? byId.get(target) : undefined;
            if (member) {
              mentions.add(member.memberId);
              return `@${member.displayName}`;
            }
          }
          return element.textContent;
        }
      }
      throw new Error('克隆会话暂不支持这种消息内容，请使用文字或系统表情。');
    })
    .join('');
  return { text, mentions: [...mentions] };
}
