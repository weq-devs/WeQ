import { ProfileChatShortcutContext } from '../../lib/chatNavigation';
import { activateProfile } from '../../lib/profileClick';
import { EmptyState } from '../EmptyState';
import { useContext, useEffect, useId, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { X, UsersRound, SearchX } from 'lucide-react';
import type { GroupConversation, GroupMember } from '../../im-template/template/types';
import { Avatar } from '../../im-template/template/primitives';
import { displayUserName } from '../../im-template/template/user';
import { RelationshipDirectoryContext } from '../../lib/contactRelationship';
import { mergeGroupPreviewMembers } from '../../lib/groupPreviewMembers';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { previewMemberView, useGroupReadScope } from '../../hooks/useGroupProfile';
import { client } from '../../trpc/client';
import { Modal } from '../Dialog';
import { NumericText } from '../NumericText';
import { ContactInlineError } from '../contactProfile/ContactRow';
import { GroupRosterPanel } from './GroupRosterPanel';

type MemberListProps = {
  conversation: GroupConversation;
  ownerUid?: string;
  kind: 'members' | 'friends' | 'addedFriends';
  includedUids?: ReadonlySet<string>;
  anchor: HTMLElement;
  onClose: () => void;
  onOpenMember?: (member: GroupMember, anchor: { x: number; y: number }) => void;
};

export function GroupCardMemberList(props: MemberListProps) {
  if (props.kind === 'members' && !props.conversation.generated)
    return <GroupCardRoster {...props} />;
  return <ScopedMemberList {...props} />;
}

function GroupCardRoster({
  conversation,
  ownerUid,
  anchor,
  onClose,
  onOpenMember,
}: MemberListProps) {
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const titleId = useId();
  useEffect(
    () => () => {
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );
  return (
    <Modal
      presentation="popover"
      anchor={anchor}
      anchorPlacement="side"
      labelledBy={titleId}
      title="群成员"
      className="weq-group-card-member-list weq-group-card-roster"
      onClose={onClose}
    >
      <GroupRosterPanel
        membersOnly
        layout="profile"
        memberHeadingId={titleId}
        autoFocusSearch
        conversation={conversation}
        ownerUid={ownerUid}
        onClose={onClose}
        onOpenMember={onOpenMember}
        getMemberChatShortcut={(member) => {
          const shortcut = chatShortcut?.({
            kind: 'direct',
            user: member,
            pokeGroupCode: conversation.group.identityValue,
            tempSourceGroupCode: conversation.generated
              ? undefined
              : conversation.group.identityValue,
            tempSourceGroupName: conversation.generated ? undefined : conversation.group.name,
          });
          return {
            landscape:
              shortcut?.landscape &&
              (() => {
                onClose();
                shortcut.landscape?.();
              }),
            portrait: shortcut?.portrait,
          };
        }}
      />
    </Modal>
  );
}

function ScopedMemberList({
  conversation,
  ownerUid,
  kind,
  includedUids,
  anchor,
  onClose,
  onOpenMember,
}: MemberListProps) {
  const titleId = useId();
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const title =
    kind === 'addedFriends' ? '在本群添加的好友' : kind === 'friends' ? '群内好友' : '群成员';
  const { active, binding, key } = useGroupReadScope();
  const directory = useContext(RelationshipDirectoryContext);
  const friendsReady =
    kind === 'members' || Boolean(includedUids) || directory?.friendsComplete === true;
  const [keyword, setKeyword] = useState('');
  const [needle, setNeedle] = useState('');
  const pendingSearch = keyword.trim() !== needle;
  useEffect(() => {
    const timer = setTimeout(() => setNeedle(keyword.trim()), 250);
    return () => clearTimeout(timer);
  }, [keyword]);
  useEffect(
    () => () => {
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );
  const generated = Boolean(conversation.generated);
  const query = useInfiniteQuery({
    queryKey: ['group-card-member-list', key, conversation.id, needle],
    ...PROFILE_QUERY_OPTIONS,
    enabled:
      active &&
      Boolean(binding) &&
      !generated &&
      friendsReady &&
      !pendingSearch &&
      includedUids?.size !== 0,
    queryFn: async ({ pageParam = 0 }) => {
      const page = needle
        ? await client.account.searchGroupMembers.query({
            ...binding!,
            groupCode: conversation.id,
            keyword: needle,
            limit: 100,
            offset: pageParam,
          })
        : {
            members: await client.account.listGroupMembers.query({
              ...binding!,
              groupCode: conversation.id,
              limit: 100,
              offset: pageParam,
            }),
          };
      const uids = [...new Set(page.members.map((row) => row.uid).filter(Boolean))];
      const profiles = new Map(
        (uids.length
          ? await client.account.getProfilesByUids.query({ ...binding!, uids })
          : []
        ).map((profile) => [profile.uid, profile]),
      );
      return {
        members: page.members.map((row) => ({
          ...row,
          remark: profiles.get(row.uid)?.remark ?? undefined,
          nick: row.nick?.trim() || profiles.get(row.uid)?.nick?.trim() || '',
        })),
      };
    },
    // 游标按原始页推进，不能按好友过滤后的数量计算。
    getNextPageParam: (last, pages) =>
      last.members.length === 100
        ? pages.reduce((count, page) => count + page.members.length, 0)
        : undefined,
  });
  const rows = mergeGroupPreviewMembers(
    generated
      ? conversation.members
      : (query.data?.pages.flatMap((page) => page.members) ?? []).map((row) => ({
          ...previewMemberView(row, ownerUid),
          remark: row.remark,
          displayName: row.remark?.trim() || row.nick,
        })),
  )
    .filter(
      (member) =>
        member.id && member.memberFlag !== 1 && (generated || member.identityValue !== '0'),
    )
    .filter((member) =>
      includedUids
        ? includedUids.has(member.id)
        : kind === 'members' ||
          directory?.friends.has(member.id) ||
          directory?.friends.has(member.identityValue),
    )
    .filter(
      (member) =>
        !generated ||
        `${displayUserName(member)} ${member.identityValue}`
          .toLocaleLowerCase()
          .includes(keyword.trim().toLocaleLowerCase()),
    );
  const loading = !generated && (pendingSearch || query.isFetching);
  const hasMore = query.hasNextPage && (!includedUids || rows.length < includedUids.size);
  // 好友可能不在第一批成员中，先渐进查到一屏或读完，不能把空的候选页当成空名单。
  useEffect(() => {
    if (
      kind !== 'members' &&
      active &&
      friendsReady &&
      !pendingSearch &&
      rows.length < 30 &&
      hasMore &&
      !query.isFetching &&
      !query.isError
    )
      void query.fetchNextPage();
  }, [
    kind,
    active,
    friendsReady,
    pendingSearch,
    rows.length,
    hasMore,
    query.isFetching,
    query.isError,
    query.fetchNextPage,
  ]);
  const visible = pendingSearch && !generated ? [] : rows;
  return (
    <Modal
      presentation="popover"
      anchor={anchor}
      anchorPlacement="side"
      labelledBy={titleId}
      title={title}
      className="weq-group-card-member-list"
      onClose={onClose}
    >
      <header className="weq-group-member-list-header">
        <h3 id={titleId}>{title}</h3>
        <button
          type="button"
          className="weq-group-member-list-close"
          title={`关闭${title}列表`}
          aria-label={`关闭${title}列表`}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>
      <input
        type="search"
        autoFocus
        className="weq-group-member-list-search"
        aria-label={`搜索${title}`}
        placeholder={`搜索${title}`}
        value={keyword}
        onChange={(event) => setKeyword(event.target.value)}
      />
      {!friendsReady ? <p role="status">好友名单尚未就绪</p> : null}
      {!generated && !binding ? <p role="status">正在确认当前账号…</p> : null}
      <ul
        className="weq-group-member-list-rows"
        aria-label={`${title}列表`}
        onScroll={(event) => {
          const element = event.currentTarget;
          if (
            element.scrollHeight - element.scrollTop - element.clientHeight < 64 &&
            hasMore &&
            !query.isFetching &&
            !pendingSearch &&
            !query.isError
          )
            void query.fetchNextPage();
        }}
      >
        {visible.map((member) => (
          <li key={member.id}>
            <button
              type="button"
              title={`查看 ${displayUserName(member)} 的资料`}
              aria-label={`查看 ${displayUserName(member)} 的资料`}
              disabled={!onOpenMember}
              data-weq-force-click={generated ? undefined : 'profile'}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const anchor = { x: rect.right, y: rect.bottom, trigger: event.currentTarget };
                const shortcut = !generated
                  ? chatShortcut?.({
                      kind: 'direct',
                      user: member,
                      pokeGroupCode: conversation.group.identityValue,
                      tempSourceGroupCode: conversation.group.identityValue,
                      tempSourceGroupName: conversation.group.name,
                    })
                  : undefined;
                activateProfile(event, () => onOpenMember?.(member, anchor), {
                  landscape:
                    shortcut?.landscape &&
                    (() => {
                      onClose();
                      shortcut.landscape?.();
                    }),
                  portrait: shortcut?.portrait,
                });
              }}
            >
              <Avatar
                name={displayUserName(member)}
                avatarUrl={member.avatarUrl}
                seed={member.identityValue}
              />
              <span>
                <strong>{member.displayName}</strong>
                <small>
                  <NumericText>{member.identityValue}</NumericText>
                  {member.role === 'owner' ? ' · 群主' : member.role === 'admin' ? ' · 管理员' : ''}
                </small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {loading ? <p role="status">正在读取{title}…</p> : null}
      {query.error ? (
        <ContactInlineError
          message={`读取${title}失败，保留已显示的成员。`}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {!loading &&
      !query.error &&
      friendsReady &&
      (generated || query.isSuccess || includedUids?.size === 0) &&
      !visible.length &&
      !hasMore ? (
        <EmptyState
          compact
          role="status"
          icon={keyword.trim() ? <SearchX /> : <UsersRound />}
          title={keyword.trim() ? '没有匹配的成员' : `暂无本地${title}记录`}
        />
      ) : null}
      {!pendingSearch && hasMore ? (
        <button
          type="button"
          className="weq-group-member-list-more"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          加载更多
        </button>
      ) : null}
    </Modal>
  );
}
