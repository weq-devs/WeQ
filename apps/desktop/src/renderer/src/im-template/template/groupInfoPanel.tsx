// @ts-nocheck
import { ProfileChatShortcutContext } from '../../lib/chatNavigation';
import { activateProfile, type ProfileShortcut } from '../../lib/profileClick';
import { NumericText } from '../../components/NumericText';
import { QQLevel } from '../../components/QQLevel';
import { EmptyState } from '../../components/EmptyState';
import {
  ArrowDownUp,
  Bot,
  CalendarCheck,
  ChevronRight,
  MoreHorizontal,
  Search,
  RefreshCw,
  UserMinus,
  UserPlus,
  X,
  SearchX,
} from 'lucide-react';
import {
  useContext,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { Avatar, GroupInfoSkeleton, GroupMembersSkeleton } from './primitives';
import type { GroupMemberSearchView } from '../../hooks/useGroupMemberSearch';
import { useGroupEntranceQuestion, useGroupReadScope } from '../../hooks/useGroupProfile';
import type { GroupConversationView } from './conversationDetailsTypes';
import { useEventContextValue } from '../../hooks/useEventContextValue';
import { cn } from './classNames';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import { OverlayScrollbar } from '../../components/OverlayScrollbar';
import { formatShortDate } from './format';
import { GroupMessageBadge } from '../../components/GroupMessageBadge';
import { resolveTitleDisplayPolicy } from '../../lib/groupTitleDisplay';
import { GroupProfileMetrics } from '../../components/GroupProfileMetrics';
import { VirtualConversationBadge } from '../../components/VirtualConversationAvatar';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { DirectorySortMenu } from '../../components/DirectorySortMenu';
import { Toggle } from '../../components/settings/controls';
import {
  GROUP_MEMBER_PRIORITIZE_ADMINS_DEFAULT,
  type GroupMemberSort,
  type GroupMemberSortDetail,
} from '../../../../shared/group_member_order';
import {
  ConversationActionsMenu,
  type ConversationMenuAction,
} from '../../components/ConversationActionsMenu';
import { GroupMemberActionsMenu } from '../../components/groupProfile/GroupMemberActionsMenu';
import '../../styles/conversation-actions.css';
import '../../styles/group-sidebar-sections.css';

export type GroupInfoDetail = 'profile' | 'albums';
export type GroupSidebarFeature = 'announcements' | 'todos' | 'sign' | 'essence';

type GroupMember = GroupConversationView['members'][number];
type GroupMemberEvents = {
  open?: (member: GroupMember, anchor: { x: number; y: number }) => void;
  openChat?: (member: GroupMember) => ProfileShortcut | undefined;
  menu?: (event: ReactMouseEvent, member: GroupMember) => void;
  groupCode?: string;
  groupName?: string;
};

const GroupMemberRow = memo(function GroupMemberRow({
  member,
  events,
  detail,
}: {
  member: GroupMember;
  detail?: GroupMemberSortDetail | null;
  events: GroupMemberEvents;
}) {
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const name = member.displayName;
  const profileLabel = name ? `查看 ${name} 的资料` : '查看成员资料';
  const roleTitle = member.role === 'owner' ? '群主' : member.role === 'admin' ? '管理员' : '';
  const titleIsRole = resolveTitleDisplayPolicy(member.titleDisplay).source === 'role';
  const description = [roleTitle, detail?.text].filter(Boolean).join('，');
  return (
    <div
      className={cn(
        'group-info-member-row',
        detail && 'has-sort-detail',
        events.open && 'is-clickable',
        member.role === 'owner' && 'is-owner',
        member.role === 'admin' && 'is-admin',
      )}
      role={events.open ? 'button' : undefined}
      data-weq-force-click={events.open ? 'profile' : undefined}
      tabIndex={events.open ? 0 : undefined}
      title={events.open ? profileLabel : undefined}
      aria-label={events.open ? profileLabel : undefined}
      aria-description={description || undefined}
      onContextMenu={events.menu ? (event) => events.menu?.(event, member) : undefined}
      onClick={
        events.open
          ? (event) => {
              const anchor = { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
              activateProfile(
                event,
                () => events.open?.(member, anchor),
                events.openChat
                  ? events.openChat(member)
                  : chatShortcut?.({
                      kind: 'direct',
                      user: member,
                      ...(events.groupCode
                        ? {
                            pokeGroupCode: events.groupCode,
                            tempSourceGroupCode: events.groupCode,
                            tempSourceGroupName: events.groupName,
                          }
                        : {}),
                    }),
              );
            }
          : undefined
      }
      onKeyDown={
        events.open
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                const anchor = {
                  x: rect.left + rect.width / 2,
                  y: rect.bottom,
                  trigger: event.currentTarget,
                };
                activateProfile(event, () => events.open?.(member, anchor));
              }
            }
          : undefined
      }
    >
      <div className={cn('member-avatar-wrap', member.clone && 'weq-clone-member-avatar')}>
        <Avatar
          name={name}
          avatarUrl={member.avatarUrl}
          seed={member.identityValue}
          resolution="small"
        />
        {member.clone ? <VirtualConversationBadge /> : null}
      </div>
      <span className="member-name-text">
        <span className="member-name-with-badge">
          <span className="member-display-name" title={name || undefined}>
            {name}
          </span>
          {roleTitle ? (
            <small className={cn('member-badge group-member-role-badge', member.role)}>
              {roleTitle}
            </small>
          ) : null}
          {!titleIsRole || !roleTitle ? (
            <GroupMessageBadge
              member={{
                role: member.role,
                customTitle: member.customTitle,
                levelName: member.levelName,
                titleDisplay: member.titleDisplay,
              }}
              showTitle={!titleIsRole}
              omitRoleTitle={Boolean(roleTitle)}
            />
          ) : null}
        </span>
        {detail ? (
          <span className="weq-directory-sort-detail" title={detail.title || detail.text}>
            {detail.qqLevel === undefined ? (
              detail.text
            ) : (
              <QQLevel level={detail.qqLevel} tooltipDetail={detail.title} />
            )}
          </span>
        ) : null}
      </span>
      {member.kind === 'bot' ? (
        <small className={cn('bot-badge')} aria-label="机器人" title="机器人">
          <Bot size={12} strokeWidth={2.4} />
        </small>
      ) : null}
    </div>
  );
});

function GroupMemberRows({
  members,
  onOpenMember,
  getMemberChatShortcut,
  onMemberContextMenu,
  details,
  groupCode,
  groupName,
}: {
  details?: ReadonlyMap<string, GroupMemberSortDetail | null>;
  members: GroupMember[];
  onOpenMember?: GroupMemberEvents['open'];
  getMemberChatShortcut?: GroupMemberEvents['openChat'];
  onMemberContextMenu?: GroupMemberEvents['menu'];
  groupCode?: string;
  groupName?: string;
}) {
  const events = useEventContextValue<GroupMemberEvents>({
    open: onOpenMember,
    openChat: getMemberChatShortcut,
    menu: onMemberContextMenu,
    groupCode,
    groupName,
  });
  return members.map((member) => (
    <GroupMemberRow
      key={member.id}
      member={member}
      events={events}
      detail={details?.get(member.id)}
    />
  ));
}

export function GroupInfoPanel({
  membersOnly = false,
  memberHeadingId,
  autoFocusSearch,
  rosterEmpty,
  layout = 'sidebar',
  hidden = false,
  closing = false,
  conversation,
  onLoadMoreMembers,
  onMemberVisibilityChange,
  loadingMoreMembers,
  loadingError,
  onRetryMembers,
  memberSearch,
  memberOrder,
  onMemberSearchChange,
  onLoadMoreSearch,
  profileLoading,
  onOpenDetail,
  onOpenMember,
  getMemberChatShortcut,
  onMemberContextMenu,
  onOpenLeftMembers,
  onAddMember,
  onOpenAnnouncements,
  groupTodos,
  onOpenEssence,
  onOpenAlbums,
  onOpenFiles,
  onOpenSign,
  activeFeature,
  onClose,
}: {
  membersOnly?: boolean;
  memberHeadingId?: string;
  autoFocusSearch?: boolean;
  rosterEmpty?: boolean;
  layout?: 'sidebar' | 'profile';
  hidden?: boolean;
  closing?: boolean;
  conversation: GroupConversationView;
  onLoadMoreMembers?: () => void;
  onMemberVisibilityChange?: (group: string, visible: boolean) => void;
  loadingMoreMembers?: boolean;
  loadingError?: string | null;
  onRetryMembers?: () => void;
  /**
   * 群内成员搜索状态（服务端搜全群，见 useGroupMemberSearch）。为空时退化为
   * 只在已加载的成员分页里过滤。
   */
  memberSearch?: GroupMemberSearchView | null;
  memberOrder?: {
    options: Partial<Record<GroupMemberSort, string>>;
    sort: GroupMemberSort;
    descending: boolean;
    details: ReadonlyMap<string, GroupMemberSortDetail | null>;
    onSort: (sort: GroupMemberSort) => void;
    onDirection: (descending: boolean) => void;
    prioritizeAdmins?: boolean;
    onPrioritizeAdmins?: (value: boolean) => void;
    preparing?: boolean;
    fill?: { running: boolean; message?: string; failed?: boolean; start: () => void };
  };
  /** 搜索关键字变化（受控）。 */
  onMemberSearchChange?: (keyword: string) => void;
  /** 追加下一页搜索命中。 */
  onLoadMoreSearch?: () => void;
  /** 群详情（群资料）拉取中且资料尚未就绪时，meta 区域显示 skeleton。 */
  profileLoading?: boolean;
  onOpenDetail?: (detail: GroupInfoDetail) => void;
  onOpenMember?: (
    member: GroupConversationView['members'][number],
    anchor: { x: number; y: number },
  ) => void;
  /**
   * 打开「已退群成员」列表。灯箱与数据都在应用层（见 components/GroupLeftMembersDialog），
   * 模板层只递一个「用户点了我」的信号。
   */
  onOpenLeftMembers?: () => void;
  onAddMember?: () => void;
  getMemberChatShortcut?: GroupMemberEvents['openChat'];
  onMemberContextMenu?: (
    event: ReactMouseEvent,
    member: GroupConversationView['members'][number],
  ) => void;
  onOpenAnnouncements?: (anchor: HTMLElement) => void;
  groupTodos?: ReactNode;
  onOpenEssence?: (anchor: HTMLElement) => void;
  onOpenAlbums?: (anchor: HTMLElement) => void;
  onOpenFiles?: (anchor: HTMLElement) => void;
  onOpenSign?: (anchor: HTMLElement) => void;
  activeFeature?: GroupSidebarFeature;
  onClose?: () => void;
}) {
  const active = useTabActive();
  const suspended = hidden || closing;
  const memberPanelRef = useRef<HTMLElement | null>(null);
  const groupId = conversation.id;
  useEffect(() => {
    const panel = memberPanelRef.current;
    if (!active || suspended || !panel || !onMemberVisibilityChange) return;
    let visible = false;
    const setVisible = (value: boolean) => {
      if (value === visible) return;
      visible = value;
      onMemberVisibilityChange(groupId, value);
    };
    if (typeof ResizeObserver === 'undefined') {
      setVisible(true);
      return () => setVisible(false);
    }
    const observer = new ResizeObserver(([entry]) => {
      const border = entry?.borderBoxSize?.[0];
      setVisible(
        border
          ? Boolean(border.inlineSize && border.blockSize)
          : Boolean(entry?.contentRect.width && entry.contentRect.height),
      );
    });
    observer.observe(panel, { box: 'border-box' });
    return () => {
      observer.disconnect();
      setVisible(false);
    };
  }, [active, groupId, onMemberVisibilityChange, suspended]);
  const [memberMenu, setMemberMenu] = useState<{
    x: number;
    y: number;
    anchor: HTMLElement;
  } | null>(null);
  useEffect(() => {
    setMemberMenu(null);
  }, [conversation.id, suspended, active]);
  const memberListRef = useRef<HTMLDivElement | null>(null);
  const sortField = memberOrder?.sort;
  const descending = memberOrder?.descending;
  const prioritizeAdmins = memberOrder?.prioritizeAdmins;
  useEffect(() => {
    if (memberListRef.current) memberListRef.current.scrollTop = 0;
  }, [conversation.id, sortField, descending, prioritizeAdmins, memberSearch?.keyword]);
  const group = conversation.group;
  const readEntranceQuestion = active && !suspended && !membersOnly && !conversation.generated;
  const { binding } = useGroupReadScope(readEntranceQuestion);
  const entranceQ = useGroupEntranceQuestion(
    conversation.id,
    binding,
    readEntranceQuestion,
    group.entranceQ,
  );
  const announcement =
    group.announcement?.trim() || group.bulletins?.find((item) => item.text?.trim())?.text || '';
  // 侧栏只留「日常扫一眼」能用的字段：长简介在资料页看，这里给明确的入口，
  // 不再把简介压成一行带省略号的文本。
  const metaRows = [
    group.remark ? ['群备注', group.remark] : null,
    group.createTime ? ['创建时间', formatShortDate(group.createTime)] : null,
    group.maxMemberCount ? ['群容量', `${group.memberCount}/${group.maxMemberCount}`] : null,
    group.labels ? ['标签', group.labels] : null,
    group.customLabels?.length ? ['自定义标签', group.customLabels.join('、')] : null,
    group.addressName ? ['群地点', group.addressName] : null,
    entranceQ ? ['入群问题', entranceQ] : null,
  ].filter(Boolean) as string[][];

  const keyword = (memberSearch?.keyword ?? '').trim();
  const searching = keyword.length > 0;
  // 搜索命中的成员与成员分页是两套数据，但渲染形状一样（都在 MainView 映射）。
  const searchMembers = memberSearch?.members ?? [];
  // 搜索还没生效（防抖 / 请求在飞）时，命中列表为空但不能报「没找到」——
  // 结果没回来之前只能用 loading 占位。
  const searchPending = Boolean(memberSearch?.loading);
  // uid / uin 为空 / null 的成员是无效行（群成员表里可能有这种占位），不显示；
  // uin 为 `'0'` 同样表示表里没有可用 QQ 号。
  const rows = (searching ? searchMembers : conversation.members).filter(
    (member) =>
      String(member.id ?? '').trim() !== '' &&
      (Boolean(conversation.generated) ||
        (String(member.uin ?? '').trim() !== '' && member.uin !== '0')),
  );
  // 搜索与成员分页各自有错误 / 加载态，这里归一成一份，JSX 只判一个分支。
  const activeError = searching ? (memberSearch?.error ?? null) : loadingError;
  const fetching = searching ? searchPending : Boolean(loadingMoreMembers);
  const fetchingMore = searching ? Boolean(memberSearch?.loadingMore) : Boolean(loadingMoreMembers);

  const requestMoreNearBottom = useCallback(() => {
    if (suspended || !active) return;
    const list = memberListRef.current;
    if (!list) return;
    const distanceToBottom = list.scrollHeight - list.clientHeight - list.scrollTop;
    if (distanceToBottom > 96) return;
    if (searching) {
      if (memberSearch?.hasMore) onLoadMoreSearch?.();
      return;
    }
    onLoadMoreMembers?.();
  }, [suspended, active, searching, memberSearch?.hasMore, onLoadMoreSearch, onLoadMoreMembers]);

  // 列表比容器短时没有滚动事件，只能渲染后自己探一次底部；搜索把列表变短
  // （甚至空）时同样要重跑，否则「加载更多」永远不会被触发。
  useEffect(() => {
    const list = memberListRef.current;
    if (!list || suspended || !active) return undefined;
    const frame = window.requestAnimationFrame(requestMoreNearBottom);
    return () => window.cancelAnimationFrame(frame);
  }, [suspended, active, rows.length, searching, requestMoreNearBottom]);

  const overview = (
    <section className={cn('group-info-section', 'group-info-overview')} aria-label="群资料">
      <header className={cn('group-info-heading')}>
        <button
          className={cn('group-info-title-button')}
          type="button"
          title="查看完整群资料"
          style={{ gap: 2 }}
          onClick={() => onOpenDetail?.('profile')}
        >
          <strong>群资料</strong>
          {onOpenDetail ? (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 2,
                marginLeft: 6,
                color: 'var(--weq-accent-effective)',
                fontSize: 12,
                fontWeight: 400,
              }}
            >
              查看完整资料
              <ChevronRight size={13} />
            </span>
          ) : null}
        </button>
        {onClose ? (
          <button
            type="button"
            className="weq-group-info-close"
            title="关闭群资料"
            aria-label="关闭群资料"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        ) : null}
      </header>
      <div className={cn('group-info-meta-list')}>
        {metaRows.length > 0 ? (
          metaRows.map(([label, value]) => (
            <button
              className={cn('group-info-meta-row')}
              type="button"
              key={label}
              onClick={() => onOpenDetail?.('profile')}
            >
              <span>{label}</span>
              <strong
                data-privacy-sensitive={
                  ['群名称', '群号', '群简介', '群备注', '群地点', '入群问题'].includes(label) ||
                  undefined
                }
              >
                {label === '群容量' || label === '创建时间' ? (
                  <NumericText>{value}</NumericText>
                ) : (
                  value
                )}
              </strong>
            </button>
          ))
        ) : profileLoading ? (
          <GroupInfoSkeleton />
        ) : (
          <p className={cn('placeholder-text')}>暂无更多资料</p>
        )}
        {!conversation.generated ? (
          <GroupProfileMetrics groupCode={conversation.id}>
            {(rows) =>
              rows.map(([label, value]) => (
                <button
                  className={cn('group-info-meta-row')}
                  type="button"
                  key={label}
                  onClick={() => onOpenDetail?.('profile')}
                >
                  <span>{label}</span>
                  <strong>{value}</strong>
                </button>
              ))
            }
          </GroupProfileMetrics>
        ) : null}
      </div>
    </section>
  );
  const announcementSection = onOpenAnnouncements ? (
    <section
      className={layout === 'sidebar' ? 'weq-group-summary' : 'weq-group-announcement'}
      aria-label="群公告"
    >
      <button
        type="button"
        onClick={(event) => onOpenAnnouncements(event.currentTarget)}
        title={announcement || '查看群公告'}
        aria-label="查看群公告"
        aria-expanded={activeFeature === 'announcements'}
      >
        {layout === 'sidebar' ? (
          <>
            <strong>公告</strong>
            <span
              className="weq-group-summary-text"
              data-privacy-sensitive={Boolean(announcement) || undefined}
            >
              {announcement || '暂无群公告'}
            </span>
            <ChevronRight size={14} />
          </>
        ) : (
          <span>
            <strong>群公告</strong>
            <ChevronRight size={14} />
          </span>
        )}
      </button>
      {layout === 'profile' ? (
        <p
          tabIndex={0}
          aria-label="公告内容"
          data-privacy-sensitive={Boolean(announcement) || undefined}
        >
          {announcement || '暂无群公告'}
        </p>
      ) : null}
    </section>
  ) : null;
  const contentActions =
    onOpenEssence || onOpenAlbums || onOpenFiles || onOpenSign ? (
      <nav className="weq-group-content-actions" aria-label="群内容">
        {onOpenSign ? (
          <button
            type="button"
            onClick={(event) => onOpenSign(event.currentTarget)}
            aria-expanded={activeFeature === 'sign'}
            title="群打卡"
          >
            <CalendarCheck size={17} />
            <span>打卡</span>
          </button>
        ) : null}
        {onOpenEssence ? (
          <button
            type="button"
            onClick={(event) => onOpenEssence(event.currentTarget)}
            aria-expanded={activeFeature === 'essence'}
            title="群精华"
          >
            <FEATURE_ICONS.groupEssence size={17} aria-hidden />
            <span>精华</span>
          </button>
        ) : null}
        {onOpenAlbums ? (
          <button
            type="button"
            onClick={(event) => onOpenAlbums(event.currentTarget)}
            title="群相册"
          >
            <FEATURE_ICONS.groupAlbum size={17} aria-hidden />
            <span>相册</span>
          </button>
        ) : null}
        {onOpenFiles ? (
          <button
            type="button"
            onClick={(event) => onOpenFiles(event.currentTarget)}
            title="群文件"
          >
            <FEATURE_ICONS.groupFile size={17} aria-hidden />
            <span>文件</span>
          </button>
        ) : null}
      </nav>
    ) : null;
  const memberList = (
    <section className={cn('group-info-section', 'member-list-section')}>
      <header className={cn('group-info-heading group-info-title-row')}>
        <strong id={memberHeadingId}>
          群聊成员{' '}
          {searching ? (
            <NumericText>{`${rows.length}/${memberSearch?.total ?? 0}`}</NumericText>
          ) : (
            <span className="weq-number weq-number-inherit">{conversation.group.memberCount}</span>
          )}
        </strong>
        {onAddMember ? (
          <button
            type="button"
            className="icon-button weq-group-add-member"
            title="添加成员"
            aria-label="添加成员"
            onClick={onAddMember}
          >
            <UserPlus size={16} />
          </button>
        ) : null}
        <div className="group-info-member-actions">
          {memberOrder ? (
            <DirectorySortMenu
              active={active && !suspended}
              className="icon-button group-info-sort-button"
              triggerIcon={<ArrowDownUp size={16} aria-hidden />}
              highlighted={
                memberOrder.sort !== 'displayName' ||
                memberOrder.descending ||
                memberOrder.prioritizeAdmins !== GROUP_MEMBER_PRIORITIZE_ADMINS_DEFAULT
              }
              options={memberOrder.options}
              sort={memberOrder.sort}
              descending={memberOrder.descending}
              onSort={memberOrder.onSort}
              onDirection={memberOrder.onDirection}
            >
              {memberOrder.onPrioritizeAdmins ? (
                <div className="weq-directory-sort-toggle">
                  <span>群主和管理员始终最前</span>
                  <Toggle
                    label="群主和管理员始终最前"
                    checked={Boolean(memberOrder.prioritizeAdmins)}
                    onChange={memberOrder.onPrioritizeAdmins}
                  />
                </div>
              ) : null}
            </DirectorySortMenu>
          ) : null}
          {onOpenLeftMembers || (!conversation.generated && !memberHeadingId) ? (
            <button
              className="icon-button"
              type="button"
              title="更多成员操作"
              aria-label="更多成员操作"
              aria-haspopup="menu"
              aria-expanded={Boolean(memberMenu)}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setMemberMenu((current) =>
                  current
                    ? null
                    : { x: rect.right, y: rect.bottom + 4, anchor: event.currentTarget },
                );
              }}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : null}
        </div>
        {(layout === 'sidebar' || memberHeadingId) && onClose ? (
          <button
            type="button"
            className="weq-group-sidebar-close icon-button"
            title={memberHeadingId ? '关闭群成员列表' : '关闭群聊侧栏'}
            aria-label={memberHeadingId ? '关闭群成员列表' : '关闭群聊侧栏'}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        ) : null}
      </header>
      <div className={cn('group-info-member-search')}>
        <Search size={13} />
        <input
          type="text"
          autoFocus={autoFocusSearch}
          value={memberSearch?.keyword ?? ''}
          placeholder={conversation.generated ? '搜索成员名称' : '搜索昵称 / 群昵称 / QQ号'}
          aria-label="搜索群成员"
          spellCheck={false}
          onChange={(event) => onMemberSearchChange?.(event.target.value)}
        />
        {memberSearch?.keyword ? (
          <button
            className={cn('group-info-member-search-clear')}
            type="button"
            title="清除搜索"
            aria-label="清除搜索"
            onClick={() => onMemberSearchChange?.('')}
          >
            <X size={12} />
          </button>
        ) : null}
      </div>
      {memberOrder?.fill ? (
        <div className="group-info-member-sort-status">
          <button
            type="button"
            className="weq-set-btn"
            disabled={memberOrder.fill.running}
            onClick={memberOrder.fill.start}
          >
            {memberOrder.fill.running ? '正在补取资料…' : '补取缺少的资料'}
          </button>
          {memberOrder.fill.message ? (
            <small role={memberOrder.fill.failed ? 'alert' : 'status'}>
              {memberOrder.fill.message}
            </small>
          ) : null}
        </div>
      ) : memberOrder?.preparing ? (
        <div className="group-info-member-sort-status" role="status">
          正在整理本地私聊记录…
        </div>
      ) : null}
      <div
        className={cn('group-info-member-list')}
        ref={memberListRef}
        onScroll={requestMoreNearBottom}
      >
        {searching && rows.length === 0 && !fetching ? (
          <EmptyState compact icon={<SearchX />} title="没有匹配的成员" />
        ) : null}
        {rosterEmpty && !fetching ? <EmptyState compact title="暂无本地群成员记录" /> : null}
        <GroupMemberRows
          members={rows}
          onOpenMember={onOpenMember}
          getMemberChatShortcut={getMemberChatShortcut}
          onMemberContextMenu={onMemberContextMenu}
          details={memberOrder?.details}
          groupCode={conversation.generated ? undefined : conversation.group.identityValue}
          groupName={conversation.generated ? undefined : conversation.group.name}
        />
        {searching && rows.length > 0 && memberSearch?.hasMore ? (
          <div className={cn('group-info-member-hint')}>
            已显示 <span className="weq-number weq-number-inherit">{rows.length}</span> /{' '}
            <span className="weq-number weq-number-inherit">{memberSearch?.total ?? 0}</span>{' '}
            位匹配成员，继续滚动加载更多
          </div>
        ) : null}
        {activeError ? (
          <div className={cn('group-info-member-error')}>
            加载失败：{activeError}
            {!searching && onRetryMembers ? (
              <button type="button" disabled={fetching} onClick={onRetryMembers}>
                <RefreshCw size={14} aria-hidden />
                重新加载
              </button>
            ) : null}
          </div>
        ) : fetching && rows.length === 0 ? (
          <GroupMembersSkeleton rows={8} />
        ) : fetchingMore ? (
          <div className={cn('group-info-member-loading')}>
            <GroupMembersSkeleton rows={1} />
          </div>
        ) : null}
      </div>
      <OverlayScrollbar
        scrollRef={memberListRef}
        className="weq-group-members-scrollbar"
        refreshKey={`members:${conversation.id}:${rows.length}`}
      />
    </section>
  );

  const memberActions: ConversationMenuAction[] = [];
  if (onOpenLeftMembers)
    memberActions.push({
      label: '已退群的成员',
      icon: <UserMinus size={15} />,
      action: onOpenLeftMembers,
    });

  return (
    <aside
      ref={memberPanelRef}
      hidden={hidden}
      inert={closing}
      className={cn(
        'group-info-panel',
        layout === 'sidebar' && 'weq-group-sections',
        layout === 'profile' && 'weq-group-profile-details',
      )}
      aria-label={layout === 'sidebar' ? '群聊侧栏' : '群聊资料'}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          onClose &&
          !activeFeature &&
          !memberMenu
        ) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {memberMenu && active && !suspended ? (
        conversation.generated ? (
          <ConversationActionsMenu
            {...memberMenu}
            dropdown
            label="成员操作"
            onClose={() => setMemberMenu(null)}
            actions={memberActions}
          />
        ) : (
          <GroupMemberActionsMenu
            key={conversation.id}
            conversation={conversation}
            menu={memberMenu}
            actions={memberActions}
            onClose={() => setMemberMenu(null)}
            onOpenMember={onOpenMember}
          />
        )
      ) : null}
      {membersOnly ? (
        memberList
      ) : layout === 'profile' ? (
        <>
          <div className="weq-group-profile-primary">
            {announcementSection}
            {overview}
            {groupTodos ?? null}
          </div>
          <div className="weq-group-profile-secondary">
            {contentActions}
            {memberList}
          </div>
        </>
      ) : (
        <>
          {announcementSection}
          {groupTodos ?? null}
          {contentActions}
          {memberList}
        </>
      )}
    </aside>
  );
}
