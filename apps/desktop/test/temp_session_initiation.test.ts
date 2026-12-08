import { describe, expect, it } from 'vitest';
import { ChatType } from '@weq/codec';
import {
  mergeForwardTargetOf,
  mergeTemporaryConversationRow,
  resolveProfileDirectConversation,
  sendTargetOf,
} from '../src/renderer/src/lib/conversationIdentity';
import { chatHeaderTitle } from '../src/renderer/src/im-template/template/conversationDisplay';
import type { Conversation, User } from '../src/renderer/src/im-template/template/types';
import type { RelationshipDirectory } from '../src/renderer/src/lib/contactRelationship';

const fallbackPreference = { pinned: false, muted: false, blocked: false };

const currentUser: User = {
  id: 'self:10000',
  uid: 'u_self',
  identityLabel: 'QQ',
  identityValue: '10000',
  username: 'u_self',
  displayName: '我自己',
  avatarUrl: null,
};

function makePeer(overrides: Partial<User> = {}): User {
  return {
    id: 'u_stranger',
    uid: 'u_stranger',
    identityLabel: 'QQ',
    identityValue: '20002',
    username: 'u_stranger',
    displayName: '群友甲',
    avatarUrl: null,
    ...overrides,
  };
}

function makeDirectory(overrides: Partial<RelationshipDirectory> = {}): RelationshipDirectory {
  return {
    selfUid: 'u_self',
    selfUin: '10000',
    friends: new Map(),
    friendsComplete: true,
    groups: new Map([['88888', { listed: true, role: 'member' }]]),
    ...overrides,
  };
}

describe('group temp session initiation and forwarding', () => {
  it('marks non-friend opened from a group as chatType 100 with tempSourceGroupCode and header title', () => {
    const peer = makePeer();
    const { conversation, patchedTempSource } = resolveProfileDirectConversation({
      peer,
      currentUser,
      relationshipDirectory: makeDirectory(),
      explicitSource: { groupCode: '88888', groupName: '显式群名' },
      groupNameByCode: new Map([['88888', '开发交流群']]),
      fallbackPreference,
    });

    expect(patchedTempSource).toBe(false);
    expect(conversation.type).toBe('direct');
    expect(conversation.chatType).toBe(ChatType.KCHATTYPETEMPC2CFROMGROUP);
    expect(conversation.tempSourceGroupCode).toBe('88888');
    expect(conversation.tempSourceGroupName).toBe('开发交流群');
    expect(chatHeaderTitle(conversation)).toBe('来自 开发交流群 的 群友甲 临时会话');
    expect(sendTargetOf(conversation)).toEqual({
      peerType: 'c2c',
      targetId: 'u_stranger',
      tempGroupCode: '88888',
    });
  });

  it('resolves source group by priority: explicit > profileContext > fallbackSource', () => {
    const peerWithContext = makePeer({
      profileContext: { groupCode: '77777', groupName: '上下文群' },
    });
    const fromExplicit = resolveProfileDirectConversation({
      peer: peerWithContext,
      currentUser,
      relationshipDirectory: makeDirectory(),
      explicitSource: { groupCode: '88888', groupName: '当前群' },
      fallbackSource: { groupCode: '66666', groupName: '缓存群' },
      groupNameByCode: new Map(),
      fallbackPreference,
    });
    expect(fromExplicit.conversation.tempSourceGroupCode).toBe('88888');
    expect(fromExplicit.conversation.tempSourceGroupName).toBe('当前群');

    const fromContext = resolveProfileDirectConversation({
      peer: peerWithContext,
      currentUser,
      relationshipDirectory: makeDirectory(),
      fallbackSource: { groupCode: '66666', groupName: '缓存群' },
      groupNameByCode: new Map(),
      fallbackPreference,
    });
    expect(fromContext.conversation.tempSourceGroupCode).toBe('77777');
    expect(fromContext.conversation.tempSourceGroupName).toBe('上下文群');

    const fromFallback = resolveProfileDirectConversation({
      peer: makePeer(),
      currentUser,
      relationshipDirectory: makeDirectory(),
      fallbackSource: { groupCode: '66666', groupName: '缓存群' },
      groupNameByCode: new Map(),
      fallbackPreference,
    });
    expect(fromFallback.conversation.tempSourceGroupCode).toBe('66666');
    expect(fromFallback.conversation.tempSourceGroupName).toBe('缓存群');
  });

  it('never marks a friend, self, or existing formal C2C chat as a group temp session', () => {
    const friendPeer = makePeer({ id: 'u_friend', uid: 'u_friend', identityValue: '30003' });
    const friendDir = makeDirectory({
      friends: new Map([
        ['u_friend', { id: 'u_friend' }],
        ['30003', { id: 'u_friend' }],
      ]),
    });

    const fromDir = resolveProfileDirectConversation({
      peer: friendPeer,
      currentUser,
      relationshipDirectory: friendDir,
      explicitSource: { groupCode: '88888', groupName: '开发交流群' },
      groupNameByCode: new Map([['88888', '开发交流群']]),
      fallbackPreference,
    });
    expect(fromDir.conversation.chatType).toBeUndefined();
    expect(fromDir.conversation.tempSourceGroupCode).toBeUndefined();
    expect(sendTargetOf(fromDir.conversation)).toEqual({
      peerType: 'c2c',
      targetId: '30003',
    });

    const fromProfileFlag = resolveProfileDirectConversation({
      peer: makePeer(),
      currentUser,
      relationshipDirectory: makeDirectory(),
      profileFriendship: { isFriend: true, friendshipKnown: true },
      explicitSource: { groupCode: '88888', groupName: '开发交流群' },
      groupNameByCode: new Map([['88888', '开发交流群']]),
      fallbackPreference,
    });
    expect(fromProfileFlag.conversation.tempSourceGroupCode).toBeUndefined();

    const selfRes = resolveProfileDirectConversation({
      peer: makePeer({ id: 'u_self', uid: 'u_self', identityValue: '10000' }),
      currentUser,
      relationshipDirectory: makeDirectory(),
      explicitSource: { groupCode: '88888', groupName: '开发交流群' },
      groupNameByCode: new Map([['88888', '开发交流群']]),
      fallbackPreference,
    });
    expect(selfRes.conversation.tempSourceGroupCode).toBeUndefined();

    const existingFormal: Conversation = {
      id: 'u_stranger',
      type: 'direct',
      chatType: ChatType.KCHATTYPEC2C,
      otherUser: makePeer(),
      group: null,
      members: [],
      updatedAt: new Date(1000).toISOString(),
      preference: fallbackPreference,
      unreadCount: 0,
      lastMessage: null,
    };
    const formalRes = resolveProfileDirectConversation({
      peer: makePeer(),
      currentUser,
      existing: existingFormal,
      relationshipDirectory: makeDirectory(),
      explicitSource: { groupCode: '88888', groupName: '开发交流群' },
      groupNameByCode: new Map([['88888', '开发交流群']]),
      fallbackPreference,
    });
    expect(formalRes.conversation).toBe(existingFormal);
    expect(formalRes.conversation.tempSourceGroupCode).toBeUndefined();
  });

  it('preserves existing tempSourceGroupCode and fills in missing tempSourceGroupCode on chatType 100', () => {
    const existingWithCode: Conversation = {
      id: 'u_stranger',
      type: 'direct',
      chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
      tempSourceGroupCode: '55555',
      tempSourceGroupName: '旧来源群',
      otherUser: makePeer(),
      group: null,
      members: [],
      updatedAt: new Date(1000).toISOString(),
      preference: fallbackPreference,
      unreadCount: 0,
      lastMessage: null,
    };
    const kept = resolveProfileDirectConversation({
      peer: makePeer(),
      currentUser,
      existing: existingWithCode,
      relationshipDirectory: makeDirectory(),
      explicitSource: { groupCode: '88888', groupName: '新群' },
      groupNameByCode: new Map([['88888', '新群']]),
      fallbackPreference,
    });
    expect(kept.conversation.tempSourceGroupCode).toBe('55555');
    expect(kept.patchedTempSource).toBe(false);

    const existingMissingCode: Conversation = {
      ...existingWithCode,
      tempSourceGroupCode: null,
      tempSourceGroupName: null,
    };
    const patched = resolveProfileDirectConversation({
      peer: makePeer(),
      currentUser,
      existing: existingMissingCode,
      relationshipDirectory: makeDirectory(),
      explicitSource: { groupCode: '88888', groupName: '新群' },
      groupNameByCode: new Map([['88888', '新群']]),
      fallbackPreference,
    });
    expect(patched.patchedTempSource).toBe(true);
    expect(patched.conversation.tempSourceGroupCode).toBe('88888');
    expect(patched.conversation.tempSourceGroupName).toBe('新群');
  });

  it('smoothly merges temporary conversation rows with live/DB temp rows and formal friend upgrades', () => {
    const tempRow: Conversation = {
      id: 'u_stranger',
      type: 'direct',
      chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
      tempSourceGroupCode: '88888',
      tempSourceGroupName: '开发交流群',
      otherUser: makePeer(),
      group: null,
      members: [],
      updatedAt: new Date(0).toISOString(),
      preference: fallbackPreference,
      unreadCount: 0,
      lastMessage: null,
    };
    const liveTempWithoutCode: Conversation = {
      ...tempRow,
      chatType: ChatType.KCHATTYPETEMPC2CFROMUNKNOWN,
      tempSourceGroupCode: null,
      tempSourceGroupName: null,
      updatedAt: new Date(2000).toISOString(),
    };
    const mergedTemp = mergeTemporaryConversationRow(
      liveTempWithoutCode,
      tempRow,
      new Map([['88888', '开发交流群']]),
    );
    expect(mergedTemp.chatType).toBe(ChatType.KCHATTYPETEMPC2CFROMGROUP);
    expect(mergedTemp.tempSourceGroupCode).toBe('88888');
    expect(mergedTemp.tempSourceGroupName).toBe('开发交流群');

    const upgradedFormal: Conversation = {
      ...tempRow,
      chatType: ChatType.KCHATTYPEC2C,
      tempSourceGroupCode: null,
      tempSourceGroupName: null,
      updatedAt: new Date(3000).toISOString(),
    };
    const mergedFormal = mergeTemporaryConversationRow(
      upgradedFormal,
      tempRow,
      new Map([['88888', '开发交流群']]),
    );
    expect(mergedFormal).toBe(upgradedFormal);
    expect(mergedFormal.tempSourceGroupCode).toBeNull();
  });

  it('preserves tempGroupCode and UID conv on forward targets for group temp sessions', () => {
    const tempConv: Extract<Conversation, { type: 'direct' }> = {
      id: 'u_stranger',
      type: 'direct',
      chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
      tempSourceGroupCode: '88888',
      tempSourceGroupName: '开发交流群',
      otherUser: makePeer(),
      group: null,
      members: [],
      updatedAt: new Date(1000).toISOString(),
      preference: fallbackPreference,
      unreadCount: 0,
      lastMessage: null,
    };
    const tempTarget = mergeForwardTargetOf(tempConv);
    expect(tempTarget.kind).toBe('c2c');
    expect(tempTarget.conv).toBe('u_stranger');
    expect(tempTarget.tempGroupCode).toBe('88888');
    expect(tempTarget.aliases).toContain('20002');

    const friendConv: Extract<Conversation, { type: 'direct' }> = {
      ...tempConv,
      id: 'u_friend',
      chatType: ChatType.KCHATTYPEC2C,
      tempSourceGroupCode: null,
      tempSourceGroupName: null,
      otherUser: makePeer({ id: 'u_friend', uid: 'u_friend', identityValue: '30003' }),
    };
    const friendTarget = mergeForwardTargetOf(friendConv);
    expect(friendTarget.conv).toBe('30003');
    expect(friendTarget.tempGroupCode).toBeUndefined();
  });
});
