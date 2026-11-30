import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ContextType,
  type ReactElement,
  type ReactNode,
} from 'react';
import { AlertTriangle, ArrowLeft, ChevronRight, X } from 'lucide-react';
import { z } from 'zod/v3';
import { settingFeatureAllowed } from '../../../shared/feature_access';
import { useMobileBack, mobileBack } from '../hooks/useMobileNavigation';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import type { SettingsNavigation } from '../hooks/useSettingsNavigation';
import { DraftCloseContext, useDraftClose } from '../lib/draftClose';
import { pageSnapshots } from '../lib/pageSnapshots';
import { useRemoteClient } from '../lib/remoteClient';
import { clientSurface } from '../lib/clientSurface';
import { flushSettingsSaves, hasPendingSettingsSaves } from '../lib/settingsSaveQueue';
import { useEnhancementUpdateBadge } from '../lib/unreadMarkers';
import { useAppLock } from '../state/lock';
import type { MaintenanceTool } from './settings/DataMaintenanceSection';
import { Modal } from './Dialog';
import { PanelLoading } from './LoadingIndicator';
import { PageSnapshotsFallback } from './PageSnapshots';
import { usePageSnapshotKey, usePageSnapshotReset, usePageState } from './PageSnapshots.shared';
import { ReminderDot } from './ReminderBadge';
import { TabActivity } from './RetainedTabs';
import { useToastApi } from './Toast.shared';
import { WorkspacePage } from './WorkspacePages';
import {
  BeforeLoginSettingsContext,
  type SettingsNavigateContext,
} from './settings/controls.shared';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_PAGE_LABELS,
  resolveSettingsTarget,
  type ResolvedSettingsTarget,
  type SectionId,
  type SettingsPageId,
} from './settings/navigation';
import { SettingsPageIcon } from './settings/pageIcons';
import type { SettingsSearchTarget } from './settings/searchTarget';
import '../styles/settings-responsive.css';
import '../styles/settings-navigation.css';
import '../styles/mobile-web.css';
import '../styles/app-search.css';

const DEFAULT_SETTINGS_PAGE: SettingsPageId = 'overview';

export type SettingsWorkspaceProps = {
  open: boolean;
  beforeLogin?: boolean;
  nativeWindow?: boolean;
  onClose: () => void;
  /**
   * 打开时先落到哪一屏。每次 `open` 从 false 变 true 都会重新应用 ——
   * 否则"先关掉、再从损坏弹窗点进来"会停在用户上次看的那个分区上。
   */
  initialSection?: SectionId;
  searchTarget?: SettingsSearchTarget | null;
  onOpenMaintenance?: (tool: MaintenanceTool) => void;
  onOpenRecalls?: (kind: 'c2c' | 'group', conv: string) => void;
  onOpenJoinedProjectGroup?: (isActive: () => boolean) => Promise<boolean>;
  recallDetails?: ReactNode;
  onCloseRecalls?: () => void;
  isCurrentSource?: () => boolean;
  navigationGuard?: { current: SettingsNavigation | null };
};

export type SettingsPageContentProps = Pick<
  SettingsWorkspaceProps,
  | 'searchTarget'
  | 'recallDetails'
  | 'onCloseRecalls'
  | 'isCurrentSource'
  | 'onOpenJoinedProjectGroup'
> & {
  activePage: SettingsPageId;
  target: ResolvedSettingsTarget;
  linkedTarget: SettingsSearchTarget | null;
  navigateToSetting: NonNullable<ContextType<typeof SettingsNavigateContext>>;
  requestClose: () => void;
  onOpenMaintenance: NonNullable<SettingsWorkspaceProps['onOpenMaintenance']>;
  onOpenRecalls: NonNullable<SettingsWorkspaceProps['onOpenRecalls']>;
  hasFeedbackDraft?: boolean;
};

export function SettingsWorkspace({
  PageContent,
  ...props
}: SettingsWorkspaceProps & {
  PageContent: ComponentType<SettingsPageContentProps>;
}): ReactElement {
  return (
    <PageSnapshotsFallback scope="bootstrap-settings">
      <BeforeLoginSettingsContext.Provider value={props.beforeLogin ?? false}>
        <SettingsContent {...props} PageContent={PageContent} />
      </BeforeLoginSettingsContext.Provider>
    </PageSnapshotsFallback>
  );
}

export function SettingsPageLoading({ activePage }: Pick<SettingsPageContentProps, 'activePage'>) {
  return (
    <div className="weq-settings-body">
      <div className="weq-set">
        <header className="weq-set-head">
          <div className="weq-set-head-title">
            <div className="weq-set-head-label">
              <span className="weq-set-head-icon" aria-hidden>
                <SettingsPageIcon page={activePage} />
              </span>
              <h3 className="weq-set-title">{SETTINGS_PAGE_LABELS[activePage]}</h3>
            </div>
          </div>
        </header>
        <PanelLoading />
      </div>
    </div>
  );
}

function SettingsContent({
  open,
  beforeLogin = false,
  nativeWindow = false,
  onClose,
  initialSection,
  searchTarget,
  onOpenMaintenance = () => {},
  onOpenRecalls = () => {},
  onOpenJoinedProjectGroup,
  recallDetails,
  onCloseRecalls,
  isCurrentSource,
  navigationGuard,
  PageContent,
}: SettingsWorkspaceProps & {
  PageContent: ComponentType<SettingsPageContentProps>;
}): ReactElement | null {
  const notificationToast = useToastApi();
  const surface = clientSurface(useRemoteClient());
  const hasExplicitTarget = initialSection !== undefined || searchTarget != null;
  const target = useMemo(
    () =>
      resolveSettingsTarget(searchTarget ?? { section: initialSection ?? DEFAULT_SETTINGS_PAGE }),
    [initialSection, searchTarget],
  );
  const [linkedTarget, setLinkedTarget] = useState<SettingsSearchTarget | null>(null);
  useEffect(() => setLinkedTarget(null), [initialSection, searchTarget]);
  const [savedPage, setActiveId] = usePageState<SettingsPageId | 'notification-badges'>(
    'settings:active',
    () => target.section,
    z.custom<SettingsPageId | 'notification-badges'>(
      (value) =>
        value === 'notification-badges' ||
        (typeof value === 'string' && Object.hasOwn(SETTINGS_PAGE_LABELS, value)),
    ),
  );
  const activeId =
    savedPage === 'notification-badges'
      ? resolveSettingsTarget({ section: savedPage }).section
      : savedPage;
  const packUpdate = useEnhancementUpdateBadge();
  const locked = useAppLock((state) => state.locked);
  const singleColumn = useMobileWebLayout();
  const [nav, setNav] = useState<HTMLElement | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(!singleColumn || hasExplicitTarget);
  const [detailFromDirectory, setDetailFromDirectory] = useState(!hasExplicitTarget);
  const [detailReturns, setDetailReturns] = useState<
    Array<{ page: SettingsPageId; target: SettingsSearchTarget | null }>
  >([]);
  const activePage = settingFeatureAllowed({ section: activeId }, surface)
    ? activeId
    : DEFAULT_SETTINGS_PAGE;
  const snapshots = usePageSnapshotReset('workspace:main:设置');
  const activeKey = usePageSnapshotKey('settings:active');
  useEffect(() => {
    if (!open || !activeKey) return;
    try {
      pageSnapshots.write(activeKey, activeId);
    } catch {
      notificationToast.push({ tone: 'error', title: '设置页面位置保存失败' });
    }
  }, [open, activeKey, activeId, notificationToast]);
  const activeSnapshots = usePageSnapshotReset('workspace:main:设置', `settings:${activeId}`);
  const feedbackSnapshots = usePageSnapshotReset('workspace:main:设置', 'settings:feedback');
  const [closing, setClosing] = useState(false);
  const guard = useDraftClose(() => setClosing(true), null);
  const alive = useRef(open);
  useEffect(() => {
    alive.current = open;
    return () => {
      alive.current = false;
    };
  }, [open]);
  const [pendingNavigation, setPendingNavigation] = useState<{ navigate: () => void } | null>(null);
  const snapshotDraft = useCallback(
    () => ({ dirty: snapshots.hasDrafts(), busy: false }),
    [snapshots],
  );
  const requestNavigation = useCallback<SettingsNavigation>(
    (navigate) => {
      const check = () => {
        if (!alive.current) return;
        const drafts = [...guard.drafts]
          .filter((read) => read !== snapshotDraft)
          .map((read) => read());
        if (drafts.some((draft) => draft.busy)) return;
        if (!activeSnapshots.hasDrafts() && !drafts.some((draft) => draft.dirty)) {
          navigate();
          return;
        }
        setPendingNavigation((current) => current ?? { navigate });
      };
      if (hasPendingSettingsSaves()) void flushSettingsSaves().then(check);
      else check();
    },
    [activeSnapshots, guard.drafts, snapshotDraft],
  );
  const switchSection = useCallback(
    (section: SettingsPageId, showMobileDetail: boolean, fromDirectory: boolean) => {
      if (!settingFeatureAllowed({ section }, surface)) section = DEFAULT_SETTINGS_PAGE;
      const apply = () => {
        if (section === 'model-usage')
          setLinkedTarget((current) => (current?.apiUsagePeriod ? null : current));
        setActiveId(section);
        setDetailReturns([]);
        setDetailFromDirectory(fromDirectory);
        setMobileDetailOpen(showMobileDetail);
      };
      if (section === activeId) apply();
      else requestNavigation(apply);
    },
    [activeId, requestNavigation, setActiveId, surface],
  );
  const navigateToSetting: SettingsPageContentProps['navigateToSetting'] = (
    section,
    settingId,
    options,
  ) => {
    const next = resolveSettingsTarget({
      section: section as SectionId,
      settingId,
    });
    if (surface === 'standalone-web' && !settingFeatureAllowed(next, surface)) return;
    requestNavigation(() => {
      if (singleColumn && mobileDetailOpen) {
        setDetailReturns((current) => [...current, { page: activePage, target: linkedTarget }]);
      }
      setLinkedTarget({ ...next, ...options, revision: Date.now() });
      setActiveId(next.section);
      setMobileDetailOpen(true);
    });
  };
  const applyEntry = useEffectEvent((section: SettingsPageId, explicit: boolean) => {
    switchSection(explicit ? section : activeId, !singleColumn || explicit, !explicit);
  });
  useEffect(() => {
    if (!open || !navigationGuard) return;
    navigationGuard.current = requestNavigation;
    return () => {
      if (navigationGuard.current === requestNavigation) navigationGuard.current = null;
    };
  }, [open, navigationGuard, requestNavigation]);
  useEffect(() => {
    if (!closing) return;
    // 子页先卸载并写回滚动快照，再统一清除，避免关闭后旧位置重新写入。
    try {
      snapshots.reset();
    } catch {
      notificationToast.push({
        tone: 'error',
        title: '设置页面状态清除失败',
        detail: '请检查本机存储后重试。',
      });
      setClosing(false);
      return;
    }
    setActiveId(DEFAULT_SETTINGS_PAGE);
    setMobileDetailOpen(false);
    onClose();
    setClosing(false);
  }, [closing, snapshots, setActiveId, onClose, notificationToast]);
  useEffect(() => {
    guard.drafts.add(snapshotDraft);
    return () => {
      guard.drafts.delete(snapshotDraft);
    };
  }, [guard.drafts, snapshotDraft]);

  useEffect(() => {
    if (open) applyEntry(target.section, hasExplicitTarget);
  }, [open, target, hasExplicitTarget]);

  useEffect(() => {
    // 多栏始终显示当前详情，回到单栏时继续显示同一页。
    if (open && !closing && !singleColumn && !mobileDetailOpen) setMobileDetailOpen(true);
  }, [open, closing, singleColumn, mobileDetailOpen]);

  useEffect(() => {
    if (open && (!singleColumn || !mobileDetailOpen)) {
      nav
        ?.querySelector<HTMLElement>('.weq-settings-nav-item.is-active')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [nav, open, activePage, mobileDetailOpen, singleColumn]);

  const requestClose = () => {
    if (hasPendingSettingsSaves())
      void flushSettingsSaves().then(() => {
        if (alive.current) guard.requestClose();
      });
    else guard.requestClose();
  };
  const previousDetail = singleColumn ? detailReturns.at(-1) : undefined;
  const returnToDirectory =
    singleColumn && mobileDetailOpen && detailFromDirectory && !previousDetail;
  const backLabel = previousDetail
    ? `返回${SETTINGS_PAGE_LABELS[previousDetail.page]}`
    : returnToDirectory
      ? '返回设置'
      : beforeLogin
        ? '关闭设置'
        : '返回';
  const back = () => {
    if (previousDetail) {
      requestNavigation(() => {
        setDetailReturns((current) => current.slice(0, -1));
        setActiveId(previousDetail.page);
        setLinkedTarget(previousDetail.target);
      });
    } else if (returnToDirectory) {
      requestNavigation(() => {
        setLinkedTarget(null);
        setMobileDetailOpen(false);
      });
    } else if (beforeLogin) requestClose();
    else requestNavigation(onClose);
  };
  useMobileBack(
    Boolean(nav) && open && !closing && singleColumn && mobileDetailOpen,
    back,
    30,
    () => nav?.parentElement ?? null,
  );
  const nativeCloseRef = useRef(requestClose);
  nativeCloseRef.current = requestClose;
  useEffect(() => {
    if (!nativeWindow || !open) return;
    const ipc = window.electron?.ipcRenderer;
    const off = ipc?.on('bootstrap-settings:request-close', () => nativeCloseRef.current());
    ipc?.send('bootstrap-settings:close-ready');
    return off;
  }, [nativeWindow, open]);

  if (!open || closing) return null;

  return (
    <DraftCloseContext.Provider value={guard.drafts}>
      <WorkspacePage
        title="设置"
        onClose={requestClose}
        onNavigate={onClose}
        onBack={back}
        standalone
      >
        <section
          className="weq-settings-dialog weq-mobile-settings"
          data-mobile-detail={mobileDetailOpen || undefined}
          data-mobile-back-to-directory={returnToDirectory || undefined}
          role="region"
          aria-label="设置"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <header className="weq-mobile-settings-header">
            {(!nativeWindow || mobileDetailOpen) && (
              <button
                type="button"
                aria-label={backLabel}
                title={backLabel}
                onClick={() => mobileBack() || back()}
              >
                <ArrowLeft size={22} />
              </button>
            )}
            <strong>设置</strong>
          </header>
          <nav ref={setNav} className="weq-settings-nav" aria-label="设置页面">
            <div className="weq-settings-nav-heading">
              <h2 className="weq-settings-nav-title">设置</h2>
            </div>
            <div className="weq-settings-nav-groups">
              {SETTINGS_NAV_GROUPS.map(({ id, label, sections }) => {
                const pages = sections.filter((page) =>
                  settingFeatureAllowed({ section: page }, surface),
                );
                if (!pages.length) return null;
                return (
                  <div className="weq-settings-nav-group" key={id}>
                    {id === 'overview' ? null : (
                      <h3 className="weq-settings-nav-group-title">{label}</h3>
                    )}
                    <ul aria-label={id === 'overview' ? undefined : label}>
                      {pages.map((page) => (
                        <li key={page}>
                          <button
                            type="button"
                            className={`weq-settings-nav-item${page === activePage ? ' is-active' : ''}`}
                            aria-current={page === activePage ? 'page' : undefined}
                            onClick={() => switchSection(page, true, true)}
                          >
                            <span className="weq-settings-nav-icon" aria-hidden="true">
                              <SettingsPageIcon page={page} />
                            </span>
                            <span className="weq-settings-nav-label">
                              {SETTINGS_PAGE_LABELS[page]}
                              {packUpdate && page === 'enhancement-packs' ? (
                                <ReminderDot
                                  className="weq-settings-update-mark"
                                  aria-label="有增强包更新"
                                />
                              ) : null}
                            </span>
                            <ChevronRight
                              className="weq-mobile-settings-chevron"
                              size={18}
                              aria-hidden
                            />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </nav>
          <div className="weq-settings-pages">
            {!singleColumn || mobileDetailOpen ? (
              <TabActivity active={!locked}>
                <PageContent
                  activePage={activePage}
                  target={target}
                  linkedTarget={linkedTarget}
                  searchTarget={searchTarget}
                  navigateToSetting={navigateToSetting}
                  requestClose={requestClose}
                  onOpenMaintenance={onOpenMaintenance}
                  onOpenRecalls={onOpenRecalls}
                  onOpenJoinedProjectGroup={onOpenJoinedProjectGroup}
                  recallDetails={recallDetails}
                  onCloseRecalls={onCloseRecalls}
                  isCurrentSource={isCurrentSource}
                  hasFeedbackDraft={activePage === 'overview' && feedbackSnapshots.hasDrafts()}
                />
              </TabActivity>
            ) : null}
          </div>
        </section>
      </WorkspacePage>
      {pendingNavigation && (
        <Modal
          onClose={() => setPendingNavigation(null)}
          className="weq-message-modal"
          labelledBy="weq-settings-leave-title"
        >
          <div className="weq-dialog weq-dialog-warning">
            <div className="weq-dialog-head">
              <span className="weq-dialog-icon" aria-hidden>
                <AlertTriangle size={20} strokeWidth={1.85} />
              </span>
              <h3 id="weq-settings-leave-title" className="weq-dialog-title">
                当前设置尚未保存
              </h3>
              <button
                type="button"
                className="weq-dialog-x"
                aria-label="继续编辑"
                onClick={() => setPendingNavigation(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="weq-dialog-body">
              先留在当前页保存，或暂时离开。暂时离开会保留未保存内容，返回后可继续编辑。
            </div>
            <div className="weq-dialog-foot">
              <button
                type="button"
                className="weq-action-soft"
                onClick={() => {
                  const navigate = pendingNavigation.navigate;
                  setPendingNavigation(null);
                  navigate();
                }}
              >
                暂时离开
              </button>
              <button
                type="button"
                className="weq-action-primary"
                onClick={() => {
                  setPendingNavigation(null);
                  const body = nav?.parentElement?.querySelector('.weq-settings-body');
                  const save = [
                    ...(body?.querySelectorAll<HTMLButtonElement>('button') ?? []),
                  ].find((button) => !button.disabled && button.textContent?.includes('保存'));
                  const control =
                    save ?? body?.querySelector<HTMLElement>('input, textarea, select');
                  control?.scrollIntoView?.({ block: 'center' });
                  control?.focus();
                }}
              >
                先保存
              </button>
            </div>
          </div>
        </Modal>
      )}
    </DraftCloseContext.Provider>
  );
}
