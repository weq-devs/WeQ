/**
 * Single source of truth for everything the main process holds in memory.
 *
 * Lifecycle:
 *   - `initAppContext()` runs once after `app.whenReady`.
 *   - Bootstrap services (detect / keys / userConfig / globalConfig) live for
 *     the whole process — they only depend on Platform.
 *   - `account` is mutable: starts null, set when the user confirms a key,
 *     cleared when the user closes the account.
 *
 * Native-load failure is NON-FATAL here: instead of throwing (which would
 * leave the renderer with a blank window), we capture the classified error in
 * `nativeError` and leave the platform-dependent services null. The renderer
 * queries `bootstrap.nativeStatus` first and renders an error dialog — per the
 * spec ("native 过期提示版本过旧；其它安装损坏都显示安装损坏；自实现弹窗").
 *
 * No DI framework. Pulling services through `getAppContext()` (plus the
 * `requireBootstrap()` / `requireGlobalConfig()` guards) is enough.
 */

import { archiveScheduledExportBatch } from '../task_archive';
import { resolveChildWorkerPath } from '../worker_path';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountQqSync } from '../qq_sync/account';
import type { LiveMessage } from '../qq_sync/live_messages';
import { GroupReactionWatch } from '../qq_sync/group_reaction_watch';
import { coalesceLiveDbWatch, createLiveMessageObservers } from '../qq_sync/live_db_watch';
import {
  ensureQqSyncProxy,
  isQqSyncProxyEnabled,
  qqSyncStatus,
  setQqSyncProxyEnabled,
} from '../qq_sync/runtime';
import { runResumableExport } from '../resumable_exports';
import { sharedPreferencePersistence } from '@weq/service/shared-preferences';
import { onSettingsChanged } from '@weq/service/settings-changes';
import {
  accountRuntimeEvents,
  accountRuntimeState,
  type AccountRuntime,
  currentAccountRuntime,
  emitAccountClosing,
  primaryAccountRuntime,
} from './account_runtime';
import { createContactsExportDeps } from './export_contacts';
import { createDbChangeNotification } from '../db_change_notification';
import { overviewStatistics } from '../overview_statistics';
import { withAccountInstance } from '../account_instance_scope';
import { ConversationInteractionBadges } from './conversation_interactions';
import { webNotices, type WebNoticeEvent, type WebNoticePayload } from '../web/notices';
import { MAIL_NOTICE, mailBannerCopy } from '../../shared/notification_copy';
import {
  groupKeywordContent,
  groupKeywordNotificationIncluded,
  recallContent,
} from '../notification_content';
import { clientStateStore } from '../client_state_store';
import { initBackupContext, resetBackupContextForRecovery } from './backup_context';
import { fullModeAllowed, retireFullModeSource } from './full_mode';
import { resolveSignerWrapper } from './signer_target';
import { resolveBackupLocation, backupResourceRoots } from '../static_backup';
import { VipBadgeService } from '../vip_badge';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadNativeSafe, readNativeBuildInfo, type NativeBuildInfo } from '@weq/native';
import {
  AnnualReportIndexDb,
  GroupNotifyStatus,
  MessageReadIndexDb,
  configureQqDatabaseReadOnly,
  configureQqFileWriteRoots,
  databaseUnderMaintenance,
  qqDatabaseReadOnly,
  withDatabasePriority,
  waitForDatabaseQuiet,
} from '@weq/db';
import { verifiedDatabaseScans, type DatabaseMaintenanceStatus } from '@weq/service/db-checkup';
import { waitForCalendarWrites } from '@weq/service/conversation-calendar-store';
import { QQMailService, type MailNotice } from '@weq/service/mail';
import {
  createWin32Platform,
  createLinuxPlatform,
  createDarwinPlatform,
  normalizeQqDataRoot,
  withResourceRoots,
  readQqVersion,
  type Platform,
} from '@weq/platform';
import { startMcpServer, stopMcpServer } from '../mcp/server';
import { desktopServiceCommand, hasDesktopServices } from '../desktop_services/host';
import { botRuntime } from '../bot_runtime';
import { resolveOneBotAppid } from '../bot_runtime/appid';
import { watchObservedMessages } from '../bot_runtime/observed_messages';
import { SentVoiceTranscripts } from '../sent_voice_transcripts';
import type { ControlOneBotConfig } from '@weqbot/control';
import { startLogRetention } from '../log_retention';
import { assistantResourceServer } from '../weq_assistant/server';
import { publishWeqAssistantDocroot } from '../weq_assistant/publish';
import { createReportQzoneCapability } from '../report_qzone';
import { refreshWeqStats, setWeqStats, statsCachePath } from '../weq_assistant/stats';
import { ensureDefaultTweets, tweetsStorePath } from '../weq_assistant/tweets';
import { assistantToolSpecs, runAssistantTool } from '../mcp/openai_tools';
import { isAssistantToolReadOnly } from '../mcp/tool_permissions';
import { bindAccountTools, invalidateAccountTools } from '../mcp/account_scope';
import { cancelAssistantRuns } from '../mcp/assistant_bus';
import {
  configureExternalMcp,
  disposeExternalMcp,
  withExternalMcpConfiguration,
} from '../mcp/external';
import { sampleHitokoto } from '../hitokoto';
import { getQqProtocolExe } from './qq_protocol_cache';
import { searchAccountContent } from '../search_content';
import { createSourceSearchQuery } from '../source_search';
import { createLocalModelResources } from './local_model_resources';
import { createEnhancementResources } from '../enhancements/resources';
import { createSearchIndexRetirement } from '../source_search_retirement';
import { activeQqDataRoots, applyNativeQqReadOnly } from '../qq_output_path';
import type { VoiceTagDisplay } from '../transcribe/tags';
import { onlineTranscriber } from '../online_transcribe';
import {
  developmentDressToolsEnabled,
  type IntentLocalEnginePort,
  type OnlineCredentialIssue,
} from '@weq/service';
import { autoOcrController } from '../ocr/auto_ocr';
import { resolveLocalOcrFilterModel, runLocalOcrFile, runLocalOcrFilterFile } from '../ocr/local';
import { OnlineImageOcr } from '../ocr/online';
import { createLinuxAttachHook } from '../attach_elevation';
import { tryLongTermAttach } from '../authorization/client';
import {
  accountConfigId,
  AnnualReportService,
  type UserConfigService,
  Win32DetectService,
  KeyService,
  GlobalConfigService,
  MediaCacheService,
  LinkPreviewService,
  AgentLabConfigService,
  type VoiceTranscribeService,
  type OcrModelService,
  TtsService,
  getVoiceModel,
  MsgService,
  getHost,
  resolveSsoClientSnapshot,
  resolveExportSaveDirectory,
  resolveGeneratedResource,
  RecentContactService,
  HiddenSessionService,
  DraftService,
  DeletedSessionService,
  GuildDirectService,
  OfficialAccountService,
  ServiceAccountService,
  AiAssistantService,
  UnreadInfoService,
  createQqUnreadCountSource,
  AccountConfigService,
  AccountMonitorService,
  MediaDownloadService,
  ExternalRkeyService,
  MediaUrlService,
  ForwardMsgService,
  GroupInfoService,
  BuddyAnalyticsService,
  GroupNotifyService,
  ProfileService,
  FileAssistantService,
  FileSearchService,
  EmojiService,
  FavoriteEmojiImportSession,
  MsgSearchService,
  UnifiedSearchService,
  ContentSearchStore,
  type GeneratedSearchSources,
  OnlineStatusService,
  AgentLabService,
  AssistantService,
  CollectionService,
  RedBagService,
  createDressService,
  migrateDressData,
  DressConfigService,
  DressConversationStore,
  MsgDecorationCacheService,
  TokenUsageStore,
  warmupSigner,
  primeSignerHints,
  type SignerWarmupResult,
  ConversationStore,
  DeletedMsgStore,
  AntiRecallService,
  IntentSenseService,
  DbDecryptService,
  DbExplorerService,
  AvatarResourceService,
  SysEmojiResourceService,
  SysEmojiDownloadService,
  MarketEmojiResourceService,
  CustomEmojiResourceService,
  RelatedEmojiResourceService,
  MemeSuggestService,
  FileResourceService,
  MediaResourceService,
  ComposeImageService,
  ResourceCleanupService,
  WebQueryService,
  GapHistoryService,
  RoamingBackfillManager,
  type GapFetchedMessage,
  GroupAlbumMediaService,
  GroupFileService,
  FlashTransferService,
  LbsService,
  MessageSendService,
  FlashTransferFilesService,
  PeerStatsService,
  PeerDressService,
  ProfileExtrasService,
  ChatQqShowService,
  ShowEmojiCatalog,
  CustomEmojiRecentService,
  ChatImageOcrService,
  InteractionService,
  GroupModerationService,
  GroupGiftService,
  LocationShareService,
  AccountWriteService,
  DbWatchService,
  checkAccountDatabaseFile,
  createNtMsgDbHook,
  setProxyMessageReadSharing,
  waitForUnreadWrites,
  formatDbHealthFailures,
  configureDressIndexResources,
  writeDbHealthReport,
  updateRuntimeDiagnostics,
  getLogger,
  logRequest,
  getLogDir,
  logErrorContext,
  type AccountConfigMetadata,
  type DbWatchHandle,
  type NewMessages,
  type DbChange,
  type DbHealthFailure,
  type McpServerConfig,
  type WeqAssistantConfig,
  type SsePushConfig,
  WeqAssistantService,
  SsePushService,
  GroupKeywordService,
  type GroupKeywordRules,
  type GroupKeywordHit,
  type RecallNotifyEvent,
  DbToleranceService,
  createDirectAttachHook,
  type AttachHook,
  type MsgSalvageSource,
  collectOwnItems,
  collectReceivedItems,
  downloadUrlToFile,
  ocrCacheFor,
  warmJiebaDict,
} from '@weq/service';
import { resolveResource } from '../resource';
import { createDressNameResolver } from '../dress_names';
import {
  openAccount,
  openStaticAccount,
  algoFor,
  type AccountContext,
  type AccountSession,
} from '@weq/account';
import { collectionItemToWire, collectionDetailToWire } from '../ipc/serde';
import { mountGroupInfoWatch } from '../group_info_watch';
import { mountContactNoticeWatch } from '../contact_notice_watch';
import { CONTACT_NOTICE_LIMIT } from '../../shared/contact_notices';
import type { QqLiveBusinessBatch, QqLivePeer } from '../../shared/qq_live_business';
import { ContactDirectoryRuntime } from './contact_metrics';

/**
 * Process-wide bus for message / group-info changes, fed by the shared `dbWatch` loop
 * below. Events:
 *   - `'changed'` — 文件变化校准当前会话，已确认的新消息按目标通知。
 *   - `'new'`     ({@link NewMessages}) — only when a rowid-delta found newly
 *     inserted rows; reserved for unread / popup notifications.
 *   - 'roaming' — newly committed WeQ cache rows; never treated as QQ unread writes.
 *   - 'group-info-changed' — 群资料库变化，独立刷新群资料与成员缓存。
 *   - 'contact-notices-changed' — 好友／群通知小表内容变化。
 * The account router turns each into a tRPC subscription.
 */
export const dbEventBus = accountRuntimeEvents();

export interface LiveMessageNoticeBatch {
  session: AccountSession;
  observedAt: number;
  messages: Array<{ row: GapFetchedMessage; groupKeyword?: boolean }>;
}

export interface RoamingCacheChange {
  session: AccountSession;
  kind: 'group' | 'c2c';
  conv: string;
  messages: GapFetchedMessage[];
  live?: true;
  livePeer?: QqLivePeer;
  recallPatch?: true;
}

export interface AccountForcedClosedEvent {
  reason: 'database-damaged';
  /** 'confirmed' — integrity scan found damage; 'check-error' — scan itself failed. */
  kind: 'confirmed' | 'check-error';
  /**
   * 出问题的是哪个账号。
   *
   * 弹窗靠它把用户送到**正确的那一个**账号上：点「尝试修复」直接落到维护与诊断工具的
   * 数据库修复页，并把账号预选好。多账号下不传这个就会修到别人的库上。
   */
  uin: string;
  configId?: string;
  title: string;
  message: string;
  details: string[];
  failures: DbHealthFailure[];
  /** Absolute path of the damage report written to the log dir (null when writing failed). */
  reportPath: string | null;
}

export const accountEventBus = accountRuntimeEvents();
const initializedRuntimes = new Set<AccountRuntime>();
const runtimeState = accountRuntimeState(() => {
  const dbWatch = new DbWatchService();
  return {
    cached: undefined as AppContext | undefined,
    pendingAccountClosures: new Set<Promise<unknown>>(),
    bootstrapCacheRoot: undefined as string | undefined,
    signerWarmup: undefined as Promise<SignerWarmupResult | null> | undefined,
    uidRegistry: new Map<string, string>(),
    dbWatch,
    liveMessageObservers: createLiveMessageObservers(dbWatch),
    dbWatchHandle: null as DbWatchHandle | null,
    releaseUnreadWatch: undefined as (() => void) | undefined,
    groupInfoWatchHandle: null as DbWatchHandle | null,
    contactNoticeWatchHandles: [] as DbWatchHandle[],
    dbChangeNotification: null as ReturnType<typeof createDbChangeNotification<DbChange>> | null,
    ssePush: null as SsePushService | null,
    groupKeyword: null as GroupKeywordService | null,
    activeAntiRecall: null as AntiRecallService | null,
    accountMonitor: null as AccountMonitorService | null,
    vipBadge: null as VipBadgeService | null,
    dbHealthCheckSeq: 0,
    annualIndexWarmup: null as ReturnType<typeof setTimeout> | null,
    annualIndexController: null as AbortController | null,
    accountOneBot: undefined as
      | {
          session: AccountSession;
          pending: Promise<unknown>;
          configured: boolean;
          observer?: { sessionId: number; handle: DbWatchHandle };
        }
      | undefined,
    stopFullModeSettings: undefined as (() => void) | undefined,
  };
});
const accountCacheRoots = new WeakMap<object, string>();
function warmupSelectedSigner(
  platform: Platform,
  uin?: string,
  isCurrent: () => boolean = () => true,
): Promise<SignerWarmupResult | null> {
  return resolveSignerWrapper(platform, uin)
    .then((wrapperPath) => {
      if (!isCurrent()) return null;
      return warmupSigner(
        platform.native.ntHelper,
        platform.appDataRoot(),
        wrapperPath,
        readQqVersion(wrapperPath),
      );
    })
    .catch((error: unknown) => {
      getLogger().warn('签名器预热失败，发包时可重试', {
        scope: 'signer-cache',
        event: 'signer-warmup',
        ...logErrorContext(error),
      });
      return null;
    });
}

export function accountRuntimeCacheRoot(ctx: AppContext): string | undefined {
  return accountCacheRoots.get(ctx);
}

export function bootstrapRuntimeCacheRoot(): string | undefined {
  return runtimeState().bootstrapCacheRoot;
}

/**
 * 装扮清单被主进程改过了（目前只有开机同步会这么做）。
 *
 * 前端的 `dressup.getState` 有 60s staleTime，而同步是网络往返，必然晚于首屏那次
 * 查询几秒 —— 不推一下的话用户会看到「已装 0」直到下一次 invalidate。
 */
export function emitDressChanged(): void {
  accountEventBus.emit('dressChanged', { at: Date.now() });
}

/** Seed the uin→uid map (called from the openAccount flow). No-op off linux. */
export function rememberAccountUid(uin: string, uid: string): void {
  if (uin && uid) runtimeState().uidRegistry.set(uin, uid);
}

/**
 * SSE 推送是否真的在推送（有账号 + 已挂上推送目标）。
 *
 * 供服务状态查询和退出确认使用：SSE 没有独立的监听端口，运行态只能从
 * 服务实例判断。配置里选了目标但账号没开时不算运行中。
 */
export function isSsePushActive(): boolean {
  return runtimeState().ssePush?.hasTarget ?? false;
}
export function matchLiveGroupKeyword(message: Parameters<GroupKeywordService['matchMessage']>[0]) {
  return runtimeState().groupKeyword?.matchMessage(message) ?? null;
}
/**
 * 群关键词命中的「通知」实现（Electron 系统通知 + 写 2006 高亮）。由 app 层注入
 * —— app_context 保持 Electron-free（web 端共用它），所以这里只留一个可替换钩子。
 */
type NotificationCopy = { title: string; body: string };
let groupKeywordNotifier:
  | ((hit: GroupKeywordHit, copy?: NotificationCopy) => void | Promise<void>)
  | null = null;

/**
 * 拦住一次撤回时的「通知」实现（Electron 系统通知 + 点击跳转）。与群关键词一样
 * 由 app 层注入 —— app_context 保持 Electron-free（web 端共用它）。
 */
let recallNotifier: ((event: RecallNotifyEvent, copy: NotificationCopy) => void) | null = null;
function webNotice(session: AccountSession, notice: WebNoticePayload): void {
  const ctx = getAppContext();
  const configId = ctx.services?.accountConfig.getRecord()?.configId;
  if (ctx.account !== session || !configId) return;
  webNotices.emit('notice', {
    ...notice,
    uin: String(session.context.uin),
    configId,
  } satisfies WebNoticeEvent);
}
function recallNotificationsEnabled(config: UserConfigService): boolean {
  const { banner, system } = config.getSetting('notificationEvents').recall;
  return banner || system;
}
function observeInteractionRecall(session: AccountSession, event: RecallNotifyEvent): void {
  const ctx = getAppContext();
  if (ctx.account === session)
    ctx.services?.interactionBadges.observeRecall(
      event,
      false,
      event.retained === true && ctx.services.qqClientSync?.isLiveEnabled() === true,
    );
}
function notifyRecall(session: AccountSession, event: RecallNotifyEvent): void {
  const ctx = getAppContext();
  if (
    ctx.account === session &&
    ctx.bootstrap?.userConfig.getSetting('notificationEvents').recall.banner
  )
    ctx.services?.interactionBadges.observeRecall(
      event,
      true,
      event.retained === true && ctx.services.qqClientSync?.isLiveEnabled() === true,
    );
  if (ctx.account !== session || !ctx.services) return;
  void recallContent(ctx.services, event)
    .then((copy) => {
      if (getAppContext().account !== session) return;
      webNotice(session, {
        kind: 'recall',
        ...copy,
        ...(event.kind === 'dataline'
          ? {}
          : {
              target: {
                kind: event.kind,
                conv: event.conv,
                seq: event.origSeq,
                msgId: event.msgId,
              },
            }),
      });
      recallNotifier?.(event, copy);
    })
    .catch((error: unknown) => console.warn('[notifications] 无法生成撤回提醒', error));
}
function notifyMail(session: AccountSession, notice: MailNotice): boolean {
  webNotice(session, {
    kind: 'mail',
    ...MAIL_NOTICE,
    banner: mailBannerCopy(notice.subject, notice.sender),
    mail: { folderId: notice.folderId, id: notice.id },
  });
  mailNotifier?.(String(session.context.uin), notice);
  return (
    getAppContext().bootstrap?.userConfig.getSetting('notificationEvents').mail.banner === true
  );
}
let mailNotifier: ((uin: string, notice: MailNotice) => void) | null = null;
export function setMailNotifier(
  notifier: ((uin: string, notice: MailNotice) => void) | null,
): void {
  mailNotifier = notifier;
}

/** 意图感知本地模型下载进度（bridge 的 BundleProgress，结构化复述保持 electron-free）。 */
export interface IntentSenseModelProgress {
  filesDone: number;
  filesTotal: number;
  received: number;
  total: number;
  currentFile: string | null;
  done: boolean;
}

/**
 * 意图感知本地引擎（Laya ONNX worker）的控制面，由宿主入口注入。
 */
export interface IntentSenseLocalEngineControl extends IntentLocalEnginePort {
  validateModel?(modelId: string, directory?: string): Promise<void>;
  isBusy?(): boolean;
  listModels?(): Array<{ id: string; name: string; downloaded: boolean; downloadable: boolean }>;
  modelDir(): string;
  isModelDownloaded(): boolean;
  download(options: {
    modelId?: string;
    mirror: boolean;
    onProgress?: (p: IntentSenseModelProgress) => void;
  }): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  runningModels?(): string[];
  startModel?(modelId: string): Promise<void>;
  stopModel?(modelId: string, directory?: string): Promise<void>;
}

let intentSenseLocalEngine: IntentSenseLocalEngineControl | null = null;

/** app 层注入意图感知本地引擎控制面（宿主启动时调用一次）。 */
export function setIntentSenseLocalEngine(engine: IntentSenseLocalEngineControl | null): void {
  intentSenseLocalEngine = engine;
  if (engine)
    void runtimeState()
      .cached?.bootstrap?.enhancements.packs.reconcileExisting()
      .catch((error: unknown) =>
        getLogger().warn('enhancement local validation failed', {
          event: 'enhancement-local-check-failed',
          error: String(error),
        }),
      );
}

/** 当前注入的本地引擎控制面（未注入时返回 null）。 */
export function getActiveIntentSenseLocalEngine(): IntentSenseLocalEngineControl | null {
  return intentSenseLocalEngine;
}

/** app 层注入群关键词命中的处理（弹系统通知 + 写高亮）。 */
export function setGroupKeywordNotifier(notifier: typeof groupKeywordNotifier): void {
  groupKeywordNotifier = notifier;
}

/** app 层注入撤回通知的处理（弹系统通知 + 点击跳转）。 */
export function setRecallNotifier(notifier: typeof recallNotifier): void {
  recallNotifier = notifier;
}

/** Stop the active account's recall monitor (account switch / close). */
function unmountAntiRecallMonitor(): void {
  runtimeState().activeAntiRecall?.stopMonitor();
  runtimeState().activeAntiRecall = null;
}

/**
 * 停掉会员徽标刷新并清空引用。三条换账号/关账号路径都要先调它 —— 晚到的
 * 会员响应不能再写进已经换掉的那个账号。
 */
function stopVipBadge(): void {
  runtimeState().vipBadge?.stop();
  runtimeState().vipBadge = null;
}
const dbHealthChecks = new WeakMap<AccountSession, Map<string, { finishedAt?: number }>>();
const reportedDbDamage = new Map<string, string>();

function dbDamageKey(uin: string, configId: string | undefined, dbPath: string): string {
  return JSON.stringify([uin, configId, resolve(dbPath)]);
}
/** 延迟多久开始建索引 —— 避开开账号瞬间那一批首屏查询。 */
const ANNUAL_INDEX_WARMUP_DELAY_MS = 3000;
function cancelAnnualReportWarmup(): void {
  const state = runtimeState();
  if (state.annualIndexWarmup) clearTimeout(state.annualIndexWarmup);
  state.annualIndexWarmup = null;
  state.annualIndexController?.abort();
  state.annualIndexController = null;
}

/**
 * Mount the message / group-info watchers for `session` (idempotent — no-op if already
 * mounted). The hook fans every change into two bus events: a debounced
 * 'changed' (drives the open-conversation re-query) and 'new' (rowid-delta,
 * for notifications). Gated by the 实时消息 setting via {@link mountDbWatch}'s
 * callers / `applyRealtime`.
 */
function mountDbWatch(session: AccountSession): void {
  const state = runtimeState();
  if (runtimeState().dbWatchHandle) return;
  const watchedSince = Math.floor(Date.now() / 1000) * 1000;
  const isCurrent = () => getAppContext().account === session;
  let groupRoleNotices: Set<string> | undefined;
  getAppContext().services?.interactionBadges.requestScan();
  runtimeState().contactNoticeWatchHandles = [
    {
      kind: 'friend' as const,
      dbPath: session.profileInfo.dbPath,
      read: () => {
        getAppContext().services?.profile.invalidateSelfProfile();
        return session.buddyReqs.listRequests(CONTACT_NOTICE_LIMIT);
      },
    },
    {
      kind: 'group' as const,
      dbPath: session.groupMembers.dbPath,
      read: async () => {
        const [normal, doubt] = await Promise.all([
          session.groupNotifies.listNormal(CONTACT_NOTICE_LIMIT),
          session.groupNotifies.listDoubt(CONTACT_NOTICE_LIMIT),
        ]);
        if (isCurrent()) {
          const groupInfo = getAppContext().services?.groupInfo;
          const groups = new Set<number>();
          const current = new Set<string>();
          for (const notice of normal) {
            const groupCode = notice.groupInfo?.groupUin;
            if (
              !groupCode ||
              (notice.status !== GroupNotifyStatus.SetAdmin &&
                notice.status !== GroupNotifyStatus.RevokeAdmin)
            )
              continue;
            const key = `${groupCode}:${notice.operatedUser?.uid}:${notice.status}:${notice.msgTime}`;
            current.add(key);
            if (groupRoleNotices && !groupRoleNotices.has(key)) groups.add(Number(groupCode));
          }
          groupRoleNotices = current;
          for (const groupId of groups)
            void groupInfo?.syncMemberRoles(groupId, true).catch(() => undefined);
        }
        return [...normal, ...doubt];
      },
    },
  ].map((source) =>
    mountContactNoticeWatch(state.dbWatch, source, isCurrent, (kind) => {
      dbEventBus.emit('contact-notices-changed', { session, kind });
    }),
  );
  state.groupInfoWatchHandle = mountGroupInfoWatch(
    state.dbWatch,
    session.groupMembers.dbPath,
    () => getAppContext().account === session,
    (change) => dbEventBus.emit('group-info-changed', change),
    () => getAppContext().services?.qqClientSync?.hasRecentGroupUpdates() === true,
  );
  const notification = createDbChangeNotification<DbChange>((notice) => {
    if (getAppContext().account !== session) return;
    dbEventBus.emit('changed', notice);
  });
  state.dbChangeNotification = notification;
  const hasRecentPush = () =>
    getAppContext().account === session &&
    getAppContext().services?.qqClientSync?.hasRecentLiveMessages() === true;
  const usesSharedRead = () => hasRecentPush() && state.liveMessageObservers.hasConsumer(session);
  const deferredChanges = new WeakSet<DbChange>();
  const reconcile = coalesceLiveDbWatch(
    {
      dbPath: session.msgDbPath,
      onDbFileChangeHook(file) {
        if (getAppContext().account !== session) return;
        const services = getAppContext().services;
        services?.unreadInfo.invalidateMessageFile(file);
        services?.interactionBadges.requestScan(services.qqClientSync?.hasRecentLiveMessages());
        notification.request(file);
      },
    },
    usesSharedRead,
  );
  const messageWatch = createNtMsgDbHook(session, {
    onDbChanged: (file) => {
      if (usesSharedRead()) deferredChanges.add(file);
      return reconcile.onDbFileChangeHook(file);
    },
    onNewMessages: async (change: NewMessages) => {
      const ctx = getAppContext();
      if (ctx.account !== session) return;
      const source = ctx.accountIsStatic
        ? undefined
        : ctx.services?.accountConfig.getRecord()?.configId;
      const statistics = overviewStatistics();
      if (statistics && source) {
        const self = { uid: session.selfUid, uin: session.context.uin };
        for (const row of change.c2c) {
          if (isStoredIncomingMessage(row))
            statistics.receive(
              source,
              self,
              { ...row, kind: 'c2c', conv: row.targetUid },
              change.file.at,
              watchedSince,
            );
        }
        for (const row of change.group) {
          if (isStoredIncomingMessage(row))
            statistics.receive(
              source,
              self,
              { ...row, kind: 'group', conv: row.targetGroupCode },
              change.file.at,
              watchedSince,
            );
        }
      }
      session.groupMsgs.observeSenderNameMessages(change.group);
      ctx.services?.contactDirectory?.prioritizeGroupTimes(
        change.group.map((message) => message.targetGroupCode),
      );
      if (ctx.account === session && !deferredChanges.has(change.file)) {
        try {
          await ctx.services?.unreadInfo.observeNewMessages(change);
        } catch (error) {
          console.error('[unread] 保存本地未读状态失败', error);
          throw error;
        }
      }
      if (ctx.account !== session) return;
      const sync = ctx.services?.qqClientSync;
      const live = sync?.isLiveEnabled() ? sync.liveMessages : undefined;
      const now = Date.now();
      const confirmedNotices = live ? new Set<object>() : undefined;
      const c2c = new Set((change.dataline ?? []).map((message) => message.targetUid));
      for (const row of change.c2c) {
        sync?.observeStoredMessage('c2c', row.targetUid, row.msgSeq, row.msgRandom, row.senderUid);
        const confirmed = live?.confirm(
          {
            kind: 'c2c',
            conv: row.targetUid,
            msgSeq: String(row.msgSeq),
            senderUid: row.senderUid,
            msgRandom: row.msgRandom?.toString(),
          },
          now,
          row.elements,
        );
        if (confirmed?.receivedLive) confirmedNotices?.add(row);
        if (!confirmed?.sameText) c2c.add(row.targetUid);
      }
      const groups = new Set<string>();
      for (const row of change.group) {
        sync?.observeStoredMessage(
          'group',
          row.targetGroupCode,
          row.msgSeq,
          row.msgRandom,
          row.senderUid,
        );
        const confirmed = live?.confirm(
          {
            kind: 'group',
            conv: row.targetGroupCode,
            msgSeq: String(row.msgSeq),
            senderUid: row.senderUid,
            msgRandom: row.msgRandom?.toString(),
          },
          now,
          row.elements,
        );
        if (confirmed?.receivedLive) confirmedNotices?.add(row);
        if (!confirmed?.sameText || row.setEmojiList?.length) groups.add(row.targetGroupCode);
      }
      autoOcrController.observeNewMessages(change);
      dbEventBus.emit('new', change, confirmedNotices);
      notification.publishTargets(change.file, [
        ...[...c2c].map((conv) => ({ kind: 'c2c' as const, conv })),
        ...[...groups].map((conv) => ({ kind: 'group' as const, conv })),
      ]);
    },
  });
  state.dbWatchHandle = state.dbWatch.mount(
    coalesceLiveDbWatch(
      {
        ...messageWatch,
        dispose() {
          reconcile.dispose?.();
          messageWatch.dispose?.();
        },
      },
      () =>
        hasRecentPush() &&
        !state.liveMessageObservers.hasConsumer(session) &&
        !autoOcrController.needsNewMessages(),
    ),
  );
  state.releaseUnreadWatch = getAppContext().services?.unreadInfo.attachMessageFileWatch();
}

function isStoredIncomingMessage(row: {
  elements: readonly { kind: string }[];
  msgType?: bigint;
  subType?: bigint;
}): boolean {
  if (row.msgType === 1n && row.subType === 1n) return false;
  return (
    !row.elements.length || row.elements.some((element) => !element.kind.startsWith('grayTip'))
  );
}

/** Stop watching the current account db, if any. */
function unmountDbWatch(): void {
  for (const handle of runtimeState().contactNoticeWatchHandles) handle.unmount();
  runtimeState().contactNoticeWatchHandles = [];
  runtimeState().groupInfoWatchHandle?.unmount();
  runtimeState().groupInfoWatchHandle = null;
  runtimeState().dbChangeNotification?.dispose();
  runtimeState().dbChangeNotification = null;
  runtimeState().dbWatchHandle?.unmount();
  runtimeState().dbWatchHandle = null;
  runtimeState().releaseUnreadWatch?.();
  runtimeState().releaseUnreadWatch = undefined;
}

/**
 * Mount the group-keyword matcher for `session` with the current rules
 * (idempotent — no-op if already mounted; rules can be updated separately).
 * Independent of `applyRealtime` / SSE: keywords fire whenever the account is
 * open, including when SSE push is off.
 */
function mountGroupKeyword(session: AccountSession, rules: GroupKeywordRules): void {
  const state = runtimeState();
  if (!state.groupKeyword) {
    state.groupKeyword = new GroupKeywordService(session, {
      watch: state.liveMessageObservers.consumer(session),
      onHit: async (hit) => {
        const { services, account, platform } = getAppContext();
        if (account !== session || !services || !platform) return;
        const configId = services.accountConfig.getRecord()?.configId;
        const records = configId
          ? clientStateStore(platform.appDataRoot(), configId).snapshot().records.notifications
          : undefined;
        const included = await groupKeywordNotificationIncluded(
          services,
          hit.groupCode,
          records ?? {},
        );
        const copy = included ? await groupKeywordContent(services, hit) : undefined;
        if (getAppContext().account !== session) return;
        if (copy)
          webNotice(session, {
            kind: 'keyword',
            ...copy,
            target: {
              kind: 'group',
              conv: hit.groupCode,
              seq: String(hit.msgSeq),
              msgId: String(hit.msgId),
            },
          });
        return groupKeywordNotifier?.(hit, copy);
      },
    });
    state.groupKeyword.start();
  }
  state.groupKeyword.setRules(rules);
}

/** Drop the group-keyword matcher. */
function unmountGroupKeyword(): void {
  runtimeState().groupKeyword?.stop();
  runtimeState().groupKeyword = null;
}

/** 导出消息源的无损读取策略；跳过区间与表的决策在任务内追加。 */
function exportSalvageSource(tolerance: DbToleranceService | null): MsgSalvageSource | undefined {
  return tolerance ? { binding: tolerance.binding() } : undefined;
}

async function createRoamingBackfill(
  userConfig: UserConfigService,
  session: AccountSession,
  accountConfig: AccountConfigService,
  configId: string,
  msgs: MsgService,
  history: GapHistoryService,
): Promise<RoamingBackfillManager> {
  const path = join(userConfig.cacheDir(join('roaming-jobs', configId)), 'tasks.json');
  await RoamingBackfillManager.waitForIdle(path);
  return new RoamingBackfillManager(path, {
    source: `${configId}:${resolve(session.msgDbPath)}`,
    listSeqWindow: (target, range) =>
      target.kind === 'group'
        ? msgs.getGroupSeqDesc(target.conv, { startTime: range?.start, endTime: range?.end })
        : msgs.getC2cSeqDesc(target.conv, { startTime: range?.start, endTime: range?.end }),
    cached: (target, start, end) => history.cached(target.kind, target.conv, start, end),
    fetch: (target, start, end, signal, intervalMs, beforeRequest) =>
      history.fetch(target.kind, target.conv, start, end, {
        signal,
        intervalMs,
        strictIdentity: true,
        beforeRequest,
      }),
    retain: (rows) => history.retainForBatch(rows),
    checkOnline: () => {
      const record = accountConfig.getRecord();
      if (
        !fullModeAllowed(getAppContext(), session) ||
        !record?.qqOnline ||
        !record.qqPid ||
        record.uin !== session.context.uin
      )
        throw new Error('当前账号 QQ 未在线，或完全离线模式已开启。请恢复在线后继续。');
    },
    onMessages: (target, messages) => {
      if (getAppContext().account !== session) return;
      dbEventBus.emit('roaming', {
        session,
        kind: target.kind,
        conv: target.conv,
        messages,
      } satisfies RoamingCacheChange);
    },
  });
}

/**
 * 释放当前账号全部数据库的 salvage（宽容）只读连接。
 *
 * 只在用户把宽容级别降回严格（0）时调用：宽容连接要立刻释放，而正在服务界面的
 * **严格**连接不能被打断，所以这里用 `closeSalvageDb` 而不是 `closeDb`。
 * 返回释放的连接数。
 */
export function closeSalvageConnections(ctx: AppContext): number {
  const platform = ctx.platform;
  const session = ctx.account;
  if (!platform || !session) return 0;
  const dbDir = platform.ntDbDir(session.context.uin) ?? dirname(session.msgDbPath);
  let closed = 0;
  try {
    for (const name of readdirSync(dbDir)) {
      if (!name.endsWith('.db')) continue;
      closed += platform.native.ntHelper.closeSalvageDb(join(dbDir, name));
    }
  } catch (e) {
    getLogger().warn('failed to enumerate db dir while closing salvage connections', {
      event: 'salvage-close-failed',
      dbDir,
      ...(e instanceof Error ? { error: e.message } : { error: String(e) }),
    });
  }
  return closed;
}

/**
 * UID 消息读取与年度报告派生索引的空闲预热。
 * 每个不可抢占的 DDL 前重新等队列排空、交互安静五秒；不能把定时器到点当作空闲。
 * 已有等价索引不重建。只读来源等安装失败只记日志，读取仍使用短段回退。
 */
function warmAnnualReportIndex(ctx: AppContext, session: AccountSession, platform: Platform): void {
  cancelAnnualReportWarmup();
  if (qqDatabaseReadOnly()) return;
  const controller = new AbortController();
  runtimeState().annualIndexController = controller;
  const logger = getLogger().child({ scope: 'database-index' });
  runtimeState().annualIndexWarmup = setTimeout(() => {
    runtimeState().annualIndexWarmup = null;
    // 期间切过账号 / 关过账号就放弃：索引属于刚打开的那个会话。
    if (ctx.account !== session) return;
    void (async () => {
      const db = new AnnualReportIndexDb(platform.native.ntHelper, {
        dbPath: session.msgDbPath,
        key: session.context.dbKey,
        algo: algoFor(session.context, session.msgDbPath),
      });
      const installed = await withDatabasePriority(
        'background',
        async () => {
          const beforeCreate = () =>
            waitForDatabaseQuiet(
              session.msgDbPath,
              () => ctx.account === session && !controller.signal.aborted,
            );
          const uidTables = await new MessageReadIndexDb(platform.native.ntHelper, {
            dbPath: session.msgDbPath,
            key: session.context.dbKey,
            algo: algoFor(session.context, session.msgDbPath),
          }).ensure({ beforeCreate });
          const annual = await db.ensure({ beforeCreate });
          return { uidTables, annual };
        },
        controller.signal,
      );
      if (ctx.account !== session) return;
      logger.info('database read indexes ready', {
        event: 'read-index-ready',
        accountUin: session.context.uin,
        indexes: installed.annual.map((index) => index.name),
        uidTables: installed.uidTables,
      });
      // 读侧复用账号连接；写侧 QqDb.write 已在每条 DDL 结束后释放锁。
    })()
      .catch((error) => {
        if (controller.signal.aborted) return;
        logger.warn('failed to build read indexes (short reads remain available)', {
          event: 'read-index-failed',
          accountUin: session.context.uin,
          ...logErrorContext(error),
        });
      })
      .finally(() => {
        if (runtimeState().annualIndexController === controller)
          runtimeState().annualIndexController = null;
      });
  }, ANNUAL_INDEX_WARMUP_DELAY_MS);
}
const closingOneBotAccounts = new WeakSet<AccountSession>();
const closingOneBotDaemons = new Map<string, Promise<void>>();

/** 关账号时先取消数据库观察，再结束 daemon；退出应用仍只断开控制连接。 */
async function shutdownAccountOneBot(ctx: AppContext): Promise<void> {
  const session = ctx.account;
  if (!session) return;
  const uin = String(session.context.uin);
  closingOneBotAccounts.add(session);
  const binding = runtimeState().accountOneBot;
  runtimeState().accountOneBot = undefined;
  binding?.observer?.handle.unmount();
  const pending = closingOneBotDaemons.get(uin);
  if (pending) return pending;
  const close = (async () => {
    await binding?.pending;
    await botRuntime.shutdown(uin, 'account-closed');
  })().catch((cause) => {
    getLogger().warn('停止 OneBot daemon 失败', { accountUin: uin, ...logErrorContext(cause) });
  });
  closingOneBotDaemons.set(uin, close);
  await close;
  if (closingOneBotDaemons.get(uin) === close) closingOneBotDaemons.delete(uin);
}

/** 账号打开、凭据就绪及保存配置共用同一队列；单独上线的 bot 继续消费协议推送。 */
export async function syncAccountOneBot(
  ctx: AppContext,
  session: AccountSession,
  saved?: ControlOneBotConfig,
) {
  const state = runtimeState();
  if (
    ctx.account !== session ||
    closingOneBotAccounts.has(session) ||
    ctx.accountIsStatic ||
    !ctx.services ||
    !ctx.platform
  )
    return;
  if (state.accountOneBot && state.accountOneBot.session !== session) return;
  const { accountConfig, profile } = ctx.services;
  const platform = ctx.platform;
  const uin = String(session.context.uin);
  state.accountOneBot ??= { session, configured: false, pending: Promise.resolve() };
  const binding = state.accountOneBot;
  const previousShutdown = closingOneBotDaemons.get(uin);
  const current = () => ctx.account === session && state.accountOneBot === binding;
  const stopObservation = () => {
    binding.observer?.handle.unmount();
    binding.observer = undefined;
  };
  const task = binding.pending.then(async () => {
    await previousShutdown;
    if (!current()) return;
    const config = saved ?? ctx.bootstrap?.userConfig.oneBotConfigOnAccountOpen(uin);
    if (!config) return;
    const enabled = Object.values(config.networks).some((rows) =>
      rows.some((row) => row.enabled !== false),
    );
    if (!enabled && !binding.configured && !saved) return;
    let update = saved || !binding.configured ? await botRuntime.setOneBot(uin, config) : undefined;
    binding.configured = true;
    if (!current()) return;
    const record = accountConfig.getRecord();
    const material = record?.session;
    const pid = record?.qqPid;
    if (
      !enabled ||
      !fullModeAllowed(ctx, session) ||
      !record?.qqOnline ||
      !pid ||
      !material?.a2 ||
      !material.d2 ||
      !material.d2Key ||
      (material.pid !== undefined && material.pid !== pid) ||
      !record.guid ||
      !record.uid
    ) {
      stopObservation();
      return update;
    }

    let status = await botRuntime.status(uin);
    if (!current()) return;
    if (status.mode === 'standalone') return update;
    if (status.mode === 'attached' && status.attachedPid !== pid) {
      stopObservation();
      await botRuntime.shutdown(uin, 'qq-process-changed');
      if (!current()) return;
      update = await botRuntime.setOneBot(uin, config);
      if (!current()) return;
      status = await botRuntime.status(uin);
      if (!current()) return;
    }
    if (status.state !== 'online') {
      if (!update) {
        update = await botRuntime.setOneBot(uin, config);
        if (!current()) return;
      }
      const appid = await resolveOneBotAppid(platform, platform.native.ntHelper, pid);
      if (!current()) return;
      if (!appid) return update;
      status = await botRuntime.attach(uin, {
        pid,
        uid: record.uid,
        guid: record.guid,
        a2: material.a2,
        d2: material.d2,
        d2Key: material.d2Key,
        ...(material.secToken ? { secToken: material.secToken } : {}),
        subAppId: appid.subAppId,
        ...(appid.clientVersion ? { clientVersion: appid.clientVersion } : {}),
        ...(appid.qua ? { qua: appid.qua } : {}),
        ...(appid.wrapperPath ? { wrapperPath: appid.wrapperPath } : {}),
      });
    }
    if (!current()) return;
    const { sessionId } = status;
    if (status.mode !== 'attached' || status.state !== 'online' || sessionId === null)
      return update;
    if (binding.observer?.sessionId !== sessionId) {
      stopObservation();
      const canPublish = () => {
        if (
          !current() ||
          !fullModeAllowed(ctx, session) ||
          binding.observer?.sessionId !== sessionId
        )
          return false;
        const latest = accountConfig.getRecord();
        return latest?.qqOnline === true && latest.qqPid === pid;
      };
      binding.observer = {
        sessionId,
        handle: watchObservedMessages(
          state.liveMessageObservers.consumer(session),
          session,
          canPublish,
          async (uid) => (await profile.getProfile(uid))?.nick,
          (message) => botRuntime.observeMessage(uin, sessionId, message),
        ),
      };
    }
    return update ? botRuntime.getOneBot(uin) : undefined;
  });
  binding.pending = task.catch(() => undefined);
  return task;
}

function startAccountOneBot(ctx: AppContext, session: AccountSession): void {
  void syncAccountOneBot(ctx, session).catch((cause) => {
    getLogger().error('OneBot 会话启动失败', {
      accountUin: session.context.uin,
      ...logErrorContext(cause),
    });
  });
}

export function clearVerifiedDbDamage(snapshot: DatabaseMaintenanceStatus): void {
  const account = runtimeState().cached?.account;
  const active =
    account?.context.uin === snapshot.uin &&
    runtimeState().cached?.services?.accountConfig.getRecord()?.configId === snapshot.configId
      ? account
      : undefined;
  for (const scan of verifiedDatabaseScans(snapshot)) {
    reportedDbDamage.delete(dbDamageKey(snapshot.uin, snapshot.configId, scan.dbPath));
    if (active) dbHealthChecks.get(active)?.delete(resolve(scan.dbPath));
  }
}

function startDbHealthCheck(
  ctx: AppContext,
  session: AccountSession,
  platform: Platform,
  path: string,
  configId: string,
): void {
  if (!path || ctx.account !== session) return;
  const dbPath = resolve(path);
  if (databaseUnderMaintenance(dbPath)) return;
  let checks = dbHealthChecks.get(session);
  if (!checks) {
    checks = new Map();
    dbHealthChecks.set(session, checks);
  }
  const last = checks.get(dbPath);
  if (last && (last.finishedAt === undefined || Date.now() - last.finishedAt < 60_000)) return;
  const check: { finishedAt?: number } = {};
  checks.set(dbPath, check);
  const pending = checks;
  const seq = runtimeState().dbHealthCheckSeq;
  const uin = session.context.uin;
  const key = dbDamageKey(uin, configId, dbPath);
  const logger = getLogger().child({ scope: 'db-health', accountUin: uin, dbPath });
  const current = () =>
    seq === runtimeState().dbHealthCheckSeq &&
    ctx.account === session &&
    pending.get(dbPath) === check;
  void (async () => {
    await delay(1_000);
    if (!current() || databaseUnderMaintenance(dbPath)) return;
    logger.info('starting database health check', { event: 'db-health-check-start' });
    const failure = await checkAccountDatabaseFile(session, platform, dbPath);
    if (!current() || databaseUnderMaintenance(dbPath)) return;
    if (!failure) {
      reportedDbDamage.delete(key);
      logger.info('database health check passed', { event: 'db-health-check-clean' });
      return;
    }

    const failures = [failure];
    const details = formatDbHealthFailures(failures);
    const reportPath = writeDbHealthReport({ failures, uin, dbDir: dirname(dbPath) });
    if (failure.error !== undefined) {
      logger.warn('database health check incomplete', {
        event: 'db-health-check-incomplete',
        details,
        reportPath,
      });
      return;
    }

    logger.error('database corruption confirmed', {
      event: 'db-health-check-failed',
      details,
      reportPath,
    });
    const channels = ctx.bootstrap?.userConfig.getSetting('notificationEvents').databaseDamage;
    if (channels && !channels.banner && !channels.system) return;
    const signature = JSON.stringify([...failure.corruptedTables].sort());
    if (reportedDbDamage.get(key) === signature) return;
    reportedDbDamage.set(key, signature);
    accountEventBus.emit('forcedClosed', {
      reason: 'database-damaged',
      kind: 'confirmed',
      uin,
      configId,
      title: '检测到数据库损坏',
      message: `WeQ 在 ${failure.dbName} 中检出了结构异常。可查看检查详情。`,
      details,
      failures,
      reportPath,
    } satisfies AccountForcedClosedEvent);
  })()
    .catch((error: unknown) => {
      if (!current()) return;
      const message = error instanceof Error ? error.message : String(error);
      const reportPath = writeDbHealthReport({
        failures: [],
        uin,
        dbDir: dirname(dbPath),
        checkError: message,
      });
      logger.warn('database health check failed to complete', {
        event: 'db-health-check-error',
        reportPath,
        ...logErrorContext(error),
      });
    })
    .finally(() => {
      check.finishedAt = Date.now();
    });
}

export interface BootstrapServices {
  enhancements: ReturnType<typeof createEnhancementResources>;
  apiUsage: TokenUsageStore;
  detect: Win32DetectService;
  keys: KeyService;
  userConfig: UserConfigService;
  qqSyncRoot: string;
  globalConfig: GlobalConfigService;
  avatarCache: MediaCacheService;
  /** 聊天里裸链接 → og 卡片（抓取带 SSRF 闸门，见 service 侧）。Account-independent。 */
  linkPreview: LinkPreviewService;
  agentLabConfig: AgentLabConfigService;
  /** Voice-transcription model management (download/select). Account-independent. */
  voiceTranscribe: VoiceTranscribeService;
  /**
   * 本地图片文字识别（OCR）的模型管理（下载/选择）。账号无关。
   * 目前只做模型下载与存储，推理引擎还没接（见 `@weq/service` 的 ocr_models.ts）。
   */
  ocrModels: OcrModelService;
  /** Text-to-speech（克隆体发语音/语音克隆）。Account-independent，纯 fetch。 */
  tts: TtsService;
  /**
   * Turns a QQ pid into a sendable state before instance-key/rkey fetches.
   * linux → sudo-elevated inject + wait-for-packet; other platforms →
   * in-process direct inject. Shared (single instance) so its per-pid
   * idempotency spans the router and every account monitor.
   */
  attachHook: AttachHook;
  /**
   * 外部 rkey 服务器（NapCat）。全局配置 + 全局 rkey 缓存，不依赖任何账号；
   * 媒体下载在本地 rkey 不可用时回退到这里（见 media_download.ts）。
   */
  externalRkey: ExternalRkeyService;
}

/** Services that are re-created whenever an account session opens. */
export interface AccountServices {
  contactDirectory?: ContactDirectoryRuntime;
  msgs: MsgService;
  sentVoiceTranscripts?: SentVoiceTranscripts;
  recentContacts: RecentContactService;
  /** QQ 频道私聊会话与消息（guild_msg.db / guild1.db，静态本地读取）。 */
  guildDirect: GuildDirectService;
  hiddenSessions: HiddenSessionService;
  /** 草稿（draft_storage_table_v1）读写。 */
  drafts: DraftService;
  deletedSessions: DeletedSessionService;
  officialAccount: OfficialAccountService;
  serviceAccount: ServiceAccountService;
  aiAssistant: AiAssistantService;
  unreadInfo: UnreadInfoService;
  qqClientSync?: AccountQqSync;
  proxyReactions?: GroupReactionWatch;
  interactionBadges: ConversationInteractionBadges;
  accountConfig: AccountConfigService;
  /** Manifest-first, compile-time annual report page service. */
  annualReport: AnnualReportService;
  forwardMsgs: ForwardMsgService;
  groupInfo: GroupInfoService;
  /** One-on-one (c2c) chat analytics for the private-chat analysis page. */
  buddyAnalytics: BuddyAnalyticsService;
  groupNotify: GroupNotifyService;
  profile: ProfileService;
  msgSearch: MsgSearchService;
  unifiedSearch: UnifiedSearchService;
  contentSearch: ContentSearchStore;
  onlineStatus: OnlineStatusService;
  /** Locate on-disk media (pic/video/ptt/file) for the media protocol. */
  fileSearch: FileSearchService;
  /** CDN fallback download for media missing on disk (uses live rkeys). */
  mediaDownload: MediaDownloadService;
  /** OIDB/NTV2 download-URL resolver for video / file completion (needs online QQ). */
  mediaUrl: MediaUrlService;
  /** Search file entries by msgId or name. */
  fileAssistant: FileAssistantService;
  /** Decrypt + cache market-face (store sticker) images. */
  emoji: EmojiService;
  favoriteEmojiImport: FavoriteEmojiImportSession;
  /** Friend clone / AgentLab personas bound to the current account. */
  agentLab: AgentLabService;
  /** WeQ assistant (tool-calling agent) bound to the current account. */
  assistant: import('@weq/service').AssistantService;
  /** Export task manager. */
  exportManager: import('@weq/service').ExportTaskManager;
  /** List and bulk-decrypt encrypted QQ NT databases. */
  dbDecrypt: DbDecryptService;
  /** SQLiteStudio-style browse / query / edit over the account's databases. */
  dbExplorer: DbExplorerService;
  /** 防撤回：安装/卸载拦截 QQ 撤回的 SQL 触发器 + 按会话选择配置。 */
  antiRecall: AntiRecallService;
  /** 意图感知：消息意图/情绪分析 + 对方画像 + 回复建议。 */
  intentSense: IntentSenseService;
  /** Browse the account's local avatar cache (nt_data/avatar/*). */
  avatarResource: AvatarResourceService;
  /** Browse the account's built-in system emoji resource dir. */
  sysEmoji: SysEmojiResourceService;
  /** 内置表情缺失时从官方 CDN 补下（emoji.db 里的资源包地址）。 */
  sysEmojiDownload: SysEmojiDownloadService;
  /** Browse the account's market-face (store sticker) cache. */
  marketEmoji: import('@weq/service').MarketEmojiResourceService;
  /** Browse the account's custom-emoji cache (received + personal). */
  customEmoji: CustomEmojiResourceService;
  /** Browse the account's related-emoji cache (keyword → gif). */
  relatedEmoji: RelatedEmojiResourceService;
  /** 输入框关键词联想梗图（`PicSearchSvr.PullPics`，需在线 QQ）。 */
  memeSuggest: MemeSuggestService;
  /** Browse the account's File 目录 (nt_data/File/Ori) + 下载文件 (file_assistant.db). */
  fileResource: FileResourceService;
  /** Browse the account's local media caches (PhotoWall / Qzone / Pic / Video). */
  mediaResource: MediaResourceService;
  /** 新增消息的图片：选本机图片 → 拷进 nt_data/Pic 当月 Ori 目录并产出 pic 元素。 */
  composeImage: ComposeImageService;
  /** Clean up the account's nt_data resource trees (本地资源整理 → 清理释放). */
  resourceCleanup: ResourceCleanupService;
  /** Web CGI queries that need the already-hooked online QQ process. */
  webQuery: WebQueryService;
  mail: import('@weq/service/mail').QQMailService;
  /** Group album media listing over the already-hooked online QQ process. */
  groupAlbumMedia: GroupAlbumMediaService;
  /** 群文件目录列表 (OIDB 0x6D8_1),同样需要在线的已读取 QQ 内存 进程。 */
  groupFile: GroupFileService;
  /** 拉取聊天时间线缺失的远端消息（需在线 QQ 发包）。 */
  gapHistory: GapHistoryService;
  roamingBackfill: RoamingBackfillManager;
  /** 他人的个性主页统计（QQ 等级 + 资料卡累计获赞），需在线 QQ 发包。 */
  peerStats: PeerStatsService;
  /** 他人的个性装扮（毫秒级 SSO 查询），需在线 QQ 发包；失败由路由回退 SSR。 */
  peerDress: PeerDressService;
  profileExtras: ProfileExtrasService;
  /** 聊天 QQ 秀形象 URL 的本地映射（个性主页共用，按设置天数过期）。 */
  qqShow: ChatQqShowService;
  /** QQ 秀 / 互动表情目录（`resources/qqshow/show_emoji.json` 的离线快照）。 */
  showEmojiCatalog: ShowEmojiCatalog;
  /** 自定义表情「最近上传」索引（按账号落盘，只存元数据不存字节）。 */
  customEmojiRecent: CustomEmojiRecentService;
  /** 聊天图片文字识别（OIDB 0xe07_0，需在线 QQ 发包取 rkey）。 */
  chatImageOcr: ChatImageOcrService;
  /** QQ 闪传分享链接（OIDB 0x93d3_1，需在线 QQ 发包）。 */
  flashTransfer: FlashTransferService;
  /** 发消息（文本/媒体，MessageSvc.PbSendMsg + NTV2 上传，需在线 QQ 发包）。 */
  messageSend: MessageSendService;
  /** 轻互动：戳一戳（0xED3_1）+ 群消息贴表情（0x9082，需在线 QQ 发包）。 */
  interaction: InteractionService;
  /** 会话治理：撤回 + 群管理（改群名片 / 踢人 / 禁言 / 设撤管理员，需在线 QQ 发包）。 */
  groupModeration: GroupModerationService;
  /** 群礼物面板（只读，需在线 QQ 发包）。 */
  groupGift: GroupGiftService;
  /** 位置共享（QQLBSShareSvc 发起 / 上报 / 查询，需在线 QQ 发包）。 */
  locationShare: LocationShareService;
  accountWrite: AccountWriteService;
  /** 闪传浏览 / 下载（匿名 HTTP2RPC，不需 QQ 在线）。 */
  flashTransferFiles: FlashTransferFilesService;
  /** 腾讯位置服务（WebService 只读）：位置卡片的搜索与逆地址解析，不需 QQ 在线。 */
  lbs: LbsService;
  /** QQ 收藏 (favorites) reader over collection.db. */
  collection: CollectionService;
  /** 红包：下单出码 / 领取明细（`hb_pc_pre_pack` / `hb_pc_detail`，需要在线且已注入的 QQ）。 */
  redbag: RedBagService;
  /** 个性装扮（气泡/字体/背景）— 新架构：config 账号隔离，cache 全局共享。 */
  dressInstall: import('@weq/service').DressService;
  dressConversations: DressConversationStore;
  /** 逐条消息装扮解析缓存（来自 DB 列 40801）。同一 itemId 永不重查。 */
  msgDecoration: MsgDecorationCacheService;
}

/** Classified native-init failure surfaced to the renderer. */
export interface NativeInitError {
  /** 'expired' → "版本过旧请更新"; 'damaged' → "安装损坏". */
  kind: 'expired' | 'damaged';
  /** Raw status code if recoverable, else null. */
  status: number | null;
  /** Underlying message (diagnostics; not shown verbatim to users). */
  message: string;
}

/**
 * Result of one SILK → text transcription. Besides the text, SenseVoice also
 * reports the speaker's tone (`emotion`) and any non-speech sounds it heard
 * (`events`) — both straight off the model's inline rich tags, no extra model.
 */
export interface TranscribeSilkResult {
  ok: boolean;
  text?: string;
  /** Speaker tone (😊 开心 / 😔 难过 …), null when the clip had no emotion tag. */
  emotion?: VoiceTagDisplay | null;
  /** Sound events (🎵 背景音 / 😂 笑声 / 👏 掌声 …). */
  events?: VoiceTagDisplay[];
  error?: string;
}

export interface AppContext {
  /** null when native failed to load — check `nativeError` first. */
  platform: Platform | null;
  /** null when native failed to load. */
  bootstrap: BootstrapServices | null;
  /** Set when the native bundle could not be loaded; null on success. */
  nativeError: NativeInitError | null;
  /** Current account session. `null` until the user confirms a key. */
  account: AccountSession | null;
  /** Services bound to the current account. `null` if no account is open. */
  services: AccountServices | null;
  /**
   * The Platform that resource lookups for the OPEN account must go through.
   * Same object as `platform` for an online account; for a static one it is the
   * `withResourceRoots` wrapper pointing at the imported db folder and its own
   * media tree, if present. Anything resolving account resources
   * outside the service layer — e.g. `weq-asset://` in resource_protocol.ts —
   * must read this, not `platform`, or a static account leaks into the local
   * install's files. Null when no account is open.
   */
  resourcePlatform: Platform | null;
  /**
   * True while the open account is a static (imported-directory) one. Its
   * databases are a dead snapshot: QQ never writes to them, so realtime watch
   * and anti-recall triggers are pointless, and nothing may write to the local
   * account's native files.
   */
  accountIsStatic: boolean;
  /**
   * True when the open static account is an Android phone backup (key was
   * auto-derived). Unlike a PC-snapshot, the backup db directory is writable
   * and the user may sync/re-import it, so anti-recall triggers installed
   * there can fire.
   */
  accountIsAndroidBackup: boolean;
  /**
   * 账号级数据库宽容（salvage）配置与降级账本。
   *
   * 默认严格：文件不存在、或 `level === 0` 时，读取链路与今天完全一致。只有用户在
   * 损坏弹窗或设置里显式授权后，读取才会改走 salvage 通道。
   *
   * **每个账号一份**（在线 / 静态各一份，按 `(uin, dataDir)` 隔离），打开账号时重建、
   * `clearAccount` 时清空 —— 串用实例就等于把 A 账号的授权应用到 B 账号上。`null`
   * 表示当前没有打开的账号。
   */
  dbTolerance: DbToleranceService | null;
  /** Per-account scheduled-export manager. Recreated with the account; its
   *  lifecycle is intentionally separate from `services` so the object
   *  literal can be fully constructed before this field is assigned. */
  scheduler: import('@weq/service').ExportScheduler | null;
  /** Open (or re-open) an account session. Disposes the previous one first. */
  setAccount(ctx: AccountContext, metadata?: AccountConfigMetadata): Promise<void>;
  /**
   * Open a static (offline) account from a directory of locally-stored
   * databases. Pass `selfPreview` (from `peekStaticSelfUin`) so we don't
   * have to trust the directory name as the UIN. Optional `dbKey` +
   * `algo` are for still-encrypted SQLCipher backups; omit them for
   * already-decrypted plain SQLite folders.
   */
  setStaticAccount(
    dirPath: string,
    selfPreview: { uin: string; uid?: string; displayName: string; avatarUrl: string },
    options?: {
      dbKey?: string;
      algos?: Record<string, import('@weq/native').DatabaseAlgorithms>;
      mobile?: boolean;
    },
  ): Promise<void>;
  /** Drop the current account session, if any. */
  clearAccount(waitForPending?: boolean): Promise<void>;
  /**
   * Mount/unmount the live nt_msg.db watcher for the open account without
   * re-opening it. Called when the user toggles 启用数据库监听 so the change
   * takes effect immediately. No-op when no account is open.
   */
  applyRealtime(enabled: boolean): void;

  /**
   * Apply the SSE 消息推送 config to the open account (start / stop / retarget
   * the nt_msg.db push watcher) without re-opening it. Called whenever the
   * 设置 → SSE 推送 config changes. No-op when no account is open / disabled.
   */
  applySsePush(config: SsePushConfig): Promise<void>;
  /**
   * Apply the 群关键词提醒 rules to the open account. The matcher watches the
   * same `nt_msg.db` as SSE push but is independent of it — it is started
   * whenever an account is open, so keywords fire even when SSE is off. No-op
   * when no account is open.
   */
  applyGroupKeyword(rules: GroupKeywordRules): Promise<void>;
  /**
   * Apply the MCP server config to the open account (start / stop / restart the
   * account-bound HTTP server) without re-opening the account. No-op start when
   * no account is open — the server starts lazily on next account open.
   */
  applyMcp(config: McpServerConfig): Promise<void>;
  /**
   * 启用时发布推文并在当前宿主内提供资源；有账号时同步既有 QQ 卡片。
   * 停用时关闭本轮资源服务，退出后不保留任何独立后台。返回实际端口或 0。
   */
  applyWeqAssistant(config: WeqAssistantConfig): Promise<number>;
  /**
   * Force a one-shot rkey harvest from the online QQ for the open account —
   * the explicit refresh before a media-completing export. Resolves false when
   * no account is open / QQ is offline / harvest failed.
   */
  refreshRkeysNow(): Promise<boolean>;
  onlineCredentialsPending(): boolean;
  /** 需要用户处理的凭据原因；有值时「在线能力受限」详情应直接展示，而不是继续等待。 */
  onlineCredentialsIssue(): OnlineCredentialIssue | null;
  /** 等待当前账号的原生 SSO 登记，不刷新在线票据。 */
  ensureOnlineCredentials(): Promise<void>;
  /**
   * Transcribe a SILK file on disk with the globally selected model. Account
   * independent (the model is a global setting), so callers that already have a
   * path — e.g. the Ptt cache browser — can skip the message-lookup dance.
   */
  transcribeSilk(silkPath: string): Promise<TranscribeSilkResult>;
}

function unavailableContext(nativeError: NativeInitError | null, reason: string): AppContext {
  return {
    platform: null,
    bootstrap: null,
    nativeError,
    account: null,
    services: null,
    resourcePlatform: null,
    accountIsStatic: false,
    accountIsAndroidBackup: false,
    dbTolerance: null,
    scheduler: null,
    setAccount(): Promise<void> {
      throw new Error(reason);
    },
    setStaticAccount(): Promise<void> {
      throw new Error(reason);
    },
    async clearAccount(_waitForPending?: boolean): Promise<void> {
      /* nothing to clear */
    },
    applyRealtime(): void {
      /* no account to watch */
    },
    applySsePush(): Promise<void> {
      /* no account — nothing to push */
      return Promise.resolve();
    },
    applyGroupKeyword(): Promise<void> {
      /* no account — nothing to match */
      return Promise.resolve();
    },
    applyMcp(): Promise<void> {
      /* no account — nothing to serve */
      return Promise.resolve();
    },
    applyWeqAssistant(): Promise<number> {
      /* no account — nothing to serve */
      return Promise.resolve(0);
    },
    refreshRkeysNow(): Promise<boolean> {
      return Promise.resolve(false);
    },
    onlineCredentialsPending(): boolean {
      return false;
    },
    onlineCredentialsIssue(): OnlineCredentialIssue | null {
      return null;
    },
    async ensureOnlineCredentials(): Promise<void> {
      throw new Error(reason);
    },
    transcribeSilk(): Promise<TranscribeSilkResult> {
      return Promise.resolve({ ok: false, error: reason });
    },
  };
}

const hostApiUsageStores = new Map<string, TokenUsageStore>();

export function initAppContext(fileRoot?: string, hostRoot?: string): AppContext {
  const state = runtimeState();
  if (state.cached) return state.cached;
  const files = initBackupContext(fileRoot);
  if (!files.ok) {
    getLogger().error('应用数据初始化失败', {
      scope: 'startup',
      event: 'startup-data-failed',
      errorMessage: files.error,
    });
    state.cached = unavailableContext(null, files.error);
    return state.cached;
  }
  const dressManifest = resolveResource('dress', 'index-manifest.json');
  const dressDir = resolveResource('dress');
  if (dressManifest) {
    configureDressIndexResources({
      manifest: JSON.parse(readFileSync(dressManifest, 'utf8')),
      legacyDirectory: process.env.NT_HELPER_DRESS_DIR ?? dressDir ?? undefined,
    });
  }
  if (!process.env.NT_HELPER_DRESS_DIR && !process.env.WEQ_NATIVE_DIR && dressDir)
    process.env.NT_HELPER_DRESS_DIR = dressDir;
  const nativeStartedAt = performance.now();
  const result = loadNativeSafe();
  const durationMs = Math.round(performance.now() - nativeStartedAt);
  if (!result.ok) {
    updateRuntimeDiagnostics('ntHelper', {
      state: result.kind,
      build: result.status === null ? null : readNativeBuildInfo(),
    });
    getLogger().error('原生助手加载失败', {
      scope: 'startup',
      event: 'native-load-failed',
      kind: result.kind,
      status: result.status,
      durationMs,
      ...logErrorContext(result.error),
      errorMessage: result.message,
    });
    state.cached = unavailableContext(
      { kind: result.kind, status: result.status, message: result.message },
      result.message,
    );
    return state.cached;
  }

  // The user-picked Tencent Files override lives in config.json
  // (UserConfigService), but UserConfigService needs `platform.appDataRoot()`
  // to construct — a cycle. Break it with a late-bound reader: the platform
  // calls this lazily on every path lookup, by which point `userConfig` is
  // assigned, so the override flows into login.db decrypt / db lookup / stats.
  let readDataRootOverride: () => string | null = () => null;

  // uin→uid registry for linux account-directory derivation. In-memory map wins
  // (covers a freshly-added account whose config isn't on disk yet); on a miss
  // we fall back to the saved account configs. Late-bound like the override
  // reader above because `userConfig` is constructed after `platform`.
  let readUidFromConfig: (uin: string) => string | null = () => null;
  const resolveUid = (uin: string): string | null =>
    state.uidRegistry.get(uin) ?? readUidFromConfig(uin);

  // SQLite 的保留页现在是按文件（per-Pager）设置的，同一个进程可以同时打开
  // QQ 库、标准库和解密产物，不再需要拆子进程。
  const bundle = result.bundle;
  let nativeBuild: NativeBuildInfo | null = null;
  try {
    nativeBuild = bundle.ntHelper.getBuildInfo?.() ?? null;
  } catch {
    /* 旧助手不一定提供构建信息。 */
  }
  updateRuntimeDiagnostics('ntHelper', { state: 'ready', build: nativeBuild });
  getLogger().info('原生助手已就绪', {
    scope: 'startup',
    event: 'native-ready',
    nativeBuild,
    durationMs,
  });

  const nativePlatform =
    process.platform === 'linux'
      ? createLinuxPlatform(bundle, () => readDataRootOverride(), resolveUid)
      : process.platform === 'darwin'
        ? createDarwinPlatform(bundle, () => readDataRootOverride(), resolveUid)
        : createWin32Platform(bundle, () => readDataRootOverride(), getQqProtocolExe);
  const userConfig = files.config;
  const platform: Platform = {
    ...nativePlatform,
    appDataRoot: () => files.root,
    qqSigningMode: () => userConfig.getSetting('qqSigningMode'),
  };
  const qqSyncRoot = hostRoot ?? files.root;
  const logger = getLogger().child({ scope: 'app-context' });
  logger.info('initializing app context', {
    event: 'init-app-context',
    appDataRoot: platform.appDataRoot(),
    logDir: getLogDir(),
  });
  readDataRootOverride = () => userConfig.read().tencentFilesRootOverride ?? null;
  const proxyEnabled = isQqSyncProxyEnabled(qqSyncRoot);
  try {
    userConfig.migrateQqCapabilityMode(proxyEnabled);
  } catch (error) {
    logger.warn('QQ 能力档位迁移未保存，下次启动时重试', logErrorContext(error));
  }
  configureQqDatabaseReadOnly(() => userConfig.getSetting('qqCapabilityMode') === 'read-only');
  configureQqFileWriteRoots(() => activeQqDataRoots(platform, userConfig, state.cached));
  if (qqDatabaseReadOnly()) {
    try {
      applyNativeQqReadOnly(platform, userConfig, true);
    } catch (error) {
      const message = (error as Error).message;
      state.cached = unavailableContext({ kind: 'damaged', status: null, message }, message);
      return state.cached;
    }
  }
  if (proxyEnabled || userConfig.getSetting('qqCapabilityMode') === 'complete') {
    void logRequest('qq-sync', 'qqSync.startProxy', 'operation', async () => {
      try {
        if (proxyEnabled) await ensureQqSyncProxy(qqSyncRoot);
        else await setQqSyncProxyEnabled(qqSyncRoot, true);
      } finally {
        await qqSyncStatus(qqSyncRoot);
      }
    }).catch(() => undefined);
  } else {
    void qqSyncStatus(qqSyncRoot);
  }
  // 词云 / 常用语的分词优先用 QQ 自带结巴词典，读不到时用随包的
  // resources/jieba（进程级单例）。账号无关、非关键路径，fire-and-forget 即可。
  void warmJiebaDict([platform.jiebaDictDir(), resolveResource('jieba')]);
  // QQ 秀表情目录：只读快照，进程内缓存。文件缺失时返回 null，由 ShowEmojiCatalog
  // 在真正被调用时明确报错（不在这里吞掉，否则 UI 只会显示「没有表情」）。
  const createShowEmojiCatalog = () =>
    new ShowEmojiCatalog({
      readFile: () => {
        const path = resolveResource('qqshow', 'show_emoji.json');
        return path ? readFileSync(path, 'utf-8') : null;
      },
    });
  readUidFromConfig = (uin: string): string | null => {
    for (const rec of userConfig.listAccountConfigs()) {
      if (rec.uin === uin && rec.uid) return rec.uid;
    }
    return null;
  };

  // Sanitize the stored data-dir override on launch. Any folder name is fine
  // (migrated installs often use one), so we only (a) drop a path that no
  // longer exists so detection re-runs instead of resolving nothing, and
  // (b) repair a legacy override saved one level too deep — an old build
  // stored the per-account `…\<uin>` dir instead of the root.
  const storedOverride = userConfig.read().tencentFilesRootOverride ?? null;
  if (storedOverride && !existsSync(storedOverride)) {
    userConfig.write({ tencentFilesRootOverride: null });
    logger.warn('cleared missing QQ data dir override on launch', {
      event: 'sanitize-data-root-override',
      override: storedOverride,
    });
  } else if (storedOverride) {
    const normalized = normalizeQqDataRoot(storedOverride);
    if (normalized !== storedOverride) {
      userConfig.write({ tencentFilesRootOverride: normalized });
      logger.warn('repaired QQ data dir override on launch', {
        event: 'sanitize-data-root-override',
        override: storedOverride,
        normalized,
      });
    }
  }

  // 定时器是 unref 的，不阻止进程退出，因此这里不需要持有 stop 句柄。
  if (currentAccountRuntime() === primaryAccountRuntime)
    startLogRetention(() => ({
      logRetentionDays: userConfig.getSetting('logRetentionDays'),
      logCapacityMiB: userConfig.getSetting('logCapacityMiB'),
    }));

  // macOS 启动时跳过未知目标的预热，待 QQ 在线能力确认运行中 QQ 后再加载同一份模块。
  // 否则先载安装旧版、再载热更新版，会重复注册 Objective-C 类并刷满原生警告。
  if (platform.kind === 'darwin') primeSignerHints(platform.appDataRoot());
  state.signerWarmup = warmupSelectedSigner(platform);

  // Reading a running QQ's memory needs a ptrace attach: on linux AND macOS that
  // is gated (linux: yama ptrace_scope / root + CAP_SYS_PTRACE; macOS: root and
  // SIP off, since QQ runs hardened), so both go through the elevated hook
  // (`createLinuxAttachHook` — despite the name it is the unix ptrace hook: try
  // in-process first, escalate with sudo when the kernel refuses). Windows can
  // read in-process with no elevation. One shared instance so its per-pid
  // idempotency spans the bootstrap router and every account monitor.
  const attachHook: AttachHook =
    process.platform === 'linux' || process.platform === 'darwin'
      ? createLinuxAttachHook(platform.native.ntHelper, userConfig)
      : createDirectAttachHook(platform.native.ntHelper, tryLongTermAttach);

  const linkPreview = new LinkPreviewService(userConfig);
  state.bootstrapCacheRoot = userConfig.cacheBaseDir();
  const apiUsage =
    hostApiUsageStores.get(qqSyncRoot) ??
    new TokenUsageStore(join(qqSyncRoot, 'api-usage', 'requests.sqlite'), {
      legacyCacheRoots: () => {
        const { effective, override, default: standard } = userConfig.getCacheDirInfo();
        return override ? [effective, standard, override] : [effective, standard];
      },
      onWriteError: (error) => logger.warn('API 用量记录写入失败', logErrorContext(error)),
    });
  hostApiUsageStores.set(qqSyncRoot, apiUsage);
  const localModels = createLocalModelResources(platform, userConfig);

  const bootstrap: BootstrapServices = {
    apiUsage,
    detect: new Win32DetectService(platform),
    keys: new KeyService(platform),
    userConfig,
    qqSyncRoot,
    globalConfig: new GlobalConfigService(platform, userConfig),
    avatarCache: new MediaCacheService(userConfig),
    linkPreview,
    agentLabConfig: new AgentLabConfigService(userConfig, (u) =>
      apiUsage.record({
        ...u,
        ts: u.startedAt ?? Date.now(),
        scope: 'connection-test',
      }),
    ),
    ...localModels,
    enhancements: createEnhancementResources(
      platform,
      userConfig,
      localModels,
      getActiveIntentSenseLocalEngine,
    ),
    tts: new TtsService((u) =>
      apiUsage.record({ ...u, ts: u.startedAt ?? Date.now(), scope: 'tts' }),
    ),
    attachHook,
    externalRkey: new ExternalRkeyService(userConfig),
  };

  // Shared voice/transcription closures — both the export manager and AgentLab
  // need the same "silk → text" pipeline (model resolved lazily so a model
  // change between 进入 and 使用 is honoured). Factored here to avoid duplication.
  const transcribeSilk = async (silkPath: string): Promise<TranscribeSilkResult> => {
    const modelId = userConfig.getLocalModelId('voice');
    if (!modelId) return { ok: false, error: '请先到「设置 → 应用 → 增强包」准备本地语音转写' };
    const model = getVoiceModel(modelId);
    if (!model) return { ok: false, error: '转录模型不存在' };
    const status = bootstrap.voiceTranscribe.getModelStatus(modelId);
    if (!status?.downloaded) return { ok: false, error: '转录模型未下载' };
    const { decodeSilkToWav16kBuffer } = await import('../voice');
    const wav = await decodeSilkToWav16kBuffer(silkPath);
    if (!wav) return { ok: false, error: '语音解码失败' };
    const paths = bootstrap.voiceTranscribe.resolveModelPaths(modelId);
    if (!paths.model || !paths.tokens) return { ok: false, error: '模型文件缺失' };
    const { transcribeWav } = await import('../transcribe/engine');
    const r = await transcribeWav(
      wav,
      { model: paths.model, tokens: paths.tokens },
      { engine: model.engine, languages: model.languages },
    );
    return r.success
      ? { ok: true, text: r.text ?? '', emotion: r.emotion ?? null, events: r.events ?? [] }
      : { ok: false, error: r.error ?? '识别失败' };
  };
  /** True only when a transcription model is configured AND downloaded. */
  const voiceReady = (): boolean => {
    const modelId = userConfig.getLocalModelId('voice');
    return !!modelId && Boolean(bootstrap.voiceTranscribe.getModelStatus(modelId)?.downloaded);
  };
  /** AgentLab media deps factory: media completion + voice for a given session. */
  const agentLabMedia = (
    fileSearch: FileSearchService,
    mediaDownload: MediaDownloadService,
    expectedAccount: AccountSession,
  ): import('@weq/service').AgentLabMediaDeps => ({
    images: createAccountImagePort(expectedAccount),
    fileSearch,
    mediaDownload,
    transcribe: transcribeSilk,
    decodeSilkToWavFile: (silk: string, dest: string) =>
      import('../voice').then((m) => m.decodeSilkToFile(silk, dest)),
    voiceReady,
  });

  /**
   * MCP 服务器是账号级的：只在有账号打开时监听。在线账号与导入的备份账号
   * （PC 快照 / 手机备份）在 services 就位后都调这一个函数；运行期改配置走
   * `applyMcp`。失败只记日志 —— 打不开账号不该因为 MCP 端口被占而失败。
   */
  const startConfiguredMcp = (): void => {
    if (hasDesktopServices()) return;
    const mcp = userConfig.getSetting('mcp');
    if (!mcp.enabled || !mcp.token) return;
    startMcpServer({ port: mcp.port, token: mcp.token }).catch((error) => {
      logger.error('failed to start mcp server on account open', {
        event: 'mcp-start-failed',
        port: mcp.port,
        ...logErrorContext(error),
      });
    });
  };

  const ctx: AppContext = {
    platform,
    bootstrap,
    nativeError: null,
    account: null,
    services: null,
    resourcePlatform: null,
    accountIsStatic: false,
    accountIsAndroidBackup: false,
    dbTolerance: null,
    scheduler: null,
    transcribeSilk,
    async setAccount(
      accountCtx: AccountContext,
      metadata: AccountConfigMetadata = {},
    ): Promise<void> {
      const openedAt = performance.now();
      retireFullModeSource(this);
      const base = this.platform;
      if (!base) throw new Error('原生组件尚未就绪');
      const platform = base;
      if (qqDatabaseReadOnly()) applyNativeQqReadOnly(platform, userConfig, true, metadata.dataDir);
      cancelAnnualReportWarmup();
      invalidateAccountTools(this.account);
      cancelAssistantRuns();
      this.services?.assistant.cancelPendingTitles();
      this.scheduler?.stop();
      this.scheduler = null;
      logger.info('opening account session', {
        event: 'open-account-start',
        accountUin: accountCtx.uin,
        dataDir: metadata.dataDir ?? null,
      });
      state.dbHealthCheckSeq += 1;
      state.accountMonitor?.stop();
      state.accountMonitor = null;
      stopVipBadge();
      await shutdownAccountOneBot(this);
      void stopMcpServer();
      setWeqStats(null); // drop the 群数据周报 snapshot so it can't leak across accounts
      void disposeExternalMcp();
      this.services?.roamingBackfill.dispose();
      void this.services?.favoriteEmojiImport.dispose();
      this.services?.mail.dispose();
      this.services?.annualReport.dispose();
      this.services?.unifiedSearch.dispose();
      this.services?.mediaResource?.dispose();
      await this.services?.agentLab.close();
      await this.services?.unreadInfo.dispose();
      await this.services?.qqClientSync?.dispose();
      await this.services?.sentVoiceTranscripts?.dispose();
      await this.services?.antiRecall.dispose();
      this.services?.interactionBadges.dispose();
      await waitForUnreadWrites();
      await this.services?.contactDirectory?.dispose();
      this.account?.dispose();
      unmountDbWatch();
      state.ssePush?.stop();
      state.ssePush = null;
      unmountGroupKeyword();
      unmountAntiRecallMonitor();
      autoOcrController.dispose();
      // 日常查询出现疑似损坏时才复查该库，忽略打开期间和已结束会话的回调。
      // 日常读取自动尝试无损访问路径；跳过区间与表只由导出任务按次询问。
      const dbTolerance = new DbToleranceService();
      this.dbTolerance = dbTolerance;
      const exportConfigId = accountConfigId(accountCtx.uin, metadata.dataDir);
      let openedSession: AccountSession | undefined;
      const session = await openAccount(
        platform,
        accountCtx,
        (info): void => {
          const current = openedSession;
          if (!current || this.account !== current) return;
          console.warn(
            '[account] suspected database corruption from query on',
            info.dbPath,
            info.error,
          );
          logger.warn('suspected database corruption from query', {
            event: 'suspected-db-corruption',
            accountUin: current.context.uin,
            dbPath: info.dbPath,
            error: info.error,
          });
          startDbHealthCheck(this, current, platform, info.dbPath, exportConfigId);
        },
        {
          // 账号读取固定为无损级别 1；异常记入普通诊断日志。
          level: () => dbTolerance.level,
          onEntry: (entry) => dbTolerance.recordLedgerEntry(entry),
        },
      );
      openedSession = session;
      this.account = session;
      accountCacheRoots.set(this, userConfig.cacheBaseDir());
      // Online account: resources resolve against the local install as always.
      this.resourcePlatform = platform;
      this.accountIsStatic = false;
      updateRuntimeDiagnostics('dataSource', 'local-qq');
      this.accountIsAndroidBackup = false;
      const accountConfig = new AccountConfigService(session, platform.appDataRoot(), userConfig);
      // Per-account export cache: tasks + outputs must NOT leak across accounts.
      // Keyed by the same (uin, dataDir) id the account record uses.
      const resolveOnlinePid = (): number => {
        if (!fullModeAllowed(this, session)) throw new Error('本次运行尚未启用 QQ 在线能力。');
        const record = accountConfig.getRecord();
        if (!record?.qqOnline || !record.qqPid) {
          throw new Error('QQ account is not online.');
        }
        return record.qqPid;
      };
      // Shared media download service — also injected into the export manager so
      // 媒体补全 reuses the same rkey-backed CDN download + on-disk cache.
      const mediaDownload = new MediaDownloadService(
        accountConfig,
        // Honour the custom 缓存路径 override (设置 → 账号信息). Applied at
        // account-open time; changing it takes effect on the next 进入.
        userConfig.cacheDir('media'),
        // 本机 rkey 不可用（无在线 QQ / 已过期）时回退到外部 rkey 服务器。
        bootstrap.externalRkey,
        () => fullModeAllowed(this, session),
      );
      // 识别结果缓存（内容寻址，`<缓存根>/ocr/`）：灯箱 / MCP / 导出共用同一份实例。
      // 刻意不进「清理缓存」白名单 —— 过期图片的结果清掉就再也拿不回来了（见
      // `docs/develop/ocr-cache-plan-20261016.md`）。
      const ocrCache = ocrCacheFor(userConfig.cacheDir('ocr'));
      // OIDB-backed video / file download URL resolver (needs the online QQ pid);
      // injected into the export manager for 视频 / 文件 媒体补全.
      const mediaUrl = new MediaUrlService(platform.native.ntHelper, session, resolveOnlinePid);
      // 导出阶段的在线图片识字：同一个 0xe07_0 链路（服务端自己去取图），只是要
      // 批量复用一条 rkey，所以单独包一层（见 main/ocr/online.ts）。
      const onlineOcr = new OnlineImageOcr(
        new ChatImageOcrService(platform.native.ntHelper, session, resolveOnlinePid),
      );
      // QQ 空间 Web 查询（说说 / 相册）—— 也注入进导出管理器，供「好友空间导出」
      // 翻页拉说说。需在线 QQ 凭证；离线时 fetchMsgList 会抛错（前端已先拦截）。
      // 登录时顺带收的 Web 票据（vip / qzone）直接 seed：第一次 cgi 不用等 hook；
      // cgi 判它失效时顺手把落盘那份删掉。
      const webQuery = new WebQueryService(
        platform.native.ntHelper,
        session,
        resolveOnlinePid,
        accountConfig.getRecord()?.loginPskey,
        (domain) => accountConfig.clearLoginPskey(domain),
        {
          getCapabilityMode: () => userConfig.getSetting('qqCapabilityMode'),
          isPtLoginEnabled: () => userConfig.getSetting('ptLoginCredentialsEnabled'),
          resolveClientKey: () => accountConfig.getRecord()?.clientKey,
          resolvePid: () => {
            const record = accountConfig.getRecord();
            return record?.qqOnline ? (record.qqPid ?? 0) : 0;
          },
        },
      );
      // Shared instances also fed to the export manager's ChatLab deps (name /
      // role / profile resolution), so they're built before the services object.
      const groupInfo = new GroupInfoService(session, {
        nt: platform.native.ntHelper,
        resolvePid: resolveOnlinePid,
      });
      groupInfo.setWebQueryService(webQuery);
      groupInfo.setOperationGuard(() => {
        if (this.account !== session) throw new Error('账号或数据源已切换，请重新操作');
      });
      groupInfo.onMemberRolesChanged = (groupId) => {
        if (this.account === session)
          dbEventBus.emit('group-info-changed', { at: Date.now(), groupCode: String(groupId) });
      };
      const profile = new ProfileService(session, {
        nt: platform.native.ntHelper,
        resolvePid: resolveOnlinePid,
      });
      // 收藏服务：网络优先(微云 collector)、拿不到 p_skey 回退 collection.db。
      // 既进 services，又喂给导出管理器的收藏拉取 dep（拍平投影）。
      const collectionSvc = new CollectionService(
        platform.native.ntHelper,
        session,
        resolveOnlinePid,
        userConfig.cacheDir(join('collection-history', exportConfigId)),
        webQuery.credentialProvider,
      );
      // 红包领取明细：查详情要在线注入（hook 发包），p_skey 按域缓存在服务里。
      const redbagSvc = new RedBagService(
        platform.native.ntHelper,
        session,
        resolveOnlinePid,
        webQuery.credentialProvider,
      );
      // 个性装扮：新架构（cache/config 分离）。
      // 1. 迁移旧数据（如果存在旧 manifest.json）。
      const legacyDressDir = userConfig.cacheDir(join('dress', exportConfigId));
      const dressConfigDir = userConfig.sharedAppearanceDir();
      const sharedDressCache = userConfig.cacheDir('dress_shared');
      migrateDressData(
        legacyDressDir,
        sharedDressCache,
        new DressConfigService(join(platform.appDataRoot(), 'config', 'accounts', exportConfigId)),
      );
      userConfig.migrateSharedAccountPreferences(exportConfigId);
      // 2. 创建新的装扮服务。
      const dressInstall = createDressService(
        platform.native.ntHelper,
        platform.native.ntHelper,
        dressConfigDir,
        sharedDressCache,
        resolveOnlinePid,
        sharedPreferencePersistence(userConfig, 'dress'),
      );
      // 3. 升级后的自愈：缓存里的字体产物若是旧转换链产出的（彩色表 / 炫彩帧都是新
      //    加的），后台就地重新派生一遍（走本地已缓存的原始 zip，完全离线）。
      //    不 await —— 旧产物照样能渲染，重做完了推一次清单前端自己换。
      void dressInstall.refreshDerived().then((refreshed) => {
        if (refreshed > 0) emitDressChanged();
        // 4. 全量字体体检：「已装」清单之外的那些产物（别的账号 / 逐条消息 / 导出留下的）
        //    同样会被渲染，所以把 `fonts/` 目录整体按当前转换链对一遍版本，落后的就地
        //    重解（离线优先）。每次发版后第一次开账号跑一遍，完成后写 `fonts/.sweep.json`
        //    去重；同样不 await —— 旧产物照样能渲染。
        return dressInstall.sweepFontCache().then((repaired) => {
          if (repaired > 0) emitDressChanged();
        });
      });
      // Built before the services literal so AgentLab can reuse the same media
      // pipeline (媒体寻址 + rkey 补全) for 表情包/语音.
      const fileSearch = new FileSearchService(session, platform);
      // 克隆和助手共用宿主 API 账本，对话仍按账号保存。
      const agentlabRoot = userConfig.cacheDir(join('agentlab', exportConfigId));
      const tokenUsage = bootstrap.apiUsage;
      const conversations = new ConversationStore(join(agentlabRoot, 'conversations.json'));
      const resolveAgentEndpoint = (
        ref: import('@weq/agentlab').AgentLabModelSelection,
        capability?: import('@weq/agentlab').AgentLabModelCapability,
      ) => ({
        ...bootstrap.agentLabConfig.resolveEndpoint(ref, capability),
        onUsage: (u: import('@weq/agentlab').AgentLabUsage) =>
          tokenUsage.record({
            ...u,
            ts: u.startedAt ?? Date.now(),
            scope: u.feature ?? 'other',
          }),
      });
      // 删除记录：哪些消息是 WeQ 删的 + 原始 40011/40012（恢复用），按账号落盘。
      const deletedMsgs = new DeletedMsgStore(
        join(userConfig.cacheDir(join('deleted', exportConfigId)), 'deleted.json'),
      );
      // 防撤回 service：既装 trigger，又是「读 weq_recall_log」的入口。先建好，
      // 供 MsgService 给消息打「撤回」标（明文直显 + 撤回者），同时进 services。
      const antiRecall: AntiRecallService = new AntiRecallService(
        session,
        platform,
        join(userConfig.cacheDir(join('anti_recall', exportConfigId)), 'config.json'),
        {
          archivePath: join(
            userConfig.cacheDir(join('anti_recall', exportConfigId)),
            'retained.db',
          ),
          messageWatch: state.liveMessageObservers.consumer(
            session,
            () => antiRecall.protection().enabled,
          ),
          onArchiveChanged: (message) => {
            if (getAppContext().account !== session) return;
            this.services?.unreadInfo.invalidateRecall(message.kind, message.conv);
            dbEventBus.emit('roaming', {
              session,
              kind: message.kind,
              conv: message.conv,
              messages: [message],
              ...(this.services?.qqClientSync?.isLiveEnabled() ? { recallPatch: true } : {}),
            } satisfies RoamingCacheChange);
          },
          onRecall: (event) => notifyRecall(session, event),
          onObservedRecall: (event) => observeInteractionRecall(session, event),
          notificationsEnabled: () => recallNotificationsEnabled(userConfig),
          preferences: sharedPreferencePersistence(
            userConfig,
            'antiRecall',
            join(userConfig.cacheDir(join('anti_recall', exportConfigId)), 'config.json'),
            ['enabled', 'method', 'mode', 'targets', 'notifyTargets'],
          ),
        },
      );
      // 打开账号就挂上撤回记录监听（拦到新撤回时按会话开关弹系统通知）。
      state.activeAntiRecall = antiRecall;
      antiRecall.startMonitor();
      // 商城表情：一个实例同时供 `emoji` 服务字段与 exportManager 的 marketpack
      // 解密下载依赖复用（避免两处各建一个、密钥/详情缓存不共享）。
      const emojiService = new EmojiService(
        session,
        platform,
        {
          nt: platform.native.ntHelper,
          resolvePid: resolveOnlinePid,
        },
        userConfig.cacheDir(join('favorite-emoji', exportConfigId)),
      );
      const favoriteImportFiles = new FileResourceService(
        session,
        platform,
        join(platform.appDataRoot(), 'config', 'accounts', exportConfigId, 'sent_files.json'),
      );
      // 内置表情补全：QQ 的 EmojiSystermResource 目录缺失时按需下 CDN 资源包。
      // 表情全账号通用，所以缓存不按账号分目录；资源浏览器与 weq-asset 协议
      // 都把它当作 QQ 目录之后的第二个查找根。
      const sysEmojiDownload = new SysEmojiDownloadService(
        session,
        platform,
        userConfig.cacheDir('sysemoji'),
        async (faceId) => {
          if (!fullModeAllowed(this, session)) return undefined;
          const item = await emojiService.onlineSystemFace(faceId);
          if (!item) return null;
          return { id: item.qSid, staticUrl: item.url ?? '', apngUrl: item.advUrl ?? '' };
        },
      );
      // 漫游消息缓存：聊天页「缺失消息」与导出「消息补全」共用同一实例 / 同一库，
      // 先建好再喂给 exportManager 的 messageBackfill dep（缓存命中 / 拉取复用）。
      const forwardMsgs = new ForwardMsgService(
        session,
        platform.native.ntHelper,
        resolveOnlinePid,
      );
      const gapHistory = new GapHistoryService(
        platform.native.ntHelper,
        session,
        () => {
          if (!fullModeAllowed(this, session))
            throw new Error('完全离线模式已开启，已停止漫游请求。');
          return resolveOnlinePid();
        },
        join(userConfig.cacheDir('roam-msg'), `${session.context.uin}.db`),
        deletedMsgs,
        antiRecall.archive,
      );
      groupInfo.setAnalysisCache(gapHistory);
      const guildDirect = new GuildDirectService(session);
      const msgs = new MsgService(
        session,
        deletedMsgs,
        antiRecall,
        undefined,
        undefined,
        undefined,
        (conv) => gapHistory.cachedTimeline('c2c', conv, 0, 0, 200, true),
      );
      const roamingBackfill = await createRoamingBackfill(
        userConfig,
        session,
        accountConfig,
        exportConfigId,
        msgs,
        gapHistory,
      );
      // 只捕获本账号的服务，不在查询时读取可能已切号的 this.services。
      const contentSearch = new ContentSearchStore(
        join(userConfig.cacheDir(join('content-search', exportConfigId)), 'observed.json'),
      );
      let generatedSources: GeneratedSearchSources | undefined;
      await dressInstall.prepareMessageRendering();
      const proxyReactions = new GroupReactionWatch(
        (group, seqs) => session.groupMsgs.listReactionStates(group, seqs),
        () => this.account === session,
      );
      const qqClientSync = new AccountQqSync({
        antiRecall,
        root: qqSyncRoot,
        path: join(
          platform.appDataRoot(),
          'config',
          'accounts',
          exportConfigId,
          'qq-client-sync.json',
        ),
        session,
        nt: platform.native.ntHelper,
        proxyEnabled: () => isQqSyncProxyEnabled(qqSyncRoot),
        enabled: () =>
          this.account === session && userConfig.getSetting('qqCapabilityMode') === 'complete',
        liveEnabled: () =>
          this.account === session && userConfig.getSetting('qqCapabilityMode') === 'complete',
        allowLiveMessage: (row) => !deletedMsgs.isHiddenCached(row),
        onLiveMessages: (messages) => {
          if (this.account !== session) return;
          const incoming = messages.filter((row) => row.senderUid !== session.selfUid);
          const statistics = overviewStatistics();
          if (statistics) {
            const self = { uid: session.selfUid, uin: session.context.uin };
            const at = Date.now();
            for (const row of incoming) statistics.receive(exportConfigId, self, row, at);
          }
          state.groupKeyword?.observeLiveText(incoming);
          const byConversation = new Map<string, LiveMessage[]>();
          for (const row of messages) {
            const key = `${row.kind}:${row.conv}`;
            const rows = byConversation.get(key);
            if (rows) rows.push(row);
            else byConversation.set(key, [row]);
          }
          for (const rows of byConversation.values()) {
            const { kind, conv, livePeer } = rows[rows.length - 1]!;
            this.services?.unreadInfo.observeLiveUnread(
              { chatType: kind === 'group' ? 2 : 1, uid: conv },
              rows.filter((row) => row.senderUid !== session.selfUid).map((row) => row.msgSeq),
            );
            dbEventBus.emit('roaming', {
              session,
              kind,
              conv,
              messages: rows.map(({ livePeer: _livePeer, ...row }) => row),
              live: true,
              livePeer,
            } satisfies RoamingCacheChange);
          }
          if (incoming.length && dbEventBus.listenerCount('live-message-notice')) {
            dbEventBus.emit('live-message-notice', {
              session,
              observedAt: Date.now(),
              messages: incoming.map((row) => ({
                row,
                groupKeyword: state.groupKeyword?.matchObservedLiveText(row),
              })),
            } satisfies LiveMessageNoticeBatch);
          }
        },
        onLiveUpdates: ({ reads, groups, reactions, interactions, business }) => {
          if (this.account !== session) return;
          this.services?.unreadInfo.observeProxyReads(reads);
          this.services?.interactionBadges.observeProxyConversations(interactions);
          for (const { groupCode, sequence } of reactions)
            proxyReactions.observe(groupCode, sequence);
          const at = Date.now();
          for (const { groupCode, directory } of groups)
            dbEventBus.emit('group-info-changed', { at, groupCode, directory });
          if (business.length)
            dbEventBus.emit('qq-live-business', session, {
              events: business,
            } satisfies QqLiveBusinessBatch);
        },
        onLiveClosed: () => {
          proxyReactions.clearPending();
          if (this.account === session) {
            this.services?.unreadInfo.clearProxyReads();
            this.services?.interactionBadges.clearProxyConversations();
            state.groupKeyword?.clearProxyMatches();
            dbEventBus.emit('qq-live-business', session, {
              disconnected: true,
            } satisfies QqLiveBusinessBatch);
          }
        },
        current: () => {
          const record = accountConfig.getRecord();
          return this.account === session &&
            !this.accountIsStatic &&
            fullModeAllowed(this, session) &&
            record?.qqOnline &&
            record.qqPid &&
            record.session?.pid === record.qqPid &&
            record.session.d2Key
            ? { pid: record.qqPid, key: record.session.d2Key }
            : null;
        },
      });
      setProxyMessageReadSharing(session, () => qqClientSync.isLiveEnabled());
      const unifiedSearch = new UnifiedSearchService(session, {
        searchMessageStates: (kind, conv, rows) => msgs.searchMessageStates(kind, conv, rows),
        searchContent: (category, keyword, limit, offset) =>
          searchAccountContent(
            contentSearch,
            guildDirect,
            category,
            keyword,
            limit,
            offset,
            String(session.context.uin),
          ),
        searchCollections: (keyword, limit, offset) =>
          collectionSvc.searchLocal(keyword, limit, offset),
        generatedSources: () => generatedSources,
        // 只读复用 QQ 搜索库；校验与交互查询在独立 worker 中运行。
        dataDir: userConfig.cacheDir(join('search-index', exportConfigId)),
        nt: platform.native.ntHelper,
        sourceSearchQuery: createSourceSearchQuery(),
        retireSearchIndex: createSearchIndexRetirement(
          userConfig.cacheDir(join('search-index', exportConfigId)),
        ),
      });
      this.services = {
        qqClientSync,
        proxyReactions,
        msgs,
        sentVoiceTranscripts: new SentVoiceTranscripts(
          join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'sent-voice-transcripts.json',
          ),
          msgs,
          session.selfUid ?? '',
          () => this.account === session,
        ),
        roamingBackfill,
        interactionBadges: new ConversationInteractionBadges(
          session,
          join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'interaction-badges.json',
          ),
          () =>
            this.account === session &&
            userConfig.getSharedPreference('client').showInteractionBadge === true,
          () => this.services?.unreadInfo,
        ),
        recentContacts: new RecentContactService(session, () => gapHistory.latestSent()),
        guildDirect,
        contentSearch,
        hiddenSessions: new HiddenSessionService(session),
        drafts: new DraftService(session),
        deletedSessions: new DeletedSessionService(session),
        officialAccount: new OfficialAccountService(session),
        serviceAccount: new ServiceAccountService(session),
        aiAssistant: new AiAssistantService(session),
        unreadInfo: new UnreadInfoService(
          session,
          {
            nt: platform.native.ntHelper,
            onAcknowledged: (target) => qqClientSync.read(target),
            resolvePid: () => {
              if (
                this.account !== session ||
                this.accountIsStatic ||
                !fullModeAllowed(this, session)
              )
                return null;
              const record = accountConfig.getRecord();
              if (
                !record?.qqOnline ||
                !record.qqPid ||
                record.session?.pid !== record.qqPid ||
                !record.session.a2 ||
                !record.session.d2 ||
                !record.session.d2Key ||
                !record.guid
              )
                return null;
              return record.qqPid;
            },
          },
          {
            statePath: join(
              platform.appDataRoot(),
              'config',
              'accounts',
              exportConfigId,
              'unread.json',
            ),
            unreadSentSequences: (ranges) => gapHistory.unreadSentSequences(ranges),
            recallArchive: antiRecall.archive,
          },
          createQqUnreadCountSource(platform.native.ntHelper, session.msgDbPath, () => {
            if (this.account !== session || this.accountIsStatic) return null;
            const record = accountConfig.getRecord();
            return record?.qqOnline ? (record.qqPid ?? null) : null;
          }),
        ),
        accountConfig,
        annualReport: new AnnualReportService(session, {
          pageCacheDirectory: join(userConfig.cacheDir('annual-report'), exportConfigId),
          preferences: userConfig.getSharedPreference('annualReport'),
          workerPath: resolveAnnualReportWorkerPath(),
          resolveDressNames: createDressNameResolver(dressInstall),
          qzone: createReportQzoneCapability(webQuery, session.context.uin, () => {
            const record = accountConfig.getRecord();
            return fullModeAllowed(this, session) && Boolean(record?.qqOnline && record.qqPid);
          }),
          resolveEmojiNames: async (ids) => {
            const entries = await emojiService.listSystemFaces();
            const byId = new Map(entries.map((entry) => [entry.id, entry.desc]));
            const out: Record<number, string> = {};
            for (const id of ids) {
              const desc = byId.get(id);
              if (desc) out[id] = desc;
            }
            return out;
          },
        }),
        forwardMsgs,
        groupInfo,
        buddyAnalytics: new BuddyAnalyticsService(session, gapHistory),
        groupNotify: new GroupNotifyService(session, {
          nt: platform.native.ntHelper,
          resolvePid: resolveOnlinePid,
        }),
        profile,
        msgSearch: new MsgSearchService(session, unifiedSearch),
        unifiedSearch,
        onlineStatus: new OnlineStatusService(
          session,
          { nt: platform.native.ntHelper, resolvePid: resolveOnlinePid },
          {
            uid: session.selfUid,
            uin: session.context.uin,
            isOnline: () => {
              const record = accountConfig.getRecord();
              return Boolean(record?.qqOnline && record.qqPid);
            },
          },
        ),
        collection: collectionSvc,
        redbag: redbagSvc,
        dressInstall,
        dressConversations: new DressConversationStore(
          join(platform.appDataRoot(), 'config', 'accounts', exportConfigId),
        ),
        msgDecoration: new MsgDecorationCacheService(dressInstall),
        fileSearch,
        mediaDownload,
        mediaUrl,
        fileAssistant: new FileAssistantService(session),
        emoji: emojiService,
        favoriteEmojiImport: new FavoriteEmojiImportSession(emojiService, favoriteImportFiles),
        agentLab: new AgentLabService(
          session,
          agentlabRoot,
          resolveAgentEndpoint,
          // Thing 1: 注入媒体/语音能力，蒸馏期补全表情包 + 转录语音。
          agentLabMedia(fileSearch, mediaDownload, session),
          tokenUsage,
          conversations,
          // 语音合成（克隆体发语音 / 语音克隆）：provider 从全局语音配置取。
          {
            service: bootstrap.tts,
            getProvider: (id: string) =>
              userConfig.getSetting('voiceTranscribe').ttsProviders.find((p) => p.id === id) ??
              null,
          },
        ),
        assistant: new AssistantService(
          agentlabRoot,
          resolveAgentEndpoint,
          tokenUsage,
          conversations,
          {
            // 内置工具 + 用户接入的外部 MCP 工具合并；外部列举是惰性异步的。
            specs: assistantToolSpecs,
            isReadOnly: isAssistantToolReadOnly,
            withConfig: (config, run) =>
              withExternalMcpConfiguration(config.mcpServers, () =>
                withImageTaskConfiguration(run),
              ),
            images: createAccountImagePort(session),
            // 内置 / 外部工具的路由统一在 runAssistantTool 里（run_js 沙箱的 callTool 也走它）。
            run: bindAccountTools(session, () => this.account, runAssistantTool),
            // 配置变更/启动时把外部 MCP 配置同步给 Hub（连接惰性建立）。
            syncExternalMcp: configureExternalMcp,
            // 写报告时随机抽一批「一言」候选，供模型挑一句做主题大字（多元化）。
            sampleHitokoto,
          },
          sharedPreferencePersistence(userConfig, 'assistant'),
        ),
        exportManager: new (await import('@weq/service')).ExportTaskManager(
          // 导出是唯一会用到损坏宽容的读取链路：分页真的报出损坏、且该账号已授权
          // 级别 ≥ 2 时，会从当前游标切到容错续读（见 `export/message_source`）。
          // 静态（导入目录）账号没有宽容服务，这里就是 `undefined` = 严格。
          new MsgService(session, undefined, undefined, exportSalvageSource(this.dbTolerance)),
          userConfig.cacheDir(join('export', exportConfigId)),
          {
            resumeResource: (request, context) => {
              const services = this.services;
              const current = () => {
                if (
                  !services ||
                  this.account !== session ||
                  this.services !== services ||
                  services.accountConfig.getRecord()?.configId !== exportConfigId
                )
                  throw new Error('导出所属账号或数据源已关闭。');
              };
              current();
              return runResumableExport(services!, request, context, current);
            },
            generatedResource: (ref) => {
              const services = this.services;
              if (
                this.account !== session ||
                !services ||
                services.accountConfig.getRecord()?.configId !== exportConfigId
              )
                throw new Error('生成资源所属账号已关闭。');
              return resolveGeneratedResource(ref, services);
            },
            exportSavePolicy: () => ({
              mode: userConfig.getSetting('exportSaveMode'),
              directory:
                userConfig.getSetting('exportSaveMode') === 'preset'
                  ? (userConfig.getSetting('defaultExportDir') ?? getHost().exportRoot)
                  : undefined,
            }),
            resolveSaveDirectory: (directory) => {
              const root = getHost().exportRoot;
              return root ? resolveExportSaveDirectory(root, directory) : directory;
            },
            // Cache-first avatar resolution for the 导出头像 option.
            guildDirect,
            avatarCache: bootstrap.avatarCache,
            avatarLocal: (uin, variant) =>
              new AvatarResourceService(session, platform).resolveByUinFile('user', uin, variant),
            // rkey-backed CDN image completion (媒体补全).
            mediaDownload,
            // OIDB video / file download URL resolver (媒体补全 视频/文件).
            mediaUrl,
            // Account user-data dir for locating on-disk media to copy.
            accountDir: metadata.dataDir ?? accountConfig.getRecord()?.dataDir,
            // Built-in system-emoji resource dir — HTML export copies the 小黄脸
            // face images used by the conversation into the bundle so they render.
            emojiDir: platform.emojiResourceDir(session.context.uin),
            // Platform-resolved nt_data (correct per-OS; linux has no `nt_qq`
            // middle segment). Preferred over deriving it from accountDir.
            ...(platform.ntDataDir(session.context.uin)
              ? { ntDataDir: platform.ntDataDir(session.context.uin)! }
              : {}),
            // SILK → WAV decode lives in the app (silk-wasm); load it lazily to
            // avoid a static import cycle with this module.
            decodeSilk: (silk: string, dest: string) =>
              import('../voice').then((m) => m.decodeSilkToFile(silk, dest)),
            // Voice → text transcription (shared closure; see transcribeSilk above).
            transcribe: transcribeSilk,
            voiceModelReady: voiceReady,
            // 在线转写（QQ 服务端 ASR）：导出前由 IPC arm 抓包会话，导出时优先走它，
            // 漏包 / 过期的语音由上面的本地模型补全。
            onlineTranscribe: onlineTranscriber.transcribeFor(String(session.context.uin)),
            // 图片文字识别（导出时自动 OCR）：本地 PP-OCR（onnxruntime 原生，住在
            // app 侧）+ 筛图 + 在线的 0xe07_0。三条都按需注入 —— 本地模型没下好时
            // 闭包会自己返回失败，导出阶段据此回退 / 记失败。
            ocrLocal: runLocalOcrFile,
            ocrFilter: runLocalOcrFilterFile,
            ocrPrefilterEnabled: () => userConfig.getSetting('ocr').prefilterEnabled,
            onlineOcr: onlineOcr.recognize,
            // 识别结果缓存：与灯箱 / MCP 共用同一份（内容寻址，`<缓存根>/ocr/`）。
            // 灯箱里识别过的图，导出直接命中；过期图（CDN 失效 + 本机没本体）也只有它还能出文字。
            ocrCache,
            ocrFilterModelId: () => resolveLocalOcrFilterModel()?.modelId ?? null,
            // 导出装扮：复用聊天页同一套 本地 bundle → nt_helper → protocol 链路。
            dressInstall,
            // ChatLab name / role / profile resolvers. The service export package
            // is account-agnostic, so the live account services are injected here.
            chatlab: {
              resolveGroupMembers: async (groupCode, uids) => {
                const members = await groupInfo.getMembersByUids(BigInt(groupCode), uids);
                const profiles = new Map(
                  (await profile.profilesByUids(uids).catch(() => [])).map((p) => [p.uid, p]),
                );
                return members.map((m) => ({
                  uid: m.uid,
                  uin: m.uin.toString(),
                  card: m.card,
                  nick: m.nick,
                  remark: profiles.get(m.uid)?.remark,
                  adminFlag: m.adminFlag,
                }));
              },
              groupMeta: async (groupCode) => {
                const detail = await groupInfo.getGroupDetail(BigInt(groupCode));
                return detail ? { name: detail.groupName, ownerUid: detail.ownerUid } : null;
              },
              resolveProfile: async (uid) => {
                const p = await profile.getProfile(uid);
                return p ? { uin: p.uin.toString(), nick: p.nick, remark: p.remark } : null;
              },
              self: async () => {
                const p = await profile.getSelfProfile();
                if (p) return { uid: p.uid, uin: p.uin.toString(), nick: p.nick };
                // No cached self profile — fall back to the session uin (uid
                // unknown; the c2c export uses uin as the platformId anyway).
                const uin = String(session.context.uin ?? '');
                return uin ? { uid: '', uin, nick: '' } : null;
              },
            },
            // 好友 QQ 空间说说导出：翻页拉取 + 评论/点赞补全能力（需在线 QQ）。
            qzone: {
              fetchAlbumPage: (uin, offset, signal) =>
                webQuery.getQzoneAlbumPage(uin, offset, signal),
              fetchAlbumPhotos: (uin, id, start, count) =>
                webQuery.getQzoneAlbumPhotos(uin, id, start, count),
              fetchAlbumVideo: (uin, id, key) => webQuery.getQzoneAlbumVideoUrl(uin, id, key),
              fetchPostDetail: (uin, tid, signal, captureRaw) =>
                webQuery.getQzonePostDetail(uin, tid, signal, captureRaw),
              fetchPostImages: (uin, tid, signal, captureRaw) =>
                webQuery.getQzonePostImages(uin, tid, signal, captureRaw),
              fetchMsgList: (uin, pos, num, signal, captureRaw) =>
                webQuery.getQzoneMsgList(uin, pos, num, captureRaw, signal),
              fetchInteractions: (uin, targets, signal, captureRaw) =>
                webQuery.getQzoneInteractions(uin, targets, signal, captureRaw),
              // 点赞权威源：动态页 HTML 偶发不渲染 user-list，空赞的帖子用
              // r.qzone qz_opcnt2 补一轮名单（导出时自动触发，失败则保留 HTML 结果）。
              fetchLikes: (uin, tid, signal) => webQuery.getQzoneLikes(uin, tid, signal),
              fetchLikesResult: (uin, tid, signal, captureRaw) =>
                webQuery.getQzoneLikesResult(uin, tid, signal, captureRaw),
            },
            // 联系人导出（好友 / 群成员）：本地资料库拉取，bigint 归一化为字符串。
            contacts: createContactsExportDeps(profile, groupInfo),
            // 收藏导出：翻页拉本地收藏并拍平为可序列化行（复用 IPC 的 wire 投影）。
            collection: {
              listCollections: async (limit, offset) => {
                const page = !fullModeAllowed(this, session)
                  ? await collectionSvc.listCollectionsFromDb(limit, offset)
                  : await collectionSvc.listCollections(limit, offset);
                return page.items.map(collectionItemToWire);
              },
              syncHistory: (signal) =>
                !fullModeAllowed(this, session)
                  ? Promise.reject(new Error('完全离线模式，不同步云端收藏历史。'))
                  : collectionSvc.syncNetworkHistory(signal),
              canFetchDetails: () =>
                fullModeAllowed(this, session) && accountConfig.getRecord()?.qqOnline === true,
              fetchDetails: async (cids, signal) => {
                if (!fullModeAllowed(this, session))
                  throw new Error('完全离线模式，不请求云端收藏详情。');
                const details = await collectionSvc.fetchDetails(cids, { signal });
                return details.map((detail) => collectionDetailToWire(detail.cid, detail.content));
              },
              historySummary: () => collectionSvc.collectionHistorySummary(),
              writeHistorySnapshot: (path) => collectionSvc.writeCollectionHistorySnapshot(path),
              writeDetailSnapshot: (path) => collectionSvc.writeCollectionDetailSnapshot(path),
              downloadOriginalFiles: (cid, signal) => {
                if (!fullModeAllowed(this, session) || accountConfig.getRecord()?.qqOnline !== true)
                  throw new Error('离线时不请求收藏附件。');
                return collectionSvc.downloadExportMedia(cid, signal);
              },
              exportCachedMedia: (cid, directory, signal) =>
                collectionSvc.exportCachedMedia(cid, directory, signal),
            },
            // 商城表情批量下载：桥接 EmojiService 的解密链（详情 / 密钥 / 解密图片路径）。
            marketpack: {
              getPackDetail: (id) => emojiService.getMarketPackDetail(id),
              getPackKey: (id) => emojiService.getMarketPackKey(id),
              getPackImagePath: (id, hash, key) => emojiService.getMarketPackImage(id, hash, key),
            },
            // 导出表情包：桥接 EmojiService（收藏表）+ 平台表情目录（本地扫描）+
            // 通用流式下载（CDN 补全缺失的原图）。两条来源策略在 service 层区分。
            emojipack: {
              listOwnItems: async () => {
                const rows = await emojiService.listFavEmojiRows();
                return collectOwnItems(rows, platform.personalEmojiDir(session.context.uin));
              },
              listReceivedItems: () =>
                collectReceivedItems(platform.emojiRecvDir(session.context.uin)),
              downloadImage: async (url, dest, signal) => {
                const r = await downloadUrlToFile(url, dest, {
                  signal,
                  expectedKind: 'image',
                });
                return r.ok;
              },
            },
            // 商城表情单张贴图解析：HTML 导出把会话用到的商城表情归类进「QQ系统表情」
            // 资源、复制进 bundle 时用它取本地解密路径（weq 缓存 → QQ 本地 → CDN）。
            marketFace: (pack, hash, localOnly) =>
              emojiService.getMarketFace(pack, hash, localOnly),
            marketFaceVariants: (pack, hash) => emojiService.localMarketFaceVariants(pack, hash),
            // 消息补全：与聊天页共用漫游缓存与拉取能力（在线 QQ + 非完全离线模式）。
            messageBackfill: gapHistory,
            exportAccountUin: session.context.uin,
            fetchForward: (resId) => forwardMsgs.fetchForExport(resId),
            // 漫游缓存元素回退：补全消息不在本地 msg 表，导出下载按 msgId 定位媒体元素。
            gapHistory,
          },
        ),
        dbDecrypt: new DbDecryptService(session, platform),
        dbExplorer: new DbExplorerService(session, platform),
        antiRecall,
        // 意图感知：api 引擎复用 agentlab provider 端点解析；本地 Laya 引擎的
        // 端口由 intent_sense/bridge.ts 提供（worker 启动后 ready 才为 true）。
        intentSense: new IntentSenseService(
          session,
          userConfig.cacheDir(join('intent_sense', exportConfigId)),
          {
            preferences: sharedPreferencePersistence(
              userConfig,
              'intent',
              join(userConfig.cacheDir(join('intent_sense', exportConfigId)), 'config.json'),
              ['conversationOverrides'],
            ),
            resolveEndpoint: resolveAgentEndpoint,
            images: createAccountImagePort(session),
            localEngine: getActiveIntentSenseLocalEngine(),
            legacyLocalModelId: userConfig.getLocalModelId('intent'),
            gapHistory,
            msgs,
            deletedMsgs,
          },
        ),
        avatarResource: new AvatarResourceService(session, platform),
        sysEmoji: new SysEmojiResourceService(session, platform, () => sysEmojiDownload.root()),
        sysEmojiDownload,
        marketEmoji: new MarketEmojiResourceService(session, platform),
        customEmoji: new CustomEmojiResourceService(session, platform),
        relatedEmoji: new RelatedEmojiResourceService(session, platform),
        memeSuggest: new MemeSuggestService(platform.native.ntHelper, resolveOnlinePid),
        fileResource: favoriteImportFiles,
        mediaResource: new MediaResourceService(session, platform),
        composeImage: new ComposeImageService(session, platform),
        resourceCleanup: new ResourceCleanupService(session, platform),
        webQuery,
        mail: new QQMailService(
          platform.native.ntHelper,
          String(session.context.uin),
          () => {
            const record = accountConfig.getRecord();
            return fullModeAllowed(this, session) && record?.qqOnline
              ? (record.qqPid ?? null)
              : null;
          },
          {
            notificationsEnabled:
              userConfig.getSetting('notificationEvents').mail.banner ||
              userConfig.getSetting('notificationEvents').mail.system,
            allowOnline: () => fullModeAllowed(this, session),
            onNotice: (notice) => notifyMail(session, notice),
            onRead: (mailIds) => webNotice(session, { kind: 'mail-read', mailIds }),
            onAllRead: async (confirm) => {
              const { markMailReminderRead } = await import('../mail_read_state');
              await markMailReminderRead(session, confirm);
            },
          },
        ),
        groupAlbumMedia: new GroupAlbumMediaService(
          platform.native.ntHelper,
          session,
          resolveOnlinePid,
        ),
        gapHistory,
        groupFile: new GroupFileService(
          platform.native.ntHelper,
          session,
          resolveOnlinePid,
          (groupId) => groupInfo.operationContext(groupId),
          join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'group-file-transfers.json',
          ),
        ),
        peerStats: new PeerStatsService(platform.native.ntHelper, session, resolveOnlinePid),
        peerDress: new PeerDressService(platform.native.ntHelper, resolveOnlinePid),
        profileExtras: new ProfileExtrasService(
          platform.native.ntHelper,
          session.context.uin,
          () => {
            if (this.account !== session) throw new Error('账号已切换，请重新读取资料');
            return resolveOnlinePid();
          },
        ),
        qqShow: new ChatQqShowService({
          storePath: join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'qqshow.json',
          ),
          ttlMinutes: () => userConfig.getSetting('qqShowCacheMinutes'),
          isOnline: () => {
            const record = accountConfig.getRecord();
            return fullModeAllowed(this, session) && Boolean(record?.qqOnline && record.qqPid);
          },
          fetchShow: (uin) =>
            new PeerStatsService(platform.native.ntHelper, session, resolveOnlinePid).getQqShow(
              uin,
            ),
        }),
        showEmojiCatalog: createShowEmojiCatalog(),
        customEmojiRecent: new CustomEmojiRecentService({
          storePath: join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'custom_emoji_recent.json',
          ),
        }),
        chatImageOcr: new ChatImageOcrService(platform.native.ntHelper, session, resolveOnlinePid),
        flashTransfer: new FlashTransferService(
          platform.native.ntHelper,
          session,
          resolveOnlinePid,
        ),
        messageSend: new MessageSendService(
          platform.native.ntHelper,
          session,
          () => {
            if (getAppContext().account !== session) throw new Error('账号已切换，请重新发送。');
            return resolveOnlinePid();
          },
          // 商城表情包的密钥解析：发 mface 时把空 encryptKey 补上（同 getMarketPackKey）。
          (packId) => emojiService.getMarketPackKey(packId).then((key) => key?.key ?? null),
          async (message) => {
            await gapHistory.retainForBatch([message]);
            if (getAppContext().account !== session) return;
            this.services?.unreadInfo.invalidateSent(message.kind, message.conv);
            this.services?.qqClientSync?.sent(message);
            dbEventBus.emit('roaming', {
              session,
              kind: message.kind,
              conv: message.conv,
              messages: [message],
            } satisfies RoamingCacheChange);
          },
          () => accountConfig.getRecord()?.homeDress?.fontId,
          () => userConfig.getSetting('defaultMessageFont') === 'account',
          () => accountConfig.getRecord()?.homeDress?.bubbleId,
          mediaDownload,
          (groupId, uploadFile) => groupInfo.assertCanSend(groupId, uploadFile),
          () => {
            const { choice } = userConfig.getSetting('composerFont');
            const dress = userConfig.getSharedPreference('dress');
            const itemId = typeof choice === 'number' ? choice : dress.activeFont;
            return itemId !== undefined && dress.installedFonts?.includes(itemId)
              ? itemId
              : undefined;
          },
          () => {
            return (
              developmentDressToolsEnabled() &&
              userConfig.getSetting('composerFont').choice !== 'default'
            );
          },
          () => emojiService.listSystemFaces(),
          (identity) => overviewStatistics()?.send(exportConfigId, identity),
          () => (userConfig.getSetting('composerFont').size === 'mixed' ? 'mixed' : 'none'),
          (token, name, size, path) =>
            favoriteImportFiles.rememberSentFile(token, name, size, path),
          (entry) => gapHistory.retainSentFile(entry),
        ),
        interaction: new InteractionService(platform.native.ntHelper, session, resolveOnlinePid),
        groupModeration: new GroupModerationService(
          platform.native.ntHelper,
          resolveOnlinePid,
          (action, groupId, uid, sequence, random) =>
            groupInfo.assertOperation(action, groupId, uid, sequence, random),
        ),
        groupGift: new GroupGiftService(platform.native.ntHelper, resolveOnlinePid),
        locationShare: new LocationShareService(platform.native.ntHelper, resolveOnlinePid),
        accountWrite: new AccountWriteService(
          platform.native.ntHelper,
          {
            uin: session.context.uin,
            selfUid: session.selfUid,
            getBuddy: (uid) => session.buddies.getBuddy(uid),
            listCategories: () => session.categories.listCategories(),
            clientVersion: async () => {
              const client = await resolveSsoClientSnapshot(
                platform.native.ntHelper,
                platform,
                resolveOnlinePid(),
                {
                  uin: session.context.uin,
                  uid: session.selfUid,
                  guid: accountConfig.getRecord()?.guid ?? '',
                },
              );
              if (!client.identity.clientVersion) throw new Error('当前 QQ 版本信息不完整');
              return client.identity.clientVersion;
            },
          },
          () => {
            if (this.account !== session) throw new Error('账号已切换，请重新打开操作');
            return resolveOnlinePid();
          },
        ),
        flashTransferFiles: new FlashTransferFilesService(userConfig.cacheDir('flash')),
        lbs: new LbsService(),
      };
      this.services.contactDirectory = new ContactDirectoryRuntime(
        this.services,
        session,
        userConfig.cacheDir(join('contacts', exportConfigId, session.context.uin)),
        state.dbWatch,
        () => fullModeAllowed(this, session) && Boolean(accountConfig.getRecord()?.qqOnline),
        () => this.account === session,
        exportConfigId,
        undefined,
        undefined,
        platform.appDataRoot(),
      );
      this.services.contactDirectory.history.setAvatarReader(
        async (url) => (await bootstrap.avatarCache.getLocal(url, 'avatar'))?.data ?? null,
      );
      generatedSources = { agentLab: this.services.agentLab, assistant: this.services.assistant };
      // Scheduled export manager — fires saved templates through the export
      // manager on a single setTimeout wake. Per-account cache mirrors the
      // export manager's isolation (see exportConfigId above). The online
      // check reads the live record at fire-time only. Held on `ctx` (not on
      // `services`) so the services object literal can stay simple and the
      // scheduler's lifecycle is independent.
      const exportManager = this.services.exportManager;
      this.scheduler = new (await import('@weq/service')).ExportScheduler(
        userConfig.cacheDir(join('export', exportConfigId)),
        {
          taskManager: exportManager,
          onCompletedBatch: (taskIds) =>
            archiveScheduledExportBatch(
              platform.appDataRoot(),
              exportConfigId,
              exportManager,
              taskIds,
            ),
          isOnline: () => {
            const r = accountConfig.getRecord();
            return fullModeAllowed(this, session) && Boolean(r?.qqOnline && r?.qqPid);
          },
        },
      );
      // Persist credentials + metadata, keyed by data directory. Must run
      // before the monitor starts so its patches land on an existing record.
      accountConfig.save(metadata);
      await accountConfig.refreshDisplayName();
      const mail = this.services.mail;
      mail.startBackground({
        notifications:
          userConfig.getSetting('notificationEvents').mail.banner ||
          userConfig.getSetting('notificationEvents').mail.system,
        showUnread: accountConfig.getRecord()?.mailShowUnread ?? true,
        pollIntervalMinutes: accountConfig.getRecord()?.mailPollIntervalMinutes,
      });

      // 后台登录/pid 监视器实时检查本来源有效运行态，包含自动策略和显式手动请求；
      // 凭据采集在下次轮询生效，不用重新打开账号，也不能复用已失活的会话。
      state.accountMonitor = new AccountMonitorService(
        session,
        platform,
        accountConfig,
        () => fullModeAllowed(this, session),
        bootstrap.attachHook,
        // 首次抓到快照时准备 QQ 同款装扮资源，只加入已装，不自动使用。
        async (dress) => {
          await dressInstall.syncFromQq(dress);
          // 同步比首屏那次 getState 晚几秒，不推前端会一直显示旧清单。
          emitDressChanged();
        },
        () => {
          if (platform.kind === 'darwin') {
            state.signerWarmup = warmupSelectedSigner(
              platform,
              session.context.uin,
              () => this.account === session && fullModeAllowed(this, session),
            );
          }
          accountEventBus.emit('onlineCredentialsReady', { at: Date.now() });
          mail.credentialsAvailable();
          startAccountOneBot(this, session);
        },
        () => accountEventBus.emit('groupJoinEffectsChanged'),
        (pid, clientKey) =>
          webQuery.primeSkey(pid, clientKey).then(() => state.vipBadge?.webCredentialsReady()),
        () => {
          const mode = userConfig.getSetting('qqCapabilityMode');
          return (
            (mode === 'read-only' || mode === 'local') &&
            userConfig.getSetting('ptLoginCredentialsEnabled')
          );
        },
        (pid) => webQuery.primeSkey(pid).then(() => state.vipBadge?.webCredentialsReady()),
        webQuery.credentialProvider,
      );
      state.accountMonitor.start();

      // 顶栏会员徽标：登录 seed 的 vip p_skey 立刻试一次；之后 AccountMonitor
      // 每次登记好 SSO 会话都会发 `onlineCredentialsReady`（QQ 后上线 / 重启换
      // pid），由这里再换活票刷新。
      state.vipBadge = new VipBadgeService(
        String(session.context.uin),
        platform.native.ntHelper,
        accountConfig,
        () => {
          const readyPid = state.accountMonitor?.credentialsReadyPid;
          if (readyPid) return readyPid;
          const record = accountConfig.getRecord();
          const mode = userConfig.getSetting('qqCapabilityMode');
          return (mode === 'read-only' || mode === 'local') &&
            userConfig.getSetting('ptLoginCredentialsEnabled') &&
            record?.qqOnline
            ? (record.qqPid ?? null)
            : null;
        },
        (handler) => {
          accountEventBus.on('onlineCredentialsReady', handler);
          return () => accountEventBus.off('onlineCredentialsReady', handler);
        },
        () => accountEventBus.emit('vipChanged', { at: Date.now() }),
        () => this.account === session,
        webQuery.credentialProvider,
      );
      state.vipBadge.start();

      logger.info('opened account session', {
        event: 'open-account-success',
        dataSource: 'local-qq',
        durationMs: Math.round(performance.now() - openedAt),
        accountUin: session.context.uin,
        dataDir: metadata.dataDir ?? null,
      });
      overviewStatistics()?.startSource(exportConfigId);

      // Watch this account's nt_msg.db only when 实时消息 is enabled. Toggling
      // it later is handled live by `applyRealtime` (no re-open needed).
      if (userConfig.getSetting('realtimeEnabled')) {
        mountDbWatch(session);
      }
      if (this.services && this.bootstrap) {
        autoOcrController.start(session, this.services, this.bootstrap, platform);
      }
      // SSE 推送监听同一份 nt_msg.db，随账号打开按配置启动/停用。
      void this.applySsePush(userConfig.getSetting('ssePush'));
      // 群关键词提醒同样监听 nt_msg.db，但与 SSE 无关 —— 只要账号打开就挂上，
      // SSE 未开启也要提醒（产品要求）。
      void this.applyGroupKeyword(accountConfig.getGroupKeywordRules());

      // Warm the local search index in the background (never blocks the UI):
      // messages that arrived while WeQ was closed are caught up here, so the
      // index is already fresh when the user runs their first search.
      const searchService = this.services?.unifiedSearch;
      if (searchService) {
        void searchService.ensureIndexes().catch((error) => {
          logger.error('failed to warm search index on account open', {
            event: 'search-index-warm-failed',
            ...logErrorContext(error),
          });
        });
      }

      // 年度报告的可用年份也在打开账号时扫好：两条 DISTINCT 日期列的轻查询，
      // 提前算完让报告目录「打开即出」。结果缓存在 service 里（按 dataRevision），
      // 失败只记日志 —— 打开报告时会自然重试，不该连累进入账号。
      const annualReport = this.services?.annualReport;
      if (annualReport) {
        void annualReport.getAvailableYears().catch((error) => {
          logger.error('failed to warm annual report years on account open', {
            event: 'annual-report-years-warm-failed',
            ...logErrorContext(error),
          });
        });
      }

      // 年度报告第一页要用的两个派生索引也在这里后台补齐。延迟一点再动手，
      // 细节与取舍见 warmAnnualReportIndex 的注释。
      warmAnnualReportIndex(this, session, platform);

      // MCP server is account-bound: only listen while an account is open.
      // Start it now if enabled; live toggling is handled by `applyMcp`.
      startConfiguredMcp();

      startAccountOneBot(this, session);

      // WeQ 助手 is account-bound too: ensure the fabricated conversation exists
      // + start the loopback server when enabled. Live toggling → applyWeqAssistant.
      const weq = userConfig.getSetting('weqAssistant');
      if (weq.enabled) {
        void this.applyWeqAssistant(weq).catch((error) => {
          logger.error('failed to start weq assistant on account open', {
            event: 'weq-start-failed',
            port: weq.port,
            ...logErrorContext(error),
          });
        });
      }
      // No health check at open — it now runs lazily, only if a real query
      // later fails in a way that looks like corruption (see the openAccount
      // callback above).
    },
    async setStaticAccount(
      dirPath: string,
      selfPreview: { uin: string; uid?: string; displayName: string; avatarUrl: string },
      options: {
        dbKey?: string;
        algos?: Record<string, import('@weq/native').DatabaseAlgorithms>;
        mobile?: boolean;
      } = {},
    ): Promise<void> {
      const backup = await resolveBackupLocation(dirPath);
      if (!backup) throw new Error('未找到 QQ 账号数据库目录');
      if (this.platform && qqDatabaseReadOnly())
        applyNativeQqReadOnly(this.platform, userConfig, true, backup.dbDir);
      const openedAt = performance.now();
      retireFullModeSource(this);
      dirPath = backup.dbDir;
      cancelAnnualReportWarmup();
      invalidateAccountTools(this.account);
      cancelAssistantRuns();
      this.services?.assistant.cancelPendingTitles();
      logger.info('opening static account session', {
        event: 'open-static-account-start',
        accountUin: selfPreview.uin,
        dirPath,
      });
      state.dbHealthCheckSeq += 1;
      state.accountMonitor?.stop();
      state.accountMonitor = null;
      stopVipBadge();
      await shutdownAccountOneBot(this);
      void stopMcpServer();
      setWeqStats(null); // drop the 群数据周报 snapshot so it can't leak across accounts
      void disposeExternalMcp();
      this.services?.roamingBackfill.dispose();
      void this.services?.favoriteEmojiImport.dispose();
      this.services?.mail.dispose();
      this.services?.annualReport.dispose();
      this.services?.unifiedSearch.dispose();
      this.services?.mediaResource?.dispose();
      await this.services?.agentLab.close();
      await this.services?.unreadInfo.dispose();
      await this.services?.qqClientSync?.dispose();
      await this.services?.sentVoiceTranscripts?.dispose();
      await this.services?.antiRecall.dispose();
      this.services?.interactionBadges.dispose();
      await waitForUnreadWrites();
      await this.services?.contactDirectory?.dispose();
      this.account?.dispose();
      unmountDbWatch();
      state.ssePush?.stop();
      state.ssePush = null;
      unmountGroupKeyword();
      unmountAntiRecallMonitor();
      autoOcrController.dispose();
      this.scheduler?.stop();
      this.scheduler = null;

      // Seed uin→uid BEFORE anything resolves a path: on linux the account
      // directory is `nt_qq_<md5(md5(uid)+"nt_kernel")>`, so without this
      // `isQqLoggedIn` below can never resolve.
      const selfUid = selfPreview.uid ?? '';
      if (selfUid) rememberAccountUid(selfPreview.uin, selfUid);

      // 静态（导入目录）账号同样是"一个账号"，所以它有**自己**的宽容配置与账本：
      // 按 `(uin, dirPath)` 与在线会话分开存。以前这里不赋值，`dbTolerance` 会留着上一个
      // 账号的实例 —— 静态账号的导出会静默沿用别人的授权，设置页显示的也是别人那一份。
      // 级别默认 0（严格），所以不授权即与今天逐字节相同。
      const dbTolerance = new DbToleranceService();
      this.dbTolerance = dbTolerance;

      // Static (backup) accounts are offline snapshots, not the live QQ
      // database — no corruption watch is wired (no health check is ever
      // triggered). 宽容（salvage）是另一回事：它由用户显式授权，这里照旧接上。
      const session = await openStaticAccount(platform, {
        dirPath,
        self: {
          uin: selfPreview.uin,
          nick: selfPreview.displayName,
          avatarUrl: selfPreview.avatarUrl,
          uid: selfUid,
        },
        ...(options.dbKey ? { dbKey: options.dbKey } : {}),
        ...(options.algos ? { algos: options.algos } : {}),
        // 读取级别的实时来源 + 每次降级的落盘出口。级别为 0 时包装是纯透传。
        salvage: {
          level: () => dbTolerance.level,
          onEntry: (entry) => dbTolerance.recordLedgerEntry(entry),
        },
      });
      this.account = session;
      accountCacheRoots.set(this, userConfig.cacheBaseDir());

      const accountConfig = new AccountConfigService(session, platform.appDataRoot(), userConfig);
      const exportConfigId = accountConfigId(session.context.uin, dirPath);

      const staticPlatform = withResourceRoots(platform, () => backupResourceRoots(backup));
      this.resourcePlatform = staticPlatform;
      this.accountIsStatic = true;
      this.accountIsAndroidBackup = options.mobile ?? false;
      const dataSource = this.accountIsAndroidBackup ? 'mobile-backup' : 'desktop-backup';
      updateRuntimeDiagnostics('dataSource', dataSource);

      // A same-account QQ may be running even though our databases came from
      // elsewhere. The monitor (started at the end) records its pid, so this
      // resolves lazily per call — going online mid-session needs no reopen.
      const livePid = (): number => {
        if (!fullModeAllowed(this, session)) throw new Error('本次运行尚未启用 QQ 在线能力。');
        const pid = accountConfig.getRecord()?.qqPid;
        if (!pid) {
          throw new Error('QQ 未在线（静态账号需登录同一账号的 QQ 客户端后才能使用在线功能）。');
        }
        return pid;
      };

      const mediaDownload = new MediaDownloadService(
        accountConfig,
        userConfig.cacheDir('media'),
        bootstrap.externalRkey,
        () => fullModeAllowed(this, session),
      );
      /** 识别结果缓存（同上：与灯箱 / MCP 共用一份，见 `common/ocr_cache.ts`）。 */
      const ocrCache = ocrCacheFor(userConfig.cacheDir('ocr'));
      const mediaUrl = new MediaUrlService(platform.native.ntHelper, session, livePid);
      // 同账号 QQ 在线时「好友空间导出」可用；离线则 livePid 抛错，优雅失败。
      // 登录票据同 seed 流程（见上面的 WebQueryService 注释）。
      const webQuery = new WebQueryService(
        platform.native.ntHelper,
        session,
        livePid,
        accountConfig.getRecord()?.loginPskey,
        (domain) => accountConfig.clearLoginPskey(domain),
        {
          getCapabilityMode: () => userConfig.getSetting('qqCapabilityMode'),
          isPtLoginEnabled: () => userConfig.getSetting('ptLoginCredentialsEnabled'),
          resolveClientKey: () => accountConfig.getRecord()?.clientKey,
          resolvePid: () => {
            const record = accountConfig.getRecord();
            return record?.qqOnline ? (record.qqPid ?? 0) : 0;
          },
        },
      );
      // 静态账号默认离线：在线写操作会通过 `livePid` 抛错，读路径回退本地库。
      const groupInfo = new GroupInfoService(session);
      groupInfo.setWebQueryService(webQuery);
      groupInfo.setOperationGuard(() => {
        if (this.account !== session) throw new Error('账号或数据源已切换，请重新操作');
      });
      const profile = new ProfileService(session);
      // 收藏服务：离线时拿不到 p_skey → 自动回退 collection.db。
      const collectionSvc = new CollectionService(
        platform.native.ntHelper,
        session,
        livePid,
        userConfig.cacheDir(join('collection-history', exportConfigId)),
        webQuery.credentialProvider,
      );
      // 红包领取明细：静态账号下 onlinePid 会抛错，前端会先拦（需要在线注入）。
      const redbagSvc = new RedBagService(
        platform.native.ntHelper,
        session,
        livePid,
        webQuery.credentialProvider,
      );
      // 个性装扮：新架构（cache/config 分离），静态账号也走全局共享缓存。
      // 迁移旧数据（如果存在旧 manifest.json）。
      const legacyDressDir = userConfig.cacheDir(join('dress', exportConfigId));
      const dressConfigDir = userConfig.sharedAppearanceDir();
      const sharedDressCache = userConfig.cacheDir('dress_shared');
      migrateDressData(
        legacyDressDir,
        sharedDressCache,
        new DressConfigService(join(platform.appDataRoot(), 'config', 'accounts', exportConfigId)),
      );
      userConfig.migrateSharedAccountPreferences(exportConfigId);
      // 创建新的装扮服务。
      const dressInstall = createDressService(
        platform.native.ntHelper,
        platform.native.ntHelper,
        dressConfigDir,
        sharedDressCache,
        livePid,
        sharedPreferencePersistence(userConfig, 'dress'),
      );
      // 升级后的自愈：与在线路径同一套（静态账号也该看到新产物）。
      void dressInstall.refreshDerived().then((refreshed) => {
        if (refreshed > 0) emitDressChanged();
        // 全量字体体检：与在线路径同一套（静态账号也该看到洗干净后的产物）。
        return dressInstall.sweepFontCache().then((repaired) => {
          if (repaired > 0) emitDressChanged();
        });
      });
      const fileSearch = new FileSearchService(session, staticPlatform);
      const agentlabRoot = userConfig.cacheDir(join('agentlab', exportConfigId));
      const tokenUsage = bootstrap.apiUsage;
      const conversations = new ConversationStore(join(agentlabRoot, 'conversations.json'));
      const resolveAgentEndpoint = (
        ref: import('@weq/agentlab').AgentLabModelSelection,
        capability?: import('@weq/agentlab').AgentLabModelCapability,
      ) => ({
        ...bootstrap.agentLabConfig.resolveEndpoint(ref, capability),
        onUsage: (u: import('@weq/agentlab').AgentLabUsage) =>
          tokenUsage.record({
            ...u,
            ts: u.startedAt ?? Date.now(),
            scope: u.feature ?? 'other',
          }),
      });
      // 删除记录：与在线会话同一份存储（按 exportConfigId 落盘），静态账号也可删/恢复。
      const deletedMsgs = new DeletedMsgStore(
        join(userConfig.cacheDir(join('deleted', exportConfigId)), 'deleted.json'),
      );
      // 防撤回 service：PC 快照是死库，trigger 拦不到任何东西，路由层会拒绝开启。
      // 手机备份（mobile=true）的备份目录可写，trigger 有意义，路由层放行。
      const antiRecall = new AntiRecallService(
        session,
        staticPlatform,
        join(userConfig.cacheDir(join('anti_recall', exportConfigId)), 'config.json'),
        {
          readOnly: !this.accountIsAndroidBackup,
          offline: true,
          onRecall: (event) => notifyRecall(session, event),
          onObservedRecall: (event) => observeInteractionRecall(session, event),
          notificationsEnabled: () => recallNotificationsEnabled(userConfig),
          preferences: sharedPreferencePersistence(
            userConfig,
            'antiRecall',
            join(userConfig.cacheDir(join('anti_recall', exportConfigId)), 'config.json'),
            ['enabled', 'method', 'mode', 'targets', 'notifyTargets'],
          ),
        },
      );

      // 商城表情：一个实例同时供 `emoji` 服务字段与 exportManager 的 marketpack
      // 解密下载依赖复用（避免两处各建一个、密钥/详情缓存不共享）。
      const emojiService = new EmojiService(
        session,
        staticPlatform,
        undefined,
        userConfig.cacheDir(join('favorite-emoji', exportConfigId)),
      );
      const favoriteImportFiles = new FileResourceService(
        session,
        staticPlatform,
        join(platform.appDataRoot(), 'config', 'accounts', exportConfigId, 'sent_files.json'),
      );
      // 内置表情补全：QQ 的 EmojiSystermResource 目录缺失时按需下 CDN 资源包。
      // 表情全账号通用，所以缓存不按账号分目录；资源浏览器与 weq-asset 协议
      // 都把它当作 QQ 目录之后的第二个查找根。
      const sysEmojiDownload = new SysEmojiDownloadService(
        session,
        staticPlatform,
        userConfig.cacheDir('sysemoji'),
      );
      // 漫游消息缓存：聊天页「缺失消息」与导出「消息补全」共用同一实例 / 同一库
      // （静态账号需要同一账号的 QQ 在线时才能拉取，与聊天页一致）。
      const forwardMsgs = new ForwardMsgService(session, platform.native.ntHelper, livePid);
      const gapHistory = new GapHistoryService(
        platform.native.ntHelper,
        session,
        () => {
          if (!fullModeAllowed(this, session))
            throw new Error('完全离线模式已开启，已停止漫游请求。');
          return livePid();
        },
        join(userConfig.cacheDir('roam-msg'), `${session.context.uin}.db`),
        deletedMsgs,
      );
      groupInfo.setAnalysisCache(gapHistory);
      const guildDirect = new GuildDirectService(session);
      const msgs = new MsgService(
        session,
        deletedMsgs,
        antiRecall,
        undefined,
        undefined,
        undefined,
        (conv) => gapHistory.cachedTimeline('c2c', conv, 0, 0, 200, true),
      );
      const roamingBackfill = await createRoamingBackfill(
        userConfig,
        session,
        accountConfig,
        exportConfigId,
        msgs,
        gapHistory,
      );
      const contentSearch = new ContentSearchStore(
        join(userConfig.cacheDir(join('content-search', exportConfigId)), 'observed.json'),
      );
      let generatedSources: GeneratedSearchSources | undefined;
      await dressInstall.prepareMessageRendering();
      const unifiedSearch = new UnifiedSearchService(session, {
        searchMessageStates: (kind, conv, rows) => msgs.searchMessageStates(kind, conv, rows),
        searchContent: (category, keyword, limit, offset) =>
          searchAccountContent(
            contentSearch,
            guildDirect,
            category,
            keyword,
            limit,
            offset,
            String(session.context.uin),
          ),
        searchCollections: (keyword, limit, offset) =>
          collectionSvc.searchLocal(keyword, limit, offset),
        generatedSources: () => generatedSources,
        // 只读复用 QQ 搜索库；校验与交互查询在独立 worker 中运行。
        dataDir: userConfig.cacheDir(join('search-index', exportConfigId)),
        nt: platform.native.ntHelper,
        sourceSearchQuery: createSourceSearchQuery(),
        retireSearchIndex: createSearchIndexRetirement(
          userConfig.cacheDir(join('search-index', exportConfigId)),
        ),
      });
      this.services = {
        msgs,
        roamingBackfill,
        interactionBadges: new ConversationInteractionBadges(
          session,
          join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'interaction-badges.json',
          ),
          () =>
            this.account === session &&
            userConfig.getSharedPreference('client').showInteractionBadge === true,
          () => this.services?.unreadInfo,
        ),
        recentContacts: new RecentContactService(session, () => gapHistory.latestSent()),
        guildDirect,
        contentSearch,
        hiddenSessions: new HiddenSessionService(session),
        drafts: new DraftService(session),
        deletedSessions: new DeletedSessionService(session),
        officialAccount: new OfficialAccountService(session),
        serviceAccount: new ServiceAccountService(session),
        aiAssistant: new AiAssistantService(session),
        unreadInfo: new UnreadInfoService(session, undefined, {
          statePath: join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'unread.json',
          ),
          readOnly: !this.accountIsAndroidBackup,
          unreadSentSequences: (ranges) => gapHistory.unreadSentSequences(ranges),
        }),
        accountConfig,
        annualReport: new AnnualReportService(session, {
          pageCacheDirectory: join(userConfig.cacheDir('annual-report'), exportConfigId),
          preferences: userConfig.getSharedPreference('annualReport'),
          workerPath: resolveAnnualReportWorkerPath(),
          resolveDressNames: createDressNameResolver(dressInstall),
          qzone: createReportQzoneCapability(webQuery, session.context.uin, () => {
            const record = accountConfig.getRecord();
            return fullModeAllowed(this, session) && Boolean(record?.qqOnline && record.qqPid);
          }),
          resolveEmojiNames: async (ids) => {
            const entries = await emojiService.listSystemFaces();
            const byId = new Map(entries.map((entry) => [entry.id, entry.desc]));
            const out: Record<number, string> = {};
            for (const id of ids) {
              const desc = byId.get(id);
              if (desc) out[id] = desc;
            }
            return out;
          },
        }),
        forwardMsgs,
        groupInfo,
        buddyAnalytics: new BuddyAnalyticsService(session, gapHistory),
        groupNotify: new GroupNotifyService(session, {
          nt: platform.native.ntHelper,
          resolvePid: livePid,
        }),
        profile,
        msgSearch: new MsgSearchService(session, unifiedSearch),
        unifiedSearch,
        onlineStatus: new OnlineStatusService(
          session,
          { nt: platform.native.ntHelper, resolvePid: livePid },
          {
            uid: session.selfUid,
            uin: session.context.uin,
            isOnline: () => {
              const record = accountConfig.getRecord();
              return Boolean(record?.qqOnline && record.qqPid);
            },
          },
        ),
        collection: collectionSvc,
        redbag: redbagSvc,
        dressInstall,
        dressConversations: new DressConversationStore(
          join(platform.appDataRoot(), 'config', 'accounts', exportConfigId),
        ),
        msgDecoration: new MsgDecorationCacheService(dressInstall),
        fileSearch,
        mediaDownload,
        mediaUrl,
        fileAssistant: new FileAssistantService(session),
        emoji: emojiService,
        favoriteEmojiImport: new FavoriteEmojiImportSession(emojiService, favoriteImportFiles),
        agentLab: new AgentLabService(
          session,
          agentlabRoot,
          resolveAgentEndpoint,
          // 静态账号也注入：媒体寻址可能命中不到（无 nt_data），会优雅降级。
          agentLabMedia(fileSearch, mediaDownload, session),
          tokenUsage,
          conversations,
          {
            service: bootstrap.tts,
            getProvider: (id: string) =>
              userConfig.getSetting('voiceTranscribe').ttsProviders.find((p) => p.id === id) ??
              null,
          },
        ),
        assistant: new AssistantService(
          agentlabRoot,
          resolveAgentEndpoint,
          tokenUsage,
          conversations,
          {
            // 内置工具 + 用户接入的外部 MCP 工具合并；外部列举是惰性异步的。
            specs: assistantToolSpecs,
            isReadOnly: isAssistantToolReadOnly,
            withConfig: (config, run) =>
              withExternalMcpConfiguration(config.mcpServers, () =>
                withImageTaskConfiguration(run),
              ),
            images: createAccountImagePort(session),
            // 内置 / 外部工具的路由统一在 runAssistantTool 里（run_js 沙箱的 callTool 也走它）。
            run: bindAccountTools(session, () => this.account, runAssistantTool),
            // 配置变更/启动时把外部 MCP 配置同步给 Hub（连接惰性建立）。
            syncExternalMcp: configureExternalMcp,
            // 写报告时随机抽一批「一言」候选，供模型挑一句做主题大字（多元化）。
            sampleHitokoto,
          },
          sharedPreferencePersistence(userConfig, 'assistant'),
        ),
        exportManager: new (await import('@weq/service')).ExportTaskManager(
          // 导出是唯一会用到损坏宽容的读取链路：分页真的报出损坏、且该账号已授权
          // 级别 ≥ 2 时，会从当前游标切到容错续读（见 `export/message_source`）。
          // 静态（导入目录）账号没有宽容服务，这里就是 `undefined` = 严格。
          new MsgService(session, undefined, undefined, exportSalvageSource(this.dbTolerance)),
          userConfig.cacheDir(join('export', exportConfigId)),
          {
            guildDirect,
            contacts: createContactsExportDeps(profile, groupInfo),
            avatarLocal: (uin, variant) =>
              new AvatarResourceService(session, staticPlatform).resolveByUinFile(
                'user',
                uin,
                variant,
              ),
            marketFace: (pack, hash, localOnly) =>
              emojiService.getMarketFace(pack, hash, localOnly),
            marketFaceVariants: (pack, hash) => emojiService.localMarketFaceVariants(pack, hash),
            resumeResource: (request, context) => {
              const services = this.services;
              const current = () => {
                if (
                  !services ||
                  this.account !== session ||
                  this.services !== services ||
                  services.accountConfig.getRecord()?.configId !== exportConfigId
                )
                  throw new Error('导出所属账号或数据源已关闭。');
              };
              current();
              return runResumableExport(services!, request, context, current);
            },
            generatedResource: (ref) => {
              const services = this.services;
              if (
                this.account !== session ||
                !services ||
                services.accountConfig.getRecord()?.configId !== exportConfigId
              )
                throw new Error('生成资源所属账号已关闭。');
              return resolveGeneratedResource(ref, services);
            },
            exportSavePolicy: () => ({
              mode: userConfig.getSetting('exportSaveMode'),
              directory:
                userConfig.getSetting('exportSaveMode') === 'preset'
                  ? (userConfig.getSetting('defaultExportDir') ?? getHost().exportRoot)
                  : undefined,
            }),
            resolveSaveDirectory: (directory) => {
              const root = getHost().exportRoot;
              return root ? resolveExportSaveDirectory(root, directory) : directory;
            },
            avatarCache: bootstrap.avatarCache,
            mediaDownload,
            mediaUrl,
            // The imported folder holds only databases, so `accountDir` alone
            // yields no media. When the account is bound to a local native
            // directory we hand over the resolved nt_data and media-copy works
            // as it does online; unbound, both miss and export falls back to
            // CDN completion (which needs a same-account QQ running).
            accountDir: dirPath,
            ...(staticPlatform.ntDataDir(session.context.uin)
              ? { ntDataDir: staticPlatform.ntDataDir(session.context.uin)! }
              : {}),
            // Built-in system-emoji resource dir (may be absent for a static
            // account — HTML export then skips face images gracefully).
            emojiDir: staticPlatform.emojiResourceDir(session.context.uin),
            decodeSilk: (silk: string, dest: string) =>
              import('../voice').then((m) => m.decodeSilkToFile(silk, dest)),
            transcribe: transcribeSilk,
            // 静态（导入目录）账号也能做图片文字识别：本地模型只看本机文件，不需要
            // 在线 QQ；在线那条腿不注入（导入目录账号的 rkey 链路未必可用）。
            ocrLocal: runLocalOcrFile,
            ocrFilter: runLocalOcrFilterFile,
            ocrPrefilterEnabled: () => userConfig.getSetting('ocr').prefilterEnabled,
            // 识别结果缓存（同上：与灯箱 / MCP 共用一份）。
            ocrCache,
            ocrFilterModelId: () => resolveLocalOcrFilterModel()?.modelId ?? null,
            // 导出装扮：复用聊天页同一套 本地 bundle → nt_helper → protocol 链路。
            dressInstall,
            chatlab: {
              resolveGroupMembers: async (groupCode, uids) => {
                const members = await groupInfo.getMembersByUids(BigInt(groupCode), uids);
                const profiles = new Map(
                  (await profile.profilesByUids(uids).catch(() => [])).map((p) => [p.uid, p]),
                );
                return members.map((m) => ({
                  uid: m.uid,
                  uin: m.uin.toString(),
                  card: m.card,
                  nick: m.nick,
                  remark: profiles.get(m.uid)?.remark,
                  adminFlag: m.adminFlag,
                }));
              },
              groupMeta: async (groupCode) => {
                const detail = await groupInfo.getGroupDetail(BigInt(groupCode));
                return detail ? { name: detail.groupName, ownerUid: detail.ownerUid } : null;
              },
              resolveProfile: async (uid) => {
                const p = await profile.getProfile(uid);
                return p ? { uin: p.uin.toString(), nick: p.nick, remark: p.remark } : null;
              },
              self: async () => {
                const p = await profile.getSelfProfile();
                if (p) return { uid: p.uid, uin: p.uin.toString(), nick: p.nick };
                const uin = String(session.context.uin ?? '');
                return uin ? { uid: '', uin, nick: '' } : null;
              },
            },
            qzone: {
              fetchAlbumPage: (uin, offset, signal) =>
                webQuery.getQzoneAlbumPage(uin, offset, signal),
              fetchAlbumPhotos: (uin, id, start, count) =>
                webQuery.getQzoneAlbumPhotos(uin, id, start, count),
              fetchAlbumVideo: (uin, id, key) => webQuery.getQzoneAlbumVideoUrl(uin, id, key),
              fetchPostDetail: (uin, tid, signal, captureRaw) =>
                webQuery.getQzonePostDetail(uin, tid, signal, captureRaw),
              fetchPostImages: (uin, tid, signal, captureRaw) =>
                webQuery.getQzonePostImages(uin, tid, signal, captureRaw),
              fetchMsgList: (uin, pos, num, signal, captureRaw) =>
                webQuery.getQzoneMsgList(uin, pos, num, captureRaw, signal),
              fetchInteractions: (uin, targets, signal, captureRaw) =>
                webQuery.getQzoneInteractions(uin, targets, signal, captureRaw),
              // 点赞权威源：动态页 HTML 偶发不渲染 user-list，空赞的帖子用
              // r.qzone qz_opcnt2 补一轮名单（导出时自动触发，失败则保留 HTML 结果）。
              fetchLikes: (uin, tid, signal) => webQuery.getQzoneLikes(uin, tid, signal),
              fetchLikesResult: (uin, tid, signal, captureRaw) =>
                webQuery.getQzoneLikesResult(uin, tid, signal, captureRaw),
            },
            // 收藏导出：静态账号同样有本地收藏库，可离线导出。
            collection: {
              listCollections: async (limit, offset) => {
                const page = !fullModeAllowed(this, session)
                  ? await collectionSvc.listCollectionsFromDb(limit, offset)
                  : await collectionSvc.listCollections(limit, offset);
                return page.items.map(collectionItemToWire);
              },
              syncHistory: (signal) =>
                !fullModeAllowed(this, session)
                  ? Promise.reject(new Error('完全离线模式，不同步云端收藏历史。'))
                  : collectionSvc.syncNetworkHistory(signal),
              canFetchDetails: () =>
                fullModeAllowed(this, session) && accountConfig.getRecord()?.qqOnline === true,
              fetchDetails: async (cids, signal) => {
                if (!fullModeAllowed(this, session))
                  throw new Error('完全离线模式，不请求云端收藏详情。');
                const details = await collectionSvc.fetchDetails(cids, { signal });
                return details.map((detail) => collectionDetailToWire(detail.cid, detail.content));
              },
              historySummary: () => collectionSvc.collectionHistorySummary(),
              writeHistorySnapshot: (path) => collectionSvc.writeCollectionHistorySnapshot(path),
              writeDetailSnapshot: (path) => collectionSvc.writeCollectionDetailSnapshot(path),
              downloadOriginalFiles: (cid, signal) => {
                if (!fullModeAllowed(this, session) || accountConfig.getRecord()?.qqOnline !== true)
                  throw new Error('离线时不请求收藏附件。');
                return collectionSvc.downloadExportMedia(cid, signal);
              },
              exportCachedMedia: (cid, directory, signal) =>
                collectionSvc.exportCachedMedia(cid, directory, signal),
            },
            // 导出表情包：桥接 EmojiService（收藏表）+ 平台表情目录（本地扫描）+
            // 通用流式下载（CDN 补全缺失的原图）。两条来源策略在 service 层区分。
            emojipack: {
              listOwnItems: async () =>
                collectOwnItems(
                  await emojiService.listFavEmojiRows(),
                  staticPlatform.personalEmojiDir(session.context.uin),
                ),
              listReceivedItems: () =>
                collectReceivedItems(staticPlatform.emojiRecvDir(session.context.uin)),
              downloadImage: async (url, dest, signal) => {
                const r = await downloadUrlToFile(url, dest, { signal, expectedKind: 'image' });
                return r.ok;
              },
            },
            // 消息补全：与聊天页共用漫游缓存与拉取能力（在线 QQ + 非完全离线模式）。
            messageBackfill: gapHistory,
            exportAccountUin: session.context.uin,
            fetchForward: (resId) => forwardMsgs.fetchForExport(resId),
            // 漫游缓存元素回退：补全消息不在本地 msg 表，导出下载按 msgId 定位媒体元素。
            gapHistory,
          },
        ),
        dbDecrypt: new DbDecryptService(session, staticPlatform),
        dbExplorer: new DbExplorerService(session, staticPlatform),
        antiRecall,
        // 静态账号同样给意图感知（只读分析，不发消息）。
        intentSense: new IntentSenseService(
          session,
          userConfig.cacheDir(join('intent_sense', exportConfigId)),
          {
            preferences: sharedPreferencePersistence(
              userConfig,
              'intent',
              join(userConfig.cacheDir(join('intent_sense', exportConfigId)), 'config.json'),
              ['conversationOverrides'],
            ),
            resolveEndpoint: resolveAgentEndpoint,
            images: createAccountImagePort(session),
            localEngine: getActiveIntentSenseLocalEngine(),
            legacyLocalModelId: userConfig.getLocalModelId('intent'),
            gapHistory,
            msgs,
            deletedMsgs,
          },
        ),
        avatarResource: new AvatarResourceService(session, staticPlatform),
        sysEmoji: new SysEmojiResourceService(session, staticPlatform, () =>
          sysEmojiDownload.root(),
        ),
        sysEmojiDownload,
        marketEmoji: new MarketEmojiResourceService(session, staticPlatform),
        customEmoji: new CustomEmojiResourceService(session, staticPlatform),
        relatedEmoji: new RelatedEmojiResourceService(session, staticPlatform),
        memeSuggest: new MemeSuggestService(platform.native.ntHelper, livePid),
        fileResource: favoriteImportFiles,
        mediaResource: new MediaResourceService(session, staticPlatform),
        composeImage: new ComposeImageService(session, staticPlatform),
        resourceCleanup: new ResourceCleanupService(session, staticPlatform),
        webQuery,
        mail: new QQMailService(
          platform.native.ntHelper,
          String(session.context.uin),
          () => {
            const record = accountConfig.getRecord();
            return fullModeAllowed(this, session) && record?.qqOnline
              ? (record.qqPid ?? null)
              : null;
          },
          {
            notificationsEnabled:
              userConfig.getSetting('notificationEvents').mail.banner ||
              userConfig.getSetting('notificationEvents').mail.system,
            allowOnline: () => fullModeAllowed(this, session),
            onNotice: (notice) => notifyMail(session, notice),
            onRead: (mailIds) => webNotice(session, { kind: 'mail-read', mailIds }),
            onAllRead: async (confirm) => {
              const { markMailReminderRead } = await import('../mail_read_state');
              await markMailReminderRead(session, confirm);
            },
          },
        ),
        groupAlbumMedia: new GroupAlbumMediaService(platform.native.ntHelper, session, livePid),
        gapHistory,
        groupFile: new GroupFileService(
          platform.native.ntHelper,
          session,
          livePid,
          (groupId) => groupInfo.operationContext(groupId),
          join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'group-file-transfers.json',
          ),
        ),
        peerStats: new PeerStatsService(platform.native.ntHelper, session, livePid),
        peerDress: new PeerDressService(platform.native.ntHelper, livePid),
        profileExtras: new ProfileExtrasService(
          platform.native.ntHelper,
          session.context.uin,
          () => {
            if (this.account !== session) throw new Error('账号已切换，请重新读取资料');
            return livePid();
          },
        ),
        qqShow: new ChatQqShowService({
          storePath: join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'qqshow.json',
          ),
          ttlMinutes: () => userConfig.getSetting('qqShowCacheMinutes'),
          isOnline: () => {
            const record = accountConfig.getRecord();
            return fullModeAllowed(this, session) && Boolean(record?.qqOnline && record.qqPid);
          },
          fetchShow: (uin) =>
            new PeerStatsService(platform.native.ntHelper, session, livePid).getQqShow(uin),
        }),
        showEmojiCatalog: createShowEmojiCatalog(),
        customEmojiRecent: new CustomEmojiRecentService({
          storePath: join(
            platform.appDataRoot(),
            'config',
            'accounts',
            exportConfigId,
            'custom_emoji_recent.json',
          ),
        }),
        chatImageOcr: new ChatImageOcrService(platform.native.ntHelper, session, livePid),
        flashTransfer: new FlashTransferService(platform.native.ntHelper, session, livePid),
        messageSend: new MessageSendService(
          platform.native.ntHelper,
          session,
          () => {
            if (getAppContext().account !== session) throw new Error('账号已切换，请重新发送。');
            return livePid();
          },
          (packId) => emojiService.getMarketPackKey(packId).then((key) => key?.key ?? null),
          async (message) => {
            await gapHistory.retainForBatch([message]);
            if (getAppContext().account !== session) return;
            this.services?.unreadInfo.invalidateSent(message.kind, message.conv);
            this.services?.qqClientSync?.sent(message);
            dbEventBus.emit('roaming', {
              session,
              kind: message.kind,
              conv: message.conv,
              messages: [message],
            } satisfies RoamingCacheChange);
          },
          () => accountConfig.getRecord()?.homeDress?.fontId,
          () => userConfig.getSetting('defaultMessageFont') === 'account',
          () => accountConfig.getRecord()?.homeDress?.bubbleId,
          mediaDownload,
          (groupId, uploadFile) => groupInfo.assertCanSend(groupId, uploadFile),
          () => {
            const { choice } = userConfig.getSetting('composerFont');
            const dress = userConfig.getSharedPreference('dress');
            const itemId = typeof choice === 'number' ? choice : dress.activeFont;
            return itemId !== undefined && dress.installedFonts?.includes(itemId)
              ? itemId
              : undefined;
          },
          () => {
            return (
              developmentDressToolsEnabled() &&
              userConfig.getSetting('composerFont').choice !== 'default'
            );
          },
          () => emojiService.listSystemFaces(),
          undefined,
          () => (userConfig.getSetting('composerFont').size === 'mixed' ? 'mixed' : 'none'),
          (token, name, size, path) =>
            favoriteImportFiles.rememberSentFile(token, name, size, path),
          (entry) => gapHistory.retainSentFile(entry),
        ),
        interaction: new InteractionService(platform.native.ntHelper, session, livePid),
        groupModeration: new GroupModerationService(
          platform.native.ntHelper,
          livePid,
          (action, groupId, uid, sequence, random) =>
            groupInfo.assertOperation(action, groupId, uid, sequence, random),
        ),
        groupGift: new GroupGiftService(platform.native.ntHelper, livePid),
        locationShare: new LocationShareService(platform.native.ntHelper, livePid),
        accountWrite: new AccountWriteService(
          platform.native.ntHelper,
          {
            uin: session.context.uin,
            selfUid: session.selfUid,
            getBuddy: (uid) => session.buddies.getBuddy(uid),
            listCategories: () => session.categories.listCategories(),
            clientVersion: async () => {
              const client = await resolveSsoClientSnapshot(
                platform.native.ntHelper,
                platform,
                livePid(),
                {
                  uin: session.context.uin,
                  uid: session.selfUid,
                  guid: accountConfig.getRecord()?.guid ?? '',
                },
              );
              if (!client.identity.clientVersion) throw new Error('当前 QQ 版本信息不完整');
              return client.identity.clientVersion;
            },
          },
          () => {
            if (this.account !== session) throw new Error('账号已切换，请重新打开操作');
            return livePid();
          },
        ),
        flashTransferFiles: new FlashTransferFilesService(userConfig.cacheDir('flash')),
        lbs: new LbsService(),
      };
      this.services.contactDirectory = new ContactDirectoryRuntime(
        this.services,
        session,
        userConfig.cacheDir(join('contacts', exportConfigId, session.context.uin)),
        state.dbWatch,
        () => fullModeAllowed(this, session) && Boolean(accountConfig.getRecord()?.qqOnline),
        () => this.account === session,
        exportConfigId,
        undefined,
        undefined,
        platform.appDataRoot(),
      );
      this.services.contactDirectory.history.setAvatarReader(
        async (url) => (await bootstrap.avatarCache.getLocal(url, 'avatar'))?.data ?? null,
      );
      generatedSources = { agentLab: this.services.agentLab, assistant: this.services.assistant };

      // Persist metadata keyed by the decrypted-db directory, so re-opening
      // works without re-selecting the folder. `static: true` is the marker
      // the account-list badge + re-open path look for.
      accountConfig.save({
        dataDir: dirPath,
        static: true,
        backupAccountDir: backup.accountDir,
        ...(options.mobile ? { mobile: true } : {}),
        ...(selfUid ? { uid: selfUid } : {}),
        ...(selfPreview.displayName ? { displayName: selfPreview.displayName } : {}),
        ...(selfPreview.avatarUrl ? { avatarUrl: selfPreview.avatarUrl } : {}),
      });
      await accountConfig.refreshDisplayName();
      const mail = this.services.mail;
      mail.startBackground({
        notifications:
          userConfig.getSetting('notificationEvents').mail.banner ||
          userConfig.getSetting('notificationEvents').mail.system,
        showUnread: accountConfig.getRecord()?.mailShowUnread ?? true,
        pollIntervalMinutes: accountConfig.getRecord()?.mailPollIntervalMinutes,
      });
      logger.info('opened static account session', {
        event: 'open-static-account-success',
        dataSource,
        durationMs: Math.round(performance.now() - openedAt),
        accountUin: session.context.uin,
        dirPath,
        backupMediaDir: backup.mediaDir,
      });

      // A same-account QQ may still be running on this machine even though our
      // databases came from elsewhere. The monitor only keys off the uin (and,
      // on linux, the uid we seeded above), so it works regardless of where the
      // session's databases live — it records the pid and harvests rkeys, which
      // is what makes CDN media completion and the OIDB/web paths usable.
      //
      // The ORIGINAL platform is passed on purpose: `isQqLoggedIn` must probe
      // the real machine, not the wrapper's redirected roots.
      //
      // `onHomeDress` is deliberately omitted — syncing 装扮 from the live QQ
      // would overwrite what the user picked for this imported account.
      state.accountMonitor = new AccountMonitorService(
        session,
        platform,
        accountConfig,
        () => fullModeAllowed(this, session),
        bootstrap.attachHook,
        undefined,
        () => {
          accountEventBus.emit('onlineCredentialsReady', { at: Date.now() });
          mail.credentialsAvailable();
        },
        () => accountEventBus.emit('groupJoinEffectsChanged'),
        (pid, clientKey) =>
          webQuery.primeSkey(pid, clientKey).then(() => state.vipBadge?.webCredentialsReady()),
        () => {
          const mode = userConfig.getSetting('qqCapabilityMode');
          return (
            (mode === 'read-only' || mode === 'local') &&
            userConfig.getSetting('ptLoginCredentialsEnabled')
          );
        },
        (pid) => webQuery.primeSkey(pid).then(() => state.vipBadge?.webCredentialsReady()),
        webQuery.credentialProvider,
      );
      state.accountMonitor.start();

      // 会员徽标与在线账号同一套：同号 QQ 在线时走活 hook，离线时只读缓存。
      // 静态账号不写 homeDress，但会员身份属于账号本身，照常刷新。
      state.vipBadge = new VipBadgeService(
        String(session.context.uin),
        platform.native.ntHelper,
        accountConfig,
        () => {
          const readyPid = state.accountMonitor?.credentialsReadyPid;
          if (readyPid) return readyPid;
          const record = accountConfig.getRecord();
          const mode = userConfig.getSetting('qqCapabilityMode');
          return (mode === 'read-only' || mode === 'local') &&
            userConfig.getSetting('ptLoginCredentialsEnabled') &&
            record?.qqOnline
            ? (record.qqPid ?? null)
            : null;
        },
        (handler) => {
          accountEventBus.on('onlineCredentialsReady', handler);
          return () => accountEventBus.off('onlineCredentialsReady', handler);
        },
        () => accountEventBus.emit('vipChanged', { at: Date.now() }),
        () => this.account === session,
        webQuery.credentialProvider,
      );
      state.vipBadge.start();

      // 监听走和在线账号完全相同的一套：导入目录里的库照样会变（同步工具落盘、
      // 手动覆盖、WeQ 自己写入），没理由区别对待。
      if (userConfig.getSetting('realtimeEnabled')) {
        mountDbWatch(session);
      }
      if (this.services && this.bootstrap) {
        autoOcrController.start(session, this.services, this.bootstrap, staticPlatform);
      }
      // SSE 推送监听同一份 nt_msg.db，随账号打开按配置启动/停用。
      void this.applySsePush(userConfig.getSetting('ssePush'));
      // 群关键词提醒同样监听 nt_msg.db，但与 SSE 无关 —— 只要账号打开就挂上，
      // SSE 未开启也要提醒（产品要求）。
      void this.applyGroupKeyword(accountConfig.getGroupKeywordRules());

      // 静态账号同样在打开时预热年度报告的可用年份（与在线账号同口径、同缓存）。
      const annualReport = this.services?.annualReport;
      if (annualReport) {
        void annualReport.getAvailableYears().catch((error) => {
          logger.error('failed to warm annual report years on account open', {
            event: 'annual-report-years-warm-failed',
            ...logErrorContext(error),
          });
        });
      }

      // 刻意**不**给静态账号建年度报告索引：导入目录是用户自己带过来的备份
      // （PC 快照 / 手机备份），WeQ 不该在里面留下任何 DDL。代价只是这类账号打开
      // 报告时慢一点 —— 与「备份保持原样」相比，这个代价可以接受。
      // （实时账号的预热见上面在线路径里的 warmAnnualReportIndex 调用。）

      // MCP 与账号绑定，不区分在线 / 静态：备份账号的库同样能被只读查询，
      // 上面开头统一停过服，这里按配置重新起来（手机备份也是这条路径）。
      startConfiguredMcp();

      // Still no anti-recall triggers, no health check and no scheduler.
    },
    async clearAccount(waitForPending = false): Promise<void> {
      accountEventBus.emit('closing', this.account);
      emitAccountClosing(this.account);
      const closedAt = performance.now();
      const closingUin = this.account?.context.uin;
      const previousClosures = [...state.pendingAccountClosures];
      retireFullModeSource(this);
      invalidateAccountTools(this.account);
      cancelAssistantRuns();
      this.services?.assistant.cancelPendingTitles();
      logger.info('clearing account session', {
        event: 'clear-account',
        accountUin: this.account?.context.uin ?? null,
      });
      state.dbHealthCheckSeq += 1;
      state.accountMonitor?.stop();
      state.accountMonitor = null;
      stopVipBadge();
      // Tear down the scheduler's wake timer before dropping the services
      // object — otherwise a late tick would call into a disposed
      // ExportTaskManager.
      this.scheduler?.stop();
      this.scheduler = null;
      const oneBotClosed = shutdownAccountOneBot(this);
      const mcpClosed = stopMcpServer();
      setWeqStats(null); // drop the 群数据周报 snapshot so it can't leak across accounts
      const externalMcpClosed = disposeExternalMcp();
      // 取消还没触发的索引预热：索引属于刚关掉的那个会话，别在关账号后
      // 还去写它的库（此刻 this.account 已改成 null，定时器里的守卫也会兜住，
      // 这里显式清掉只是不留悬挂的定时器）。
      cancelAnnualReportWarmup();
      unmountDbWatch();
      this.services?.interactionBadges.dispose();
      state.ssePush?.stop();
      state.ssePush = null;
      unmountGroupKeyword();
      unmountAntiRecallMonitor();
      autoOcrController.dispose();
      const roamingClosed = this.services?.roamingBackfill.close();
      const favoriteImportClosed = this.services?.favoriteEmojiImport.dispose();
      const contactsClosed = this.services?.contactDirectory?.dispose();
      this.services?.mail.dispose();
      this.services?.annualReport.dispose();
      this.services?.unifiedSearch.dispose();
      this.services?.mediaResource?.dispose();
      const agentLabClosed = this.services?.agentLab.close();
      const unreadClosed = this.services?.unreadInfo.dispose();
      await this.services?.qqClientSync?.dispose();
      await this.services?.sentVoiceTranscripts?.dispose();
      await this.services?.antiRecall.dispose();
      this.services?.contentSearch.close();
      this.services?.guildDirect.cancelSearch();
      const closingAccount = this.account;
      this.account = null;
      this.services = null;
      this.resourcePlatform = null;
      this.accountIsStatic = false;
      this.accountIsAndroidBackup = false;
      updateRuntimeDiagnostics('dataSource', 'none');
      // 宽容服务跟着账号一起走：留着它会让设置页继续显示、甚至改写刚刚关掉的那个账号的
      // 配置，而下一个账号（尤其静态账号）会误用到它（见 `createDbTolerance`）。
      this.dbTolerance = null;
      accountCacheRoots.delete(this);
      if (waitForPending) state.uidRegistry.clear();
      const closing = Promise.allSettled([
        waitForCalendarWrites(),
        oneBotClosed,
        contactsClosed,
        mcpClosed,
        externalMcpClosed,
        roamingClosed,
        favoriteImportClosed,
        agentLabClosed,
        unreadClosed,
        ...previousClosures,
      ]);
      state.pendingAccountClosures.add(closing);
      void closing.then(() => state.pendingAccountClosures.delete(closing));
      if (!waitForPending) closingAccount?.dispose();
      const closed = await closing;
      if (waitForPending) closingAccount?.dispose();
      const failed = closed.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') {
        if (waitForPending) throw failed.reason;
        logger.warn('账号后台收尾失败', { error: String(failed.reason) });
      }
      logger.info('账号会话已关闭', {
        event: 'account-closed',
        accountUin: closingUin,
        durationMs: Math.round(performance.now() - closedAt),
        outcome: failed ? 'degraded' : 'ok',
      });
    },
    applyRealtime(enabled: boolean): void {
      const session = this.account;
      if (!session) return;
      logger.info('toggled realtime db watch', {
        event: 'apply-realtime',
        accountUin: session.context.uin,
        enabled,
      });
      if (enabled) mountDbWatch(session);
      else unmountDbWatch();
    },

    async applySsePush(config: SsePushConfig): Promise<void> {
      const session = this.account;
      const server = config.servers.find((s) => s.id === config.enabledServerId);
      if (!session || !server) {
        state.ssePush?.stop();
        state.ssePush = null;
        return;
      }
      if (!state.ssePush) {
        state.ssePush = new SsePushService(
          session,
          {
            debounceMs: config.debounceMs,
            massThreshold: config.massThreshold,
          },
          state.liveMessageObservers.consumer(session, () => state.ssePush?.hasTarget === true),
        );
        state.ssePush.start();
      } else {
        state.ssePush.setTuning({
          debounceMs: config.debounceMs,
          massThreshold: config.massThreshold,
        });
      }
      state.ssePush.setTarget({ pushUrl: server.pushUrl, accessToken: server.accessToken });
      logger.info('applied sse push config', {
        event: 'apply-sse-push',
        accountUin: session.context.uin,
        serverId: server.id,
      });
    },
    async applyGroupKeyword(rules: GroupKeywordRules): Promise<void> {
      const session = this.account;
      if (!session) return;
      // 只要账号打开就常驻监听（与 SSE 无关），规则变化时热更新。
      mountGroupKeyword(session, rules);
      logger.info('applied group keyword rules', {
        event: 'apply-group-keyword',
        accountUin: session.context.uin,
        groupCount: Object.keys(rules).length,
      });
    },
    async applyMcp(config: McpServerConfig): Promise<void> {
      if (hasDesktopServices()) {
        await desktopServiceCommand('mcp.configure', undefined, () => undefined);
        return;
      }
      // Only live accounts host the MCP server. With no account open we just
      // persist (handled by the caller) and start lazily on next account open.
      if (!this.account || !this.services) {
        await stopMcpServer();
        return;
      }
      logger.info('applying mcp server config', {
        event: 'apply-mcp',
        accountUin: this.account.context.uin,
        enabled: config.enabled,
        port: config.port,
      });
      if (config.enabled && config.token) {
        await startMcpServer({ port: config.port, token: config.token });
      } else {
        await stopMcpServer();
      }
    },
    async applyWeqAssistant(config: WeqAssistantConfig): Promise<number> {
      logger.info('applying weq assistant config', {
        event: 'apply-weq-assistant',
        accountUin: this.account?.context.uin ?? null,
        enabled: config.enabled,
        port: config.port,
      });

      // 停用本进程的资源服务；会话行的删除仍需要开着账号，best-effort。
      if (!config.enabled) {
        await assistantResourceServer.stop();
        if (this.account && this.platform && !qqDatabaseReadOnly()) {
          // 静态账号禁止往原生 nt_data 写助手头像（见下方开启路径的说明）。
          const svc = new WeqAssistantService(
            this.account,
            this.platform,
            userConfig.getWeqAssistantUid(),
            !this.accountIsStatic,
          );
          try {
            await svc.removeContact();
          } catch (error) {
            logger.warn('failed to remove weq assistant contact on disable', {
              event: 'weq-disable-failed',
              ...logErrorContext(error),
            });
          }
        }
        return 0;
      }

      // 1) 发布静态产物到 docroot（推文页 / 封面 / 头像；主题此刻烘焙进文件）。
      //    docroot 放在 weq-assistant 缓存目录下：清理缓存时自然一并回收。
      const docroot = join(userConfig.cacheDir('weq-assistant'), 'docroot');
      const boundPort = await assistantResourceServer.publishAndStart(
        config.port,
        docroot,
        async () => {
          try {
            await publishWeqAssistantDocroot({ docroot });
          } catch (error) {
            logger.error('failed to publish weq assistant docroot', {
              event: 'weq-publish-failed',
              ...logErrorContext(error),
            });
          }
        },
      );
      // 发布期间停用或退出时，旧请求不能重新开启服务或写回端口。
      if (boundPort === null) return 0;
      if (boundPort !== config.port) userConfig.setSettings({ weqAssistant: { port: boundPort } });

      // 4) 注入/刷新 QQ 库里的卡片：ensureMapping + 逐条补卡 + rewriteArkPort
      //    （存量卡片端口刷成当前实际端口）+ 会话列表预览。需要开着账号，
      //    best-effort：失败只记日志，不阻断开关。
      if (this.account && this.platform && !qqDatabaseReadOnly()) {
        // 静态账号禁止往原生 nt_data 写助手头像：库来自别处，uin 却可能与本机某个
        // 在线账号相同，写进去就污染了别人的数据。
        const svc = new WeqAssistantService(
          this.account,
          this.platform,
          userConfig.getWeqAssistantUid(),
          !this.accountIsStatic,
        );
        try {
          const storePath = tweetsStorePath(userConfig.cacheDir('weq-assistant'));
          const tweets = ensureDefaultTweets(storePath);
          const logo = resolveResource('brand', 'logo.png') ?? undefined;
          const syncingAccount = this.account;
          const writes = new AbortController();
          const closing = (account: AccountSession | null) => {
            if (account === syncingAccount) writes.abort();
          };
          accountEventBus.on('closing', closing);
          try {
            await withDatabasePriority(
              'background',
              () => svc.syncTweets(boundPort, tweets, logo),
              writes.signal,
            );
          } finally {
            accountEventBus.off('closing', closing);
          }
        } catch (error) {
          logger.error('failed to sync weq assistant tweets', {
            event: 'weq-ensure-failed',
            ...logErrorContext(error),
          });
        }
      }

      // 「群数据周报」推文的存储/缓存：后台（非阻塞）挑「我等级最高的群」算一份统计
      // 快照并落盘，算完后把 stats 页/封面按新快照重新发布进 docroot。best-effort。
      if (this.services && this.account) {
        const statsUin = this.account.context.uin;
        const cachePath = statsCachePath(userConfig.cacheDir('weq-assistant'), statsUin);
        void refreshWeqStats(this.services.groupInfo, statsUin, cachePath)
          .then((report) => {
            if (report) void publishWeqAssistantDocroot({ docroot });
          })
          .catch((error) => {
            logger.warn('failed to refresh weq stats snapshot', {
              event: 'weq-stats-refresh-failed',
              ...logErrorContext(error),
            });
          });
      }
      // No svc.close() — it shares the session's cached nt_msg.db connection.
      return boundPort;
    },
    refreshRkeysNow(): Promise<boolean> {
      logger.info('manual rkey refresh requested', {
        event: 'refresh-rkeys-now',
        accountUin: this.account?.context.uin ?? null,
      });
      return state.accountMonitor?.harvestRkeysNow() ?? Promise.resolve(false);
    },
    onlineCredentialsPending(): boolean {
      return state.accountMonitor?.credentialsPending ?? false;
    },
    onlineCredentialsIssue(): OnlineCredentialIssue | null {
      return state.accountMonitor?.credentialIssue ?? null;
    },
    async ensureOnlineCredentials(): Promise<void> {
      const monitor = state.accountMonitor;
      const services = this.services;
      const record = services?.accountConfig.getRecord();
      if (!monitor || !record?.qqOnline || !record.qqPid)
        throw new Error('需要先登录该账号的 QQ 客户端。');
      if (!fullModeAllowed(this)) throw new Error('本次运行尚未启用 QQ 在线能力。');
      await monitor.ensureCredentialsReady(record.qqPid);
      if (state.accountMonitor !== monitor || this.services !== services)
        throw new Error('账号已切换，请重新读取。');
      if (!fullModeAllowed(this)) throw new Error('本次运行尚未启用 QQ 在线能力。');
    },
  };

  let onlineEnabled = userConfig.getSetting('autoAttachQq');
  let capabilityMode = userConfig.getSetting('qqCapabilityMode');
  state.stopFullModeSettings = onSettingsChanged(
    currentAccountRuntime().bind((change) => {
      if (ctx.services && (!change || change.groups.includes('intent'))) {
        const services = ctx.services;
        // 单项编辑也会广播。等待该写入发布内存值后，再接收其他窗口或预设的变更。
        queueMicrotask(() => {
          if (ctx.services !== services) return;
          try {
            services.intentSense.refreshSharedConfig();
          } catch (error) {
            logger.warn('读取共享 AI 设置失败', { error: String(error) });
          }
        });
      }
      if (ctx.services && (!change || change.fields.includes('notificationEvents'))) {
        const services = ctx.services;
        queueMicrotask(() => {
          if (ctx.services !== services) return;
          const { banner, system } = userConfig.getSetting('notificationEvents').mail;
          const enabled = banner || system;
          if (services.mail.status().notifications !== enabled)
            void services.mail.setNotifications(enabled).catch(() => {});
        });
      }
      if (!change || change.fields.includes('qqCapabilityMode')) {
        ctx.services?.qqClientSync?.refreshLive();
        const mode = userConfig.getSetting('qqCapabilityMode');
        if (mode === 'read-only' && capabilityMode !== mode) {
          cancelAnnualReportWarmup();
          ctx.services?.unreadInfo.suspendReadChanges();
        }
        capabilityMode = mode;
      }
      if (change && !change.fields.includes('autoAttachQq')) return;
      const enabled = userConfig.getSetting('autoAttachQq');
      if (onlineEnabled === enabled) return;
      onlineEnabled = enabled;
      if (enabled) return;
      ctx.services?.unreadInfo.cancelReports();
      ctx.services?.mail.suspendOnline();
      // 取消旧凭据读取与授权等待，并继续监视 QQ 登录状态。
      state.accountMonitor?.stop();
      state.accountMonitor?.start();
    }),
  );

  const setAccount = ctx.setAccount.bind(ctx);
  const setStaticAccount = ctx.setStaticAccount.bind(ctx);
  const clearAccount = ctx.clearAccount.bind(ctx);
  const openedUin = () => ctx.account?.context.uin;
  ctx.setAccount = (...args) =>
    logRequest('account', 'account.open', 'operation', () =>
      withAccountInstance(args[0].uin, () => setAccount(...args), openedUin),
    );
  ctx.setStaticAccount = (...args) =>
    logRequest('account', 'account.open-static', 'operation', () =>
      withAccountInstance(args[1].uin, () => setStaticAccount(...args), openedUin),
    );
  ctx.clearAccount = (...args) =>
    logRequest('account', 'account.close', 'operation', () =>
      withAccountInstance(null, () => clearAccount(...args), openedUin),
    );
  state.cached = ctx;
  initializedRuntimes.add(currentAccountRuntime());
  return ctx;
}

/**
 * Accessor used by tRPC handlers / IPC. Throws if called before
 * `initAppContext()` — which would be a startup-ordering bug.
 */
export function getAppContext(): AppContext {
  const { cached } = runtimeState();
  if (!cached) {
    throw new Error('AppContext not initialized — call initAppContext() in main first.');
  }
  return cached;
}

/** 对同一应用中已打开的数据源执行宿主级操作，并保留各自的账号作用域。 */
export function visitOpenAccounts(visit: (ctx: AppContext) => void): void {
  for (const runtime of initializedRuntimes)
    runtime.run(() => {
      const { cached } = runtimeState();
      if (cached?.account) visit(cached);
    });
}

/**
 * 所有会触发 hook 注入 / 读取在线凭证的功能入口都应先调用
 * {@link requireAttachEnabled}，检查本来源有效运行态，不用自动偏好推测授权。
 * 唯一豁免：登录时的数据库密钥提取（bootstrap 登录流程）——那是打开账号的前提。
 */
export function requireAttachEnabled(): void {
  const ctx = getAppContext();
  if (!fullModeAllowed(ctx)) {
    throw new Error('本次运行尚未启用 QQ 在线能力，请在「在线能力受限」详情中启用后重试。');
  }
}

/** Bootstrap services, asserting native loaded. Throws a friendly error otherwise. */
export function requireBootstrap(): BootstrapServices {
  const ctx = getAppContext();
  if (!ctx.bootstrap) {
    throw new Error('Native bundle unavailable — QQ helper failed to initialize.');
  }
  return ctx.bootstrap;
}

/** 仅失败的文件恢复上下文可以重建，此时没有账号或后台业务服务在途。 */
export function retryBackupRecovery(): boolean {
  const root = resetBackupContextForRecovery();
  runtimeState().stopFullModeSettings?.();
  runtimeState().stopFullModeSettings = undefined;
  runtimeState().cached = undefined;
  initAppContext(root);
  return initBackupContext(root).ok;
}

export function blockRuntimeForBackupRecovery(reason: string): void {
  runtimeState().stopFullModeSettings?.();
  runtimeState().stopFullModeSettings = undefined;
  runtimeState().cached = unavailableContext(null, reason);
}

/** Platform handle, asserting native loaded. */
export function requirePlatform(): Platform {
  const ctx = getAppContext();
  if (!ctx.platform) {
    throw new Error('Native bundle unavailable — QQ helper failed to initialize.');
  }
  return !ctx.accountIsStatic && ctx.resourcePlatform ? ctx.resourcePlatform : ctx.platform;
}

/** 当前签名器预热的结果（还在跑时等它完成）。 */
export async function awaitSignerWarmup(): Promise<SignerWarmupResult | null> {
  const state = runtimeState();
  if (!state.signerWarmup) return null;
  return state.signerWarmup;
}

/**
 * 重新预热签名器（诊断页「重新扫描」）。
 *
 * 命中缓存就只 dlopen + 校验，否则完整扫描并写回缓存；macOS 只选当前账号的实载模块。
 */
export async function rescanSigner(): Promise<SignerWarmupResult | null> {
  const state = runtimeState();
  const platform = requirePlatform();
  const ctx = getAppContext();
  const session = ctx.account;
  state.signerWarmup = warmupSelectedSigner(
    platform,
    session?.context.uin,
    () => ctx.account === session,
  );
  return state.signerWarmup;
}
import { createAccountImagePort, withImageTaskConfiguration } from '../ai_images';

function resolveAnnualReportWorkerPath(): string | undefined {
  try {
    return resolveChildWorkerPath('annualReportWorker.mjs', import.meta.dirname);
  } catch {
    return undefined;
  }
}

/** 释放已关闭窗口的账号和该运行作用域的共享设置监听。 */
export async function disposeAppContext(): Promise<void> {
  const state = runtimeState();
  state.stopFullModeSettings?.();
  state.stopFullModeSettings = undefined;
  try {
    await state.cached?.clearAccount(true);
  } finally {
    initializedRuntimes.delete(currentAccountRuntime());
  }
}
