import { useObservedForwardResults } from '../hooks/useObservedForwardResults';
import type { RefObject } from 'react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CalendarTaskNavigationContext } from '../lib/calendarNavigation';
import { TaskResultNavigationContext } from '../lib/taskResultNavigation';
import { onNotificationNavigation } from '../lib/notificationNavigation.shared';
import { getCloneTasks, subscribeCloneTasks } from '../views/agentlab/cloneTaskStore';
import type { GeneratedSearchHit } from './search/types';
import type { ToolSearchRequest } from './search/appSearchCatalog';
import type { TaskPanelTab } from '@weq/service/feature-catalog';
import { ShieldAlert, X, Maximize2, Minimize2 } from 'lucide-react';
import type { ExportAuthorizationIndicatorState } from '../views/export/authorization';
import { Modal } from './Dialog';
import { AnnouncementEntry } from './AnnouncementCenter';
import { WorkspaceStatusDot } from './WorkspaceStatusDot';
import { RetainedTabs } from './RetainedTabs';
import {
  ExportTool,
  ExportViewer,
  AnalysisTool,
  AnalysisReportsTool,
  RoamingBackfillPanel,
} from './lazyWorkspaces';
import { preloadWorkspace } from './lazyWorkspaces.shared';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { summarizeWorkspaceTasks } from '../lib/workspaceIndicators';
import { useTaskNotifications } from '../hooks/useTaskNotifications';
import {
  useWorkspaceAnnouncementBadge,
  useWorkspaceTaskBadge,
} from '../hooks/useWorkspaceEntryBadges';
import { trpc } from '../trpc/client';
import {
  useContentExportRequest,
  useContentAnalysisRequest,
  useCurrentContentSelection,
} from '../state/contentSelection.shared';
import '../styles/workspace-tools.css';
import '../styles/workspace-menu.css';
import { useViewState } from '../state/view';
import { createToolDraft, type ToolDraft } from '../../../shared/content_selection';
import { initialExportMode } from '../views/export/exportScope';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { APP_NAVIGATION, navigationEntries } from '../lib/appNavigation';
import type {
  AnalysisReportRequest,
  AnalysisTarget,
  AnalysisToolRequest,
} from '../views/analysis/model';
import type { Conversation, Message } from '../im-template/template/types';
import type { RoamingTarget } from '@weq/service';
import { conversationAnalysisTarget } from '../lib/conversationActions';
import { useTaskArchive, useTaskArchiveChanges } from '../hooks/useTaskArchive';
import { useBackgroundTasks, backgroundTaskId } from '../hooks/useBackgroundTasks';
import type { ContentSelection } from '../../../shared/content_selection';
import type { ExportMode } from '../views/export/types';
import { IS_ELECTRON } from '../lib/target.shared';
import {
  analysisTargetForWorkspace,
  selectionForWorkspace,
  defaultSelectionForContext,
  exportEntryForWorkspace,
  type WorkspaceContext,
} from '../lib/toolTargets';

type Tool = 'export' | 'viewer' | 'backfill' | 'analysis' | 'analysis-reports';

function TaskToolbarAction({ onExpand }: { onExpand: () => void }) {
  const badge = useWorkspaceTaskBadge();
  return (
    <>
      <WorkspaceStatusDot badge={badge} overlay={false} />
      <button
        type="button"
        className="weq-workspace-control"
        title="打开完整任务面板"
        aria-label="打开完整任务面板"
        aria-description={badge?.description}
        onClick={onExpand}
      >
        <Maximize2 size={16} aria-hidden />
      </button>
    </>
  );
}

export function WorkspaceTools({
  accountScope,
  footerControls,
  onOpenAnalysis,
  onOpenComposition,
  assistantSearchTarget,
  searchRequest,
  hidden = false,
  currentConversation,
  conversationMessages,
  messageScroll,
  workspace,
  analysisRequest,
  roamingRequest,
  onOpenClone,
  onOpenAssistant,
  onOpenCalendarTask,
  onOpenAnalysisReport,
}: {
  accountScope: string;
  footerControls: ReactNode;
  onOpenAnalysis: (report: AnalysisReportRequest) => void;
  onOpenComposition?: () => void;
  assistantSearchTarget?: GeneratedSearchHit | null;
  searchRequest?: ToolSearchRequest | null;
  hidden?: boolean;
  currentConversation?: Conversation | null;
  conversationMessages?: readonly Message[];
  messageScroll?: RefObject<HTMLDivElement | null>;
  /** 当前界面上下文：主按钮据此决定进入哪个工具、带哪份内容。 */
  workspace?: WorkspaceContext;
  analysisRequest?: AnalysisToolRequest | null;
  roamingRequest?: { targets: RoamingTarget[]; revision: number } | null;
  onOpenClone?: (id: string) => void;
  onOpenAssistant?: (target?: GeneratedSearchHit) => void;
  onOpenCalendarTask?: (taskId: string) => Promise<boolean>;
  onOpenAnalysisReport?: (id: string) => Promise<boolean>;
}) {
  const mobile = useMobileWebLayout();
  const announcementBadge = useWorkspaceAnnouncementBadge();
  const [open, setOpen] = useState(false);
  const anchor = useWorkspaceMenu((state) => state.anchor);
  const closeMenu = useWorkspaceMenu((state) => state.close);
  const resetTaskBadges = useWorkspaceMenu((state) => state.resetTaskBadges);
  const syncTasks = useWorkspaceMenu((state) => state.syncTasks);
  const [expanded, setExpanded] = useState(false);
  const taskOpenRequest = useWorkspaceMenu((state) => state.taskOpenRequest);
  const handledTaskOpenRequest = useRef(taskOpenRequest);
  const taskListOpen =
    !hidden && Boolean(anchor || expanded || taskOpenRequest !== handledTaskOpenRequest.current);
  const lastAnchor = useRef<HTMLElement | null>(null);
  if (anchor) lastAnchor.current = anchor;
  const [exportAuthorization, setExportAuthorization] =
    useState<ExportAuthorizationIndicatorState | null>(null);
  const [tool, setTool] = useState<Tool>('export');
  const [taskTabRequest, setTaskTabRequest] = useState<{ scope: string; tab: TaskPanelTab } | null>(
    null,
  );
  const [analysisTarget, setAnalysisTarget] = useState<AnalysisTarget | undefined>();
  const [analysisMessageIds, setAnalysisMessageIds] = useState<string[] | undefined>();
  const [analysisFixedTarget, setAnalysisFixedTarget] = useState(false);
  const [exportFixedScope, setExportFixedScope] = useState(false);
  const [exportMode, setExportMode] = useState<ExportMode | undefined>();
  const [exportBaseline, setExportBaseline] = useState<string>();
  const [exportListRevision, setExportListRevision] = useState(0);
  const [roamingTargets, setRoamingTargets] = useState<RoamingTarget[]>([]);
  const [analysisSeed, setAnalysisSeed] = useState(0);
  const [roamingSeed, setRoamingSeed] = useState(0);
  const accountKey = useViewState((state) => state.openedUin);
  const [exportDraft, setExportDraft] = useState<{ key: string; draft: ToolDraft } | null>(null);
  const exportRequest = useContentExportRequest();
  const handledExportRequest = useRef<typeof exportRequest>(null);
  /** 最近一次内容页显式导出请求的选区（关闭工具后再次打开仍沿用这份草稿）。 */
  const requestedSelection = useRef<ContentSelection | null>(null);
  const handledAnalysisRequest = useRef<typeof analysisRequest>(null);
  const contentAnalysisRequest = useContentAnalysisRequest();
  const handledContentAnalysis = useRef<typeof contentAnalysisRequest>(null);
  useEffect(() => {
    if (
      !accountKey ||
      !contentAnalysisRequest ||
      handledContentAnalysis.current === contentAnalysisRequest
    )
      return;
    handledContentAnalysis.current = contentAnalysisRequest;
    closeMenu();
    setExpanded(false);
    setAnalysisFixedTarget(true);
    setAnalysisTarget({ ...contentAnalysisRequest.target });
    setAnalysisMessageIds(
      contentAnalysisRequest.messageIds ? [...contentAnalysisRequest.messageIds] : undefined,
    );
    setAnalysisSeed((previous) => previous + 1);
    setTool('analysis');
    setOpen(true);
  }, [accountKey, contentAnalysisRequest, closeMenu]);
  const handledRoamingRequest = useRef<typeof roamingRequest>(null);
  useEffect(() => {
    if (!accountKey || !analysisRequest || handledAnalysisRequest.current === analysisRequest)
      return;
    handledAnalysisRequest.current = analysisRequest;
    closeMenu();
    setExpanded(false);
    setAnalysisFixedTarget(true);
    setAnalysisTarget({ ...analysisRequest.target });
    setAnalysisMessageIds(undefined);
    setAnalysisSeed((previous) => previous + 1);
    setTool('analysis');
    setOpen(true);
  }, [accountKey, analysisRequest, closeMenu]);
  useEffect(() => {
    if (!accountKey || !roamingRequest || handledRoamingRequest.current === roamingRequest) return;
    handledRoamingRequest.current = roamingRequest;
    closeMenu();
    setExpanded(false);
    setRoamingTargets(roamingRequest.targets.map((target) => ({ ...target })));
    setRoamingSeed((previous) => previous + 1);
    setTool('backfill');
    setOpen(true);
  }, [accountKey, roamingRequest, closeMenu]);
  useEffect(() => {
    if (!accountKey || !exportRequest || handledExportRequest.current === exportRequest) return;
    handledExportRequest.current = exportRequest;
    closeMenu();
    setExpanded(false);
    // 记录这次显式请求的来源选择，供「关闭后再点主按钮」复用同一面板现场。
    requestedSelection.current = exportRequest.selection;
    setExportFixedScope(true);
    // 显式请求已经把内容定死了，面板里的种类列表没有意义，直接用请求自身的种类。
    setExportMode(initialExportMode(exportRequest.selection));
    setExportDraft({
      key: JSON.stringify([accountKey, exportRequest.selection]),
      draft: createToolDraft(accountKey, exportRequest.selection),
    });
    setTool('export');
    setOpen(true);
  }, [accountKey, exportRequest, closeMenu]);
  const handledAssistantTarget = useRef<typeof assistantSearchTarget>(null);
  useEffect(() => {
    if (assistantSearchTarget && handledAssistantTarget.current !== assistantSearchTarget) {
      handledAssistantTarget.current = assistantSearchTarget;
      setOpen(false);
      closeMenu();
      setExpanded(false);
      onOpenAssistant?.(assistantSearchTarget);
    }
  }, [assistantSearchTarget, closeMenu, onOpenAssistant]);
  const selection = useCurrentContentSelection();
  const { enabled: readTasks } = useQQReadActivity(!hidden, { onlineOnly: false });
  const taskConfig = trpc.account.getAccountConfig.useQuery(undefined, { enabled: readTasks });
  const taskUin = taskConfig.data?.uin;
  const taskConfigId = taskConfig.data?.configId;
  const taskBinding = useMemo(
    () =>
      taskUin && taskUin === accountKey && taskConfigId
        ? { expectedAccountUin: taskUin, expectedAccountConfigId: taskConfigId }
        : null,
    [accountKey, taskUin, taskConfigId],
  );
  const archive = useTaskArchive(taskBinding, readTasks);
  useTaskArchiveChanges(taskBinding, readTasks);
  const background = useBackgroundTasks(readTasks, archive.entries);
  useObservedForwardResults(
    hidden || taskListOpen ? null : taskBinding,
    currentConversation,
    conversationMessages,
    messageScroll,
    background.tasks,
    archive.entries,
  );
  const taskQueryOptions = {
    enabled: readTasks,
    refetchInterval: readTasks ? 5000 : (false as const),
  };
  const tasks = trpc.account.listExportTasks.useQuery(undefined, taskQueryOptions);
  const roamingTasks = trpc.account.roamingBackfill.list.useQuery(undefined, taskQueryOptions);
  const flashTasks = trpc.account.flashListDownloadTasks.useQuery(undefined, taskQueryOptions);
  const cloneTasks = useSyncExternalStore(subscribeCloneTasks, getCloneTasks);
  const taskUtils = trpc.useUtils();
  const localMediaOutputs = useMemo(
    () =>
      IS_ELECTRON &&
      JSON.stringify(
        tasks.data?.flatMap((task) =>
          task.status === 'completed' && task.resource?.kind === 'media'
            ? [[task.id, task.save?.status, task.save?.savedAt]]
            : [],
        ),
      ),
    [tasks.data],
  );
  useEffect(() => {
    if (localMediaOutputs && localMediaOutputs !== '[]') {
      void taskUtils.account.mediaResource.messageLocations.invalidate();
      void taskUtils.account.mediaResource.groupFileLocations.invalidate();
    }
  }, [localMediaOutputs, taskUtils]);
  const recoveredClones = JSON.stringify(
    background.tasks.flatMap(({ task }) =>
      task.kind === 'clone' && task.status === 'completed' ? [[task.id, task.updatedAt]] : [],
    ),
  );
  useEffect(() => {
    if (recoveredClones === '[]') return;
    void taskUtils.account.listAgentLabPersonas.invalidate();
    void taskUtils.account.getAgentLabPersonaDetail.invalidate();
    void taskUtils.account.getAgentLabPersona.invalidate();
  }, [recoveredClones, taskUtils]);
  const taskDataReady =
    tasks.data !== undefined &&
    roamingTasks.data !== undefined &&
    flashTasks.data !== undefined &&
    (!background.scope?.uin || Boolean(background.scope.configId)) &&
    background.query.data !== undefined &&
    archive.ready;
  const { running, items: taskItems } = summarizeWorkspaceTasks({
    archive: archive.entries,
    exports: tasks.data,
    clones: cloneTasks.filter((task) => task.accountId === accountKey),
    roaming: roamingTasks.data?.jobs,
    scanning: roamingTasks.data?.scanning,
    flash: flashTasks.data,
    background: background.tasks.map((entry) => ({ ...entry.task, id: backgroundTaskId(entry) })),
  });
  useTaskNotifications(accountScope, taskItems, taskDataReady, taskListOpen, hidden);
  useEffect(() => {
    if (accountScope && taskDataReady) syncTasks(accountScope, taskItems);
  }, [accountScope, taskItems, taskDataReady, syncTasks]);
  useEffect(
    () => () => {
      closeMenu();
      resetTaskBadges();
    },
    [closeMenu, resetTaskBadges],
  );
  const closeWorkspace = () => {
    if (mobile) useWorkspaceMenu.setState({ taskFocusId: null });
    closeMenu();
    setExpanded(false);
  };
  const close = () => setOpen(false);
  useEffect(
    () =>
      onNotificationNavigation((target) => {
        if (!target.dismissTaskPanel) return;
        closeMenu();
        setExpanded(false);
      }),
    [closeMenu],
  );
  const toolPage = mobile && tool !== 'analysis-reports';
  const ctx: WorkspaceContext = workspace ?? {
    view: 'messages',
    conversation: currentConversation ?? null,
  };
  const entry = exportEntryForWorkspace(ctx);

  /** 把选中的草稿交给导出面板。 */
  const openExport = (
    nextSelection: ContentSelection | null | undefined,
    options: { fixed?: boolean; mode?: ExportMode; baselineDirectory?: string } = {},
  ) => {
    closeWorkspace();
    setExportBaseline(options.baselineDirectory);
    const key = nextSelection && accountKey ? JSON.stringify([accountKey, nextSelection]) : null;
    // 同一份选择重新打开工具时保留面板现场（输入过的草稿、已选格式都还在）。
    // 固定范围与完整选择界面切换时重建，避免查看器的增量入口沿用旧的列表模式。
    // 种类切换由面板自己负责，不算重建理由。
    const sameDraft = Boolean(key && exportDraft?.key === key);
    const modeSwitch = options.fixed !== undefined && options.fixed !== fixedExportScope;
    if (sameDraft && !modeSwitch) {
      setExportListRevision((previous) => previous + 1);
      setTool('export');
      setOpen(true);
      return;
    }
    setExportFixedScope(options.fixed === true);
    setExportMode(options.mode);
    setExportListRevision((previous) => previous + 1);
    setExportDraft(
      key && nextSelection && accountKey
        ? { key, draft: createToolDraft(accountKey, nextSelection) }
        : null,
    );
    setTool('export');
    setOpen(true);
  };

  /** 主按钮：按当前界面直接进入对应工具。 */
  const select = (next: Tool, requestedMode?: ExportMode) => {
    closeWorkspace();
    if (next === 'export') {
      if (requestedMode) {
        requestedSelection.current = null;
        openExport(null, { mode: requestedMode, fixed: false });
        return;
      }
      // 主按钮＝按当前界面直接进入。注意不能把 `entry.selection`（带 selected 的对象）
      // 直接放进 React 依赖里：每次渲染都是新引用，会触发导出面板反复重建。
      // 优先级：页面内当前多选 > 内容页显式请求过的内容 > 当前界面位置。
      // 支持与否的界面都允许打开：没有内容时面板里自己选。
      const activeSelection = workspace ? selectionForWorkspace(ctx, selection) : selection;
      const explicit =
        activeSelection ??
        selectionForWorkspace(ctx, requestedSelection.current) ??
        defaultSelectionForContext(ctx);
      openExport(explicit, {
        mode: explicit ? initialExportMode(explicit) : entry.mode,
        fixed: false,
      });
      return;
    }
    if (next === 'analysis') {
      // 主按钮：能确定当前对象（群聊 / 好友私聊）就直接固定它；没有就打开完整选择器，
      // 由使用者在面板里挑（例如从悬浮工具进来、当前在别的页面）。
      const directTarget =
        conversationAnalysisTarget(currentConversation) ?? analysisTargetForWorkspace(ctx);
      setAnalysisFixedTarget(Boolean(directTarget));
      setAnalysisTarget(directTarget ?? undefined);
      setAnalysisMessageIds(undefined);
      setAnalysisSeed((previous) => previous + 1);
    }
    if (next === 'backfill') {
      setRoamingTargets([]);
      setRoamingSeed((previous) => previous + 1);
    }
    setTool(next);
    setOpen(true);
  };
  const leave = (action: () => void) => {
    close();
    closeWorkspace();
    action();
  };
  const selectRef = useRef(select);
  selectRef.current = select;
  const mobileToolRequest = useWorkspaceMenu((state) => state.mobileToolRequest);
  const handledMobileToolRequest = useRef(mobileToolRequest);
  useEffect(() => {
    if (!mobileToolRequest || mobileToolRequest === handledMobileToolRequest.current) return;
    handledMobileToolRequest.current = mobileToolRequest;
    const next = mobileToolRequest.tool;
    if (next === 'composition') {
      setOpen(false);
      closeMenu();
      setExpanded(false);
      onOpenComposition?.();
    } else if (next === 'assistant') {
      setOpen(false);
      closeMenu();
      setExpanded(false);
      onOpenAssistant?.();
    } else if (next === 'tasks') {
      setOpen(false);
      closeMenu();
      setExpanded(true);
    } else selectRef.current(next);
  }, [mobileToolRequest, closeMenu, onOpenComposition, onOpenAssistant]);
  const handledSearchRequest = useRef<typeof searchRequest>(null);
  useEffect(() => {
    if (taskOpenRequest === handledTaskOpenRequest.current) return;
    handledTaskOpenRequest.current = taskOpenRequest;
    setOpen(false);
    closeMenu();
    setExpanded(true);
  }, [taskOpenRequest, closeMenu]);
  useEffect(() => {
    if (
      !searchRequest ||
      searchRequest.scope !== accountScope ||
      handledSearchRequest.current === searchRequest
    )
      return;
    handledSearchRequest.current = searchRequest;
    if (searchRequest.tool === 'assistant') {
      setOpen(false);
      closeMenu();
      setExpanded(false);
      onOpenAssistant?.();
    } else if (searchRequest.tool === 'tasks') {
      setOpen(false);
      closeMenu();
      if (searchRequest.taskTab) useWorkspaceMenu.setState({ taskFocusId: null });
      setTaskTabRequest(
        searchRequest.taskTab ? { scope: searchRequest.scope, tab: searchRequest.taskTab } : null,
      );
      setExpanded(true);
    } else selectRef.current(searchRequest.tool, searchRequest.exportMode);
  }, [searchRequest, closeMenu, accountScope, onOpenAssistant]);
  const fixedExportScope =
    exportFixedScope &&
    (exportDraft?.draft.selection.owner.kind === 'messages' ||
      (exportDraft?.draft.selection.owner.kind === 'conversations' &&
        exportDraft.draft.selection.scope.type === 'items' &&
        exportDraft.draft.selection.scope.ids.length > 0));

  const items = navigationEntries('workspace')
    .filter(({ target }) => target.kind !== 'composition' || onOpenComposition)
    .map(({ id, label, icon: Icon, target }) => ({
      id,
      label,
      icon: <Icon size={20} aria-hidden />,
      action: () => {
        if (target.kind === 'composition' && onOpenComposition) leave(onOpenComposition);
        else if (
          target.kind === 'tool' &&
          (target.tool === 'export' ||
            target.tool === 'analysis' ||
            target.tool === 'analysis-reports' ||
            target.tool === 'viewer' ||
            target.tool === 'backfill')
        )
          select(target.tool);
      },
    }));
  return (
    <>
      <Modal
        open={!hidden && (Boolean(anchor) || expanded)}
        presentation={mobile ? 'page' : expanded ? 'modal' : 'popover'}
        mobileChrome={mobile}
        title="任务"
        centered={expanded}
        anchor={anchor}
        onClose={closeWorkspace}
        width={expanded ? 1100 : 440}
        className={`weq-workspace-menu${expanded ? ' is-expanded' : ' is-compact'}`}
        labelledBy={expanded ? 'weq-workspace-menu-title' : undefined}
      >
        {expanded ? (
          <header className="weq-workspace-menu-head">
            <h2 id="weq-workspace-menu-title">任务</h2>
            {!mobile && (
              <button
                type="button"
                title="收起到菜单"
                aria-label="收起到菜单"
                onClick={() => {
                  if (!anchor) {
                    const trigger =
                      lastAnchor.current ??
                      [
                        ...document.querySelectorAll<HTMLElement>('.weq-workspace-menu-trigger'),
                      ].find((element) => element.getClientRects().length > 0);
                    if (trigger) useWorkspaceMenu.getState().toggle(trigger);
                  }
                  setExpanded(false);
                }}
              >
                <Minimize2 size={16} />
              </button>
            )}
            {running ? (
              <small>
                <span className="weq-number weq-number-inherit">{running}</span> 项进行中
              </small>
            ) : null}
            <div className="weq-workspace-menu-head-actions">
              <button type="button" title="关闭" aria-label="关闭完整面板" onClick={closeWorkspace}>
                <X size={18} />
              </button>
            </div>
          </header>
        ) : null}
        <div className="weq-workspace-menu-body">
          <RetainedTabs snapshotKey="workspace-tools" activeKey="tasks">
            {!hidden && (anchor || expanded) ? (
              <TaskResultNavigationContext.Provider
                value={{
                  dismiss: () => {
                    close();
                    closeWorkspace();
                  },
                  openCalendar: onOpenCalendarTask,
                  openAnalysisReport: onOpenAnalysisReport,
                }}
              >
                <CalendarTaskNavigationContext.Provider
                  value={
                    onOpenCalendarTask
                      ? async (taskId) => {
                          if (await onOpenCalendarTask(taskId)) {
                            close();
                            closeWorkspace();
                          }
                        }
                      : null
                  }
                >
                  <ExportTool
                    key={accountScope}
                    surface="tasks"
                    taskLayout={expanded ? (mobile ? 'page' : 'split') : 'compact'}
                    onTaskExpand={() => setExpanded(true)}
                    onOpenArchivedTasks={() => {
                      useWorkspaceMenu.setState({ taskFocusId: null });
                      setTaskTabRequest({ scope: accountScope, tab: 'archived' });
                      setExpanded(true);
                    }}
                    taskTabRequest={
                      taskTabRequest && taskTabRequest.scope === accountScope
                        ? taskTabRequest.tab
                        : undefined
                    }
                    onTaskTabRequestApplied={() =>
                      setTaskTabRequest((current) => (current === taskTabRequest ? null : current))
                    }
                    taskToolbarAction={
                      !expanded && !mobile ? (
                        <TaskToolbarAction onExpand={() => setExpanded(true)} />
                      ) : null
                    }
                    onNewSchedule={() => openExport(null, { mode: 'scheduled' })}
                    onOpenClone={(id) => leave(() => onOpenClone?.(id))}
                  />
                </CalendarTaskNavigationContext.Provider>
              </TaskResultNavigationContext.Provider>
            ) : null}
          </RetainedTabs>
        </div>
        {!expanded ? (
          <>
            <AnnouncementEntry
              placement="workspace"
              beforeOpen={closeWorkspace}
              unreadCount={announcementBadge?.count ?? 0}
            />
            <nav className="weq-workspace-actions" aria-label="内容工具">
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  title={item.id === 'export' ? entry.label : item.label}
                  aria-label={item.label}
                  onPointerEnter={() => preloadWorkspace(item.id)}
                  onFocus={() => preloadWorkspace(item.id)}
                  onClick={item.action}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
            {footerControls}
          </>
        ) : null}
      </Modal>
      <Modal
        presentation={toolPage ? 'page' : 'modal'}
        mobileChrome={toolPage}
        title={APP_NAVIGATION[tool].label}
        dismissOnOutside={false}
        open={open && tool !== 'backfill'}
        onClose={close}
        width={1000}
        className="weq-tools-modal"
        labelledBy="weq-tools-title"
      >
        <header className="weq-tools-header">
          <h2 id="weq-tools-title">{APP_NAVIGATION[tool].label}</h2>
          {tool === 'export' && exportAuthorization?.needed ? (
            <button
              type="button"
              className="weq-export-needs-elevation"
              onClick={exportAuthorization.request}
            >
              <ShieldAlert size={15} />
              需要提权
            </button>
          ) : null}
          <button type="button" onClick={close} title="关闭工具" aria-label="关闭工具">
            <X size={18} />
          </button>
        </header>
        <RetainedTabs
          snapshotKey="workspace-export"
          key={accountKey ?? 'no-account'}
          activeKey={open && tool !== 'backfill' ? tool : 'closed'}
        >
          {open && tool !== 'backfill' ? (
            tool === 'export' ? (
              <ExportTool
                onAuthorizationChange={setExportAuthorization}
                key={JSON.stringify([
                  exportDraft?.draft.accountId === accountKey ? exportDraft.key : 'empty',
                  fixedExportScope,
                  exportMode,
                  exportBaseline,
                ])}
                initialSelection={
                  exportDraft?.draft.accountId === accountKey
                    ? exportDraft.draft.selection
                    : undefined
                }
                initialMode={exportMode}
                initialBaselineDirectory={exportBaseline}
                onClose={close}
                fixedScope={fixedExportScope}
                contentListRevision={fixedExportScope ? undefined : exportListRevision}
              />
            ) : tool === 'viewer' ? (
              <ExportViewer
                onNavigate={close}
                onIncrement={(source) => {
                  if (!source.conversation || !source.baselineDirectory) return;
                  openExport(
                    {
                      owner: {
                        kind: 'messages',
                        container: `${source.conversation.kind}:${source.conversation.conv}`,
                      },
                      scope: { type: 'all' },
                    },
                    { fixed: true, mode: 'full', baselineDirectory: source.baselineDirectory },
                  );
                }}
              />
            ) : tool === 'analysis' ? (
              <AnalysisTool
                key={JSON.stringify([accountKey, analysisSeed])}
                initialTarget={analysisTarget}
                fixedTarget={analysisFixedTarget}
                messageIds={analysisMessageIds}
                onGenerate={(report) => leave(() => onOpenAnalysis(report))}
              />
            ) : tool === 'analysis-reports' ? (
              <AnalysisReportsTool
                onOpenReport={(report) => leave(() => onOpenAnalysis(report))}
                onStartAnalysis={() => setTool('analysis')}
              />
            ) : null
          ) : null}
        </RetainedTabs>
      </Modal>
      <Modal
        presentation="floating"
        open={open && tool === 'backfill'}
        onClose={close}
        width={1000}
        className="weq-tools-modal"
        labelledBy="weq-backfill-title"
      >
        <header className="weq-tools-header" data-window-drag-handle>
          <h2 id="weq-backfill-title">拉取漫游消息</h2>
          <button type="button" onClick={close} title="关闭消息拉取" aria-label="关闭消息拉取">
            <X size={18} />
          </button>
        </header>
        <RetainedTabs
          snapshotKey="workspace-analysis"
          key={accountKey ?? 'no-account'}
          activeKey={open && tool === 'backfill' ? 'backfill' : 'closed'}
        >
          {open && tool === 'backfill' ? (
            <RoamingBackfillPanel
              key={JSON.stringify([accountKey, roamingTargets, roamingSeed])}
              initialTargets={roamingTargets}
              targetMode={roamingTargets.length ? 'fixed' : 'select'}
              onSubmitted={(id) => useWorkspaceMenu.getState().focusTask(`roaming:${id}`)}
            />
          ) : null}
        </RetainedTabs>
      </Modal>
    </>
  );
}
