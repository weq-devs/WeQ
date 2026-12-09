// @ts-nocheck
import { Plus, Search, UsersRound, Download, Users, UserRound } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { ContactDirectoryContext } from '../../lib/conversationDirectory';
import { ContactRefreshButton } from '../../components/ContactRefreshButton';
import { ReminderDot } from '../../components/ReminderBadge';
import { FriendGroupCreateMenu } from '../../components/FriendGroupCreateMenu';
import { QQExactLookup, type QQExactLookupKind } from '../../components/QQExactLookup';
import {
  useContentMultiSelect,
  useRequestContentExport,
} from '../../state/contentSelection.shared';
import { ConversationActionsMenu } from '../../components/ConversationActionsMenu';
import { DirectoryToolbar } from '../../components/DirectoryToolbar';
import {
  allSelectionIdsSelected,
  toggleAllSelectionIds,
  invertSelectionIds,
} from '../../lib/multiSelection';
import { cn } from './classNames';
import { Avatar } from './primitives';
import type { ContactTab, MainView, User } from './types';
import { displayUserName } from './user';
import '../../styles/contact-navigation.css';
import { APP_NAVIGATION } from '../../lib/appNavigation';

const FriendNoticeIcon = APP_NAVIGATION['friend-notice'].icon;
const GroupNoticeIcon = APP_NAVIGATION['group-notice'].icon;
const GroupIntersectionIcon = APP_NAVIGATION['group-intersection'].icon;

export function SidebarHeader({
  user,
  view,
  query,
  onQueryChange,
  onOpenProfile,
  onOpenFriendNotices,
  onOpenGroupNotices,
  onOpenContactOverview,
  contactOverviewActive = false,
  contactTab,
  onContactTabChange,
  onRefreshContacts,
  refreshingContacts = false,
  showSearch = true,
  activeNotice,
  searchPanel,
  onSearchFocus,
  friendNoticeCount = 0,
  groupNoticeCount = 0,
}: {
  user: User;
  view: MainView;
  query: string;
  onQueryChange: (query: string) => void;
  onOpenProfile: () => void;
  onOpenFriendNotices: () => void;
  onOpenGroupNotices: () => void;
  onOpenContactOverview?: () => void;
  contactOverviewActive?: boolean;
  contactTab: ContactTab;
  onContactTabChange: (tab: ContactTab) => void;
  onRefreshContacts?: () => void;
  refreshingContacts?: boolean;
  showSearch?: boolean;
  activeNotice: 'friend' | 'group' | null;
  /**
   * 挂在搜索框正下方的浮层（统一搜索下拉 / 最近搜索）。
   *
   * 由 SidebarHeader 自己渲染，而不是塞进可滚动的 sidebar-body —— 挂在 body 里
   * 的话它会跟着列表一起被滚走，会话列表滚到中间时根本看不见。
   */
  searchPanel?: ReactNode;
  onSearchFocus?: () => void;
  friendNoticeCount?: number;
  groupNoticeCount?: number;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [lookupOpen, setLookupOpen] = useState<QQExactLookupKind | null>(null);
  const directory = useContext(ContactDirectoryContext);
  const selection = useContentMultiSelect({ kind: 'contacts', container: contactTab });
  const requestExport = useRequestContentExport();
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!addOpen) {
      return;
    }

    function closeOnOutside(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest('.sidebar-add-wrap')) {
        return;
      }
      if (target instanceof Node) {
        setAddOpen(false);
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setAddOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeOnOutside, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [addOpen]);

  const addMenuRef = useRef<HTMLDivElement>(null);
  useSurfaceRemovalFade(addMenuRef, { enabled: addOpen });

  function renderAddMenu() {
    return (
      <div className={cn('sidebar-add-wrap')}>
        <button
          type="button"
          className={cn('sidebar-add', addOpen && 'active')}
          title="搜索 QQ 号或群号"
          aria-label="搜索 QQ 号或群号"
          aria-expanded={addOpen}
          onClick={() => setAddOpen((open) => !open)}
        >
          <Plus size={24} />
        </button>
        {addOpen ? (
          <div ref={addMenuRef} data-weq-surface-motion="enter" className={cn('sidebar-add-menu')}>
            <button
              type="button"
              onClick={() => {
                setAddOpen(false);
                setLookupOpen('user');
              }}
            >
              <Search size={18} />
              <span>QQ 号搜索</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAddOpen(false);
                setLookupOpen('group');
              }}
            >
              <UsersRound size={18} />
              <span>群号搜索</span>
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  const title =
    view === 'contacts'
      ? '联系人'
      : view === 'agentlab'
        ? 'AgentLab'
        : view === 'tools'
          ? '应用'
          : displayUserName(user);

  return (
    <div
      className={cn(
        'sidebar-header',
        !showSearch && 'sidebar-header-no-search',
        view === 'contacts' && 'sidebar-header-contacts',
      )}
    >
      <div className={cn('mobile-sidebar-top')}>
        {lookupOpen && (
          <QQExactLookup key={lookupOpen} kind={lookupOpen} onClose={() => setLookupOpen(null)} />
        )}
        <button className={cn('mobile-sidebar-avatar')} type="button" onClick={onOpenProfile}>
          <Avatar
            name={displayUserName(user)}
            avatarUrl={user.avatarUrl}
            seed={user.identityValue}
          />
        </button>
        <div className={cn('mobile-sidebar-title')}>
          <strong>{title}</strong>
          {view === 'messages' ? (
            <span>
              <i />
              在线
            </span>
          ) : null}
        </div>
        <div className={cn('mobile-sidebar-actions')}>{renderAddMenu()}</div>
      </div>
      {showSearch ? (
        <div className={cn('search-row')}>
          <label className={cn('search-box')}>
            <Search size={22} />
            <input
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onFocus={() => onSearchFocus?.()}
              aria-label="搜索会话、联系人和群"
              placeholder="搜索"
            />
          </label>
          <div className={cn('desktop-sidebar-add')}>{renderAddMenu()}</div>
          {searchPanel ? <div className={cn('search-panel-slot')}>{searchPanel}</div> : null}
        </div>
      ) : null}
      {view === 'contacts' ? (
        <div className={cn('contact-tools')}>
          <DirectoryToolbar
            noun="联系人"
            query={directory?.query ?? ''}
            onQuery={(value) => directory?.onQuery(value)}
            selecting={selection.selectionMode}
            onSelecting={selection.setSelectionMode}
            count={selection.selectedIds.size}
            allSelected={allSelectionIdsSelected(directory?.ids ?? [], selection.selectedIds)}
            onSelectAll={() =>
              selection.setSelectedIds(
                toggleAllSelectionIds(directory?.ids ?? [], selection.selectedIds),
              )
            }
            onInvert={() =>
              selection.setSelectedIds(
                invertSelectionIds(directory?.ids ?? [], selection.selectedIds),
              )
            }
            endAction={(searching, closeSearch) => (
              <FriendGroupCreateMenu
                showGroup={contactTab === 'friends'}
                onLookup={setLookupOpen}
                searching={searching}
                onCloseSearch={closeSearch}
              />
            )}
          >
            {requestExport && (
              <button
                type="button"
                aria-label="导出名单"
                title="导出名单"
                aria-haspopup="menu"
                aria-expanded={Boolean(exportMenu)}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setExportMenu({ x: rect.left, y: rect.bottom + 4 });
                }}
              >
                <Download size={15} />
              </button>
            )}
            {onRefreshContacts ? (
              <ContactRefreshButton onRefresh={onRefreshContacts} refreshing={refreshingContacts} />
            ) : null}
          </DirectoryToolbar>
          {exportMenu && requestExport && (
            <ConversationActionsMenu
              x={exportMenu.x}
              y={exportMenu.y}
              label="名单导出"
              onClose={() => setExportMenu(null)}
              actions={[
                {
                  label: '导出联系人名单',
                  icon: <UserRound size={16} />,
                  action: () =>
                    requestExport({
                      owner: { kind: 'contacts', container: 'friends' },
                      scope: { type: 'all' },
                    }),
                },
                {
                  label: '导出群聊名单',
                  icon: <Users size={16} />,
                  action: () =>
                    requestExport({
                      owner: { kind: 'contacts', container: 'group-list' },
                      scope: { type: 'all' },
                    }),
                },
              ]}
            />
          )}
          <div className="contact-notice-row">
            <button
              type="button"
              className={cn(contactToolButtonClass(activeNotice === 'friend'))}
              aria-current={activeNotice === 'friend' ? 'page' : undefined}
              title={APP_NAVIGATION['friend-notice'].label}
              onClick={onOpenFriendNotices}
            >
              <span className={cn('notice-entry-label')}>
                <FriendNoticeIcon size={15} aria-hidden />
                <span className="notice-entry-text">{APP_NAVIGATION['friend-notice'].label}</span>
                {friendNoticeCount > 0 && (
                  <ReminderDot
                    className="notice-entry-dot"
                    role="status"
                    aria-label="有新的好友通知"
                  />
                )}
              </span>
            </button>
            <button
              type="button"
              className={cn(contactToolButtonClass(activeNotice === 'group'))}
              aria-current={activeNotice === 'group' ? 'page' : undefined}
              title={APP_NAVIGATION['group-notice'].label}
              onClick={onOpenGroupNotices}
            >
              <span className={cn('notice-entry-label')}>
                <GroupNoticeIcon size={15} aria-hidden />
                <span className="notice-entry-text">{APP_NAVIGATION['group-notice'].label}</span>
                {groupNoticeCount > 0 && (
                  <ReminderDot
                    className="notice-entry-dot"
                    role="status"
                    aria-label="有新的群通知"
                  />
                )}
              </span>
            </button>
            <button
              type="button"
              className={cn(contactToolButtonClass(contactOverviewActive))}
              aria-current={contactOverviewActive ? 'page' : undefined}
              aria-label={APP_NAVIGATION['group-intersection'].label}
              title={APP_NAVIGATION['group-intersection'].label}
              onClick={onOpenContactOverview}
            >
              <span className="notice-entry-label">
                <GroupIntersectionIcon size={15} aria-hidden />
                <span className="notice-entry-text">
                  {APP_NAVIGATION['group-intersection'].label}
                </span>
              </span>
            </button>
          </div>
          <div className="contact-list-controls">
            <div className={cn('contact-tab-switch')} role="tablist" aria-label="联系人类型">
              <button
                type="button"
                className={cn(contactTabButtonClass(contactTab === 'friends'))}
                onClick={() => onContactTabChange('friends')}
              >
                好友
              </button>
              <button
                type="button"
                className={cn(contactTabButtonClass(contactTab === 'groups'))}
                onClick={() => onContactTabChange('groups')}
              >
                群聊
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function contactToolButtonClass(active: boolean) {
  return cn('weq-contact-notice-entry', active && 'active');
}

function contactTabButtonClass(active: boolean) {
  return cn(active && 'active');
}
