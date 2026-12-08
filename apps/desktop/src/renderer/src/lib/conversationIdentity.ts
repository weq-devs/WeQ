import { ChatType, isDatalineUid, isGroupTempChatType, toChatTypeNumber } from '@weq/codec';
import type { MfTarget } from '../components/mergeForward/model';
import type { Conversation, ConversationPreference, User } from '../im-template/template/types';
import { personRelationship, type RelationshipDirectory } from './contactRelationship';

/** 设备伪 UID 和本人 QQ 号都不能拿来补全好友资料。 */
export function contactProfileIdentity(contact?: User): { uid: string; uin: string } {
  if (!contact || contact.identityLabel === '设备' || isDatalineUid(contact.id))
    return { uid: '', uin: '' };
  return {
    uid: contact.uid || (contact.id.startsWith('u_') ? contact.id : ''),
    uin: ['QQ', 'UIN'].includes(contact.identityLabel) ? contact.identityValue : '',
  };
}

export function sendTargetOf(conversation: Conversation): {
  peerType: 'c2c' | 'group';
  targetId: string;
  tempGroupCode?: string;
} | null {
  if (conversation.type === 'group')
    return { peerType: 'group', targetId: conversation.group.identityValue };
  if (conversation.type !== 'direct') return null;
  const other = conversation.otherUser;
  if (isDatalineUid(conversation.id)) return { peerType: 'c2c', targetId: conversation.id };
  const tempGroupCode = conversation.tempSourceGroupCode;
  return {
    peerType: 'c2c',
    // 临时会话只认 UID；普通私聊优先给 QQ 号，允许陌生人发第一句。
    targetId: tempGroupCode || !/^\d+$/.test(other.identityValue) ? other.id : other.identityValue,
    ...(tempGroupCode ? { tempGroupCode } : {}),
  };
}

export function normalizeGroupTempCode(code: string | number | null | undefined): string | null {
  const text = code == null ? '' : String(code).trim();
  return /^[1-9]\d*$/.test(text) ? text : null;
}

export function mergeForwardTargetOf(
  conversation: Extract<Conversation, { type: 'group' | 'direct' }>,
  groupAssistantIds?: ReadonlySet<string>,
): MfTarget {
  if (conversation.type === 'group') {
    return {
      id: conversation.id,
      kind: 'group',
      conv: conversation.group.identityValue,
      name: conversation.group.name,
      aliases: conversation.group.remark ? [conversation.group.remark] : undefined,
      avatarUrl: conversation.group.avatarUrl,
      groupAssistant: Boolean(groupAssistantIds?.has(conversation.id)),
    };
  }
  const target = sendTargetOf(conversation);
  const conv =
    target?.targetId ?? (conversation.otherUser.identityValue || conversation.otherUser.id);
  const aliases = [conversation.otherUser.username];
  if (
    conversation.otherUser.identityValue &&
    conversation.otherUser.identityValue !== conv &&
    !aliases.includes(conversation.otherUser.identityValue)
  ) {
    aliases.push(conversation.otherUser.identityValue);
  }
  return {
    id: conversation.id,
    kind: 'c2c',
    conv,
    ...(target?.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
    name: conversation.otherUser.displayName,
    aliases,
    avatarUrl: conversation.otherUser.avatarUrl,
  };
}

/**
 * 合并临时打开的会话与真实目录行：
 * - 目录行已是正式好友私聊（chatType=1）或自带来源群号时直接沿用目录行；
 * - 仅在目录行仍为未补全来源群号的临时会话时，保留发起阶段带入的来源群信息。
 */
export function mergeTemporaryConversationRow(
  existing: Conversation | undefined,
  temporary: Conversation,
  groupNameByCode: Pick<ReadonlyMap<string, string>, 'get'>,
): Conversation {
  if (!existing) return temporary;
  if (
    existing.type !== 'direct' ||
    temporary.type !== 'direct' ||
    normalizeGroupTempCode(existing.tempSourceGroupCode) ||
    toChatTypeNumber(existing.chatType ?? '') === ChatType.KCHATTYPEC2C
  ) {
    return existing;
  }
  const existingChatType =
    existing.chatType !== undefined ? toChatTypeNumber(existing.chatType) : undefined;
  const isTempLike =
    existingChatType === undefined ||
    existingChatType === ChatType.KCHATTYPEUNKNOWN ||
    existingChatType === ChatType.KCHATTYPETEMPC2CFROMUNKNOWN ||
    existingChatType === ChatType.KCHATTYPETEMPC2CFROMGROUP;
  const tempCode = normalizeGroupTempCode(temporary.tempSourceGroupCode);
  if (!isTempLike || !tempCode) return existing;
  return {
    ...existing,
    chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
    tempSourceGroupCode: tempCode,
    tempSourceGroupName: temporary.tempSourceGroupName || groupNameByCode.get(tempCode) || tempCode,
  };
}

export function resolveProfileDirectConversation(input: {
  peer: User;
  currentUser: User;
  existing?: Conversation;
  relationshipDirectory: RelationshipDirectory | null;
  profileFriendship?: { isFriend?: boolean; friendshipKnown?: boolean };
  explicitSource?: { groupCode?: string | null; groupName?: string | null };
  fallbackSource?: { groupCode?: string | null; groupName?: string | null };
  groupNameByCode: Pick<ReadonlyMap<string, string>, 'get'>;
  fallbackPreference: ConversationPreference;
}): { conversation: Conversation; patchedTempSource: boolean } {
  const explicitDirectCode = normalizeGroupTempCode(input.explicitSource?.groupCode);
  const profileContextCode = normalizeGroupTempCode(input.peer.profileContext?.groupCode);
  const explicitCode = explicitDirectCode ?? profileContextCode;
  const fallbackCode = normalizeGroupTempCode(input.fallbackSource?.groupCode);
  const resolvedCode = explicitCode ?? fallbackCode;
  const explicitName = explicitDirectCode
    ? input.explicitSource?.groupName?.trim() || input.peer.profileContext?.groupName?.trim()
    : input.peer.profileContext?.groupName?.trim();
  const fallbackName = input.fallbackSource?.groupName?.trim();
  const resolvedName = resolvedCode
    ? input.groupNameByCode.get(resolvedCode) ||
      (explicitCode ? explicitName : fallbackName) ||
      resolvedCode
    : null;

  const identity = {
    id: input.peer.id,
    uid: input.peer.uid,
    identityValue: input.peer.identityValue,
    isFriend: input.profileFriendship?.isFriend ?? input.peer.isFriend,
    friendshipKnown: input.profileFriendship?.friendshipKnown ?? input.peer.friendshipKnown,
  };
  const relationship = personRelationship(identity, input.relationshipDirectory);
  const isSelf =
    relationship === 'self' ||
    input.peer.id === input.currentUser.id ||
    Boolean(input.currentUser.uid && input.peer.id === input.currentUser.uid) ||
    Boolean(
      input.currentUser.identityValue &&
        input.peer.identityValue === input.currentUser.identityValue,
    );
  const isKnownFriend =
    relationship === 'friend' ||
    (input.profileFriendship?.isFriend === true &&
      input.profileFriendship.friendshipKnown !== false) ||
    (input.peer.isFriend === true && input.peer.friendshipKnown !== false);
  const isDirectRestricted =
    isSelf || isKnownFriend || isDatalineUid(input.peer.id) || Boolean(input.peer.clone);

  const existingDirect = input.existing?.type === 'direct' ? input.existing : undefined;
  if (existingDirect) {
    const existingChatType =
      existingDirect.chatType !== undefined ? toChatTypeNumber(existingDirect.chatType) : undefined;
    if (existingChatType === ChatType.KCHATTYPEC2C) {
      return { conversation: existingDirect, patchedTempSource: false };
    }
    if (isGroupTempChatType(existingDirect.chatType ?? '')) {
      const existingCode = normalizeGroupTempCode(existingDirect.tempSourceGroupCode);
      if (existingCode) {
        if (existingDirect.tempSourceGroupName) {
          return { conversation: existingDirect, patchedTempSource: false };
        }
        return {
          conversation: {
            ...existingDirect,
            tempSourceGroupCode: existingCode,
            tempSourceGroupName: input.groupNameByCode.get(existingCode) || existingCode,
          },
          patchedTempSource: true,
        };
      }
      if (!isDirectRestricted && resolvedCode) {
        return {
          conversation: {
            ...existingDirect,
            chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
            tempSourceGroupCode: resolvedCode,
            tempSourceGroupName: resolvedName,
          },
          patchedTempSource: true,
        };
      }
      return { conversation: existingDirect, patchedTempSource: false };
    }
    const canUpgradeExisting =
      existingChatType === undefined ||
      existingChatType === ChatType.KCHATTYPEUNKNOWN ||
      existingChatType === ChatType.KCHATTYPETEMPC2CFROMUNKNOWN;
    if (canUpgradeExisting && !isDirectRestricted && relationship === 'nonfriend' && resolvedCode) {
      return {
        conversation: {
          ...existingDirect,
          chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
          tempSourceGroupCode: resolvedCode,
          tempSourceGroupName: resolvedName,
        },
        patchedTempSource: true,
      };
    }
    return { conversation: existingDirect, patchedTempSource: false };
  }

  const shouldBeGroupTemp =
    !isDirectRestricted && relationship === 'nonfriend' && Boolean(resolvedCode);
  const candidate: Conversation = {
    id: input.peer.id,
    type: 'direct',
    otherUser: input.peer,
    group: null,
    members: [],
    updatedAt: new Date(0).toISOString(),
    preference: input.fallbackPreference,
    unreadCount: 0,
    lastMessage: null,
    ...(shouldBeGroupTemp
      ? {
          chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
          tempSourceGroupCode: resolvedCode,
          tempSourceGroupName: resolvedName,
        }
      : {}),
  };
  return { conversation: candidate, patchedTempSource: false };
}
