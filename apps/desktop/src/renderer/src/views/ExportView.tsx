import { AnimatedDetails } from '../components/AnimatedDetails';
import { ConversationActionsMenu } from '../components/ConversationActionsMenu';
import { downloadTaskFile } from '../lib/taskDownload';
import { filterByName } from '../lib/nameSearch';
import { FormSelect } from '../components/FormSelect';
import { exportTaskResult } from '../../../shared/export_task_result';
import { TASK_PANEL_FEATURES, type TaskPanelTab } from '@weq/service/feature-catalog';
import { NumericText } from '../components/NumericText';
import { useDbRepairWindow } from '../state/dbRepairWindow';
import * as timeFormat from '@weq/time';
import { eventTimeFormatter } from '@weq/time';
/** 统一导出工具：内容选择与执行配置；任务工具独立管理执行结果和计划。 */

import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { useMultiSelection } from '../hooks/useMultiSelection';
import { ReferenceExportTool } from './export/ReferenceExportTool';
import { EXPORT_MODE_ICONS } from '../lib/featureIcons.shared';
import {
  Bookmark,
  CalendarClock,
  FileCheck,
  FileText,
  Film,
  Image as ImageIcon,
  Layers,
  Link2,
  MapPin,
  Music,
  Pause,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
  Zap,
  SearchX,
} from 'lucide-react';
import { trpc, client } from '../trpc/client';
import { useAppDialog } from '../lib/dialogUtils';
import { useExportReportDialog } from './export/ExportReportControl.shared';
import {
  StructuredExportControls,
  type StructuredExportOptions,
} from './export/StructuredExportControls';
import { structuredExportOptions } from './export/StructuredExportControls.shared';
import { useToast } from '../components/Toast.shared';
import { NotificationSourceProvider } from '../lib/notificationNavigation';
import { notificationSource } from '../lib/notificationNavigation.shared';
import { isDataline, deviceAvatarDataUri } from '../lib/deviceAvatar';
import { fixProfileAvatarUrl } from '../lib/avatarResolver';
import { classifyChatType, datalineName, toChatTypeNumber } from '@weq/codec';
import type { ExportPresets } from '@weq/service';
import { SegmentedControl } from '../components/SegmentedControl';
import { CheckPill } from '../components/settings/controls';
import { ChipsSkeleton, PickerListSkeleton, ScheduleListSkeleton } from './export/ExportSkeleton';
import { ConversationPicker } from './export/ConversationPicker';
import { SingleSelectPicker } from './export/SingleSelectPicker';
import { EmojiPackExportPane } from './export/EmojiPackExportPane';
import { TaskList, type UiFailure, type UiLogLine, type UiTask } from './export/TaskList';
import { CurrentTaskList, type TaskLayout } from '../components/tasks/CurrentTaskList';
import { TaskDetailPage } from '../components/tasks/TaskDetailPage';
import { TaskQuickActions } from '../components/tasks/TaskQuickActions';
import { EmptyState } from '../components/EmptyState';

import { preflightExportEstimate } from './export/preflight';
import { ExportLightbox, type LightboxResult, type LightboxVariant } from './export/ExportLightbox';
import { AlbumExportLightbox, type AlbumExportResult } from './export/AlbumExportLightbox';
import {
  GroupFileExportLightbox,
  type GroupFileExportResult,
} from './export/GroupFileExportLightbox';
import { FailureLightbox } from './export/FailureLightbox';
import { ocrReadiness, preflightQqOnline } from './export/preflight';
import {
  buildChatExportMedia,
  preflightChatExport,
  startChatExportTasks,
} from './export/chatExport';
import {
  COLLECTION_FORMATS,
  FRIEND_FORMATS,
  QZONE_FORMATS,
  DEFAULT_OPTIONS,
  chatKind,
  convAvatarUrl,
  conversationCountKey,
  fmtCount,
  groupAvatarUrl,
  type ExportFormat,
  type ExportMode,
  type ExportOptions,
  type PickItem,
  type QzoneExportContent,
  type ScheduledTask,
} from './export/types';
import '../styles/export.css';
import { MessageScopePicker } from './export/MessageScopePicker';
import { ServerSavePrompt } from '../components/ServerSavePrompt';
import { SaveResultLocation } from './export/SaveResultLocation';
import { IS_WEB } from '../lib/target.shared';
import { presentClientDocument } from '../components/ClientDocumentPreview.shared';
import type { ContentSelection } from '../../../shared/content_selection';
import { useExportSavePolicy } from '../hooks/useExportSavePolicy';
import { DatabasePlainExport } from './export/DatabasePlainExport';
import type { DatabaseExportTarget } from '../../../shared/database_export_target';
import { useViewState } from '../state/view';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { useExportCollections } from '../hooks/useExportCollections';
import {
  DEFAULT_EXPORT_MODE,
  fixedScopeSummary,
  initialContactScope,
  initialConversationIds,
  initialExportMode,
  initialGuildScope,
  initialQzoneScope,
} from './export/exportScope';
import { ContactScopePicker } from './export/ContactScopePicker';
import { GeneratedExportPane } from './export/GeneratedExportPane';
import { ConversationBatchExportPane } from './export/ConversationBatchExportPane';
import { MailExportPane } from './export/MailExportPane';
import { QzoneScopePicker } from './export/QzoneScopePicker';
import '../styles/workspace-tools.css';
import '../styles/unified-export.css';
import { RetainedTabs } from '../components/RetainedTabs';
import { useTabActive } from '../components/RetainedTabs.shared';
import { usePageState } from '../components/PageSnapshots.shared';
import { pageValue } from '../lib/pageSnapshots';
import { z } from 'zod/v3';
import { ScheduleSettings } from '../components/tasks/ScheduleSettings';
import {
  PersonaBotExportPane,
  QzoneTargetInput,
  QzoneContentSelector,
} from './export/ResourceExportPanes';

interface ModeDef {
  id: ExportMode;
  label: string;
  /** 横向种类胶囊上的短名：长标签留给面板标题，避免一排胶囊里全是「导出…」。 */
  short: string;
  desc: string;
  icon: ReactNode;
}

const MODES: ModeDef[] = (
  [
    {
      id: DEFAULT_EXPORT_MODE,
      label: '克隆体机器人',
      short: '机器人',
      desc: 'OneBot 部署整包',
    },
    {
      id: 'full',
      label: '聊天消息导出',
      short: '聊天消息',
      desc: 'JSON / JSONL / XLSX / CSV / TXT / HTML',
    },
    {
      id: 'guild',
      label: '频道私聊数据',
      short: '频道私聊',
      desc: '本地频道私聊 · 完整消息格式（不支持漫游拉取）',
    },
    {
      id: 'generated',
      label: '克隆与助手对话',
      short: '克隆与助手',
      desc: '本地生成记录 · 按会话导出',
    },
    {
      id: 'qzone',
      label: 'QQ 空间导出',
      short: 'QQ 空间',
      desc: '说说 / 相册 · JSON / TXT / HTML',
    },
    {
      id: 'contacts',
      label: '导出联系人',
      short: '联系人',
      desc: '联系人名单 / 群聊名单 / 群成员名单',
    },
    {
      id: 'collection',
      label: '导出收藏',
      short: '收藏',
      desc: 'QQ 收藏导出为表格',
    },
    {
      id: 'mail',
      label: '邮件导出',
      short: '邮件',
      desc: '邮件正文 / 元数据 / 附件',
    },
    {
      id: 'emojipack',
      label: '导出表情包',
      short: '表情包',
      desc: '自己的 / 收到的自定义表情',
    },
    {
      id: 'album',
      label: '群相册导出',
      short: '群相册',
      desc: '批量下载群相册',
    },
    {
      id: 'groupfile',
      label: '群文件导出',
      short: '群文件',
      desc: '批量下载群文件',
    },
    {
      id: 'database',
      label: '明文数据库',
      short: '数据库',
      desc: '原始 SQLite 数据库副本',
    },
  ] satisfies Omit<ModeDef, 'icon'>[]
).map((entry) => {
  const Icon = EXPORT_MODE_ICONS[entry.id];
  return { ...entry, icon: <Icon size={18} aria-hidden /> };
});

/** Recent-contact wire shape we actually read here. */
interface ConvWire {
  chatType: string | number;
  targetUid: string;
  targetUin: string;
  targetDisplayName: string;
  messageCount?: number;
}

/** account.getSelfProfile wire 里本页用到的字段（自己的空间选项）。 */
interface SelfProfileWire {
  uid: string;
  uin: string;
  nick: string;
  avatarUrl: string;
}

interface GroupWire {
  groupCode: string;
  groupName: string;
  memberCount: number;
}

/** 频道私聊会话 wire 行（serde.guildDirectSessionToWire 输出，取导出用到的字段）。 */
interface GuildSessionWire {
  nodeId: string;
  peerTinyId: string;
  guildName?: string;
  peerNick: string;
  peerAvatarUrl: string | null;
  messageCount?: number;
}

/** 导出收藏预览行：从 `CollectionItemWire` 投影出展示用的标题/摘要/来源。 */
interface CollectionPreviewItem {
  cid: string;
  kind: string;
  /** 主行：标题（链接/视频/图文标题、文件名、地点名…）。 */
  title: string;
  /** 纯文本或图文摘要也可能显示在主行，但仅真实标题参与拼音匹配。 */
  searchTitle?: string;
  /** 次行：正文摘要 / 补充信息。 */
  sub: string;
  /** 来源（收藏者昵称 / 群名）。 */
  source: string;
  /** 收藏时间（ms）。 */
  collectTime: number;
}

/** `account.listCollections` wire 里预览要读的字段（与 CollectionDialog 的声明对齐）。 */
interface CollectionItemWire {
  cid: string;
  kind: string;
  collectTime: number;
  authorName: string;
  groupName: string;
  text: string;
  link: { url: string; title: string; publisher: string; brief: string } | null;
  gallery: { pics: unknown[] } | null;
  audio: { duration: number; stt: string } | null;
  video: { title: string; duration: number; fileName: string } | null;
  file: { name: string; size: string } | null;
  location: { name: string; address: string; latitude: number; longitude: number } | null;
  richMedia: { title: string; subTitle: string; brief: string } | null;
}

/** 秒 → `M:SS` / `S"`（0/空留空）。 */
function fmtSeconds(sec: number): string {
  return sec > 0 ? timeFormat.formatDuration(sec) : '';
}

/** QQ 空间导出格式收窄：html 直通，其余非 txt 一律回退 json。 */
function qzoneFormatOf(f: ExportFormat): 'json' | 'jsonl' | 'jsonl.gz' | 'txt' | 'html' {
  if (f === 'jsonl' || f === 'jsonl.gz') return f;
  if (f === 'txt') return 'txt';
  if (f === 'html') return 'html';
  return 'json';
}

/** wire → 预览行：每种 kind 收敛出「标题 + 摘要」（对齐收藏弹窗各卡片的主信息）。 */
function collectionPreview(it: CollectionItemWire): CollectionPreviewItem {
  let title = '';
  let sub = '';
  switch (it.kind) {
    case 'text':
      title = it.text || '(空文本)';
      break;
    case 'link':
      title = it.link?.title || it.link?.url || '链接';
      sub = it.link?.brief || it.link?.publisher || it.link?.url || '';
      break;
    case 'gallery': {
      const n = it.gallery?.pics.length ?? 0;
      title = `图片 × ${n}`;
      break;
    }
    case 'audio': {
      const dur = fmtSeconds((it.audio?.duration ?? 0) / 1000);
      title = dur ? `语音 · ${dur}` : '语音';
      sub = it.audio?.stt ?? '';
      break;
    }
    case 'video': {
      title = it.video?.title || it.video?.fileName || '视频';
      const dur = fmtSeconds(it.video?.duration ?? 0);
      sub = dur ? `时长 ${dur}` : '';
      break;
    }
    case 'file':
      title = it.file?.name || '文件';
      break;
    case 'location':
      title = it.location?.name || '未命名地点';
      sub =
        it.location?.address ||
        (it.location && (it.location.latitude || it.location.longitude)
          ? `${it.location.latitude.toFixed(5)}, ${it.location.longitude.toFixed(5)}`
          : '');
      break;
    case 'richMedia':
      title =
        it.richMedia?.title || it.richMedia?.subTitle || it.richMedia?.brief || '(无文本内容)';
      sub = it.richMedia?.title || it.richMedia?.subTitle ? (it.richMedia?.brief ?? '') : '';
      break;
    default:
      title = '未知类型';
  }
  return {
    cid: it.cid,
    kind: it.kind,
    title,
    searchTitle:
      it.kind === 'text'
        ? undefined
        : it.kind === 'richMedia'
          ? it.richMedia?.title || it.richMedia?.subTitle
          : title,
    sub,
    source: [it.authorName, it.groupName].filter(Boolean).join(' · '),
    collectTime: it.collectTime,
  };
}

export function ExportTool(props: Parameters<typeof ExportToolBody>[0]): ReactElement {
  return (
    <NotificationSourceProvider
      source={notificationSource({
        kind: 'app',
        target: {
          kind: 'tool',
          tool: props.surface === 'tasks' ? 'tasks' : 'export',
          exportMode: props.initialMode,
        },
      })}
    >
      <ScopedExportTool {...props} />
    </NotificationSourceProvider>
  );
}

function ScopedExportTool(props: Parameters<typeof ExportToolBody>[0]): ReactElement {
  const selection = props.initialSelection;
  if (
    props.surface !== 'tasks' &&
    (selection?.owner.kind === 'conversation-batch' || selection?.owner.conversationTarget)
  )
    return (
      <ConversationBatchExportPane
        initialSelection={selection}
        onClose={props.onClose}
        onAuthorizationChange={props.onAuthorizationChange}
      />
    );
  if (
    props.surface !== 'tasks' &&
    selection?.scope.type === 'references' &&
    (selection.owner.kind === 'qzone-albums' || selection.owner.kind === 'group-albums')
  )
    return <ReferenceExportTool initial={selection.scope.items} onClose={props.onClose} />;
  return <ExportToolBody {...props} />;
}

function ExportToolBody({
  surface = 'export',
  initialSelection,
  initialMode,
  initialBaselineDirectory,
  onClose,
  fixedScope = false,
  lockMode = false,
  contentListRevision,
  onOpenClone,
  onAuthorizationChange,
  taskLayout = 'inline',
  onTaskExpand,
  onOpenArchivedTasks,
  taskTabRequest,
  onTaskTabRequestApplied,
  taskToolbarAction,
  onNewSchedule,
  databaseTarget,
}: {
  surface?: 'export' | 'tasks';
  taskLayout?: TaskLayout;
  onTaskExpand?: () => void;
  onOpenArchivedTasks?: () => void;
  taskTabRequest?: TaskPanelTab;
  onTaskTabRequestApplied?: () => void;
  taskToolbarAction?: ReactNode;
  onNewSchedule?: () => void;
  initialSelection?: ContentSelection;
  databaseTarget?: DatabaseExportTarget;
  initialMode?: ExportMode;
  initialBaselineDirectory?: string;
  onClose?: () => void;
  fixedScope?: boolean;
  /** 由入口（如维护工具）锁死导出类型：不渲染「内容种类」切换器，模式不可更改。 */
  lockMode?: boolean;
  /** 全局入口再次打开时回到内容列表，保留草稿中的选择。 */
  contentListRevision?: number;
  onOpenClone?: (id: string) => void;
  onAuthorizationChange?: (
    state: import('./export/authorization').ExportAuthorizationIndicatorState | null,
  ) => void;
}): ReactElement {
  const utils = trpc.useUtils();
  const accountUin = useViewState((state) => state.openedUin);
  const active = useTabActive();
  const modeLocked = lockMode || Boolean(databaseTarget);
  const dialog = useAppDialog();
  const report = useExportReportDialog();
  const pushToast = useToast((s) => s.push);
  const mounted = useRef(true);
  const saveLocationPending = useRef<((directory: string | null) => void) | null>(null);
  const [saveLocationTask, setSaveLocationTask] = useState<UiTask | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      saveLocationPending.current?.(null);
    };
  }, []);
  const {
    settings: globalSettings,
    picking: pickingSaveDirectory,
    prepareSave,
    serverLocation,
    chooseServerLocation,
    binding: saveBinding,
    isCurrent,
  } = useExportSavePolicy();
  const saveIntent = useRef<import('@weq/service').ExportSavePolicy | undefined>(undefined);
  useEffect(() => {
    saveLocationPending.current?.(null);
    saveLocationPending.current = null;
    setSaveLocationTask(null);
  }, [saveBinding?.expectedAccountUin, saveBinding?.expectedAccountConfigId]);

  const tasks = trpc.account.listExportTasks.useQuery();
  const schedules = trpc.account.listSchedules.useQuery();

  const [mode, setMode] = usePageState<ExportMode>(
    'export:mode',
    databaseTarget
      ? 'database'
      : initialMode === 'scheduled'
        ? 'full'
        : (initialMode ?? initialExportMode(initialSelection)),
    z.custom<ExportMode>(
      (value) =>
        typeof value === 'string' &&
        (value === 'database' || MODES.some((mode) => mode.id === value)),
    ),
    false,
    !initialSelection && !initialMode && !databaseTarget,
  );
  // 浮动工具子项带过来的默认对象：群相册 / 群文件要从当前界面的群直接落地，
  // 不必在面板里再选一遍群。
  const initialGroupId = initialSelection?.owner.container ?? null;
  const exportAccount = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: active,
  });
  const conversations = trpc.account.listConversations.useQuery(undefined, {
    enabled: active && surface === 'export' && (mode === 'full' || mode === 'qzone'),
  });
  const conversationCounts = trpc.account.listConversationCounts.useQuery(undefined, {
    enabled:
      active && surface === 'export' && mode === 'full' && Boolean(conversations.data?.length),
  });
  const selfProfile = trpc.account.getSelfProfile.useQuery(undefined, {
    enabled: active && surface === 'export' && mode === 'qzone',
  });
  const [execution, setExecution] = usePageState<'now' | 'scheduled'>(
    'export:execution',
    initialMode === 'scheduled' ? 'scheduled' : 'now',
    z.enum(['now', 'scheduled']),
    false,
    !initialMode,
  );
  const [qzoneContent, setQzoneContent] = usePageState<QzoneExportContent>(
    'export:qzone-content',
    'posts',
    z.enum(['posts', 'both', 'albums']),
  );
  const [taskTab, setTaskTab] = usePageState<TaskPanelTab>(
    'export:task-tab',
    'tasks',
    z.enum(['tasks', 'schedules', 'archived']),
  );
  const pagedTasks = taskLayout === 'page';
  const [openedScheduleId, setOpenedScheduleId] = useState<string | null>(null);
  const taskFocusId = useWorkspaceMenu((state) => state.taskFocusId);
  const focusedTaskArchived = useWorkspaceMenu((state) =>
    Boolean(taskFocusId && state.taskItems.find((item) => item.id === taskFocusId)?.archived),
  );
  const requestedTaskTab =
    taskTabRequest ?? (taskFocusId ? (focusedTaskArchived ? 'archived' : 'tasks') : undefined);
  const visibleTaskTab = taskLayout === 'compact' ? 'tasks' : (requestedTaskTab ?? taskTab);
  useEffect(() => {
    if (!active || surface !== 'tasks' || !requestedTaskTab || taskLayout === 'compact') return;
    setTaskTab(requestedTaskTab);
    setOpenedScheduleId(null);
    if (taskTabRequest) onTaskTabRequestApplied?.();
  }, [
    active,
    surface,
    taskLayout,
    requestedTaskTab,
    taskTabRequest,
    setTaskTab,
    onTaskTabRequestApplied,
  ]);
  const taskSelection = useState<string | null>();
  const archivedTaskSelection = useState<string | null>();
  const [selectedSchedule, setSelectedSchedule] = usePageState<string | null>(
    'export:schedule',
    null,
    pageValue.optionalString,
  );
  const activeSchedule = pagedTasks
    ? schedules.data?.find((item) => item.id === openedScheduleId)
    : (schedules.data?.find((item) => item.id === selectedSchedule) ?? schedules.data?.[0]);
  // 频道私聊会话列表（guild_msg.db；只在该模式下加载）。
  const guildSessions = trpc.account.guildDirectListSessions.useQuery(undefined, {
    enabled: active && surface === 'export' && mode === 'guild',
  });
  const [chatSelection, setChatSelection] = usePageState<Set<string>>(
    'export:chats',
    () => new Set(initialConversationIds(initialSelection)),
    pageValue.stringSet,
    true,
    !initialSelection,
  );
  const [qzoneInitial] = useState(() => initialQzoneScope(initialSelection));
  const [spaceSelection, setSpaceSelection] = usePageState<Set<string>>(
    'export:spaces',
    () =>
      new Set(
        qzoneInitial.targets
          ? Object.keys(qzoneInitial.targets)
          : qzoneInitial.uin
            ? [qzoneInitial.uin]
            : [],
      ),
    pageValue.stringSet,
    true,
    !initialSelection,
  );
  const [postSelections, setPostSelections] = usePageState<Record<string, string[]>>(
    'export:posts',
    () =>
      qzoneInitial.targets
        ? structuredClone(qzoneInitial.targets)
        : qzoneInitial.uin && qzoneInitial.tids !== undefined
          ? { [qzoneInitial.uin]: [...qzoneInitial.tids] }
          : {},
    pageValue.stringLists,
    true,
    !initialSelection,
  );
  const [spaceScopeUin, setSpaceScopeUin] = usePageState<string | null>(
    'export:space-scope',
    () => (qzoneInitial.tids !== undefined ? (qzoneInitial.uin ?? null) : null),
    pageValue.optionalString,
    true,
    !initialSelection,
  );
  const convSelection = mode === 'qzone' ? spaceSelection : chatSelection;
  const setConvSelection = mode === 'qzone' ? setSpaceSelection : setChatSelection;
  const [messageSelections, setMessageSelections] = usePageState<Record<string, string[]>>(
    'export:messages',
    () => {
      if (initialSelection?.owner.kind !== 'messages' || initialSelection.scope.type !== 'items')
        return {};
      const conv = initialSelection.owner.container.slice(
        initialSelection.owner.container.indexOf(':') + 1,
      );
      return { [conv]: [...initialSelection.scope.ids] };
    },
    pageValue.stringLists,
    true,
    !initialSelection,
  );
  const [scopeConversationId, setScopeConversationId] = usePageState<string | null>(
    'export:conversation-scope',
    () =>
      initialSelection?.owner.kind === 'messages' && initialSelection.scope.type === 'items'
        ? (initialConversationIds(initialSelection)[0] ?? null)
        : null,
    pageValue.optionalString,
    true,
    !initialSelection,
  );
  /** 频道私聊多选：id = nodeId（与普通会话 uid 空间不同，分开存。） */
  const [guildInitial] = useState(() => initialGuildScope(initialSelection));
  const [guildSelection, setGuildSelection] = usePageState<Set<string>>(
    'export:guilds',
    () => new Set(guildInitial.nodeIds),
    pageValue.stringSet,
    true,
    !initialSelection,
  );
  const [guildMessageSelections, setGuildMessageSelections] = usePageState(
    'export:guild-messages',
    guildInitial.messageIds,
    pageValue.stringLists,
    true,
    !initialSelection,
  );
  const [guildScopeId, setGuildScopeId] = usePageState<string | null>(
    'export:guild-scope',
    () => guildInitial.nodeIds[0] ?? null,
    pageValue.optionalString,
    true,
    !initialSelection,
  );
  /** 新任务到达时，强制选中该任务。 */
  const [autoSelectTaskId, setAutoSelectTaskId] = useState<string | null>(null);
  /** 导出联系人：好友 or 群成员。 */
  const [contactInitial] = useState(() => initialContactScope(initialSelection));
  const [contactScope, setContactScope] = usePageState<'friends' | 'group' | 'groups'>(
    'export:contact-scope',
    contactInitial.scope,
    z.enum(['friends', 'group', 'groups']),
    true,
    !initialSelection,
  );
  const [groupListIds, setGroupListIds] = usePageState<string[] | undefined>(
    'export:group-list',
    contactInitial.groupListIds,
    pageValue.strings.optional(),
    true,
    !initialSelection,
  );
  const [friendUids, setFriendUids] = usePageState<string[] | undefined>(
    'export:friends',
    contactInitial.friendUids,
    pageValue.strings.optional(),
    true,
    !initialSelection,
  );
  /** 好友导出：选中的分组 id（空 = 全部好友）。 */
  const [catSelection, setCatSelection] = usePageState<Set<number>>(
    'export:categories',
    new Set(),
    z.set(z.number()),
    true,
    !initialSelection,
  );
  /** 群成员导出：选中的群号。 */
  const [contactGroupIds, setContactGroupIds] = usePageState<Set<string>>(
    'export:contact-groups',
    () => new Set(contactInitial.groupIds),
    pageValue.stringSet,
    true,
    !initialSelection,
  );
  const [memberUids, setMemberUids] = usePageState<Record<string, string[]>>(
    'export:members',
    contactInitial.memberUids,
    pageValue.stringLists,
    true,
    !initialSelection,
  );
  const [memberScopeGroupId, setMemberScopeGroupId] = usePageState<string | null>(
    'export:member-scope',
    () => Object.keys(contactInitial.memberUids)[0] ?? null,
    pageValue.optionalString,
    true,
    !initialSelection,
  );
  const groups = trpc.account.exportGroupDirectory.useQuery(undefined, {
    enabled:
      active &&
      surface === 'export' &&
      ((mode === 'contacts' && contactScope !== 'friends') ||
        mode === 'album' ||
        mode === 'groupfile'),
  });
  /** 导出收藏：选中的收藏类型（空 = 全部）。 */
  const [collectionKinds, setCollectionKinds] = usePageState<Set<string>>(
    'export:collection-kinds',
    new Set(),
    pageValue.stringSet,
    true,
    !initialSelection,
  );
  const [collectionIds, setCollectionIds] = usePageState<string[] | undefined>(
    'export:collections',
    () =>
      initialSelection?.owner.kind === 'collections' && initialSelection.scope.type === 'items'
        ? [...initialSelection.scope.ids]
        : undefined,
    pageValue.strings.optional(),
    true,
    !initialSelection,
  );
  const [filteredCollectionIds, setFilteredCollectionIds] = useState<string[]>([]);
  /** 收藏预览：加载一次全部收藏（含展示摘要），按类型计数 + 下方列表预览。 */
  const collectionSource = useExportCollections(
    active && mode === 'collection' && surface === 'export',
    accountUin,
  );
  const collectionItems = useMemo(
    () => collectionSource.items.map(collectionPreview),
    [collectionSource.items],
  );
  const collectionLoading = collectionSource.loading;

  const friendsEnabled =
    active && surface === 'export' && mode === 'contacts' && contactScope === 'friends';
  const categories = trpc.account.listCategories.useQuery(undefined, { enabled: friendsEnabled });
  const friendDirectory = trpc.account.contactsExportPreview.useQuery(
    { scope: 'friends' },
    { enabled: friendsEnabled },
  );
  const memberDirectory = trpc.account.contactsExportPreview.useQuery(
    { scope: 'group', groupCode: memberScopeGroupId ?? '1' },
    {
      enabled:
        active &&
        surface === 'export' &&
        mode === 'contacts' &&
        contactScope === 'group' &&
        Boolean(memberScopeGroupId && contactGroupIds.has(memberScopeGroupId)),
    },
  );
  const [albumExport, setAlbumExport] = useState<{ group: PickItem } | null>(null);
  const [albumGroupId, setAlbumGroupId] = useState<string | null>(
    initialMode === 'album' ? initialGroupId : null,
  );
  const [fileExport, setFileExport] = useState<{ group: PickItem } | null>(null);
  useEffect(() => {
    setAlbumExport(null);
    setFileExport(null);
  }, [saveBinding?.expectedAccountUin, saveBinding?.expectedAccountConfigId]);
  const [fileGroupId, setFileGroupId] = useState<string | null>(
    initialMode === 'groupfile' ? initialGroupId : null,
  );
  const [format, setFormat] = usePageState<ExportFormat>(
    'export:format',
    'json',
    z.custom<ExportFormat>((value) =>
      [...COLLECTION_FORMATS, ...FRIEND_FORMATS, ...QZONE_FORMATS].some(
        (format) => format.value === value,
      ),
    ),
  );
  const fixedMessages =
    fixedScope &&
    (initialSelection?.owner.kind === 'messages' ||
      initialSelection?.owner.kind === 'conversations');
  const [editingList, setEditingList] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxVariant | null>(fixedMessages ? 'full' : null);
  useEffect(() => {
    if (contentListRevision === undefined) return;
    setLightbox(null);
    setEditingList(false);
  }, [contentListRevision]);
  const [submitting, setSubmitting] = useState(false);
  const [collectionStructured, setCollectionStructured] = useState<StructuredExportOptions>({
    profile: 'basic',
    incrementalSupport: false,
  });
  /** 各模式最近一次导出的灯箱配置快照，打开面板时自动回填。 */
  const [exportPresets, setExportPresets] = useState<ExportPresets | null>(null);
  /** Media-completion failure detail, when the user opens a task's failure list. */
  const [failureView, setFailureView] = useState<{ name: string; failures: UiFailure[] } | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    void client.bootstrap.getExportPresets
      .query()
      .then((p) => {
        if (!cancelled) setExportPresets(p);
      })
      .catch(() => {
        // 缓存读不出来就按默认配置打开，不影响导出。
        if (!cancelled) setExportPresets({});
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 空间与联系人各自限制可用格式。
  useEffect(() => {
    if (mode === 'qzone' && !['json', 'jsonl', 'jsonl.gz', 'txt', 'html'].includes(format))
      setFormat('json');
    if (mode === 'contacts') {
      const allowed =
        contactScope === 'friends'
          ? ['json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx', 'txt', 'vcard']
          : ['json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx', 'txt'];
      if (!allowed.includes(format)) setFormat('csv');
    }
    if (
      mode === 'collection' &&
      !['json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx', 'txt'].includes(format)
    )
      setFormat('json');
    // vcard 仅联系人可用；离开联系人模式时清掉，避免带进消息/定时导出。
    if (mode !== 'contacts' && format === 'vcard') setFormat('json');
  }, [mode, contactScope, format, setFormat]);

  // Live task progress: invalidate the list whenever the backend ticks.
  useEffect(() => {
    const sub = client.account.onExportProgress.subscribe(undefined, {
      onData: (progress) => {
        void utils.account.listExportTasks.invalidate();
        if (progress.notice) {
          pushToast({ tone: 'warning', title: progress.notice, ttl: 5000 });
        }
      },
      onError: (err) => console.error('[export] progress subscription error', err),
    });
    return () => sub.unsubscribe();
  }, [utils, pushToast]);

  const convItems = useMemo<PickItem[]>(() => {
    const counts = conversationCounts.data;
    return ((conversations.data ?? []) as ConvWire[]).map((c) => {
      const kind = chatKind(c.chatType);
      const rawCount = counts?.[conversationCountKey(c.chatType, c.targetUid)] ?? c.messageCount;
      const count = rawCount !== undefined ? Number(rawCount) : undefined;
      const dataline = isDataline(c.chatType);
      const name =
        c.targetDisplayName || (dataline ? datalineName(c.targetUid) : null) || c.targetUid;
      const kindLabel = kind === 'group' ? '群聊' : '私聊';
      return {
        id: c.targetUid,
        name,
        // 数据线（我的手机/我的电脑）无 QQ 头像，用自绘设备图标兜底。
        avatarUrl: dataline
          ? deviceAvatarDataUri(c.targetUid)
          : convAvatarUrl(kind, c.targetUid, c.targetUin),
        kind,
        uin: c.targetUin,
        total: count ?? 0,
        meta: count !== undefined ? `${fmtCount(count)} 条 · ${kindLabel}` : kindLabel,
      };
    });
  }, [conversations.data, conversationCounts.data]);

  // 频道私聊选择列表：id = nodeId，总数取会话本地消息计数。
  const guildItems = useMemo<PickItem[]>(() => {
    return ((guildSessions.data ?? []) as GuildSessionWire[]).map((c) => {
      const count = Number(c.messageCount ?? 0);
      return {
        id: c.nodeId,
        name: c.peerNick || c.peerTinyId,
        avatarUrl: c.peerAvatarUrl,
        total: count,
        meta: `${fmtCount(count)} 条 · 频道私聊`,
      };
    });
  }, [guildSessions.data]);

  // QQ 空间导出目标：自己的空间（置顶）+ 私聊好友（排除群聊、公众号、服务号，且需有效 uin）。
  const [extraQzoneTargets, setExtraQzoneTargets] = useState<string[]>([]);
  useEffect(() => {
    setExtraQzoneTargets([]);
  }, [accountUin, saveBinding?.expectedAccountConfigId]);
  const friendItems = useMemo<PickItem[]>(() => {
    const self = selfProfile.data as SelfProfileWire | null | undefined;
    const raw = (conversations.data ?? []) as ConvWire[];
    // 导出自己时能看到自己的私密说说，与好友的只读视角不同。
    const mine: PickItem[] =
      self?.uin && self.uin !== '0'
        ? [
            {
              id: self.uin,
              name: self.nick?.trim() ? `${self.nick}（我）` : '我的空间',
              // 资料库存的头像是 `qh.qlogo.cn/g?b=qq&ek=...&s=`（空 s= 会 400，
              // 且该域已加进渲染层 CSP）—— 先补成 s=0 直接使用；没有存档头像
              // 再按 uin 拼公共 CDN 兜底，避免回退成昵称首字符。
              avatarUrl:
                fixProfileAvatarUrl(self.avatarUrl) || convAvatarUrl('c2c', self.uid, self.uin),
              kind: 'c2c',
              uin: self.uin,
              total: 0,
              meta: '自己的空间 · 说说',
            },
          ]
        : [];
    const friends: PickItem[] = raw
      .filter((c) => {
        // 排除公众号(103)/服务号(118)：wire 的 chatType 既可能是枚举名字符串
        // （如 KCHATTYPETEMPPUBLICACCOUNT），也可能是数字 —— Number() 直接比较
        // 会漏掉字符串形态，官方号因此混进列表。统一转数字再判。
        const chatTypeNum = toChatTypeNumber(c.chatType);
        if (chatTypeNum === 103 || chatTypeNum === 118) return false;
        // 排除群聊：不能按子串判 —— 群聊发起的临时会话
        // KCHATTYPETEMPC2CFROMGROUP（100）名字里含 'GROUP'，但它其实是私聊，
        // 有有效 uin 就该出现在这里。
        if (classifyChatType(c.chatType) === 'group') return false;
        // 需要有效的uin
        return c.targetUin && c.targetUin !== '0';
      })
      .map((c) => ({
        id: c.targetUin,
        name: c.targetDisplayName || c.targetUid,
        avatarUrl: convAvatarUrl('c2c', c.targetUid, c.targetUin),
        kind: 'c2c' as const,
        uin: c.targetUin,
        total: 0,
        // 导出的内容是目标空间的说说，不是私聊消息 —— 别拿聊天条数当说明。
        meta: '好友空间 · 说说',
      }));
    const byUin = new Map<string, PickItem>();
    const extra: PickItem[] = extraQzoneTargets.map((uin) => ({
      id: uin,
      uin,
      name: `空间 ${uin}`,
      kind: 'c2c',
      avatarUrl: convAvatarUrl('c2c', '', uin),
      meta: '指定空间',
    }));
    for (const item of [...mine, ...friends, ...extra])
      if (!byUin.has(item.id)) byUin.set(item.id, item);
    const items = [...byUin.values()];
    if (qzoneInitial.uin && !items.some((item) => item.id === qzoneInitial.uin))
      items.unshift({
        id: qzoneInitial.uin,
        uin: qzoneInitial.uin,
        name: `空间 ${qzoneInitial.uin}`,
        avatarUrl: convAvatarUrl('c2c', '', qzoneInitial.uin),
        kind: 'c2c',
        meta: '当前空间 · 说说',
      });
    for (const uin of Object.keys(qzoneInitial.targets ?? {}))
      if (!items.some((item) => item.id === uin))
        items.push({
          id: uin,
          uin,
          name: `空间 ${uin}`,
          avatarUrl: convAvatarUrl('c2c', '', uin),
          kind: 'c2c',
          meta: '精确选中的说说',
        });
    return items;
  }, [
    conversations.data,
    selfProfile.data,
    qzoneInitial.uin,
    qzoneInitial.targets,
    extraQzoneTargets,
  ]);

  const groupItems = useMemo<PickItem[]>(() => {
    return ((groups.data ?? []) as GroupWire[]).map((g) => ({
      id: g.groupCode,
      name: g.groupName || g.groupCode,
      avatarUrl: groupAvatarUrl(g.groupCode),
      kind: 'group',
      meta: `${fmtCount(g.memberCount || 0)} 人`,
    }));
  }, [groups.data]);

  // 好友分组 chips（导出联系人 · 好友）。
  const catItems = useMemo<Array<{ id: number; name: string; count: number }>>(() => {
    return ((categories.data ?? []) as Array<{ id: number; name: string; buddyCount: number }>).map(
      (c) => ({ id: c.id, name: c.name || `分组${c.id}`, count: Number(c.buddyCount ?? 0) }),
    );
  }, [categories.data]);

  const friendTotal = friendDirectory.data?.length ?? catItems.reduce((sum, c) => sum + c.count, 0);

  // 收藏类型计数（导出收藏）：全部 + 每种 kind。
  const collectionCounts = useMemo(() => {
    const items = collectionItems ?? [];
    const c: Record<string, number> = { all: items.length };
    for (const it of items) c[it.kind] = (c[it.kind] ?? 0) + 1;
    return c;
  }, [collectionItems]);

  const friendPreview = useMemo(() => {
    const rows = friendDirectory.data ?? [];
    return (
      catSelection.size ? rows.filter((row) => catSelection.has(row.categoryId)) : [...rows]
    ).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }, [friendDirectory.data, catSelection]);
  const memberScopeGroup =
    memberScopeGroupId && contactGroupIds.has(memberScopeGroupId)
      ? {
          id: memberScopeGroupId,
          name:
            groupItems.find((item) => item.id === memberScopeGroupId)?.name ?? memberScopeGroupId,
        }
      : null;

  const uiTasks = useMemo<UiTask[]>(() => {
    // Defensive: the IPC payload can momentarily be a non-array during a main
    // process restart / error envelope — never let that white-screen the view.
    const rows = Array.isArray(tasks.data) ? (tasks.data as UiTask[]) : [];
    return rows.map((t) => ({
      id: t.id,
      kind: t.kind,
      name: t.name,
      display: t.display,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      format: t.format,
      formats: (t as { formats?: string[] }).formats,
      status: t.status,
      progress: t.progress,
      current: t.current,
      total: t.total,
      error: t.error,
      filePath: t.filePath,
      bundleDir: t.bundleDir,
      canResume: t.canResume,
      canPause: t.canPause,
      networkPaused: t.networkPaused,
      databaseRecovery: t.databaseRecovery,
      databaseRecoveryRecords: t.databaseRecoveryRecords,
      journalPath: t.journalPath,
      canIncremental: t.canIncremental,
      canFinalize: t.canFinalize,
      resourceOnly: t.resourceOnly,
      partialReady: t.partialReady,
      isFinalizing: t.isFinalizing,
      mergeWarnings: t.mergeWarnings,
      resumeMode: t.resumeMode,
      reportPath: t.reportPath,
      save: t.save,
      avatarCount: t.avatarCount,
      stages: t.stages,
      logs: (t as { logs?: UiLogLine[] }).logs ?? [],
      isQzone: Boolean((t as { qzone?: boolean }).qzone),
      isContacts: Boolean((t as { contacts?: unknown }).contacts),
      isCollection: Boolean((t as { collection?: unknown }).collection),
      isGuild: Boolean((t as { guild?: unknown }).guild),
      isGenerated: Boolean((t as { generated?: unknown }).generated),
      generatedResources: t.generatedResources,
      resource: t.resource,
      // 沿用既有任务的商城表情内容标记，历史下载结果仍可读取。
      isMarketPack: (t as unknown as { conv?: string }).conv === 'marketpack',
      // conv === 'emojipack' 是导出表情包任务的 sentinel（task_manager 内设定）。
      isEmojiPack: (t as unknown as { conv?: string }).conv === 'emojipack',
    }));
  }, [tasks.data]);

  // 新任务到达时选中新任务。
  const prevTaskIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentIds = new Set(uiTasks.map((t) => t.id));
    const prevIds = prevTaskIdsRef.current;
    // 找出新增的任务 id（当前有但之前没有的）
    const newIds: string[] = [];
    for (const id of currentIds) {
      if (!prevIds.has(id)) newIds.push(id);
    }
    if (newIds.length > 0 && prevIds.size > 0) {
      setAutoSelectTaskId(newIds[newIds.length - 1]!);
    }
    prevTaskIdsRef.current = currentIds;
  }, [uiTasks]);

  // ---- task actions (existing backend) ----
  const refetchTasks = (): void => void tasks.refetch();

  const onPause = async (t: UiTask): Promise<void> => {
    try {
      const ok = await client.account.pauseExportTask.mutate({ taskId: t.id });
      if (!ok) dialog.info('暂时无法暂停', '任务状态已变化，请查看最新任务状态。');
      refetchTasks();
    } catch (error) {
      dialog.error('暂停失败', error instanceof Error ? error.message : String(error));
    }
  };
  const onCancel = async (t: UiTask): Promise<void> => {
    try {
      const ok = await client.account.cancelExportTask.mutate({ taskId: t.id });
      if (!ok) dialog.info('暂时无法取消', '任务已完成或仍在收尾，请查看最新任务状态。');
      refetchTasks();
    } catch (error) {
      dialog.error('取消失败', error instanceof Error ? error.message : String(error));
    }
  };
  const onResume = async (t: UiTask): Promise<void> => {
    try {
      const ok = await client.account.resumeExportTask.mutate({ taskId: t.id });
      if (!ok)
        dialog.error(
          t.resumeMode === 'restart' ? '无法重新执行' : '无法继续',
          t.resumeMode === 'restart'
            ? '任务仍在收尾，请稍后重试。'
            : '任务仍在收尾，或没有可验证的断点。',
        );
      refetchTasks();
    } catch (error) {
      dialog.error('续作失败', error instanceof Error ? error.message : String(error));
    }
  };
  /** 完成结果与新任务共用全局保存方式。 */
  async function saveTask(
    t: UiTask,
  ): Promise<{ status: 'saved'; path: string } | { status: 'cancelled' | 'failed' }> {
    const account = exportAccount.data;
    const binding =
      account?.uin && account.configId
        ? {
            expectedAccountUin: account.uin,
            expectedAccountConfigId: account.configId,
          }
        : null;
    try {
      if (!binding) throw new Error('账号资料尚未就绪，请稍后重试。');
      if (!globalSettings.data || globalSettings.isLoading)
        throw new Error('保存偏好尚未就绪，请稍后重试。');
      let selected: string | null | undefined;
      let directory: string | undefined;
      if (IS_WEB && globalSettings.data.exportSaveMode !== 'preset') {
        selected = await new Promise<string | null>((resolve) => {
          saveLocationPending.current?.(null);
          saveLocationPending.current = resolve;
          setSaveLocationTask(t);
        });
        if (selected === null || !mounted.current) return { status: 'cancelled' };
        const policy = await client.bootstrap.prepareExportSave.mutate({
          ...binding,
          mode: 'before',
          directory: selected || undefined,
        });
        if (!policy?.directory || !mounted.current || !isCurrent()) return { status: 'cancelled' };
        directory = policy.directory;
      }
      const path = await client.account.saveExportTaskOutput.mutate({
        ...binding,
        taskId: t.id,
        ...(directory ? { directory } : {}),
      });
      if (path === null || !mounted.current || !isCurrent()) return { status: 'cancelled' };
      refetchTasks();
      return { status: 'saved', path };
    } catch (e) {
      if (!isCurrent()) return { status: 'cancelled' };
      dialog.error('保存失败', e instanceof Error ? e.message : String(e));
      return { status: 'failed' };
    } finally {
      if (binding)
        void utils.account.getExportOutputReceipt.invalidate({ ...binding, taskId: t.id });
    }
  }

  const onDownload = async (t: UiTask): Promise<void> => {
    const saved = await saveTask(t);
    if (saved.status === 'saved')
      pushToast({ tone: 'success', title: '导出结果已保存', detail: saved.path });
  };

  async function downloadInBrowser(t: UiTask): Promise<void> {
    try {
      if (!saveBinding) throw new Error('账号资料尚未就绪，请稍后重试。');
      const download = await client.account.exportTaskDownload.mutate({
        ...saveBinding,
        taskId: t.id,
      });
      if (!download || !mounted.current || !isCurrent()) return;
      await downloadTaskFile(download.url, saveBinding, exportTaskResult(t))
        .then(() => utils.taskArchive.summaries.invalidate(saveBinding))
        .catch(() => undefined);
    } catch (error) {
      if (isCurrent())
        dialog.error('下载失败', error instanceof Error ? error.message : String(error));
    }
  }

  // ---- primary action per mode ----
  function onPrimary(intent?: import('@weq/service').ExportSavePolicy): void {
    saveIntent.current = intent;
    if (editingList) {
      setEditingList(false);
      return;
    }
    if (mode === 'album') {
      if (!albumGroupId) return;
      openAlbumExport();
      return;
    }
    if (mode === 'groupfile') {
      if (!fileGroupId) return;
      const group = groupItems.find((it) => it.id === fileGroupId);
      if (group) setFileExport({ group });
      return;
    }
    if (mode === 'contacts') {
      if (
        contactScope === 'group' &&
        (!contactGroupIds.size || [...contactGroupIds].some((id) => memberUids[id]?.length === 0))
      )
        return;
      if (contactScope === 'friends' && friendUids?.length === 0) return;
      if (contactScope === 'groups' && groupListIds?.length === 0) return;
      setLightbox('contacts');
      return;
    }
    if (mode === 'collection') {
      void runCollectionExport();
      return;
    }
    if (mode === 'guild') {
      if (guildSelection.size === 0) return;
      setLightbox('guild');
      return;
    }
    if (convSelection.size === 0) return;
    if (
      mode === 'full' &&
      execution === 'scheduled' &&
      [...convSelection].some((id) => messageSelections[id] !== undefined)
    )
      return;
    setLightbox(
      mode === 'full' && execution === 'scheduled'
        ? 'scheduled'
        : mode === 'qzone'
          ? 'qzone'
          : 'full',
    );
  }

  /** QQ 空间导出：每个选中目标（好友 / 自己）起一个说说导出任务（json/txt/html 多选 + 配图）。 */
  async function runQzoneExport(options: ExportOptions, formats: ExportFormat[]): Promise<void> {
    const intent = saveIntent.current;
    const targets = friendItems
      .filter((it) => convSelection.has(it.id))
      .map((item) => ({
        ...item,
        tids: postSelections[item.id] === undefined ? undefined : [...postSelections[item.id]!],
      }));
    const account = exportAccount.data;
    if (
      targets.length === 0 ||
      !account ||
      exportAccount.isFetching ||
      (options.qzonePosts !== false && targets.some((target) => target.tids?.length === 0))
    )
      return;
    const binding = { expectedAccountUin: account.uin, expectedAccountConfigId: account.configId };
    const ok = await preflightQqOnline(dialog);
    if (!ok) return;

    const range =
      options.qzonePosts !== false && targets.some((target) => target.tids !== undefined)
        ? { start: null, end: null }
        : { start: options.range.start, end: options.range.end };
    setSubmitting(true);
    try {
      const savePolicy = await prepareSave(intent, {
        kind: 'bundle',
        name: targets.length === 1 ? targets[0]!.name : 'QQ 空间',
        targetCount: targets.length,
      });
      if (!savePolicy) return;
      for (const t of targets) {
        if (!isCurrent()) return;
        if (!t.uin) continue;
        const fmt0 = qzoneFormatOf(formats[0] ?? 'json');
        await client.account.startQzoneExport.mutate({
          ...binding,
          includeIntegrityReport: options.includeIntegrityReport ?? false,
          savePolicy,
          targetUin: t.uin,
          profile: options.profile,
          incrementalSupport: options.incrementalSupport,
          tids: options.qzonePosts === false ? undefined : t.tids,
          includePosts: options.qzonePosts !== false,
          includeAlbums: Boolean(options.qzoneAlbums),
          name: t.name,
          format: fmt0,
          formats: formats.map(qzoneFormatOf),
          // HTML 需要完整渲染：只要选了 HTML 就强制下载配图 + 拉取评论/点赞
          // （灯箱里也会锁定勾选）。
          downloadMedia: options.exportMedia || formats.includes('html'),
          includeInteraction: options.qzoneInteractions || formats.includes('html'),
          range: t.tids === undefined ? range : undefined,
        });
      }
      setConvSelection(new Set());
      setLightbox(null);
      refetchTasks();
    } catch (e) {
      dialog.error('启动空间导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  /** 导出联系人：好友列表（可按分组过滤）或某群成员列表；灯箱多选格式 + 可选头像。 */
  async function runContactsExport(options: ExportOptions, formats: ExportFormat[]): Promise<void> {
    const intent = saveIntent.current;
    const account = exportAccount.data;
    if (!account?.uin || !account.configId) {
      dialog.error('账号资料尚未就绪', '请稍后重试。');
      return;
    }
    const binding = { expectedAccountUin: account.uin, expectedAccountConfigId: account.configId };
    // 联系人格式收窄到 startContactsExport 接受的集合（灯箱 chips 已保证）。
    const cfmts = [...formats] as Array<
      'json' | 'jsonl' | 'jsonl.gz' | 'csv' | 'xlsx' | 'txt' | 'vcard'
    >;
    const cats = [...catSelection];
    const groupIds = groupListIds === undefined ? undefined : [...groupListIds];
    const selectedFriends = friendUids === undefined ? undefined : [...friendUids];
    const selectedGroups = [...contactGroupIds].map((id) => ({
      id,
      name: groupItems.find((item) => item.id === id)?.name ?? id,
      uids: memberUids[id] === undefined ? undefined : [...memberUids[id]!],
    }));
    const selectionName =
      contactScope === 'groups'
        ? groupIds
          ? `群聊名单_${groupIds.length}个群`
          : '全部群聊名单'
        : contactScope === 'friends'
          ? selectedFriends
            ? `好友_精确${selectedFriends.length}人`
            : cats.length
              ? `好友_${cats.length}个分组`
              : '全部好友'
          : selectedGroups.length === 1
            ? `${selectedGroups[0]!.name}_群成员`
            : '群成员名单';
    setSubmitting(true);
    try {
      const savePolicy = await prepareSave(intent, {
        kind: 'contacts',
        name: selectionName,
        format: cfmts[0] ?? 'csv',
        formats: cfmts,
        contactScope,
        exportAvatar: contactScope === 'groups' ? false : options.exportAvatar,
        targetCount: contactScope === 'group' ? selectedGroups.length : 1,
      });
      if (!savePolicy || !isCurrent()) return;
      // 多格式合并为同一个任务：所有格式写进同一 bundle，头像只带一份。
      if (contactScope === 'groups') {
        await client.account.startContactsExport.mutate({
          ...structuredExportOptions(options, cfmts),
          ...binding,
          includeIntegrityReport: options.includeIntegrityReport ?? false,
          savePolicy,
          scope: 'groups',
          name: selectionName,
          groupIds,
          format: cfmts[0] === 'vcard' ? 'csv' : (cfmts[0] ?? 'csv'),
          formats: cfmts.map((f) => (f === 'vcard' ? 'csv' : f)),
        });
      } else if (contactScope === 'friends') {
        await client.account.startContactsExport.mutate({
          ...structuredExportOptions(options, cfmts),
          ...binding,
          includeIntegrityReport: options.includeIntegrityReport ?? false,
          savePolicy,
          scope: 'friends',
          name: selectionName,
          format: cfmts[0] ?? 'csv',
          formats: cfmts,
          exportAvatar: options.exportAvatar,
          ...(selectedFriends
            ? { uids: selectedFriends }
            : cats.length
              ? { categoryIds: cats }
              : {}),
        });
      } else {
        for (const g of selectedGroups) {
          if (!isCurrent()) return;
          await client.account.startContactsExport.mutate({
            ...structuredExportOptions(options, cfmts),
            ...binding,
            includeIntegrityReport: options.includeIntegrityReport ?? false,
            savePolicy,
            scope: 'group',
            groupCode: g.id,
            name: `${g.name}_群成员`,
            groupName: g.name,
            format: cfmts[0] === 'vcard' ? 'csv' : (cfmts[0] ?? 'csv'),
            formats: cfmts.map((f) => (f === 'vcard' ? 'csv' : f)) as typeof cfmts,
            exportAvatar: options.exportAvatar,
            ...(g.uids ? { uids: g.uids } : {}),
          });
        }
      }
      setLightbox(null);
      refetchTasks();
    } catch (e) {
      dialog.error('启动联系人导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  /** 导出收藏：全部或按类型过滤，格式 json/csv/xlsx/txt（图片仅写 URL，不下载）。 */
  async function runCollectionExport(): Promise<void> {
    const intent = saveIntent.current;
    const binding = saveBinding;
    const cfmt = format as 'json' | 'jsonl' | 'jsonl.gz' | 'csv' | 'xlsx' | 'txt';
    const structured = structuredExportOptions(collectionStructured, [cfmt]);
    const kinds = [...collectionKinds];
    const cids = [...(collectionIds ?? filteredCollectionIds)];
    if (cids.length === 0) return;
    setSubmitting(true);
    try {
      const includeIntegrityReport = await report.choose();
      if (includeIntegrityReport === null || !isCurrent()) return;
      const savePolicy = await prepareSave(intent, {
        kind: 'bundle',
        name: kinds.length ? `收藏_${kinds.length}类` : '全部收藏',
      });
      if (!savePolicy) return;
      await client.account.startCollectionExport.mutate({
        ...structured,
        ...binding,
        includeIntegrityReport,
        savePolicy,
        name: kinds.length ? `收藏_${kinds.length}类` : '全部收藏',
        format: cfmt,
        cids,
      });
      setCollectionKinds(new Set());
      refetchTasks();
    } catch (e) {
      dialog.error('启动收藏导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function runFullExport(
    options: ExportOptions,
    opts: {
      formats?: ExportFormat[];
      baselineDirectory?: string;
      baselineByConversation?: Record<string, string>;
      onTaskCreated?: () => void;
    } = {},
  ): Promise<void> {
    const intent = saveIntent.current;
    const binding = saveBinding;
    const targets = convItems
      .filter((it) => convSelection.has(it.id))
      .map((item) => {
        const forwardTarget =
          initialSelection?.owner.kind === 'messages' &&
          initialSelection.owner.forwardTarget &&
          initialSelection.scope.type === 'items' &&
          messageSelections[item.id]?.length === 1 &&
          messageSelections[item.id]?.[0] === initialSelection.scope.ids[0] &&
          initialConversationIds(initialSelection)[0] === item.id
            ? structuredClone(initialSelection.owner.forwardTarget)
            : undefined;
        return {
          ...item,
          ...(forwardTarget ? { forwardTarget } : {}),
          ...(messageSelections[item.id] !== undefined
            ? {
                messageIds: [...messageSelections[item.id]!],
                total: forwardTarget?.records?.length ?? messageSelections[item.id]!.length,
              }
            : {}),
        };
      });
    const formats = opts.formats && opts.formats.length > 0 ? opts.formats : [format];
    if (!targets.length || targets.some((target) => target.messageIds?.length === 0)) return;
    const precise = targets.some((target) => target.messageIds !== undefined);
    const messageCompletion = targets.some((target) => target.messageIds === undefined);
    const effectiveOptions: ExportOptions = precise
      ? {
          ...options,
          range: { preset: 'all', start: null, end: null },
        }
      : options;
    // 前置检查（补全消息 / 媒体补全确认 / 语音模型）与任务创建都走共用逻辑，
    // 聊天页顶栏的快捷导出灯箱用的是同一套。
    const ok = await preflightChatExport(dialog, effectiveOptions, { messageCompletion });
    if (!ok) return;
    if (
      !(await preflightExportEstimate(
        dialog,
        targets.map((t) => ({ ...t, kind: t.kind ?? 'c2c' })),
        {
          range: { start: effectiveOptions.range.start, end: effectiveOptions.range.end },
          formats,
          exportMedia: options.exportMedia,
        },
      ))
    )
      return;

    setSubmitting(true);
    try {
      const savePolicy = await prepareSave(intent, {
        kind: 'messages',
        name: targets.length === 1 ? targets[0]!.name : '聊天记录',
        format: formats[0] ?? format,
        formats,
        targetCount: targets.length,
        exportAvatar: effectiveOptions.exportAvatar,
        dress: effectiveOptions.dress,
        media: buildChatExportMedia(effectiveOptions, { messageCompletion }),
      });
      if (!savePolicy) return;
      await startChatExportTasks(targets, effectiveOptions, formats, format, {
        baselineDirectory: opts.baselineDirectory,
        baselineByConversation: opts.baselineByConversation,
        onTaskCreated: opts.onTaskCreated,
        savePolicy,
        binding: binding ?? undefined,
        isCurrent,
      });
      if (fixedMessages) onClose?.();
      else {
        setConvSelection(new Set());
        setLightbox(null);
      }
      refetchTasks();
    } catch (e) {
      dialog.error('启动导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  /**
   * 频道私聊导出：消息源走 guild_msg.db，与完整消息同款格式 /
   * 媒体 / 装扮 / 头像；唯一差异 = 不支持漫游消息拉取
   * （completeMessages 恒 false）。
   */
  async function runGuildDirectExport(
    options: ExportOptions,
    opts: { formats?: ExportFormat[]; onTaskCreated?: () => void } = {},
  ): Promise<void> {
    const intent = saveIntent.current;
    const binding = saveBinding;
    const targets = guildItems
      .filter((it) => guildSelection.has(it.id))
      .map((item) => ({
        ...item,
        messageIds:
          guildMessageSelections[item.id] === undefined
            ? undefined
            : [...guildMessageSelections[item.id]!],
      }));
    if (!targets.length || targets.some((target) => target.messageIds?.length === 0)) return;
    // null bounds = open-ended; both null (全部时间) means no filtering.
    const range = { start: options.range.start, end: options.range.end };
    const formats = opts.formats && opts.formats.length > 0 ? opts.formats : [format];
    // 频道私聊没有漫游缓存可拉，补全消息恒关闭；其余检查与聊天消息同款。
    const media = buildChatExportMedia(options, {
      messageCompletion: false,
      // 筛图模型当下下好没有（实时状态，不进持久化预设）。
      ocrPrefilter: options.ocrImages ? (await ocrReadiness()).filterReady : false,
    });
    const ok = await preflightChatExport(dialog, options, { messageCompletion: false });
    if (!ok) return;

    setSubmitting(true);
    try {
      const savePolicy = await prepareSave(intent, {
        kind: 'messages',
        name: targets.length === 1 ? targets[0]!.name : '频道私聊',
        format: formats[0] ?? format,
        formats,
        targetCount: targets.length,
        exportAvatar: options.exportAvatar,
        dress: options.dress,
        media,
      });
      if (!savePolicy) return;
      for (const t of targets) {
        // 多格式合并为同一个任务：所有格式写进同一 bundle，媒体/头像/装扮只带一份。
        if (!isCurrent()) return;
        const fmt0 = formats[0] ?? format;
        await client.account.guildDirectStartExport.mutate({
          ...structuredExportOptions(options, formats, options.chatlab),
          ...binding,
          includeIntegrityReport: options.includeIntegrityReport ?? false,
          savePolicy,
          nodeId: t.id,
          messageIds: t.messageIds,
          name: t.name,
          format: fmt0 as Exclude<ExportFormat, 'vcard'>,
          formats: formats as Exclude<ExportFormat, 'vcard'>[],
          exportAvatar: options.exportAvatar,
          ...(options.dress.bubble || options.dress.font || options.dress.widget
            ? { dress: options.dress }
            : {}),
          ...(options.chatlab ? { chatlab: true } : {}),
          media,
          range: t.messageIds === undefined ? range : undefined,
        });
        opts.onTaskCreated?.();
      }
      setGuildSelection(new Set());
      setLightbox(null);
      refetchTasks();
    } catch (e) {
      dialog.error('启动频道私聊导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  function openAlbumExport(): void {
    if (!albumGroupId) return;
    const group = groupItems.find((it) => it.id === albumGroupId);
    if (!group) return;
    setAlbumExport({ group });
  }

  async function runAlbumExport(result: AlbumExportResult): Promise<void> {
    if (!albumExport || !saveBinding || submitting) return;
    const group = { ...albumExport.group };
    const albums = result.selectedAlbums.map((album) => ({ id: album.id, title: album.title }));
    const binding = { ...saveBinding };
    const intent = result.saveIntent ?? saveIntent.current;
    setSubmitting(true);
    try {
      const name = `${group.name} 群相册`;
      const savePolicy = await prepareSave(intent, { kind: 'bundle', name });
      if (!savePolicy || !isCurrent()) return;
      await client.account.startGroupAlbumExport.mutate({
        profile: result.profile,
        incrementalSupport: result.incrementalSupport,
        metadataFormat: result.metadataFormat,
        ...binding,
        includeIntegrityReport: result.includeIntegrityReport,
        name,
        savePolicy,
        groupCode: group.id,
        albums,
        concurrency: 4,
      });
      if (isCurrent()) {
        setAlbumGroupId(null);
        setAlbumExport(null);
        refetchTasks();
      }
    } catch (e) {
      dialog.error('群相册导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function runGroupFileExport(result: GroupFileExportResult): Promise<void> {
    if (!fileExport || !saveBinding || submitting) return;
    const group = { ...fileExport.group };
    const files = result.selectedFiles.map((file) => ({
      fileId: file.fileId,
      fileName: file.fileName,
      busId: file.busId,
      path: [...file.path],
    }));
    const binding = { ...saveBinding };
    const intent = result.saveIntent ?? saveIntent.current;
    setSubmitting(true);
    try {
      const name = `${group.name} 群文件`;
      const savePolicy = await prepareSave(intent, { kind: 'bundle', name });
      if (!savePolicy || !isCurrent()) return;
      await client.account.startGroupFileExport.mutate({
        profile: result.profile,
        incrementalSupport: result.incrementalSupport,
        metadataFormat: result.metadataFormat,
        ...binding,
        includeIntegrityReport: result.includeIntegrityReport,
        name,
        savePolicy,
        groupCode: group.id,
        files,
        concurrency: 4,
      });
      if (isCurrent()) {
        setFileGroupId(null);
        setFileExport(null);
        refetchTasks();
      }
    } catch (e) {
      dialog.error('群文件导出失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function onLightboxConfirm(result: LightboxResult): Promise<void> {
    // 单次配置只留在工具草稿，用户明确勾选时才更新全局默认。
    if (
      result.saveAsDefault &&
      (lightbox === 'full' ||
        lightbox === 'guild' ||
        lightbox === 'scheduled' ||
        lightbox === 'qzone' ||
        lightbox === 'contacts')
    ) {
      // 频道私聊与完整消息同款灯箱，配置共享。
      rememberPreset(lightbox === 'guild' ? 'full' : lightbox, result);
    }
    if (lightbox === 'full' || lightbox === 'guild') {
      let started = false;
      const onTaskCreated = () => {
        started = true;
        result.authorization?.commit();
      };
      try {
        if (lightbox === 'full')
          await runFullExport(result.options, {
            formats: result.formats,
            baselineDirectory: result.baselineDirectory,
            baselineByConversation: result.baselineByConversation,
            onTaskCreated,
          });
        else await runGuildDirectExport(result.options, { formats: result.formats, onTaskCreated });
      } finally {
        if (!started) result.authorization?.cancel();
      }
      return;
    }
    if (lightbox === 'qzone') {
      void runQzoneExport(result.options, result.formats);
      return;
    }
    if (lightbox === 'contacts') {
      void runContactsExport(result.options, result.formats);
      return;
    }
    if (lightbox === 'scheduled') {
      await runCreateSchedule(result);
      return;
    }
    // album — config collected, backend pending.
    setLightbox(null);
    dialog.info('配置已记录', '群相册导出后端待接入，已记录本次导出配置。');
  }

  /** 保存某个导出模式的最近一次灯箱配置，供下次打开自动回填。 */
  function rememberPreset(
    variant: 'full' | 'scheduled' | 'qzone' | 'contacts',
    result: LightboxResult,
  ): void {
    void client.bootstrap.setExportPreset
      .mutate({
        variant,
        formats: result.formats,
        options: result.options,
        ...(variant === 'scheduled' && result.schedule ? { schedule: result.schedule } : {}),
      })
      .then((next) => setExportPresets(next))
      .catch(() => {
        // 缓存写入失败只影响下次自动回填，这里静默跳过。
      });
  }

  /** Persist a scheduled template. Mirrors the per-task `media/range` shape
   *  from `runFullExport` so a triggered run reproduces the same output. */
  async function runCreateSchedule(result: LightboxResult): Promise<void> {
    const intent = saveIntent.current;
    const binding = saveBinding;
    const targets = convItems.filter((it) => convSelection.has(it.id));
    if (targets.length === 0) {
      dialog.error('未选择会话', '请先选择至少一个会话再创建定时任务。');
      return;
    }
    if (!result.schedule) {
      dialog.error('缺少定时配置', '定时设置未填写完整。');
      return;
    }
    setSubmitting(true);
    try {
      const savePolicy = await prepareSave(intent, { kind: 'bundle', name: '定时导出' });
      if (!savePolicy) return;
      await client.account.createSchedule.mutate({
        ...binding,
        name: `定时导出聊天记录 · ${targets.length === 1 ? targets[0]!.name : `${targets.length} 个会话`}`,
        // 主格式 = 第一份；多选的全部格式存进 formats，触发时媒体只带一份。
        format: (result.formats[0] ?? format) as Exclude<ExportFormat, 'vcard'>,
        formats: result.formats as Exclude<ExportFormat, 'vcard'>[],
        conversations: targets.map((t) => ({
          id: t.id,
          name: t.name,
          kind: t.kind ?? 'c2c',
          total: t.total ?? 0,
        })),
        schedule: result.schedule,
        options: {
          profile: result.options.profile,
          incrementalSupport: result.options.incrementalSupport,
          savePolicy,
          range: {
            preset: result.options.range.preset,
            start: result.options.range.start,
            end: result.options.range.end,
          },
          exportMedia: result.options.exportMedia,
          mediaKinds: result.options.mediaKinds,
          completeMessages: result.options.completeMessages,
          exportAvatar: result.options.exportAvatar,
          useRecordedSenderName: result.options.useRecordedSenderName,
          completeMedia: result.options.completeMedia,
          downloadVideo: result.options.downloadVideo,
          downloadFile: result.options.downloadFile,
          downloadPtt: result.options.downloadPtt,
          completeDress: result.options.completeDress,
          transcribeVoice: result.options.transcribeVoice,
          dress: result.options.dress,
          autoSave: result.options.autoSave,
          includeIntegrityReport: result.options.includeIntegrityReport ?? false,
        },
        enabled: true,
      });
      setLightbox(null);
      setConvSelection(new Set());
      void utils.account.listSchedules.invalidate();
    } catch (e) {
      dialog.error('创建定时任务失败', e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  /** Action handlers for the scheduled-mode list. */
  async function onToggleSchedule(s: ScheduledTask): Promise<void> {
    try {
      await client.account.setScheduleEnabled.mutate({ id: s.id, enabled: !s.enabled });
      void utils.account.listSchedules.invalidate();
    } catch (e) {
      dialog.error('更新定时任务失败', e instanceof Error ? e.message : String(e));
    }
  }

  async function onDeleteSchedule(s: ScheduledTask): Promise<void> {
    const ok = await dialog.confirm(
      '删除定时任务',
      `确认删除「${s.name}」？该调度将不再触发；历史已生成的导出任务不会被删除。`,
      { danger: 'outline', okLabel: '删除', cancelLabel: '返回', tone: 'warning' },
    );
    if (!ok) return;
    try {
      await client.account.deleteSchedule.mutate({ id: s.id });
      void utils.account.listSchedules.invalidate();
    } catch (e) {
      dialog.error('删除定时任务失败', e instanceof Error ? e.message : String(e));
    }
  }

  async function onRunScheduleNow(s: ScheduledTask): Promise<void> {
    try {
      await client.account.runScheduleNow.mutate({ id: s.id });
      void utils.account.listExportTasks.invalidate();
      void utils.account.listSchedules.invalidate();
    } catch (e) {
      dialog.error('立即运行失败', e instanceof Error ? e.message : String(e));
    }
  }

  const activeMode = MODES.find((m) => m.id === mode)!;
  // 底部格式 chips 只保留给不走灯箱的导出收藏；
  // 完整消息 / QQ 空间 / 定时的格式选择已移入灯箱多选。
  const formatOptions = COLLECTION_FORMATS;
  // QQ 空间导出只列目标空间（自己 + 好友）；其余多选模式用全部会话。
  const pickerItems = mode === 'qzone' ? friendItems : convItems;
  const scopeConversation =
    mode === 'full' &&
    execution === 'now' &&
    scopeConversationId &&
    convSelection.has(scopeConversationId)
      ? convItems.find((item) => item.id === scopeConversationId)
      : mode === 'qzone' &&
          qzoneContent !== 'albums' &&
          spaceScopeUin &&
          spaceSelection.has(spaceScopeUin)
        ? friendItems.find((item) => item.id === spaceScopeUin)
        : undefined;

  const primaryLabel =
    mode === 'full' && execution === 'scheduled'
      ? '新建定时任务'
      : mode === 'album'
        ? '导出相册'
        : mode === 'groupfile'
          ? '导出群文件'
          : mode === 'qzone'
            ? qzoneContent === 'albums'
              ? '导出相册'
              : qzoneContent === 'both'
                ? '导出空间与相册'
                : '导出空间'
            : mode === 'contacts'
              ? contactScope === 'groups'
                ? '导出群聊名单'
                : '导出联系人'
              : mode === 'collection'
                ? '导出收藏'
                : '导出';

  const primaryDisabled =
    mode === 'qzone'
      ? !exportAccount.data ||
        exportAccount.isFetching ||
        !spaceSelection.size ||
        (qzoneContent !== 'albums' &&
          [...spaceSelection].some((id) => postSelections[id]?.length === 0))
      : mode === 'album'
        ? !albumGroupId
        : mode === 'groupfile'
          ? !fileGroupId
          : mode === 'contacts'
            ? contactScope === 'group'
              ? !contactGroupIds.size ||
                [...contactGroupIds].some((id) => memberUids[id]?.length === 0)
              : contactScope === 'groups'
                ? groupListIds?.length === 0 || groups.isError || groups.isLoading
                : friendUids?.length === 0
            : mode === 'collection'
              ? collectionLoading || (collectionIds ?? filteredCollectionIds).length === 0
              : mode === 'guild'
                ? guildSelection.size === 0 ||
                  [...guildSelection].some((id) => guildMessageSelections[id]?.length === 0)
                : convSelection.size === 0 ||
                  (mode === 'full' &&
                    [...convSelection].some((id) =>
                      execution === 'scheduled'
                        ? messageSelections[id] !== undefined
                        : messageSelections[id]?.length === 0,
                    ));

  const preciseMemberGroups = [...contactGroupIds].filter((id) => memberUids[id] !== undefined);
  const memberScopeSummary = preciseMemberGroups.length
    ? `${preciseMemberGroups.length} 个群使用精确成员集合，共 ${preciseMemberGroups.reduce((total, id) => total + memberUids[id]!.length, 0)} 位已选成员；其余 ${contactGroupIds.size - preciseMemberGroups.length} 个群导出整群成员。`
    : undefined;

  // Lightbox summary line.
  const lightboxSummary = (() => {
    if (lightbox === 'album') {
      const g = groupItems.find((it) => it.id === albumGroupId);
      return g ? `群相册 · ${g.name}` : '群相册';
    }
    if (lightbox === 'contacts') {
      if (contactScope === 'groups')
        return groupListIds ? `已选 ${groupListIds.length} 个群聊` : '全部本地群聊名单';
      if (contactScope === 'group') {
        return `${contactGroupIds.size} 个群`;
      }
      if (friendUids !== undefined) return `精确选中 ${friendUids.length} 位好友`;
      const n = catSelection.size;
      return n ? `${n} 个分组` : '全部好友';
    }
    const n = lightbox === 'guild' ? guildSelection.size : convSelection.size;
    return lightbox === 'qzone' ? `${n} 个空间` : `${n} 个会话`;
  })();

  const lightboxHeadline =
    lightbox === 'scheduled'
      ? '新建定时导出任务'
      : lightbox === 'album'
        ? '导出群相册'
        : lightbox === 'qzone'
          ? '导出 QQ 空间'
          : lightbox === 'guild'
            ? '导出频道私聊消息'
            : lightbox === 'contacts'
              ? contactScope === 'friends'
                ? '导出好友列表'
                : contactScope === 'groups'
                  ? '导出群聊名单'
                  : '导出群成员列表'
              : '导出聊天记录';

  const onOpenSaved = !IS_WEB
    ? async (task: UiTask, reveal: boolean) => {
        const account = exportAccount.data;
        if (!account?.uin || !account.configId) return false;
        try {
          await client.account.openSavedExportOutput.mutate({
            taskId: task.id,
            reveal,
            expectedAccountUin: account.uin,
            expectedAccountConfigId: account.configId,
          });
        } catch (error) {
          dialog.error('打开保存结果失败', error instanceof Error ? error.message : String(error));
          return false;
        }
        return true;
      }
    : undefined;
  const onReport = async (task: UiTask) => {
    try {
      const result = await client.account.revealExportReport.mutate({ taskId: task.id });
      presentClientDocument(result, '导出完整性报告');
    } catch (error) {
      dialog.error('打开报告失败', String(error));
    }
  };

  const chooseSaveLocation = (directory: string | null) => {
    saveLocationPending.current?.(directory);
    saveLocationPending.current = null;
    setSaveLocationTask(null);
  };
  const saveLocation = saveLocationTask ? (
    <SaveResultLocation
      key={saveLocationTask.id}
      name={saveLocationTask.name}
      onChoose={chooseSaveLocation}
      onCancel={() => chooseSaveLocation(null)}
    />
  ) : null;

  const scheduleList = (
    <div className="weq-exp-sched-list">
      {onNewSchedule ? (
        <button type="button" className="weq-set-btn" onClick={onNewSchedule}>
          <CalendarClock size={15} />
          新建定时任务
        </button>
      ) : null}
      {schedules.isLoading ? (
        <ScheduleListSkeleton />
      ) : schedules.isError ? (
        <div role="status">
          定时任务加载失败
          <button
            type="button"
            title="重试加载计划"
            aria-label="重试加载计划"
            onClick={() => void schedules.refetch()}
          >
            <RefreshCw size={14} aria-hidden />
          </button>
        </div>
      ) : (schedules.data ?? []).length === 0 ? (
        <EmptyState compact icon={<CalendarClock />} title="暂无定时任务" />
      ) : (
        (schedules.data as ScheduledTask[]).map((s) => (
          <button
            type="button"
            key={s.id}
            className={`weq-schedule-select${activeSchedule?.id === s.id ? ' is-selected' : ''}`}
            onClick={() => {
              setSelectedSchedule(s.id);
              if (pagedTasks) setOpenedScheduleId(s.id);
            }}
          >
            <strong>{s.name}</strong>
            {!pagedTasks ? (
              <span>
                <NumericText>{scheduleSummary(s)}</NumericText>
              </span>
            ) : null}
            <small>
              {s.enabled ? <NumericText>{`下次 ${fmtRunAt(s.nextRunAt)}`}</NumericText> : '已暂停'}
            </small>
          </button>
        ))
      )}
    </div>
  );
  const scheduleDetail = activeSchedule ? (
    <RetainedTabs snapshotKey="export-schedule" activeKey={activeSchedule.id}>
      <div>
        <ScheduleRow
          schedule={activeSchedule}
          onToggle={() => onToggleSchedule(activeSchedule)}
          onDelete={() => onDeleteSchedule(activeSchedule)}
          onRunNow={() => onRunScheduleNow(activeSchedule)}
          receipts={uiTasks}
          onOpenReceipt={(id) => useWorkspaceMenu.getState().focusTask(`export:${id}`)}
        />
        <ScheduleSettings schedule={activeSchedule} />
      </div>
    </RetainedTabs>
  ) : null;

  return (
    <div className={`weq-exp weq-export-tool is-${surface}`}>
      {report.dialog}
      {serverLocation && (
        <ServerSavePrompt name={serverLocation.name} onChoose={chooseServerLocation} />
      )}
      {saveLocation && pagedTasks ? (
        <TaskDetailPage
          title="保存结果"
          backLabel="返回任务详情"
          onBack={() => chooseSaveLocation(null)}
        >
          {saveLocation}
        </TaskDetailPage>
      ) : (
        saveLocation
      )}
      {surface === 'export' && ((!lightbox && !fixedMessages) || editingList) ? (
        <div className="weq-exp-top">
          {fixedMessages && initialSelection ? (
            <div className="weq-exp-source" role="status">
              <span className="weq-exp-source-glyph" aria-hidden>
                <Zap size={14} />
              </span>
              <span className="weq-exp-source-text">
                <small>
                  <NumericText>{fixedScopeSummary(initialSelection)}</NumericText>
                </small>
              </span>
              {editingList ? (
                <button
                  type="button"
                  className="weq-exp-source-done"
                  onClick={() => setEditingList(false)}
                >
                  完成调整
                </button>
              ) : null}
            </div>
          ) : null}
          {/* 右侧选择面板 */}
          <section className="weq-exp-pane">
            <header className="weq-exp-pane-head">
              <div className="weq-exp-pane-title">
                <span className="weq-exp-pane-heading">
                  <strong>{activeMode.label}</strong>
                  <span>{activeMode.desc}</span>
                </span>
              </div>
              {modeLocked ? (
                <span className="weq-exp-pane-kind">
                  <Layers size={13} aria-hidden />
                  {activeMode.label}
                </span>
              ) : null}
            </header>

            {!modeLocked ? (
              <div className="weq-exp-kinds">
                <FormSelect
                  id="weq-export-content-kind"
                  className="weq-exp-kind-select"
                  aria-label="内容种类"
                  value={mode}
                  disabled={submitting || editingList}
                  onChange={(event) => {
                    const selected = MODES.find((item) => item.id === event.target.value);
                    if (selected) setMode(selected.id);
                  }}
                >
                  {MODES.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </FormSelect>
                <div className="weq-exp-kind-tabs" role="tablist" aria-label="内容种类">
                  {MODES.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={item.id === mode}
                      className={item.id === mode ? 'is-active' : ''}
                      disabled={submitting || editingList}
                      title={`${item.label} · ${item.desc}`}
                      onClick={() => setMode(item.id)}
                    >
                      <span className="weq-exp-kind-icon" aria-hidden>
                        {item.icon}
                      </span>
                      {item.short}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {mode === 'full' && !editingList ? (
              <div className="weq-export-execution">
                <SegmentedControl<'now' | 'scheduled'>
                  label="导出方式"
                  value={execution}
                  onChange={setExecution}
                  options={[
                    { value: 'now', label: '立即导出' },
                    { value: 'scheduled', label: '定时执行' },
                  ]}
                />
                {execution === 'scheduled' &&
                [...convSelection].some((id) => messageSelections[id] !== undefined) ? (
                  <span role="status">精确消息集合不能转换为定时范围，请使用立即导出。</span>
                ) : null}
              </div>
            ) : null}

            {mode === 'qzone' ? (
              <div className="weq-export-execution">
                <QzoneContentSelector
                  value={qzoneContent}
                  onChange={setQzoneContent}
                  disabled={submitting}
                />
              </div>
            ) : null}
            <div className="weq-exp-pane-body">
              {mode === 'qzone' && !modeLocked ? (
                <QzoneTargetInput
                  disabled={!saveBinding || submitting}
                  key={`${accountUin}:${saveBinding?.expectedAccountConfigId}`}
                  onAdd={(uin) => {
                    setExtraQzoneTargets((current) => [...new Set([...current, uin])]);
                    setConvSelection((current) => new Set([...current, uin]));
                  }}
                />
              ) : null}
              {mode === 'mail' ? (
                <MailExportPane
                  initialSelection={initialSelection}
                  prepareSave={prepareSave}
                  isCurrent={isCurrent}
                  onStarted={refetchTasks}
                  disabled={pickingSaveDirectory || globalSettings.isLoading}
                />
              ) : mode === 'persona-bot' ? (
                <PersonaBotExportPane
                  key={`${accountUin}:${saveBinding?.expectedAccountConfigId}`}
                />
              ) : mode === 'generated' ? (
                <GeneratedExportPane
                  initialSelection={initialSelection}
                  prepareSave={prepareSave}
                  isCurrent={isCurrent}
                  onStarted={refetchTasks}
                  disabled={pickingSaveDirectory || globalSettings.isLoading}
                />
              ) : mode === 'database' ? (
                accountUin ? (
                  <DatabasePlainExport
                    key={accountUin}
                    accountUin={accountUin}
                    target={databaseTarget}
                    onStarted={refetchTasks}
                  />
                ) : (
                  <div role="status">请先进入账号</div>
                )
              ) : mode === 'emojipack' ? (
                <EmojiPackExportPane
                  onStarted={refetchTasks}
                  prepareSave={prepareSave}
                  disabled={pickingSaveDirectory || globalSettings.isLoading}
                  binding={saveBinding ?? undefined}
                  isCurrent={isCurrent}
                />
              ) : mode === 'full' || mode === 'qzone' ? (
                <div
                  className={`weq-export-message-layout${scopeConversation ? ' has-scope' : ''}`}
                >
                  <ConversationPicker
                    items={pickerItems}
                    loading={conversations.isLoading}
                    selected={convSelection}
                    onChange={setConvSelection}
                    scopeSelections={
                      mode === 'full'
                        ? messageSelections
                        : qzoneContent === 'albums'
                          ? undefined
                          : postSelections
                    }
                    scopeLabel={mode === 'qzone' ? '说说范围' : '消息范围'}
                    scopeUnit={mode === 'qzone' ? '条说说' : '条消息'}
                    onEditScope={
                      mode === 'qzone' && qzoneContent !== 'albums'
                        ? (item) => {
                            setConvSelection(new Set([...convSelection, item.id]));
                            setSpaceScopeUin(item.id);
                          }
                        : undefined
                    }
                    emptyText={mode === 'qzone' ? '暂无空间目标' : undefined}
                  />
                  {scopeConversation ? (
                    <section
                      className="weq-export-scope-panel"
                      aria-label={mode === 'qzone' ? '当前空间说说范围' : '当前会话消息范围'}
                    >
                      <header>
                        <strong title={scopeConversation.name}>
                          {scopeConversation.name} · {mode === 'qzone' ? '说说范围' : '消息范围'}
                        </strong>
                        <button
                          type="button"
                          aria-label={mode === 'qzone' ? '关闭说说范围' : '关闭消息范围'}
                          title={mode === 'qzone' ? '关闭说说范围' : '关闭消息范围'}
                          onClick={() =>
                            mode === 'qzone' ? setSpaceScopeUin(null) : setScopeConversationId(null)
                          }
                        >
                          <X size={15} />
                        </button>
                      </header>
                      {mode === 'qzone' ? (
                        <QzoneScopePicker
                          key={`${accountUin}:${scopeConversation.id}`}
                          selfUin={exportAccount.data?.uin ?? ''}
                          hostUin={scopeConversation.id}
                          selected={postSelections[scopeConversation.id]}
                          onChange={(ids) =>
                            setPostSelections((current) => {
                              const next = { ...current };
                              if (ids === undefined) delete next[scopeConversation.id];
                              else next[scopeConversation.id] = [...ids];
                              return next;
                            })
                          }
                        />
                      ) : (
                        <MessageScopePicker
                          key={`${accountUin}:chat:${scopeConversation.kind ?? 'c2c'}:${scopeConversation.id}`}
                          kind={scopeConversation.kind ?? 'c2c'}
                          conv={scopeConversation.id}
                          selected={messageSelections[scopeConversation.id]}
                          onChange={(ids) =>
                            setMessageSelections((current) => {
                              const next = { ...current };
                              if (ids === undefined) delete next[scopeConversation.id];
                              else next[scopeConversation.id] = [...ids];
                              return next;
                            })
                          }
                        />
                      )}
                    </section>
                  ) : null}
                </div>
              ) : mode === 'guild' ? (
                <div
                  className={`weq-export-message-layout${guildScopeId && guildSelection.has(guildScopeId) ? ' has-scope' : ''}`}
                >
                  <ConversationPicker
                    items={guildItems}
                    loading={guildSessions.isLoading}
                    selected={guildSelection}
                    onChange={setGuildSelection}
                    scopeSelections={guildMessageSelections}
                    emptyText="暂无频道私聊会话（需本机有 QQ 频道私聊记录）"
                  />
                  {guildScopeId && guildSelection.has(guildScopeId) ? (
                    <section className="weq-export-scope-panel" aria-label="频道私聊消息范围">
                      <header>
                        <strong>
                          {guildItems.find((item) => item.id === guildScopeId)?.name ??
                            guildScopeId}{' '}
                          · 消息范围
                        </strong>
                        <button
                          type="button"
                          title="关闭消息范围"
                          aria-label="关闭消息范围"
                          onClick={() => setGuildScopeId(null)}
                        >
                          <X size={15} />
                        </button>
                      </header>
                      <MessageScopePicker
                        key={`guild:${guildScopeId}`}
                        kind="guild"
                        conv={guildScopeId}
                        selected={guildMessageSelections[guildScopeId]}
                        onChange={(ids) =>
                          setGuildMessageSelections((current) => {
                            const next = { ...current };
                            if (ids === undefined) delete next[guildScopeId];
                            else next[guildScopeId] = [...ids];
                            return next;
                          })
                        }
                      />
                    </section>
                  ) : null}
                </div>
              ) : mode === 'contacts' ? (
                <div className="weq-exp-contacts">
                  <div className="weq-exp-contacts-switch">
                    <SegmentedControl<'friends' | 'group' | 'groups'>
                      label="名单类型"
                      value={contactScope}
                      onChange={setContactScope}
                      options={[
                        { value: 'friends', label: '联系人名单' },
                        { value: 'groups', label: '群聊名单' },
                        { value: 'group', label: '群成员名单' },
                      ]}
                    />
                  </div>
                  {contactScope !== 'friends' && groups.isError ? (
                    <div className="weq-search-failure" role="status">
                      <span>群目录读取失败</span>
                      <button
                        type="button"
                        title="重试读取群目录"
                        aria-label="重试读取群目录"
                        onClick={() => void groups.refetch()}
                      >
                        <RefreshCw size={14} aria-hidden />
                      </button>
                    </div>
                  ) : null}
                  {contactScope === 'friends' ? (
                    <>
                      <AnimatedDetails className="weq-export-contact-categories">
                        <summary>
                          好友分组 ·{' '}
                          <NumericText>
                            {catSelection.size ? `已选 ${catSelection.size} 个分组` : '全部好友'}
                          </NumericText>
                        </summary>
                        <CategoryChips
                          items={catItems}
                          total={friendTotal}
                          loading={categories.isLoading}
                          selected={catSelection}
                          onChange={setCatSelection}
                        />
                      </AnimatedDetails>
                      <ContactScopePicker
                        key={`${accountUin}:friends`}
                        scopeKey={`${accountUin}:friends`}
                        items={friendPreview}
                        loading={friendDirectory.isLoading}
                        error={friendDirectory.isError}
                        onRetry={() => void friendDirectory.refetch()}
                        selected={friendUids}
                        onChange={setFriendUids}
                        conditionLabel={
                          catSelection.size ? `所选 ${catSelection.size} 个好友分组` : '全部好友'
                        }
                      />
                    </>
                  ) : contactScope === 'groups' ? (
                    <ConversationPicker
                      items={groupItems}
                      loading={groups.isLoading}
                      selected={new Set(groupListIds ?? groupItems.map((item) => item.id))}
                      onChange={(ids) => setGroupListIds([...ids])}
                      emptyText="暂无群聊"
                    />
                  ) : (
                    <div
                      className={`weq-export-message-layout${memberScopeGroup ? ' has-scope' : ''}`}
                    >
                      <ConversationPicker
                        items={groupItems}
                        loading={groups.isLoading}
                        selected={contactGroupIds}
                        onChange={setContactGroupIds}
                        scopeSelections={memberUids}
                        scopeLabel="群成员范围"
                        scopeUnit="位成员"
                        onEditScope={(item) => {
                          setContactGroupIds(new Set([...contactGroupIds, item.id]));
                          setMemberScopeGroupId(item.id);
                        }}
                        emptyText="暂无群聊"
                      />
                      {memberScopeGroup ? (
                        <section
                          className="weq-export-scope-panel weq-export-contact-panel"
                          aria-label="当前群成员范围"
                        >
                          <header>
                            <strong title={`${memberScopeGroup.name} · 群成员范围`}>
                              {memberScopeGroup.name} · 群成员范围
                            </strong>
                            <button
                              type="button"
                              title="关闭群成员范围"
                              aria-label="关闭群成员范围"
                              onClick={() => setMemberScopeGroupId(null)}
                            >
                              <X size={15} />
                            </button>
                          </header>
                          <ContactScopePicker
                            key={`${accountUin}:${memberScopeGroup.id}`}
                            scopeKey={`${accountUin}:${memberScopeGroup.id}`}
                            items={memberDirectory.data ?? []}
                            loading={memberDirectory.isLoading}
                            error={memberDirectory.isError}
                            onRetry={() => void memberDirectory.refetch()}
                            selected={memberUids[memberScopeGroup.id]}
                            onChange={(ids) =>
                              setMemberUids((previous) => {
                                const next = { ...previous };
                                if (ids === undefined) delete next[memberScopeGroup.id];
                                else next[memberScopeGroup.id] = [...ids];
                                return next;
                              })
                            }
                            conditionLabel="整群成员"
                          />
                        </section>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : mode === 'collection' ? (
                <>
                  {collectionSource.error ? (
                    <div role="status" className="weq-search-failure">
                      <span>收藏加载失败</span>
                      <button
                        type="button"
                        aria-label="重试加载收藏"
                        title="重试加载收藏"
                        onClick={collectionSource.retry}
                      >
                        <RefreshCw size={14} aria-hidden />
                      </button>
                    </div>
                  ) : null}
                  <CollectionScope
                    items={collectionItems ?? []}
                    counts={collectionCounts}
                    loading={collectionLoading}
                    selected={collectionKinds}
                    onChange={setCollectionKinds}
                    selectedIds={collectionIds}
                    onSelectedIdsChange={setCollectionIds}
                    onFilteredIdsChange={setFilteredCollectionIds}
                  />
                </>
              ) : mode === 'album' ? (
                <SingleSelectPicker
                  items={groupItems}
                  loading={groups.isLoading}
                  selectedId={albumGroupId}
                  onSelect={setAlbumGroupId}
                  searchPlaceholder="搜索群名称或群号"
                  emptyText="暂无群聊"
                />
              ) : mode === 'groupfile' ? (
                <SingleSelectPicker
                  items={groupItems}
                  loading={groups.isLoading}
                  selectedId={fileGroupId}
                  onSelect={setFileGroupId}
                  searchPlaceholder="搜索群名称或群号"
                  emptyText="暂无群聊"
                />
              ) : null}
            </div>

            {/* 商城表情下载 / 导出表情包自带底部操作条，隐藏导出中心的通用 footer。 */}
            {mode !== 'emojipack' &&
            mode !== 'database' &&
            mode !== 'persona-bot' &&
            mode !== 'generated' &&
            mode !== 'mail' ? (
              <footer className="weq-exp-pane-foot">
                {mode === 'full' && execution === 'scheduled' ? (
                  <span className="weq-exp-foot-hint">
                    {convSelection.size > 0 ? (
                      <NumericText>{`已选 ${convSelection.size} 个会话`}</NumericText>
                    ) : (
                      '请先选择至少一个会话'
                    )}
                  </span>
                ) : mode === 'collection' ? (
                  <div className="weq-exp-foot-format">
                    <div className="weq-exp-format-choice">
                      <span className="weq-exp-foot-label">格式</span>
                      <FormSelect
                        className="weq-set-input"
                        aria-label="导出格式"
                        value={format}
                        onChange={(event) => setFormat(event.target.value as ExportFormat)}
                      >
                        {formatOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </FormSelect>
                      <small>
                        {format === 'csv' || format === 'xlsx'
                          ? '适合表格查看和筛选。'
                          : format === 'txt'
                            ? '适合直接阅读纯文本内容。'
                            : '保留结构化收藏信息，适合程序处理。'}
                      </small>
                    </div>
                    <StructuredExportControls
                      onRequireJson={() => setFormat('json')}
                      domain="collectionProperties"
                      options={collectionStructured}
                      formats={[format]}
                      disabled={submitting}
                      onChange={(value) =>
                        setCollectionStructured((current) => ({ ...current, ...value }))
                      }
                    />
                  </div>
                ) : mode === 'full' || mode === 'qzone' || mode === 'guild' ? (
                  <span className="weq-exp-foot-hint">
                    {mode === 'qzone' ? (
                      convSelection.size > 0 ? (
                        <NumericText>{`已选 ${convSelection.size} 个空间 · 灯箱内选择格式与媒体`}</NumericText>
                      ) : (
                        '请先选择要导出的空间'
                      )
                    ) : mode === 'guild' ? (
                      guildSelection.size > 0 ? (
                        <NumericText>{`已选 ${guildSelection.size} 个会话 · 频道私聊仅本地消息，不支持漫游拉取`}</NumericText>
                      ) : (
                        '请先选择至少一个频道私聊会话'
                      )
                    ) : convSelection.size > 0 ? (
                      <NumericText>{`已选 ${convSelection.size} 个会话 · 灯箱内选择格式与内容`}</NumericText>
                    ) : (
                      '请先选择至少一个会话'
                    )}
                  </span>
                ) : mode === 'contacts' ? (
                  <span className="weq-exp-foot-hint">
                    {contactScope === 'friends' ? (
                      friendUids !== undefined ? (
                        <NumericText>{`精确选中 ${friendUids.length} 位好友`}</NumericText>
                      ) : catSelection.size > 0 ? (
                        <NumericText>{`已选 ${catSelection.size} 个分组 · 灯箱内选择格式与头像`}</NumericText>
                      ) : (
                        '全部好友 · 灯箱内选择格式与头像'
                      )
                    ) : contactScope === 'groups' ? (
                      groupListIds ? (
                        <NumericText>{`已选 ${groupListIds.length} 个群聊`}</NumericText>
                      ) : (
                        '全部本地群聊名单'
                      )
                    ) : contactGroupIds.size ? (
                      <NumericText>{`已选 ${contactGroupIds.size} 个群`}</NumericText>
                    ) : (
                      '请先选择群'
                    )}
                  </span>
                ) : (
                  <span className="weq-exp-foot-hint">
                    {mode === 'album'
                      ? '选择一个群，下一步选择相册与时间范围'
                      : mode === 'groupfile'
                        ? '选择一个群，下一步选择要下载的文件'
                        : ''}
                  </span>
                )}
                <div className="weq-save-action-group">
                  <button
                    type="button"
                    className="weq-exp-primary"
                    disabled={
                      primaryDisabled ||
                      submitting ||
                      globalSettings.isLoading ||
                      pickingSaveDirectory
                    }
                    onClick={() => onPrimary()}
                  >
                    {primaryLabel}
                  </button>
                </div>
              </footer>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* 聚合任务与定时计划，共用原有任务操作。 */}
      {surface === 'tasks' && !saveLocationTask ? (
        <div className={`weq-task-workspace is-${taskLayout}`}>
          {taskLayout !== 'compact' ? (
            <div className="weq-task-workspace-tabs">
              <SegmentedControl<TaskPanelTab>
                label="任务视图"
                value={visibleTaskTab}
                onChange={(tab) => {
                  useWorkspaceMenu.setState({ taskFocusId: null });
                  setTaskTab(tab);
                }}
                options={[
                  { value: 'tasks', label: TASK_PANEL_FEATURES.tasks.label },
                  { value: 'schedules', label: TASK_PANEL_FEATURES.schedules.label },
                  { value: 'archived', label: TASK_PANEL_FEATURES.archived.label },
                ]}
              />
            </div>
          ) : null}
          <RetainedTabs snapshotKey="export-tasks" activeKey={visibleTaskTab} animateSwitch>
            {visibleTaskTab === 'schedules' ? (
              pagedTasks ? (
                activeSchedule ? (
                  <TaskDetailPage
                    title="计划详情"
                    backLabel="返回定时任务"
                    onBack={() => setOpenedScheduleId(null)}
                  >
                    {scheduleDetail}
                  </TaskDetailPage>
                ) : (
                  <RetainedTabs snapshotKey="schedule-task-page" activeKey="list">
                    {scheduleList}
                  </RetainedTabs>
                )
              ) : (
                <div className="weq-schedule-workspace">
                  {scheduleList}
                  <div className="weq-schedule-details">{scheduleDetail}</div>
                </div>
              )
            ) : (
              <CurrentTaskList
                cleanupBinding={saveBinding}
                archived={visibleTaskTab === 'archived'}
                exportActions={{
                  pause: onPause,
                  resume: onResume,
                  cancel: onCancel,
                  save: onDownload,
                  openSaved: onOpenSaved,
                  report: onReport,
                  browserDownload: IS_WEB ? downloadInBrowser : undefined,
                }}
                layout={taskLayout}
                toolbarAction={taskToolbarAction}
                onOpenArchivedTasks={onOpenArchivedTasks}
                onOpenDetail={() => {
                  setTaskTab('tasks');
                  onTaskExpand?.();
                }}
                exports={uiTasks}
                exportError={tasks.error?.message}
                exportErrorCause={tasks.error}
                loadingExports={tasks.isLoading}
                onOpenClone={onOpenClone}
                autoSelectId={autoSelectTaskId}
                selection={visibleTaskTab === 'archived' ? archivedTaskSelection : taskSelection}
                renderExport={(task, managementActions, archived) => (
                  <TaskList
                    onDatabaseRecovery={async (task, decision, skipRemaining) => {
                      const request = task.databaseRecovery;
                      if (!request || !saveBinding || !isCurrent())
                        throw new Error('账号或任务状态已变化，请刷新后重试。');
                      const binding = { ...saveBinding };
                      await client.account.resolveExportDatabaseRecovery.mutate({
                        ...binding,
                        taskId: task.id,
                        requestId: request.id,
                        decision,
                        skipRemaining,
                      });
                      await utils.account.listExportTasks.invalidate();
                      if (decision === 'repair' && isCurrent()) {
                        useDbRepairWindow.getState().open({
                          uin: binding.expectedAccountUin,
                          configId: binding.expectedAccountConfigId,
                          dbName: request.dbPath.split(/[\\/]/).at(-1) || undefined,
                          name: binding.expectedAccountUin,
                          avatarUrl: '',
                        });
                      }
                    }}
                    detailOnly
                    foldCompletedStages={pagedTasks}
                    tasks={[task]}
                    onPause={onPause}
                    onFinalize={(t) => {
                      void client.account.finalizeExportTask
                        .mutate({ taskId: t.id })
                        .then((ok) => {
                          if (!ok)
                            dialog.error('收尾未完成', '任务仍在暂停或收尾失败，请查看任务日志。');
                          refetchTasks();
                        })
                        .catch((e) => dialog.error('收尾失败', String(e)));
                      refetchTasks();
                    }}
                    onIncremental={(t) => {
                      void client.account.resumeExportTask
                        .mutate({ taskId: t.id, incremental: true })
                        .then((ok) => {
                          if (!ok) dialog.error('无法增量导出', '任务仍在收尾，请稍后重试。');
                          refetchTasks();
                        })
                        .catch((e) => dialog.error('增量导出失败', String(e)));
                    }}
                    onSkipStage={(t, stage) => {
                      void client.account.skipExportTaskStage
                        .mutate({ taskId: t.id, stage })
                        .then((ok) => {
                          if (!ok) dialog.error('无法跳过', '此项已完成或任务状态已变化。');
                          refetchTasks();
                        })
                        .catch((e) => dialog.error('跳过失败', String(e)));
                    }}
                    onResume={onResume}
                    onReport={onReport}
                    onCancel={onCancel}
                    onDownload={(t) => void onDownload(t)}
                    onOpenSaved={onOpenSaved}
                    onBrowserDownload={IS_WEB ? (t) => void downloadInBrowser(t) : undefined}
                    managementActions={managementActions}
                    archived={archived}
                    onShowFailures={(t, failures) => setFailureView({ name: t.name, failures })}
                  />
                )}
              />
            )}
          </RetainedTabs>
        </div>
      ) : null}

      {failureView ? (
        <FailureLightbox
          taskName={failureView.name}
          failures={failureView.failures}
          onClose={() => setFailureView(null)}
        />
      ) : null}

      {lightbox ? (
        <ExportLightbox
          allowContinuation={!initialSelection?.owner.forwardTarget}
          localMessagesOnly={
            lightbox === 'full' &&
            convSelection.size > 0 &&
            [...convSelection].every((id) => messageSelections[id] !== undefined)
          }
          onAuthorizationChange={onAuthorizationChange}
          embedded
          hidden={editingList}
          onEditList={
            fixedMessages && initialSelection?.owner.kind === 'conversations'
              ? () => setEditingList(true)
              : undefined
          }
          scopeSummary={
            lightbox === 'qzone' &&
            [...spaceSelection].some((id) => postSelections[id] !== undefined)
              ? [...spaceSelection]
                  .map(
                    (id) =>
                      `${friendItems.find((item) => item.id === id)?.name ?? id}：${postSelections[id] === undefined ? '空间全部说说' : `精确选中 ${postSelections[id]!.length} 条说说`}`,
                  )
                  .join('；')
              : lightbox === 'guild' &&
                  [...guildSelection].some((id) => guildMessageSelections[id] !== undefined)
                ? [...guildSelection]
                    .map(
                      (id) =>
                        `${guildItems.find((item) => item.id === id)?.name ?? id}：${guildMessageSelections[id] === undefined ? '会话全部消息' : `精确选中 ${guildMessageSelections[id]!.length} 条消息`}`,
                    )
                    .join('；')
                : lightbox === 'contacts' && contactScope === 'group'
                  ? memberScopeSummary
                  : lightbox === 'full' &&
                      [...convSelection].some((id) => messageSelections[id] !== undefined)
                    ? [...convSelection]
                        .map(
                          (id) =>
                            `${convItems.find((item) => item.id === id)?.name ?? id}：${messageSelections[id] === undefined ? '会话全部消息' : `精确选中 ${messageSelections[id]!.length} 条消息`}`,
                        )
                        .join('；')
                    : undefined
          }
          variant={lightbox}
          headline={lightboxHeadline}
          summary={lightboxSummary}
          contactScope={contactScope}
          qzoneContent={lightbox === 'qzone' ? qzoneContent : undefined}
          calendarTargets={
            ['full', 'chatlab', 'scheduled'].includes(lightbox)
              ? convItems
                  .filter((item) => convSelection.has(item.id))
                  .map((item) => ({
                    kind: item.kind === 'group' ? 'group' : 'c2c',
                    conv: item.id,
                  }))
              : undefined
          }
          // 优先回填最近一次导出的配置；联系人导出默认不下载头像（大群头像量大）。
          initialOptions={
            lightbox !== 'album'
              ? (exportPresets?.[lightbox === 'guild' ? 'full' : lightbox]?.options ??
                (lightbox === 'contacts'
                  ? { ...DEFAULT_OPTIONS, exportAvatar: false }
                  : DEFAULT_OPTIONS))
              : undefined
          }
          initialFormats={
            lightbox !== 'album'
              ? exportPresets?.[lightbox === 'guild' ? 'full' : lightbox]?.formats
              : undefined
          }
          initialBaselineDirectory={initialBaselineDirectory}
          initialSchedule={exportPresets?.scheduled?.schedule}
          submitting={submitting}
          disabled={
            fixedMessages &&
            (!convItems.some((item) => convSelection.has(item.id)) ||
              Object.values(messageSelections).some((ids) => ids?.length === 0))
          }
          onPickPath={async () => {
            dialog.info('选择目录', '目录选择接口待接入，开始导出时将使用系统对话框。');
            return null;
          }}
          onClose={() => (fixedMessages ? onClose?.() : setLightbox(null))}
          onConfirm={onLightboxConfirm}
        />
      ) : null}

      {albumExport ? (
        <AlbumExportLightbox
          groupCode={albumExport.group.id}
          groupName={albumExport.group.name}
          submitting={submitting}
          onClose={() => setAlbumExport(null)}
          onConfirm={(result) => void runAlbumExport(result)}
        />
      ) : null}

      {fileExport ? (
        <GroupFileExportLightbox
          groupCode={fileExport.group.id}
          groupName={fileExport.group.name}
          submitting={submitting}
          onClose={() => setFileExport(null)}
          onConfirm={(result) => void runGroupFileExport(result)}
        />
      ) : null}
    </div>
  );
}

/** 好友分组多选 chips（导出联系人 · 好友）。空选 = 全部好友。 */
function CategoryChips({
  items,
  total,
  loading,
  selected,
  onChange,
}: {
  items: Array<{ id: number; name: string; count: number }>;
  total: number;
  loading: boolean;
  selected: Set<number>;
  onChange: (next: Set<number>) => void;
}): ReactElement {
  const allActive = selected.size === 0;
  const multi = useMultiSelection({ ids: items.map((item) => item.id), selected, onChange });
  return (
    <div className="weq-exp-cats" {...multi.rootProps}>
      <div className="weq-exp-cats-head">
        <strong>好友分组</strong>
        <small>
          {allActive ? (
            <NumericText>{`全部好友 · ${total} 人`}</NumericText>
          ) : (
            <NumericText>{`已选 ${selected.size} 个分组`}</NumericText>
          )}
        </small>
      </div>
      {loading ? (
        <ChipsSkeleton />
      ) : items.length === 0 ? (
        <div className="weq-exp-cats-empty">
          <small>暂无分组数据</small>
          {selected.size ? (
            <button
              type="button"
              className="weq-exp-tool"
              title="清空分组筛选"
              aria-label="清空分组筛选"
              onClick={() => onChange(new Set())}
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
      ) : (
        <div className="weq-exp-cats-list">
          <button
            type="button"
            className={`weq-exp-chip${allActive ? ' is-on' : ''}`}
            onClick={() => onChange(new Set())}
          >
            全部好友{' '}
            <b>
              <span className="weq-number weq-number-inherit">{total}</span>
            </b>
          </button>
          {items.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`weq-exp-chip${selected.has(c.id) ? ' is-on' : ''}`}
              {...multi.itemProps(c.id)}
            >
              {c.name}{' '}
              <b>
                <span className="weq-number weq-number-inherit">{c.count}</span>
              </b>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 收藏类型多选（导出收藏）。空选 = 全部收藏。顺序与「收藏」弹窗一致。 */
const COLLECTION_KIND_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'richMedia', label: '图文' },
  { id: 'link', label: '链接' },
  { id: 'gallery', label: '图片' },
  { id: 'video', label: '视频' },
  { id: 'audio', label: '语音' },
  { id: 'file', label: '文件' },
  { id: 'location', label: '位置' },
  { id: 'text', label: '文本' },
  { id: 'unknown', label: '其他' },
];

const COLLECTION_KIND_LABEL: Record<string, string> = Object.fromEntries(
  COLLECTION_KIND_FILTERS.map((k) => [k.id, k.label]),
);

/** 收藏 kind → 行图标（对齐「收藏」弹窗的 kindIcon）。 */
function collectionKindIcon(kind: string, size = 15): ReactElement {
  switch (kind) {
    case 'link':
      return <Link2 size={size} strokeWidth={1.8} />;
    case 'gallery':
      return <ImageIcon size={size} strokeWidth={1.8} />;
    case 'video':
      return <Film size={size} strokeWidth={1.8} />;
    case 'audio':
      return <Music size={size} strokeWidth={1.8} />;
    case 'file':
      return <FileText size={size} strokeWidth={1.8} />;
    case 'location':
      return <MapPin size={size} strokeWidth={1.8} />;
    case 'richMedia':
      return <Layers size={size} strokeWidth={1.8} />;
    default:
      return <Bookmark size={size} strokeWidth={1.8} />;
  }
}

/** 收藏时间 → `YYYY/MM/DD`（预览行尾注）。 */
function fmtCollectDay(ms: number): string {
  return ms ? timeFormat.formatDate(ms) : '';
}

/**
 * 收藏类型 chips + 预览列表（导出收藏）。跟随类型 chips：未选类型显示全部收藏，
 * 选了类型则只显示这些类型下的条目 —— 和「导出联系人」的分组 chips + 好友预览
 * 同构，只读，让用户选完类型「心里有数」。可搜索标题 / 摘要 / 来源。
 */
function CollectionScope({
  items,
  counts,
  loading,
  selected,
  onChange,
  selectedIds,
  onSelectedIdsChange,
  onFilteredIdsChange,
}: {
  items: CollectionPreviewItem[];
  counts: Record<string, number>;
  loading: boolean;
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  selectedIds?: string[];
  onSelectedIdsChange: (ids: string[] | undefined) => void;
  onFilteredIdsChange: (ids: string[]) => void;
}): ReactElement {
  const [query, setQuery] = useState('');
  const total = counts.all ?? 0;
  const allActive = selected.size === 0;
  // 只展示实际有内容的类型 chips。
  const kinds = COLLECTION_KIND_FILTERS.filter((k) => (counts[k.id] ?? 0) > 0);
  const typesMulti = useMultiSelection({ ids: kinds.map((item) => item.id), selected, onChange });

  // 预览行 = 类型过滤 × 搜索（标题 / 摘要 / 来源）。
  const scoped = useMemo(
    () => (allActive ? items : items.filter((it) => selected.has(it.kind))),
    [items, allActive, selected],
  );
  const filtered = useMemo(
    () =>
      filterByName(
        scoped,
        query,
        (item) => [item.searchTitle, item.source],
        (item, needle) => `${item.title} ${item.sub} ${item.source}`.toLowerCase().includes(needle),
      ),
    [scoped, query],
  );
  const itemsMulti = useMultiSelection({
    ids: filtered.map((item) => item.cid),
    selected: new Set(selectedIds ?? filtered.map((item) => item.cid)),
    onChange: (next) => onSelectedIdsChange([...next]),
  });
  useEffect(() => {
    onFilteredIdsChange(filtered.map((item) => item.cid));
  }, [filtered, onFilteredIdsChange]);

  return (
    <div className="weq-exp-contacts">
      <div className="weq-exp-cats" {...typesMulti.rootProps}>
        <div className="weq-exp-cats-head">
          <strong>收藏类型</strong>
          <small>
            {loading ? (
              '加载中…'
            ) : allActive ? (
              <NumericText>{`全部收藏 · ${fmtCount(total)} 条`}</NumericText>
            ) : (
              <NumericText>{`已选 ${selected.size} 类 · ${fmtCount(scoped.length)} 条`}</NumericText>
            )}
          </small>
        </div>
        {loading ? (
          <ChipsSkeleton />
        ) : total === 0 ? (
          <div className="weq-exp-cats-empty">
            <small>还没有任何收藏</small>
          </div>
        ) : (
          <div className="weq-exp-cats-list">
            <button
              type="button"
              className={`weq-exp-chip${allActive ? ' is-on' : ''}`}
              onClick={() => onChange(new Set())}
            >
              全部收藏{' '}
              <b>
                <span className="weq-number weq-number-inherit">{total}</span>
              </b>
            </button>
            {kinds.map((k) => (
              <button
                key={k.id}
                type="button"
                className={`weq-exp-chip${selected.has(k.id) ? ' is-on' : ''}`}
                {...typesMulti.itemProps(k.id)}
              >
                {k.label}{' '}
                <b>
                  <span className="weq-number weq-number-inherit">{counts[k.id] ?? 0}</span>
                </b>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="weq-exp-friends" {...itemsMulti.rootProps}>
        <div className="weq-exp-friends-head">
          <strong>{allActive ? '全部收藏' : '所选类型'}</strong>
          <small>
            {loading ? '加载中…' : <NumericText>{`${fmtCount(filtered.length)} 条`}</NumericText>}
          </small>
        </div>
        <div className="weq-message-scope-mode">
          <CheckPill
            checked={selectedIds !== undefined}
            onChange={(next) => onSelectedIdsChange(next ? [] : undefined)}
          >
            {selectedIds === undefined ? (
              '导出全部筛选结果'
            ) : (
              <NumericText>{`精确选中 ${selectedIds.length} 条收藏`}</NumericText>
            )}
          </CheckPill>
        </div>
        <div className="weq-exp-search">
          <Search size={15} aria-hidden />
          <input
            placeholder="搜索标题 / 内容 / 来源"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <button type="button" title="清空" onClick={() => setQuery('')}>
              <X size={14} />
            </button>
          ) : null}
        </div>
        <div className="weq-exp-list">
          {loading ? (
            <PickerListSkeleton rows={6} />
          ) : filtered.length === 0 ? (
            <EmptyState
              compact
              icon={query ? <SearchX /> : <Bookmark />}
              title={query ? '没有匹配的收藏' : allActive ? '还没有任何收藏' : '所选类型下暂无收藏'}
            />
          ) : (
            filtered.map((it) => (
              <div key={it.cid} className="weq-exp-row is-static" {...itemsMulti.itemProps(it.cid)}>
                <input
                  type="checkbox"
                  aria-label={`选择收藏 ${it.title}`}
                  checked={selectedIds === undefined || selectedIds.includes(it.cid)}
                  readOnly
                />
                <span className="weq-exp-col-icon" data-kind={it.kind}>
                  {collectionKindIcon(it.kind)}
                </span>
                <span className="weq-exp-row-meta">
                  <strong title={it.title}>{it.title}</strong>
                  {it.sub || it.source ? (
                    <small title={it.sub || undefined}>
                      {[it.sub, it.source].filter(Boolean).join(' · ')}
                    </small>
                  ) : null}
                </span>
                <span className="weq-exp-col-side">
                  <span className="weq-exp-col-kind">
                    {COLLECTION_KIND_LABEL[it.kind] ?? '其他'}
                  </span>
                  {fmtCollectDay(it.collectTime) ? (
                    <small>
                      <span className="weq-number weq-number-inherit">
                        {fmtCollectDay(it.collectTime)}
                      </span>
                    </small>
                  ) : null}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

/** 定时运行记录按北京时间显示完整日期与时分秒。 */
function fmtRunAt(sec: number | null): string {
  if (sec == null) return '—';
  const d = new Date(sec * 1000);
  return eventTimeFormatter.format(d);
}

/** Compact relative-time hint for the "下次运行" label. */
function fmtRel(sec: number | null): string {
  if (sec == null) return '已停止';
  const diff = sec - Math.floor(Date.now() / 1000);
  if (diff <= 0) return '即将触发';
  if (diff < 60) return `还有 ${diff} 秒`;
  if (diff < 3600) return `还有 ${Math.floor(diff / 60)} 分`;
  if (diff < 86400) return `还有 ${Math.floor(diff / 3600)} 小时`;
  return `还有 ${Math.floor(diff / 86400)} 天`;
}

function outcomeLabel(t: { outcome: string; skipReason?: string }): string {
  switch (t.outcome) {
    case 'interrupted':
      return '已暂停 · 可继续子任务';
    case 'running':
      return '运行中';
    case 'completed':
      return '完成';
    case 'partial':
      return '部分';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '取消';
    case 'skipped':
      if (t.skipReason === 'QQ 离线') return '跳过·离线';
      if (t.skipReason === '上次任务未结束') return '跳过·冲突';
      if (t.skipReason === '已暂停') return '跳过·暂停';
      if (t.skipReason === '未选择会话') return '跳过·空';
      return '跳过';
    default:
      return t.outcome;
  }
}

function scheduleSummary(s: ScheduledTask): string {
  const cadence =
    s.schedule.mode === 'daily' ? `每天 ${s.schedule.time}` : `每 ${s.schedule.intervalHours} 小时`;
  const range =
    s.options.range.preset === 'all'
      ? '全部时间'
      : s.options.range.preset === 'today'
        ? '今天'
        : s.options.range.preset === 'custom'
          ? `自定义时间`
          : `最近 ${s.options.range.preset}`;
  const media =
    [
      s.options.exportAvatar ? '头像' : null,
      s.options.exportMedia ? '媒体' : null,
      s.options.dress && (s.options.dress.bubble || s.options.dress.font || s.options.dress.widget)
        ? '装扮'
        : null,
      s.options.transcribeVoice ? '转写' : null,
    ]
      .filter(Boolean)
      .join('·') || '纯文本';
  return `${cadence} · ${range} · ${media}`;
}

function ScheduleRow({
  schedule,
  onToggle,
  onDelete,
  onRunNow,
  receipts,
  onOpenReceipt,
}: {
  schedule: ScheduledTask;
  onToggle: () => Promise<void>;
  onDelete: () => Promise<void>;
  onRunNow: () => Promise<void>;
  receipts: readonly UiTask[];
  onOpenReceipt: (id: string) => void;
}): ReactElement {
  const [historyMenu, setHistoryMenu] = useState<{ anchor: HTMLButtonElement; ids: string[] }>();
  const taskNames = useMemo(
    () => new Map(receipts.map((task) => [task.id, task.name])),
    [receipts],
  );
  const next = schedule.nextRunAt;
  const formats = schedule.formats?.length ? schedule.formats : [schedule.format];
  return (
    <div className={`weq-exp-sched-card${schedule.enabled ? '' : ' is-disabled'}`}>
      <div className="weq-exp-sched-card-main">
        <div className="weq-exp-sched-card-top">
          <span className="weq-exp-sched-card-name">{schedule.name}</span>
          <span className={`weq-exp-sched-card-tag${schedule.enabled ? '' : ' is-off'}`}>
            {schedule.enabled ? '已启用' : '已暂停'}
          </span>
          {formats.map((f) => (
            <span key={f} className="weq-exp-sched-card-tag">
              {f.toUpperCase()}
            </span>
          ))}
        </div>
        <TaskQuickActions
          variant="detail"
          actions={[
            {
              id: 'run',
              label: '立即运行',
              icon: <Zap size={14} />,
              run: onRunNow,
            },
            {
              id: 'toggle',
              label: schedule.enabled ? '暂停' : '启用',
              icon: schedule.enabled ? <Pause size={14} /> : <Play size={14} />,
              run: onToggle,
            },
            {
              id: 'delete',
              label: '删除',
              icon: <Trash2 size={14} />,
              run: onDelete,
            },
          ]}
        />
        <div className="weq-exp-sched-card-meta">
          <span>
            会话{' '}
            <b>
              <span className="weq-number weq-number-inherit">{schedule.conversations.length}</span>
            </b>
          </span>
          <span>
            节奏{' '}
            <b>
              <NumericText>{scheduleSummary(schedule)}</NumericText>
            </b>
          </span>
          <span>
            下次{' '}
            <b>
              <span className="weq-number weq-number-inherit">{fmtRunAt(next)}</span>
            </b>{' '}
            · <span className="weq-number weq-number-inherit">{fmtRel(next)}</span>
          </span>
        </div>
        {schedule.history.length > 0 ? (
          <div
            className="weq-exp-sched-card-history"
            title={schedule.history.map((t) => `${fmtRunAt(t.at)} ${outcomeLabel(t)}`).join('\n')}
          >
            最近触发：
            {schedule.history.slice(0, 8).map((run) => {
              const ids = run.taskIds.filter((id) => taskNames.has(id));
              const label = outcomeLabel(run);
              const dot = `weq-exp-sched-card-history-dot is-${run.outcome}`;
              const key = `${run.at}:${run.taskIds[0] ?? run.outcome}`;
              return ids.length ? (
                <button
                  key={key}
                  type="button"
                  className="weq-set-btn"
                  title={fmtRunAt(run.at)}
                  aria-label={`查看 ${fmtRunAt(run.at)} · ${label}`}
                  onClick={(event) => {
                    if (ids.length === 1) onOpenReceipt(ids[0]!);
                    else setHistoryMenu({ anchor: event.currentTarget, ids });
                  }}
                >
                  <span className={dot} />
                  {label}
                </button>
              ) : (
                <span key={key}>
                  <span className={dot} />
                  {label}
                </span>
              );
            })}
          </div>
        ) : null}
        {historyMenu && (
          <ConversationActionsMenu
            x={historyMenu.anchor.getBoundingClientRect().right}
            y={historyMenu.anchor.getBoundingClientRect().bottom}
            label="本次导出任务"
            dropdown
            scrollAnchor={historyMenu.anchor}
            onClose={() => setHistoryMenu(undefined)}
            actions={historyMenu.ids.map((id) => ({
              label: taskNames.get(id) ?? id,
              icon: <FileCheck size={14} />,
              action: () => onOpenReceipt(id),
            }))}
          />
        )}
      </div>
    </div>
  );
}
