/**
 * 克隆群聊的数据源与设置适配：聊天页面唯一实现为普通 ChatPane。
 *
 * @ 选择：输入 @ 弹出成员浮层，选中插入 @名字；发送时按文本里出现的 @名字 推出 mentions。
 */
import { EmptyState } from '../../components/EmptyState';
import { createPinyinMatcher } from '@weq/codec/pinyin-search';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Save, Trash2, Users, UserMinus, UserPlus, Settings2, UsersRound } from 'lucide-react';
import { ChatPane } from '../../im-template/template/chatPane';
import { ChatRecordsModal } from '../../components/search/ChatRecordsModal';
import type { MessageRenderer } from '../../im-template/template/messageRenderers';
import { trpc } from '../../trpc/client';
import { AiImageComposer, AiImageGallery } from '../../components/AiImageComposer';
import { parseAiImageDraft, changeAiImageDraftText } from '../../lib/aiImageDraft';
import { useSharedAssistantDraft } from '../../hooks/useSharedAssistantDraft';
import { useDirectoryReadPosition } from '../../hooks/useDirectoryReadPosition';
import { useLiveCloneConversation } from './useLiveCloneConversation';
import { useAppDialog } from '../../lib/dialogUtils';
import { ConversationSettingsFrame } from '../../components/ConversationSettingsFrame';
import { QqAvatar } from '../../components/QqAvatar';
import { AgentMessageContent, type FaceContext } from './ChatBubble';
import { inputFaceContext } from './ChatBubble.shared';
import {
  cloneChatUser,
  cloneChatConversation,
  cloneChatMessages,
  cloneChatInput,
} from './cloneChatAdapter';
import { AddGroupMembersModal, type AddGroupMembersResult } from './AddGroupMembersModal';
import type { AgentLabGroupMessage } from '@weq/agentlab';
import type { GeneratedSearchHit } from '../../components/search/types';
import '../../styles/clone-group-members.css';

interface PersonaLite {
  id: string;
  name: string;
  sourceId: string;
  /** 后端随 persona 下发的头像用 QQ 号；好友资料查不到时兜底。 */
  sourceUin?: string;
  systemFaces?: string[] | null;
}

export function GroupChatPanel({
  groupId,
  searchTarget,
  apiBlockedReason,
  readOnlyLegacy = false,
  selfUin,
  personaList,
  profileByUid,
  faceDescToId,
  onBack,
  onDeleted,
  onOpenPersonaSettings,
  personaSettingsOpen = false,
}: {
  groupId: string;
  /** 真实会话 id；null = 草稿会话（首条消息才落库建会话）。 */
  sessionId?: string | null;
  searchTarget?: GeneratedSearchHit;
  apiBlockedReason?: string;
  readOnlyLegacy?: boolean;
  selfUin?: string;
  personaList: PersonaLite[];
  profileByUid: Map<string, { uin: string; label: string; avatarUrl?: string }>;
  faceDescToId: Map<string, number>;
  onBack: () => void;
  onDeleted: () => void;
  /** 草稿会话首条消息落库后回调（父组件把选中态指向新会话，不换 key）。 */
  onSessionCreated?: (sessionId: string) => void;
  /** 切到同一群的另一段会话。 */
  onSwitchSession?: (sessionId: string) => void;
  onNewSession?: () => void;
  onOpenPersonaSettings?: (personaId: string) => void;
  personaSettingsOpen?: boolean;
}): ReactElement {
  const dialog = useAppDialog();
  const utils = trpc.useUtils();
  const detail = trpc.account.getAgentLabGroupDetail.useQuery({ groupId });
  const legacy = readOnlyLegacy;
  // 每次进群都从磁盘拉最新：订阅是组件级的，若在流式途中/ done 前切走，done 的 invalidate
  // 不会执行（订阅已销毁），只靠事件刷缓存会漏。强制 refetch + 按 id 合并 = 无论漏没漏都补齐。
  const conversation = trpc.account.getAgentLabGroupConversation.useQuery(
    { groupId },
    { refetchOnMount: 'always', staleTime: 0 },
  );
  const clear = trpc.account.clearAgentLabGroupConversation.useMutation();
  const del = trpc.account.deleteAgentLabGroup.useMutation();
  const renameGroup = trpc.account.renameAgentLabGroup.useMutation();
  const addMember = trpc.account.addAgentLabGroupMember.useMutation();
  const removeMember = trpc.account.removeAgentLabGroupMember.useMutation();

  const {
    history,
    send,
    typing: busy,
    ready,
  } = useLiveCloneConversation<AgentLabGroupMessage>(
    'group',
    groupId,
    searchTarget && conversation.isFetching && !conversation.isFetchedAfterMount
      ? undefined
      : conversation.data,
    !legacy,
    (event) =>
      event.kind === 'group-message' && event.message.groupId === groupId
        ? event.message
        : undefined,
  );
  useDirectoryReadPosition(
    `clone-group:${groupId}`,
    String(
      history.reduce((max, turn) => (turn.senderKind !== 'user' ? Math.max(max, turn.ts) : max), 0),
    ),
  );
  const [input, setInput] = useState('');
  const [imageUploading, setImageUploading] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [settingsAnchor, setSettingsAnchor] = useState<HTMLElement>();
  const [addingMembers, setAddingMembers] = useState(false);
  const [addingMembersBusy, setAddingMembersBusy] = useState(false);
  const addingMember = useRef(false);
  const removingMember = useRef(false);
  const [settingsSection, setSettingsSection] = useState<'members' | 'management'>('members');
  const [nameDraft, setNameDraft] = useState('');
  const [renameError, setRenameError] = useState('');
  const [searchState, setSearchState] = useState<'closed' | 'open' | 'suspended'>('closed');
  const [memberSearchKeyword, setMemberSearchKeyword] = useState('');
  const [jumpRequest, setJumpRequest] = useState(
    searchTarget ? { messageId: searchTarget.messageId, revision: 0 } : undefined,
  );
  const viewId = `virtual:clone:group:${groupId}`;
  const sharedDraft = useSharedAssistantDraft(viewId, input, setInput, !legacy);
  const user = useMemo(() => cloneChatUser('self', '我', selfUin), [selfUin]);

  const members = detail.data?.members ?? [];
  const personaMembers = useMemo(() => members.filter((m) => m.kind === 'persona'), [members]);
  const userFaces = useMemo(() => inputFaceContext(faceDescToId), [faceDescToId]);
  const personasById = useMemo(
    () => new Map(personaList.map((persona) => [persona.id, persona])),
    [personaList],
  );
  const membersById = useMemo(
    () => new Map(detail.data?.members.map((member) => [member.memberId, member])),
    [detail.data?.members],
  );

  // 解析源身份与生成内容，头像、气泡和消息操作由普通页面负责。
  const metaFor = useCallback(
    (
      senderId: string,
      senderKind: 'user' | 'persona',
      fallbackName: string,
    ): { name: string; uin?: string; bot: boolean; personaId?: string; faces?: FaceContext } => {
      if (senderKind === 'user') return { name: '我', uin: selfUin, bot: false, faces: userFaces };
      const p = personasById.get(senderId);
      const sourceUin = p ? profileByUid.get(p.sourceId)?.uin || p.sourceUin : undefined;
      const uin = sourceUin || membersById.get(senderId)?.avatarUin;
      const faces: FaceContext | undefined = p?.systemFaces?.length
        ? { whitelist: p.systemFaces, descToId: faceDescToId }
        : undefined;
      return { name: p?.name ?? fallbackName, uin, bot: true, personaId: senderId, faces };
    },
    [personasById, profileByUid, faceDescToId, selfUin, userFaces, membersById],
  );

  async function onSend(body: string): Promise<void> {
    if (apiBlockedReason || legacy || !ready || imageUploading) return;
    const text = cloneChatInput(body, faceDescToId).trim();
    const images = parseAiImageDraft(input).images;
    if (!text && !images.length) return;
    const clearSubmittedDraft = sharedDraft.prepareSubmitted(input);
    setJumpRequest(undefined);
    // 文本里出现 @某克隆体名 → 定向 @；一个都没有 → 全体应答（后端逻辑）。
    const mentions = personaMembers
      .filter((m) => {
        const currentName = personasById.get(m.memberId)?.name ?? m.displayName;
        return text.includes(`@${currentName}`) || text.includes(`@${m.displayName}`);
      })
      .map((m) => m.memberId);
    setInput('');
    await send(
      text,
      images,
      (id, ts) => ({
        id,
        ts,
        groupId,
        senderId: 'self',
        senderKind: 'user',
        text,
        images,
        mentions,
      }),
      mentions,
    );
    void clearSubmittedDraft().catch(() => {});
  }

  async function onClear(): Promise<void> {
    if (legacy) return;
    const ok = await dialog.confirm(
      '清空当前对话',
      '清空这个克隆群的全部聊天消息，保留群聊和成员。此操作无法恢复。',
      { danger: 'solid', okLabel: '清空', tone: 'warning' },
    );
    if (!ok) return;
    await clear.mutateAsync({ groupId });
    await Promise.all([
      utils.account.getAgentLabGroupConversation.invalidate({ groupId }),
      utils.account.listAgentLabGroups.invalidate(),
    ]);
  }

  async function onAddMembers(personaIds: string[]): Promise<AddGroupMembersResult> {
    if (busy || addingMember.current)
      return { addedIds: [], error: '当前无法添加成员，请稍后重试。' };
    addingMember.current = true;
    setAddingMembersBusy(true);
    const result: AddGroupMembersResult = { addedIds: [] };
    try {
      for (const personaId of personaIds) {
        try {
          await addMember.mutateAsync({ groupId, personaId });
          result.addedIds.push(personaId);
        } catch (cause) {
          const name = personaList.find((persona) => persona.id === personaId)?.name ?? '成员';
          result.error = `添加「${name}」失败：${cause instanceof Error ? cause.message : String(cause)}`;
          break;
        }
      }
      if (result.addedIds.length > 0) {
        try {
          await Promise.all([
            utils.account.getAgentLabGroupDetail.invalidate({ groupId }),
            utils.account.listAgentLabGroups.invalidate(),
          ]);
        } catch {
          result.error = `${result.error ? `${result.error}。` : ''}已添加的成员已生效，但列表刷新失败，请稍后重新打开群聊。`;
        }
      }
      return result;
    } finally {
      addingMember.current = false;
      setAddingMembersBusy(false);
    }
  }

  async function onKickMember(memberId: string): Promise<void> {
    if (busy || removingMember.current) return;
    const member = members.find((item) => item.kind === 'persona' && item.memberId === memberId);
    if (!member) return;
    removingMember.current = true;
    try {
      if (
        !(await dialog.confirm(
          '移除成员',
          `将 ${member.displayName} 移出当前群聊？不会删除克隆体或私聊记录。`,
          { danger: 'outline', okLabel: '移除', tone: 'warning' },
        ))
      )
        return;
      await removeMember.mutateAsync({ groupId, memberId });
      await Promise.all([
        utils.account.getAgentLabGroupDetail.invalidate({ groupId }),
        utils.account.listAgentLabGroups.invalidate(),
      ]);
    } catch (e) {
      dialog.error('移除失败', e instanceof Error ? e.message : String(e));
    } finally {
      removingMember.current = false;
    }
  }

  const memberOptions = useMemo(() => {
    const options = personaList.map((persona) => ({
      id: persona.id,
      name: persona.name,
      uin: profileByUid.get(persona.sourceId)?.uin || persona.sourceUin,
    }));
    for (const member of personaMembers) {
      if (!options.some((option) => option.id === member.memberId))
        options.push({ id: member.memberId, name: member.displayName, uin: undefined });
    }
    return options;
  }, [personaList, personaMembers, profileByUid]);

  async function onDelete(): Promise<void> {
    const ok = await dialog.confirm(
      '删除整个群聊',
      '永久删除这个克隆群及其全部数据，无法恢复，也不会进入“已删除会话”。正在进行的回答会先停止并等待写入结束；不会删除成员对应的克隆体。',
      { danger: 'solid', okLabel: '删除', tone: 'warning' },
    );
    if (!ok) return;
    await del.mutateAsync({ groupId });
    await utils.account.listAgentLabGroups.invalidate();
    onDeleted();
  }

  const groupName = detail.data?.group.name ?? '群聊';
  const actualGroupName = detail.data?.group.name;
  useEffect(() => {
    if (membersOpen && actualGroupName !== undefined) {
      setNameDraft(actualGroupName);
      setRenameError('');
    }
  }, [membersOpen, actualGroupName]);

  async function onRenameGroup(): Promise<void> {
    const trimmed = nameDraft.trim();
    if (!trimmed || renameGroup.isLoading) return;
    if (trimmed === actualGroupName?.trim()) return;
    setRenameError('');
    try {
      await renameGroup.mutateAsync({ groupId, name: trimmed });
      await Promise.all([
        utils.account.getAgentLabGroupDetail.invalidate({ groupId }),
        utils.account.listAgentLabGroups.invalidate(),
        utils.account.generatedConversations.invalidate(),
      ]);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    }
  }
  const chatConversation = useMemo(() => {
    const projected = cloneChatConversation({
      target: { kind: 'group', ownerId: groupId, sessionId: null },
      viewId,
      name: groupName,
      peer: user,
      members: [
        user,
        ...personaMembers.map((member) => {
          const meta = metaFor(member.memberId, 'persona', member.displayName);
          return cloneChatUser(member.memberId, meta.name, meta.uin, true);
        }),
      ],
    });
    if (projected.type === 'group') {
      const createdAt = detail.data?.group.createdAt;
      projected.group.createTime = createdAt ? new Date(createdAt).toISOString() : null;
      projected.members = projected.members.map((member) => {
        const source = members.find(
          (item) =>
            `virtual:${item.memberId}` === member.id ||
            (item.kind === 'user' && member.id === user.id),
        );
        return {
          ...member,
          joinedAt: source?.joinedAt ? new Date(source.joinedAt).toISOString() : '',
        };
      });
    }
    return projected;
  }, [
    groupId,
    viewId,
    groupName,
    user,
    personaMembers,
    metaFor,
    detail.data?.group.createdAt,
    members,
  ]);
  const memberSearch = useMemo(() => {
    const keyword = memberSearchKeyword.trim().toLocaleLowerCase();
    const pinyin = createPinyinMatcher(keyword);
    const matches = chatConversation.members.filter(
      (member) =>
        [
          member.displayName,
          member.username,
          member.nick,
          member.card,
          member.remark,
          member.uin,
          member.identityValue,
        ].some((value) => value?.toLocaleLowerCase().includes(keyword)) ||
        pinyin?.test(member.card, member.nick, member.displayName) === true,
    );
    return {
      keyword: memberSearchKeyword,
      members: matches,
      total: matches.length,
      loading: false,
      loadingMore: false,
      hasMore: false,
      error: null,
    };
  }, [chatConversation.members, memberSearchKeyword]);
  const messages = useMemo(
    () =>
      cloneChatMessages(history, viewId, (index) => {
        const row = history[index]!;
        if (row.senderKind === 'user') return user;
        const meta = metaFor(
          row.senderId,
          'persona',
          membersById.get(row.senderId)?.displayName ?? '克隆体',
        );
        return cloneChatUser(row.senderId, meta.name, meta.uin, true);
      }),
    [history, viewId, user, metaFor, membersById],
  );
  const sourceMessages = useMemo(
    () => new Map(history.map((message, index) => [messages[index]?.id ?? message.id, message])),
    [history, messages],
  );
  const renderers = useMemo<MessageRenderer[]>(
    () => [
      {
        id: 'generated-content',
        match: () => true,
        render: ({ message, mine }) => {
          const source = sourceMessages.get(message.id);
          const meta = source
            ? metaFor(
                source.senderId,
                source.senderKind,
                membersById.get(source.senderId)?.displayName ?? '克隆体',
              )
            : undefined;
          return (
            <>
              <AiImageGallery images={source?.images} outcomes={source?.imageOutcomes} />
              {(source?.text ?? message.body) ? (
                <AgentMessageContent
                  text={source?.text ?? message.body}
                  personaId={mine ? undefined : source?.senderId}
                  faces={meta?.faces}
                  sourceSession={{
                    id: source?.sourceSessionId,
                    title: source?.sourceSessionTitle,
                    messageId: source?.sourceMessageId,
                  }}
                />
              ) : null}
            </>
          );
        },
      },
    ],
    [sourceMessages, metaFor, membersById],
  );
  return (
    <>
      <AiImageComposer
        fill
        value={input}
        setValue={setInput}
        disabled={legacy || !ready}
        onBusyChange={setImageUploading}
        onSendImages={
          apiBlockedReason
            ? undefined
            : () => void onSend(parseAiImageDraft(input).text).catch(() => {})
        }
      >
        {(attachments, imageButton) => (
          <ChatPane
            composerAttachments={attachments}
            composerToolbar={imageButton}
            hasExternalAttachments={parseAiImageDraft(input).images.length > 0}
            loadError={conversation.isError ? '记录加载失败' : undefined}
            user={user}
            conversation={chatConversation}
            onKickGroupMember={(_conversation, sender) => {
              const member = members.find(
                (item) => item.kind === 'persona' && `virtual:${item.memberId}` === sender.id,
              );
              if (member) void onKickMember(member.memberId);
            }}
            groupMemberSearch={memberSearch}
            onGroupMemberSearchChange={setMemberSearchKeyword}
            onAddGroupMember={() => {
              setAddingMembers(true);
            }}
            profileLoading={detail.isLoading}
            groupMembersError={detail.isError ? '群成员加载失败' : undefined}
            messages={messages}
            messageRenderers={renderers}
            loading={Boolean(conversation.isFetching && !history.length)}
            preference={undefined}
            draft={parseAiImageDraft(input).text}
            onDraftChange={(_id, value) =>
              setInput((current) => changeAiImageDraftText(current, value))
            }
            onDraftClear={() => setInput('')}
            onSend={onSend}
            onBack={onBack}
            sendAvailable={!apiBlockedReason && !legacy && ready && !imageUploading}
            readOnly={legacy}
            sendBlockedReason={
              legacy
                ? '旧版对话（只读）'
                : (apiBlockedReason ?? (imageUploading ? '正在准备图片' : '账号尚未就绪'))
            }
            peerTyping={busy ? '有成员正在输入…' : undefined}
            settingsLabel="克隆群聊设置"
            onOpenConversationSettings={(_conversation, anchor) => {
              setSettingsAnchor(anchor);
              setMembersOpen(true);
            }}
            onSearchChatRecords={() => setSearchState('open')}
            jumpRequest={jumpRequest}
          />
        )}
      </AiImageComposer>
      {searchState !== 'closed' ? (
        <ChatRecordsModal
          key={viewId}
          fixed
          suspended={searchState === 'suspended'}
          initialKeyword=""
          initialHit={{
            category: 'chatRecord',
            source: 'group',
            partition: viewId,
            targetUid: viewId,
            targetUin: '',
            name: groupName,
            count: messages.length,
          }}
          renderers={renderers}
          localSource={{
            conversation: chatConversation,
            messages,
            user,
            onJump: (id) =>
              setJumpRequest((request) => ({
                messageId: id,
                revision: (request?.revision ?? 0) + 1,
              })),
          }}
          onClose={() => setSearchState('closed')}
          onSuspend={() => setSearchState('suspended')}
          onJumpMessage={() => {}}
        />
      ) : null}

      {addingMembers ? (
        <AddGroupMembersModal
          groupName={groupName}
          personas={memberOptions}
          memberIds={personaMembers.map((member) => member.memberId)}
          loading={detail.isLoading || detail.isFetching}
          loadError={detail.isError ? '成员列表加载失败，请重新进入群聊后重试。' : undefined}
          blocked={busy}
          onAdd={onAddMembers}
          onClose={() => setAddingMembers(false)}
        />
      ) : null}
      {/* 添加弹窗覆盖设置窗，保留实例以维持原锚点和滚动位置。 */}
      {membersOpen && !personaSettingsOpen ? (
        <ConversationSettingsFrame<'members' | 'management'>
          title="克隆群聊设置"
          subtitle={groupName}
          anchor={settingsAnchor}
          value={settingsSection}
          onValueChange={setSettingsSection}
          onClose={() => setMembersOpen(false)}
          sections={[
            { id: 'members', label: '群成员', icon: <Users size={16} /> },
            { id: 'management', label: '群聊管理', icon: <Settings2 size={16} /> },
          ]}
        >
          <div className="weq-cvs-body-scroll">
            {settingsSection === 'members' ? (
              <div className="weq-agentlab-field">
                <div className="weq-clone-member-toolbar">
                  <span>
                    群内克隆体（
                    <span className="weq-number weq-number-inherit">{personaMembers.length}</span>）
                  </span>
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-soft"
                    aria-haspopup="dialog"
                    onClick={() => setAddingMembers(true)}
                  >
                    <UserPlus size={14} />
                    添加成员
                  </button>
                </div>
                <p className="weq-persona-note">
                  成员变更确认后生效；成员配置由该克隆体的所有私聊和群聊共用。
                </p>
                <div className="weq-group-members">
                  {personaMembers.length === 0 ? (
                    <EmptyState compact icon={<UsersRound />} title="群里还没有克隆体。" />
                  ) : (
                    personaMembers.map((m) => {
                      const meta = metaFor(m.memberId, 'persona', m.displayName);
                      return (
                        <div key={m.memberId} className="weq-group-member">
                          <QqAvatar uin={meta.uin} size={34} />
                          <span className="weq-group-member-text">
                            <strong>{meta.name}</strong>
                          </span>
                          {onOpenPersonaSettings && personasById.has(m.memberId) ? (
                            <button
                              type="button"
                              className="weq-persona-memforget"
                              title={`设置克隆体 ${meta.name}`}
                              onClick={() => onOpenPersonaSettings(m.memberId)}
                            >
                              <Settings2 size={14} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="weq-persona-memforget"
                            title="移出当前群（保留克隆体）"
                            disabled={busy || removeMember.isLoading || addingMembersBusy}
                            onClick={() => void onKickMember(m.memberId)}
                          >
                            <UserMinus size={14} />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              <div className="weq-persona-form">
                <form
                  className="weq-persona-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void onRenameGroup();
                  }}
                >
                  <label className="weq-agentlab-field">
                    <span>群聊名称</span>
                    <input
                      value={nameDraft}
                      maxLength={64}
                      disabled={renameGroup.isLoading || actualGroupName === undefined}
                      placeholder="输入群聊名称"
                      onChange={(event) => {
                        setNameDraft(event.target.value);
                        if (renameError) setRenameError('');
                      }}
                    />
                  </label>
                  {renameError ? (
                    <p className="weq-persona-note" role="alert">
                      {renameError}
                    </p>
                  ) : null}
                  <div className="weq-clone-actions">
                    <button
                      type="submit"
                      className="weq-set-btn weq-set-btn-primary"
                      disabled={
                        renameGroup.isLoading ||
                        actualGroupName === undefined ||
                        !nameDraft.trim() ||
                        nameDraft.trim() === actualGroupName.trim()
                      }
                    >
                      <Save size={14} aria-hidden="true" />
                      {renameGroup.isLoading ? '保存中…' : '保存名称'}
                    </button>
                  </div>
                </form>
                <div className="weq-persona-divider" />
                <p className="weq-persona-note">
                  删除整个群及全部历史对话，不会删除成员对应的克隆体。
                </p>
                <button
                  data-danger="solid"
                  type="button"
                  className="weq-set-btn weq-set-btn-soft"
                  disabled={legacy || busy || clear.isLoading}
                  onClick={() =>
                    void onClear().catch((error: unknown) =>
                      dialog.error('清空失败', String(error)),
                    )
                  }
                >
                  <Trash2 size={14} />
                  清空聊天记录
                </button>
                <button
                  data-danger="solid"
                  type="button"
                  className="weq-set-btn weq-set-btn-soft"
                  disabled={del.isLoading}
                  onClick={() =>
                    void onDelete().catch((error: unknown) =>
                      dialog.error('删除失败', String(error)),
                    )
                  }
                >
                  <Trash2 size={14} />
                  删除整个群聊
                </button>
              </div>
            )}
          </div>
        </ConversationSettingsFrame>
      ) : null}
    </>
  );
}
