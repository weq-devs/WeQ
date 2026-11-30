// @ts-nocheck
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { Plug, ShieldAlert } from 'lucide-react';
import { useMobileWebLayout, useMobileWebViewport } from '../../hooks/useMobileWebViewport';
import type { ShellNavigation } from './shellController';
import { TitleBarSearch } from '../../components/TitleBarSearch';
import {
  useWorkspaceMainPageOpen,
  useWorkspacePageOpen,
  useWorkspaceSidecarOpen,
  useWorkspaceMobilePage,
} from '../../components/WorkspacePages.shared';
import { fadeInSurface } from '../../lib/surfaceMotion';
import { cn } from './classNames';
import { AppRail } from './rail';
import { SidebarHeader, SidebarResizeHandle } from './sidebar';
import { TitleBar } from './TitleBar';
import { IS_MAC, IS_WEB } from '../../lib/target.shared';
import { MobileWebNavigation } from '../../components/MobileWebNavigation';
import { MobileNavigationRuntime } from '../../components/MobileNavigationRuntime';
import { MobileRootPreviews } from '../../components/MobileRootPreviews';
import { RemoteShellMenuButton } from '../../components/RemoteShellMenus';
import type { ContactNoticeView, ContactTab, MainView, SettingsTab, User } from './types';
import type { ProfileGroup } from '../../lib/profileNavigation';
import { useAntiRecallTriggerNotice } from '../../lib/antiRecallStatus';
import { antiRecallStateLabels } from '../../../../shared/anti_recall_status';
import '../../styles/settings-controls.css';
import '../../styles/anti-recall-settings.css';

export function ChatShell({
  user,
  selfProfileGroup,
  view,
  query,
  contactTab,
  activeNotice,
  contactOverviewActive = false,
  sidebarWidth,
  settingsOpen = false,
  mainOpen,
  messageBadgeCount,
  onMessageBadgeClick,
  messageBadgeActionLabel,
  contactBadgeCount,
  mailBadgeCount,
  mailBadgePending,
  showTools = true,
  railFooterContent,
  friendNoticeCount,
  groupNoticeCount,
  searchPanel,
  onSearchFocus,
  onSearchDismiss,
  sidebarContent,
  mainContent,
  children,
  onViewChange,
  onOpenSettings,
  onOpenCollection,
  onOpenDressUp,
  onOpenProfile,
  onOpenAbout,
  onOpenInvite,
  onOpenWonderfulTools,
  onOpenAntiRecall,
  apiPending = false,
  onOpenApiSettings,
  onOpenDbRepair,
  onOpenQzoneAlbum,
  onQueryChange,
  onOpenFriendNotices,
  onOpenGroupNotices,
  onOpenContactOverview,
  onContactTabChange,
  onRefreshContacts,
  refreshingContacts,
  onSidebarWidthChange,
  onGoHome,
  activeRailItem,
}: {
  user: User;
  selfProfileGroup?: ProfileGroup;
  view: MainView;
  query: string;
  contactTab: ContactTab;
  activeNotice: ContactNoticeView | null;
  contactOverviewActive?: boolean;
  sidebarWidth: number;
  settingsOpen?: boolean;
  mainOpen: boolean;
  messageBadgeCount: number;
  onMessageBadgeClick?: () => void;
  messageBadgeActionLabel?: string;
  contactBadgeCount: number;
  mailBadgeCount?: number;
  mailBadgePending?: boolean;
  showTools?: boolean;
  railFooterContent?: ReactNode;
  friendNoticeCount: number;
  groupNoticeCount: number;
  /** 搜索框下方的浮层（统一搜索下拉 / 最近搜索）。 */
  searchPanel?: ReactNode;
  onSearchFocus?: () => void;
  onSearchDismiss?: () => void;
  sidebarContent: ReactNode;
  mainContent: ReactNode;
  children?: ReactNode;
  onViewChange: (view: MainView, navigation?: ShellNavigation) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenCollection: () => void;
  onOpenDressUp: () => void;
  onOpenProfile: () => void;
  onOpenAbout: () => void;
  onOpenInvite: () => void;
  onOpenWonderfulTools: () => void;
  onOpenAntiRecall: () => void;
  apiPending?: boolean;
  onOpenApiSettings?: () => void;
  onOpenDbRepair: () => void;
  onOpenQzoneAlbum: () => void;
  onQueryChange: (query: string) => void;
  onOpenFriendNotices: () => void;
  onOpenGroupNotices: () => void;
  onOpenContactOverview?: () => void;
  onContactTabChange: (tab: ContactTab) => void;
  onRefreshContacts?: () => void;
  refreshingContacts?: boolean;
  onSidebarWidthChange: (width: number) => void;
  onGoHome?: () => void;
  activeRailItem?: 'settings' | 'dressup';
}) {
  const pageOpen = useWorkspacePageOpen();
  const mobilePage = useWorkspaceMobilePage();
  const root = useRef<HTMLDivElement>(null);
  const sidebarBodyRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const singleColumn = useMobileWebLayout();
  const sharedShell = IS_WEB || singleColumn;
  useMobileWebViewport(root, sharedShell);
  const mainPageOpen = useWorkspaceMainPageOpen();
  const sidecarOpen = useWorkspaceSidecarOpen();
  const sidebarHidden = settingsOpen || mainPageOpen || (view === 'messages' && sidecarOpen);
  // 宽屏主视图原位替换时淡入；单栏由 MobileNavigationRuntime 负责转场。
  const previousView = useRef(view);
  useLayoutEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    if (singleColumn) return;
    fadeInSurface(mainRef.current);
    fadeInSurface(sidebarBodyRef.current);
  }, [singleColumn, view]);
  const shellStyle = {
    '--sidebar-width': `${sidebarHidden ? 0 : sidebarWidth}px`,
  } as CSSProperties;
  const mobileDetail =
    !mobilePage && (pageOpen || ((view === 'messages' || view === 'contacts') && mainOpen));
  const mobileWorkspace =
    Boolean(mobilePage) ||
    (view !== 'messages' && view !== 'contacts' && view !== 'tools' && view !== 'more');
  const triggerNotice = useAntiRecallTriggerNotice();
  const antiRecallIndicator = triggerNotice && (
    <button
      type="button"
      className="weq-set-status-badge weq-title-status-indicator weq-ar-trigger-indicator"
      data-tone="warning"
      title={`防撤回：${antiRecallStateLabels[triggerNotice.state]}`}
      aria-label={`防撤回：${antiRecallStateLabels[triggerNotice.state]}，打开设置`}
      onClick={onOpenAntiRecall}
    >
      <ShieldAlert size={15} aria-hidden />
      <span>防撤回待处理</span>
    </button>
  );
  const statusIndicators = (
    <>
      {antiRecallIndicator}
      {apiPending ? (
        <button
          type="button"
          className="weq-set-status-badge weq-title-status-indicator"
          data-tone="warning"
          title="打开 API 配置"
          aria-label="API 待配置，打开设置"
          onClick={onOpenApiSettings}
        >
          <Plug size={15} aria-hidden />
          <span>API 待配置</span>
        </button>
      ) : null}
    </>
  );
  const renderSidebarHeader = (page: MainView, preview = false) => (
    <SidebarHeader
      user={user}
      showSearch={false}
      view={page}
      query={query}
      onQueryChange={onQueryChange}
      onOpenProfile={onOpenProfile}
      onOpenFriendNotices={onOpenFriendNotices}
      onOpenGroupNotices={onOpenGroupNotices}
      onOpenContactOverview={onOpenContactOverview}
      contactOverviewActive={contactOverviewActive && (!singleColumn || mainOpen)}
      contactTab={contactTab}
      onContactTabChange={onContactTabChange}
      onRefreshContacts={onRefreshContacts}
      refreshingContacts={refreshingContacts}
      activeNotice={activeNotice}
      searchPanel={preview ? undefined : searchPanel}
      onSearchFocus={onSearchFocus}
      friendNoticeCount={friendNoticeCount}
      groupNoticeCount={groupNoticeCount}
    />
  );

  return (
    <div
      ref={root}
      className={cn(
        'app-shell-root',
        IS_MAC && 'is-mac',
        !IS_WEB && 'is-desktop-shell',
        sharedShell && 'weq-web-shell',
      )}
      data-mobile-detail={mobileDetail || undefined}
      data-mobile-workspace={mobileWorkspace || undefined}
      data-mobile-root-view={view}
      data-weq-diagnostic-view={import.meta.env.DEV ? view : undefined}
    >
      <TitleBar
        user={user}
        group={selfProfileGroup}
        windowOnly={!IS_WEB && singleColumn}
        homeActive={view === 'home'}
        onGoHome={onGoHome}
        statusIndicators={!singleColumn ? statusIndicators : undefined}
        search={
          <TitleBarSearch
            persistent
            query={query}
            onQueryChange={onQueryChange}
            onSearchFocus={onSearchFocus}
            onSearchDismiss={onSearchDismiss}
            results={searchPanel}
          />
        }
        trailing={!singleColumn && <RemoteShellMenuButton />}
      />
      {sharedShell && <MobileNavigationRuntime root={root} />}
      {sharedShell && (
        <MobileWebNavigation
          user={user}
          selfProfileGroup={selfProfileGroup}
          view={view}
          hidden={mobileDetail}
          query={query}
          onQueryChange={onQueryChange}
          onSearchFocus={onSearchFocus}
          onSearchDismiss={onSearchDismiss}
          searchPanel={searchPanel}
          statusIndicators={singleColumn ? statusIndicators : undefined}
          messageBadgeCount={messageBadgeCount}
          onMessageBadgeClick={onMessageBadgeClick}
          contactBadgeCount={contactBadgeCount}
          mailBadgeCount={mailBadgeCount}
          mailBadgePending={mailBadgePending}
          onViewChange={onViewChange}
          onOpenSettings={onOpenSettings}
          onOpenDressUp={onOpenDressUp}
          onOpenCollection={onOpenCollection}
        />
      )}
      <div className={cn('app-shell', view === 'tools' && 'app-shell-tools')} style={shellStyle}>
        <AppRail
          user={user}
          activeRailItem={activeRailItem}
          view={view}
          onViewChange={onViewChange}
          onOpenSettings={onOpenSettings}
          onOpenCollection={onOpenCollection}
          onOpenDressUp={onOpenDressUp}
          onOpenProfile={onOpenProfile}
          onOpenAbout={onOpenAbout}
          onOpenInvite={onOpenInvite}
          onOpenWonderfulTools={onOpenWonderfulTools}
          onOpenAntiRecall={onOpenAntiRecall}
          onOpenDbRepair={onOpenDbRepair}
          onOpenQzoneAlbum={onOpenQzoneAlbum}
          messageBadgeCount={messageBadgeCount}
          onMessageBadgeClick={onMessageBadgeClick}
          messageBadgeActionLabel={messageBadgeActionLabel}
          contactBadgeCount={contactBadgeCount}
          mailBadgeCount={mailBadgeCount}
          mailBadgePending={mailBadgePending}
          showTools={showTools}
          footerContent={railFooterContent}
          hideAvatar={true}
        />
        <aside
          hidden={sidebarHidden}
          className={cn(
            'sidebar',
            view === 'home' && 'is-home-view',
            view === 'agentlab' && 'is-agentlab-view',
            view === 'cache' && 'is-cache-view',
            view === 'qzone' && 'is-qzone-view',
            view === 'mail' && 'is-mail-view',
            view === 'channel' && 'is-channel-view',
          )}
        >
          {renderSidebarHeader(view)}
          <div
            ref={sidebarBodyRef}
            className={cn('sidebar-body', view === 'agentlab' && 'is-agentlab-sidebar')}
          >
            {sidebarContent}
          </div>
        </aside>
        {!sidebarHidden && (
          <SidebarResizeHandle width={sidebarWidth} onWidthChange={onSidebarWidthChange} />
        )}
        <main ref={mainRef} className={cn('chat-main', (mainOpen || pageOpen) && 'chat-main-open')}>
          {mainContent}
        </main>
      </div>
      {sharedShell && (
        <MobileRootPreviews renderHeader={(page) => renderSidebarHeader(page, true)} />
      )}
      {children}
    </div>
  );
}
