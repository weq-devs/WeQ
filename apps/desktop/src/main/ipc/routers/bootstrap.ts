/**
 * Bootstrap router — services usable before any account is selected.
 *
 *   - native-init status (so the renderer can show an error dialog)
 *   - install / process / account detection (cached in global config)
 *   - dbkey acquisition (3 flows) + key correctness probe
 *   - chart stats (db file sizes / nt_data subdir sizes)
 *   - auto-enter target read/write
 *   - manual key entry handoff (validate + open account)
 *
 * The QR / quick login flows are exposed as tRPC subscriptions, with the
 * underlying `AsyncIterable<KeyEvent>` converted to an `observable`.
 * superjson moves `bigint`s through unscathed.
 */
import {
  COMPOSER_FONT_SIZES,
  OperationError,
  developmentDressToolsEnabled,
  MAX_LOG_RETENTION_DAYS,
} from '@weq/service';
import { isHistoryCapacityMiB, type HistoryCapacityMiB } from '@weq/service/settings-catalog';
import { assertQqFileWriteAllowed, measureDatabaseStartup } from '@weq/db';
import { QQ_CAPABILITY_MODES, type QqCapabilityMode } from '@weq/service/qq-capability-mode';
import { emitSettingsChanged } from '@weq/service/settings-changes';

import { observable } from '@trpc/server/observable';
import type { TranscribeResult } from '../../transcribe/engine';
import {
  ensureQqSyncProxy,
  isQqSyncProxyEnabled,
  qqSyncStatus,
  setQqSyncPort,
  setQqSyncProxyEnabled,
} from '../../qq_sync/runtime';
import {
  consumeNotificationClick,
  notificationClickEvents,
  pushNotificationClick,
} from '../../notification_click_bus';
import { autoOcrController } from '../../ocr/auto_ocr';
import { reconcileLocalModelResources } from '../../context/local_model_resources';
import { z } from 'zod/v3';
import { messageExportFormatInput } from '../../../shared/message_export_format';
import { assertAccountBinding, optionalAccountBinding } from '../account_binding';
import { normalizeContactCard } from '@weq/service/contact-card';
import { MAX_CHAT_IMAGE_CACHE_MIB } from '@weq/service/chat-image-cache';
import { MAX_CHAT_MESSAGE_PREWARM_MIB } from '@weq/service/chat-message-prewarm';
import { MAX_QZONE_PUBLIC_REFRESH_COOLDOWN_MINUTES } from '@weq/service/qzone-public-settings';
import { isToastDuration, TOAST_TIMED_KINDS } from '@weq/service/toast-settings';
import {
  notificationEventPatch,
  notificationEventUpdateInput,
} from '../../../shared/notification_method';
import {
  NOTIFICATION_EVENTS,
  normalizeNotificationEvents,
  type NotificationEvent,
} from '@weq/service/notification-settings';
import {
  copyExportSavePolicy,
  resolveExportSaveDirectory,
  describeExportOutput,
  selectStorageCleanupTargets,
  type StorageRoot,
  type AppAutostartStatus,
  createOtherDeviceKeyContext,
  describeSignerCache,
} from '@weq/service';
import { readQqVersion } from '@weq/platform';
import {
  bindExportSaveRequest,
  exportOutputPlanInput,
  prepareExportDestination,
  exportAccountBindingInput,
  exportSavePolicyInput,
} from './export_save';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { ControlOneBotListener, ControlOneBotConfig as OneBotConfig } from '@weqbot/control';
import { botRuntime } from '../../bot_runtime';
import { overviewStatistics } from '../../overview_statistics';
import { suggestOneBotPort } from '../../bot_runtime/onebot_port';
import { maintainDesktopStorage } from '../../desktop_storage';
import { withAccountInstance } from '../../account_instance_scope';
import { isMcpRunning, runningMcpConfig } from '../../mcp/server';
import {
  desktopMcpStatus,
  desktopServiceCommand,
  hasDesktopServices,
} from '../../desktop_services/host';
import { mcpCredentialId } from '../../desktop_services/mcp_gateway';
import { mcpGrantInput } from '../../desktop_services/mcp_grants';
import { assistantResourceServer } from '../../weq_assistant/server';
import {
  installMcpAgents as installMcpAgentConfigs,
  listMcpAgentTargets,
} from '../../mcp/agent_installer';
import {
  accountEventBus,
  getAppContext,
  requireBootstrap,
  requirePlatform,
  emitDressChanged,
  isSsePushActive,
  rememberAccountUid,
  awaitSignerWarmup,
  syncAccountOneBot,
  rescanSigner as rescanSignerImpl,
  type AccountForcedClosedEvent,
} from '../../context/app_context';
import {
  assertLogPruneConfirmed,
  planLogRetention,
  runLogRetentionSweep,
} from '../../log_retention';
import { takePendingConversationJump, takePendingGroupJump } from '../../group_keyword_bus';
import {
  accountSwitchSubscriberClosed,
  accountSwitchSubscriberOpened,
  takeAccountSwitchRequest,
  type AccountSwitchRequest,
} from '../../account_switch_bus';
import { readNativeBuildInfo } from '@weq/native';
import { procedure, router } from '../trpc';
import { fullModeAllowed } from '../../context/full_mode';
import { backupProcedures } from './backup';
import {
  accountConfigId,
  fetchHomeDress,
  getHost,
  getLogger,
  getVoiceModel,
  logErrorContext,
  type KeyEvent,
  type VoiceDownloadProgress,
  type OcrDownloadProgress,
  type TtsProviderConfig,
  type DirSizeProgress,
  validateChatpicRoot,
  normalizeNapcatBaseUrl,
  normalizeSsePushUrl,
  testSsePushTarget,
  attachAndRegisterSsoSession,
  resolveDeviceGuid,
  localOcrBlocker,
} from '@weq/service';
import { runBackupProbe } from '../../backup_probe';
import { resolveOnlineInstances } from '../../capture_session';
import {
  backupLoginDbPaths,
  scanBackupCandidates,
  probeBackup,
  resolveBackupDirectory,
  type BackupScanEvent,
} from '../../static_backup';
import { normalizeQqDataRoot } from '@weq/platform';
import { intentSenseModelProcedures, isIntentModelDownloading } from './intent_sense';
import { enhancementProcedures } from './enhancements';
import { overviewStatus } from './overview_status';
import { aiApiStatus } from './ai_api_status';
import { startEnhancementDownloads } from '../../enhancements/tasks';
import { ENHANCEMENT_PACK_IDS } from '../../../shared/enhancement_manifest';
import { assertRuntimeFilesIdle, runtimeFileBusyPaths } from '../../context/runtime_files';
import { isDbRepairBusy } from './db_repair';
import { runtimeMaintenance } from '../../runtime_maintenance';
import { resolveSignerWrapper } from '../../context/signer_target';
import { launchQq, qqRestartInProgress, restartQq, runningQqCount } from '../../qq_launch';
import { QqDebugCopyManager } from '../../qq_debug_copy';
import {
  QQ_DEBUG_COPY_ACTIONS,
  QQ_DEBUG_COPY_PERMISSION_ACTIONS,
} from '../../../shared/qq_debug_copy';
import { checkQqDataAccess, QQ_DATA_ACCESS_SETTINGS } from '../../qq_data_access';
import { applyNativeQqReadOnly, saveQqCapabilityPreference } from '../../qq_output_path';
import { macLaunchApplication } from '../../mac_launch_application';
import { refreshWindowControls } from '../../window_controls_events';
import {
  desktopStartupAccount,
  openStartupAccount,
  type StartupResult,
} from '../../startup_account';

const qqDebugCopy = new QqDebugCopyManager({
  source: () => {
    const executable = requirePlatform().qqExePath();
    if (!executable) return null;
    const bundle = dirname(dirname(dirname(executable)));
    return bundle.endsWith('/QQ-WeQ.app') ? '/Applications/QQ.app' : bundle;
  },
});

function requireDebugCopyDesktop(): QqDebugCopyManager {
  if (!getHost().canReveal || requirePlatform().kind !== 'darwin')
    throw new Error('请在运行 QQ 的 Mac 上打开 WeQ 桌面端管理调试副本。');
  return qqDebugCopy;
}

function currentLiveAccountUin(): string | null {
  const { account, accountIsStatic } = getAppContext();
  return account && !accountIsStatic ? String(account.context.uin) : null;
}

function currentLiveAccountPid(): number | null {
  const { accountIsStatic, services } = getAppContext();
  const record = services?.accountConfig.getRecord();
  return !accountIsStatic && record?.qqOnline ? (record.qqPid ?? null) : null;
}

/** Result of the QQ data-directory picker. */
export interface PickRootResult {
  /** True when a directory was picked and persisted. */
  ok: boolean;
  /** The persisted data root (normalized), or null on cancel. */
  path: string | null;
  /** Human-readable reason when `ok` is false and the user didn't just cancel. */
  error?: string;
}

const modelRequestPropertiesSchema = z.object({
  contextWindowTokens: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  maxOutputTokens: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  temperatureSupported: z.boolean().optional(),
  outputTokenParameter: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
});

const algoSchema = z.object({
  pageHmacAlgorithm: z.string(),
  kdfHmacAlgorithm: z.string(),
});

/** Remote 可重开已保存的数据源，但不能把账号切换入口当作电脑目录选择器。 */
function requireRemoteSavedDirectory(path: string, uin?: string, staticOnly = false): void {
  if (!getHost().remoteClient) return;
  const known = requireBootstrap()
    .userConfig.listAccountConfigs()
    .some(
      (config) =>
        (!uin || config.uin === uin) &&
        (!staticOnly || config.static) &&
        [config.dataDir, config.backupAccountDir].some(
          (directory) => directory && resolve(directory) === resolve(path),
        ),
    );
  if (!known) throw new Error('WeQ Remote 只能打开已保存的账号，不能选择新的电脑数据目录。');
}

function backupScanContext() {
  const boot = requireBootstrap();
  const configs = boot.userConfig.listAccountConfigs();
  for (const config of configs) if (config.uid) rememberAccountUid(config.uin, config.uid);
  let online: ReturnType<typeof resolveOnlineInstances> | undefined;
  return {
    configs,
    options: {
      allowOnline: fullModeAllowed(getAppContext()),
      attachHook: boot.attachHook,
      keyContext: createOtherDeviceKeyContext(),
      resolveOnline: () => (online ??= resolveOnlineInstances(boot, requirePlatform())),
    },
  };
}

/** 导出灯箱选项快照（与渲染层 ExportOptions 一一对应）。 */
const exportPresetOptionsSchema = z.object({
  includeIntegrityReport: z.boolean().optional(),
  range: z.object({
    preset: z.enum(['all', 'today', '7d', '30d', '1y', 'custom']),
    start: z.number().nullable(),
    end: z.number().nullable(),
  }),
  exportMedia: z.boolean(),
  /** 好友 QQ 空间导出：补全评论 + 点赞（读端对旧数据缺省补 false）。 */
  qzoneInteractions: z.boolean(),
  mediaKinds: z.object({
    image: z.boolean(),
    voice: z.boolean(),
    video: z.boolean(),
    file: z.boolean(),
    sysface: z.boolean(),
  }),
  completeMessages: z.boolean(),
  exportAvatar: z.boolean(),
  completeMedia: z.boolean(),
  downloadVideo: z.boolean(),
  downloadFile: z.boolean(),
  downloadPtt: z.boolean(),
  completeDress: z.boolean(),
  transcribeVoice: z.boolean(),
  /** 图片文字识别（自动 OCR）。旧客户端不传时读取端补 false。 */
  ocrImages: z.boolean().default(false),
  dress: z.object({
    bubble: z.boolean(),
    font: z.boolean(),
    widget: z.boolean(),
  }),
  autoSave: z.boolean(),
  chatlab: z.boolean(),
  useRecordedSenderName: z.boolean().optional(),
});

const exportPresetScheduleSchema = z.object({
  mode: z.enum(['daily', 'interval']),
  time: z.string(),
  intervalHours: z.number().int().min(1).max(168),
});

const logger = getLogger().child({ scope: 'bootstrap-router' });

/** 从服务器地址里提取主机名，用作默认展示名。 */
function hostOfServerUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Ensure the uin→uid mapping is registered so linux path resolution
 * (`platform.ntMsgDbPath(uin)` etc., which hashes uid into the account dir)
 * works during the login flow — before the account is saved to config. Reads
 * the decrypted login.db account list and seeds the in-memory registry. No-op
 * on win32 (paths key off uin there) and when the uid is already known.
 */
export async function ensureUidForUin(
  boot: ReturnType<typeof requireBootstrap>,
  uin: string,
): Promise<string | null> {
  try {
    const accounts = await boot.detect.listAccounts();
    const match = accounts.find((a) => a.uin === uin && a.uid);
    if (match?.uid) {
      rememberAccountUid(uin, match.uid);
      // 解析出来的 uid 顺手落盘：它只在这里能拿到（login.db），而账号记录一旦
      // 有了 uid，重启后 / 下次开账号都不用再解析一遍 login.db。
      boot.userConfig.setAccountUid(uin, match.uid);
      return match.uid;
    }
  } catch (e) {
    logger.warn('ensureUidForUin failed to resolve uid', {
      event: 'ensure-uid-failed',
      uin,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return null;
}

function storageRoots(): StorageRoot[] {
  const host = getHost();
  return [
    ...(host.storageRoots?.() ?? []),
    ...(host.exportRoot
      ? [{ path: host.exportRoot, label: 'Web 导出文件', category: 'work-products' as const }]
      : []),
  ];
}

const storageRestartCandidates = new Map<string, string>();

export /**
 * 校验页面提交的 OneBot 配置。
 *
 * 只做**结构**校验（与 kernel 的 DTO 对齐），不做业务判断：端口是否被占用是
 * daemon 的事，那一步的失败要如实回给页面（`ONEBOT_LISTEN_FAILED` + 具体网络），
 * 而不是在这里提前猜。
 *
 * `accessToken: '***'` 表示「没改」，按 `name` 接回已存的令牌 —— 页面拿到的是
 * 打码值，直接写回会把它变成字面量。
 */
function validateWeqOneBotConfig(value: unknown, uin: string): OneBotConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('OneBot 配置必须是对象');
  }
  const record = value as Record<string, unknown>;
  const networks = record.networks as Record<string, unknown> | undefined;
  if (!networks || typeof networks !== 'object' || Array.isArray(networks)) {
    throw new Error('OneBot 配置缺少 networks');
  }
  const previous = requireBootstrap().userConfig.getSettings().oneBotByUin[uin];
  const normalize = (key: 'wsServers' | 'wsClients' | 'httpServers' | 'httpClients'): unknown[] => {
    const list = networks[key];
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new Error(`networks.${key} 必须是数组`);
    const seen = new Set<string>();
    return list.map((item, index) => {
      if (!item || typeof item !== 'object') {
        throw new Error(`networks.${key}[${index}] 必须是对象`);
      }
      const row = { ...(item as Record<string, unknown>) };
      if (typeof row.name !== 'string' || !row.name.trim()) {
        throw new Error(`networks.${key}[${index}] 缺少 name`);
      }
      if (seen.has(row.name)) {
        throw new Error(`networks.${key} 里有两个同名条目：${row.name}`);
      }
      seen.add(row.name);
      if (row.accessToken === '***') {
        const before = (
          previous?.networks[key] as Array<Record<string, unknown>> | undefined
        )?.find((candidate) => candidate.name === row.name);
        if (typeof before?.accessToken === 'string') row.accessToken = before.accessToken;
        else delete row.accessToken;
      }
      if (row.messageFormat !== 'array' && row.messageFormat !== 'string') {
        row.messageFormat = 'array';
      }
      if (typeof row.reportSelfMessage !== 'boolean') row.reportSelfMessage = true;
      if (
        key === 'httpServers' &&
        row.enableCors !== undefined &&
        typeof row.enableCors !== 'boolean'
      ) {
        throw new Error(`networks.${key}[${index}].enableCors 必须是布尔值`);
      }
      if (key === 'wsServers' || key === 'httpServers') {
        if (!Number.isSafeInteger(row.port)) {
          throw new Error(`networks.${key}[${index}].port 必须是整数`);
        }
      } else if (typeof row.url !== 'string' || !row.url.trim()) {
        throw new Error(`networks.${key}[${index}] 缺少 url`);
      }
      return row;
    });
  };

  return {
    networks: {
      wsServers: normalize('wsServers'),
      wsClients: normalize('wsClients'),
      httpServers: normalize('httpServers'),
      httpClients: normalize('httpClients'),
    } as OneBotConfig['networks'],
    ...(record.qzone === false ? { qzone: false } : {}),
    ...(typeof record.qzoneDomain === 'string' ? { qzoneDomain: record.qzoneDomain } : {}),
  };
}
const configuredNotificationKeys = new Set<string>();

const qqCapabilityChanges = new Set<string>();

function overviewMessageSource(ctx: ReturnType<typeof getAppContext>) {
  return ctx.accountIsStatic ? undefined : ctx.services?.accountConfig.getRecord()?.configId;
}

async function setQqCapabilityMode(mode: QqCapabilityMode, disconnectProxy = false) {
  const { userConfig, qqSyncRoot: root } = requireBootstrap();
  if (qqCapabilityChanges.has(root)) throw new Error('正在切换 QQ 能力档位，请稍候。');
  qqCapabilityChanges.add(root);
  try {
    const current = userConfig.getSetting('qqCapabilityMode');
    const proxyEnabled = isQqSyncProxyEnabled(root);
    const stopProxy = mode !== 'complete' && proxyEnabled && (current !== mode || disconnectProxy);
    if (stopProxy && !disconnectProxy && (await qqSyncStatus(root)).tunnels)
      return { status: 'confirm-disconnect' as const };
    if (mode === 'read-only' && current !== mode && isDbRepairBusy())
      throw new Error('请结束当前数据库维护后再切换到只读模式。');
    if (current !== mode) saveQqCapabilityPreference(mode);
    let proxyError: string | undefined;
    try {
      if (mode === 'complete') {
        if (proxyEnabled) await ensureQqSyncProxy(root);
        else await setQqSyncProxyEnabled(root, true);
      } else if (stopProxy) {
        await setQqSyncProxyEnabled(root, false);
      }
    } catch (error) {
      proxyError = error instanceof Error ? error.message : String(error);
    }
    if (mode === 'complete' || stopProxy) {
      emitSettingsChanged({ fields: ['qqCapabilityMode'], groups: [], clientFields: [] });
    }
    return { status: 'saved' as const, mode, proxyError };
  } finally {
    qqCapabilityChanges.delete(root);
  }
}

export const bootstrapRouter = router({
  getApiUsageSummary: procedure.query(async () => {
    const { apiUsage } = requireBootstrap();
    await apiUsage.migrateLegacy();
    return apiUsage.getSummary();
  }),
  ...backupProcedures,
  ...intentSenseModelProcedures,
  ...enhancementProcedures,

  getOverviewStatus: procedure.query(({ ctx }) => overviewStatus(!ctx.authorize)),

  getOverviewStatistics: procedure.query(() => {
    const statistics = overviewStatistics();
    if (!statistics) throw new Error('暂时无法读取使用统计。');
    return statistics.snapshot(overviewMessageSource(getAppContext()));
  }),

  onOverviewMessagesChanged: procedure.subscription(() => {
    const ctx = getAppContext();
    const services = ctx.services;
    const source = overviewMessageSource(ctx);
    return observable<true>((emit) => {
      if (!source) return;
      return overviewStatistics()?.onMessagesChanged(source, () => {
        if (ctx.services === services && overviewMessageSource(ctx) === source) emit.next(true);
      });
    });
  }),

  /** 共享资源目录：只引用现有下载器，不另建模型副本。 */
  localModelResources: procedure.query(() => {
    const boot = requireBootstrap();
    return {
      selected: boot.userConfig.getSettings().modelResources,
      ocrPrefilterEnabled: boot.userConfig.getSettings().ocr.prefilterEnabled,
      voice: boot.voiceTranscribe.listModels(),
      ocr: boot.ocrModels.listModels(),
      engineBlocker: localOcrBlocker(),
    };
  }),

  setLocalModelResource: procedure
    .input(z.object({ kind: z.enum(['voice', 'ocr', 'filter', 'intent']), modelId: z.string() }))
    .mutation(async ({ input }) => {
      const boot = requireBootstrap();
      if (input.kind === 'intent') {
        if (!['auto', 'laya-multilingual', 'QWeQ-NineBird-v1'].includes(input.modelId)) {
          throw new Error('未知意图模型');
        }
        if (boot.userConfig.getLocalModelId('intent') === input.modelId) return true;
        if (isIntentModelDownloading()) throw new Error('模型下载期间不能切换资源');
        // 端口按模型目录路由；保留画像可能正在使用的旧资源，不中断其在途推断。
      } else if (input.modelId) {
        const model =
          input.kind === 'voice'
            ? boot.voiceTranscribe.listModels().find((m) => m.id === input.modelId)
            : boot.ocrModels
                .listModels()
                .find((m) => m.id === input.modelId && m.kind === input.kind);
        if (!model?.downloaded) throw new Error('请先下载对应用途的模型');
      }
      boot.userConfig.setSettings({ modelResources: { [input.kind]: input.modelId } });
      if (input.kind === 'intent') getAppContext().services?.intentSense.clearCache();
      return true;
    }),
  // ---- native health ----

  /** Classified native-init error, or null when the bundle loaded fine. */
  nativeStatus: procedure.query(() => {
    return getAppContext().nativeError;
  }),

  /** Background account session was forcibly closed by main process. */
  onAccountForcedClosed: procedure.subscription(() => {
    return observable<AccountForcedClosedEvent>((emit) => {
      const handler = (event: AccountForcedClosedEvent): void => {
        emit.next(event);
      };
      accountEventBus.on('forcedClosed', handler);
      return () => {
        accountEventBus.off('forcedClosed', handler);
      };
    });
  }),

  /**
   * 群关键词通知被点击：主进程已记下一个「打开该群、跳到该 seq」的请求。渲染层
   * 收到本信号后调 `consumeGroupKeywordJump` 领走并执行跳转。
   */
  onGroupKeywordJump: procedure.subscription(() => {
    return observable<{ at: number }>((emit) => {
      const handler = (payload: { at: number }): void => {
        emit.next(payload);
      };
      accountEventBus.on('groupKeywordJump', handler);
      return () => {
        accountEventBus.off('groupKeywordJump', handler);
      };
    });
  }),

  /** 领走一条待处理的群关键词跳转（无则返回 null）。 */
  consumeGroupKeywordJump: procedure.query(() => {
    return takePendingGroupJump();
  }),

  /**
   * 外部 MCP 请求切换到另一个账号：主进程已记下目标，渲染层收到信号后调
   * `consumeAccountSwitchRequest` 领走并执行。
   *
   * 订阅本身还兼一个作用 —— 建立/取消时登记订阅者计数，让 MCP 工具能判断
   * 「现在到底有没有界面能接这个请求」（见 `account_switch_bus.ts`）。
   */
  onAccountSwitchRequested: procedure.subscription(() => {
    return observable<{ at: number }>((emit) => {
      const handler = (payload: { at: number }): void => {
        emit.next(payload);
      };
      accountEventBus.on('accountSwitchRequested', handler);
      accountSwitchSubscriberOpened();
      return () => {
        accountEventBus.off('accountSwitchRequested', handler);
        accountSwitchSubscriberClosed();
      };
    });
  }),

  /** 领走一条待处理的切号请求（无则返回 null）。 */
  consumeAccountSwitchRequest: procedure.query((): AccountSwitchRequest | null => {
    return takeAccountSwitchRequest();
  }),

  /**
   * 防撤回通知被点击：主进程已记下一个「打开该会话、跳到该 seq」的请求。渲染层
   * 收到本信号后调 `consumeConversationJump` 领走并执行跳转。
   */
  onConversationJump: procedure.subscription(() => {
    return observable<{ at: number }>((emit) => {
      const handler = (payload: { at: number }): void => {
        emit.next(payload);
      };
      accountEventBus.on('conversationJump', handler);
      return () => {
        accountEventBus.off('conversationJump', handler);
      };
    });
  }),

  /** 领走一条待处理的通用会话跳转（无则返回 null）。 */
  consumeConversationJump: procedure.query(() => {
    return takePendingConversationJump();
  }),

  /** Platform kind, so the renderer can branch linux-only key behaviour. */
  systemInfo: procedure.query(() => {
    return { platformKind: process.platform as NodeJS.Platform };
  }),

  // ---- detection (via global config cache) ----

  qqDataAccess: procedure.query(() => {
    const desktop = getHost().canReveal;
    return checkQqDataAccess({
      kind: desktop ? requirePlatform().kind : 'web',
      roots: desktop ? requirePlatform().tencentFilesRoots() : [],
      executable: getHost().currentExePath(),
      launchApplicationPath: desktop ? macLaunchApplication() : null,
    });
  }),

  openQqDataAccessSettings: procedure.mutation(async () => {
    if (process.platform !== 'darwin' || !getHost().canReveal)
      throw new Error('请在运行 WeQ 的 Mac 上打开系统设置 → 隐私与安全性 → 完全磁盘访问权限。');
    await getHost().openExternal(QQ_DATA_ACCESS_SETTINGS);
    return true;
  }),

  /** Enriched, cached install info (paths + version + user-data + health flags). */
  describeInstall: procedure.query(() => {
    return requireBootstrap().globalConfig.describeInstall();
  }),

  /** Force a fresh install probe (e.g. after the user changes the data dir). */
  refreshInstall: procedure.mutation(() => {
    return requireBootstrap().globalConfig.refresh();
  }),

  /** 进程状态与代理、登录状态分别检测。仅有在线计数时，零不能证明 QQ 已退出。 */
  getQqProcessState: procedure.query(async () => {
    const platform = requirePlatform();
    if (platform.kind === 'darwin' && (await qqDebugCopy.isConfigured())) {
      const { phase, runningPids, sourceRunningPids } = await qqDebugCopy.status();
      const pid = currentLiveAccountPid();
      const switchingToDebugCopy =
        runningPids.length === 0 && sourceRunningPids.length === 1 && sourceRunningPids[0] === pid;
      return {
        running: sourceRunningPids.length > 0 || runningPids.length > 0,
        canRestart: switchingToDebugCopy || (pid !== null && runningPids.includes(pid)),
        switchingToDebugCopy,
        restarting: qqRestartInProgress() || phase !== 'idle',
      };
    }
    const count = await runningQqCount(platform.kind);
    const canRestart = currentLiveAccountPid() !== null && count !== 0;
    const running =
      count !== null ? count > 0 : canRestart || (platform.launcherCount() ?? 0) > 0 || null;
    return { running, canRestart, switchingToDebugCopy: false, restarting: qqRestartInProgress() };
  }),

  /** 启动宿主上已安装的 QQ，不自动登录或更改在线功能设置。 */
  launchQq: procedure
    .input(z.object({ newInstance: z.boolean(), original: z.boolean().optional() }).optional())
    .mutation(async ({ input }) => {
      if (qqRestartInProgress()) throw new Error('正在重新启动 QQ，请稍候。');
      const platform = requirePlatform();
      const newInstance = input?.newInstance ?? false;
      if (!input?.original && platform.kind === 'darwin' && (await qqDebugCopy.isConfigured())) {
        const activate = !newInstance && (await qqDebugCopy.status()).runningPids.length > 0;
        await qqDebugCopy.perform(activate ? 'activate' : 'open');
      } else await launchQq(platform, newInstance);
      return true;
    }),

  restartQq: procedure.mutation(async () => {
    if (qqRestartInProgress()) throw new Error('正在重新启动 QQ，请稍候。');
    const platform = requirePlatform();
    const uin = currentLiveAccountUin();
    if (platform.kind === 'darwin' && (await qqDebugCopy.isConfigured())) {
      const { runningPids, sourceRunningPids } = await qqDebugCopy.status();
      const pid = uin
        ? await (platform.resolveQqPidAsync?.(uin) ?? platform.resolveQqPid(uin))
        : null;
      if (pid === null) throw new Error('尚未检测到当前账号登录 QQ，请先登录。');
      if (runningPids.includes(pid)) {
        await restartQq({ ...platform, qqExePath: () => qqDebugCopy.executablePath }, uin);
      } else if (
        runningPids.length === 0 &&
        sourceRunningPids.length === 1 &&
        sourceRunningPids[0] === pid
      ) {
        await qqDebugCopy.perform('switch', pid);
      } else {
        throw new Error('当前 QQ 进程状态已变化，请重新检查或打开 QQ 登录窗口。');
      }
    } else {
      if (!currentLiveAccountPid()) throw new Error('尚未检测到当前账号登录 QQ，请先登录。');
      await restartQq(platform, uin);
    }
    return true;
  }),

  // ---- 签名器（wrapper.node）诊断 ----
  //
  // QQ 在线能力发包要借 `wrapper.node` 里的 VM / sign core 算 `SecSign`。RVA 随
  // QQ 版本变化，所以定位结果按「版本 + 文件 hash」缓存；这里只读缓存状态，
  // macOS 等账号 QQ 在线能力确认实载模块后再预热，其他平台仍在启动期后台做。

  /** 当前签名器状态：缓存是否命中、两条 RVA、上次确认时间。 */
  signerStatus: procedure.query(async () => {
    const platform = requirePlatform();
    const wrapperPath = await resolveSignerWrapper(platform, getAppContext().account?.context.uin);
    const warmup = await awaitSignerWarmup();
    return {
      ...describeSignerCache(platform.appDataRoot(), wrapperPath, readQqVersion(wrapperPath)),
      /** 只展示同一模块的预热结果，不混入旧账号／安装版本。 */
      warmup: warmup?.wrapperPath === wrapperPath ? warmup : null,
      /** 本次运行里实际走过的签名路径（来自预热/自检）。 */
      supported: typeof platform.native.ntHelper.warmupSigner === 'function',
    };
  }),

  /** 重新扫描 `wrapper.node`（命中缓存时只 dlopen + 校验），返回最新状态。 */
  rescanSigner: procedure.mutation(async () => {
    const platform = requirePlatform();
    const result = await rescanSignerImpl();
    const wrapperPath = result?.wrapperPath ?? null;
    return {
      ...describeSignerCache(platform.appDataRoot(), wrapperPath, readQqVersion(wrapperPath)),
      warmup: result,
      supported: typeof platform.native.ntHelper.warmupSigner === 'function',
    };
  }),

  qqDebugCopyStatus: procedure.query(() => requireDebugCopyDesktop().status()),
  qqDebugCopyAction: procedure
    .input(
      z.object({
        action: z.enum(QQ_DEBUG_COPY_ACTIONS),
        expectedSourcePid: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const manager = requireDebugCopyDesktop();
      if (input.action !== 'switch' || input.expectedSourcePid === undefined)
        return manager.perform(input.action);
      const uin = currentLiveAccountUin();
      const platform = requirePlatform();
      const pid = uin
        ? await (platform.resolveQqPidAsync?.(uin) ?? platform.resolveQqPid(uin))
        : null;
      if (pid !== input.expectedSourcePid)
        throw new Error('当前账号的 QQ 登录状态已变化，请重新检查。');
      return manager.perform('switch', pid);
    }),
  qqDebugCopyPermission: procedure
    .input(z.object({ action: z.enum(QQ_DEBUG_COPY_PERMISSION_ACTIONS) }))
    .mutation(async ({ input }) => {
      await requireDebugCopyDesktop().permission(input.action, getHost());
      return true;
    }),

  listAccounts: procedure.query(async () => {
    const accounts = await requireBootstrap().detect.listAccounts();
    return accounts.map(({ uin, userName, avatarUrl, lastLoginAt, a1Key, guid }) => ({
      uin,
      userName,
      avatarUrl,
      lastLoginAt,
      hasA1Key: Boolean(a1Key),
      hasGuid: Boolean(guid),
    }));
  }),

  /**
   * Resolve the running QQ pid hosting this account (db-lock probe, QQ-name
   * filtered by the platform) — or null when no QQ instance for this account
   * is around.
   */
  resolveQqPid: procedure.input(z.object({ uin: z.string().min(1) })).query(async ({ input }) => {
    const boot = requireBootstrap();
    // Linux resolves the account dir from uid; seed it before probing so a
    // fresh account (uid not yet saved to config) still resolves.
    await ensureUidForUin(boot, input.uin);
    return requirePlatform().resolveQqPid(input.uin);
  }),

  /**
   * macOS only: is 系统完整性保护（SIP）still on? `true` = on, `false` = off,
   * `null` = not macOS / couldn't tell.
   *
   * 只提供系统状态；读取能力取决于目标和读取端的签名，不能单凭 SIP 判断。
   */
  sipEnabled: procedure.query(() => requirePlatform().sipEnabled()),

  /** Online-instance probe (with the single-process uin-iteration refinement). */
  probeOnline: procedure
    .input(z.object({ knownUins: z.array(z.string()).default([]) }).optional())
    .query(async ({ input }) => {
      const probe = requireBootstrap().globalConfig.probeOnline(input?.knownUins ?? []);
      let runningCount: number | null = null;
      if (probe.count === null) {
        runningCount = await runningQqCount(requirePlatform().kind);
      }
      return { ...probe, runningCount };
    }),

  /** Count of user-data directories under the Tencent Files root. */
  countUserDataDirs: procedure.query(() => {
    return requireBootstrap().globalConfig.countUserDataDirs();
  }),

  // ---- chart stats ----

  /** Largest database files for an account (language-bar chart). */
  dbFileSizes: procedure
    .input(z.object({ uin: z.string(), topN: z.number().int().positive().max(20).optional() }))
    .query(async ({ input }) => {
      const boot = requireBootstrap();
      // Linux resolves the account dir from uid; seed it before scanning so
      // the pre-open stats screen works (the account isn't open yet).
      await ensureUidForUin(boot, input.uin);
      return boot.globalConfig.dbFileSizes(input.uin, input.topN ?? 8);
    }),

  /** nt_data subdirectory sizes for an account (space chart; may be slow). */
  ntDataSizes: procedure.input(z.object({ uin: z.string() })).query(async ({ input }) => {
    const boot = requireBootstrap();
    await ensureUidForUin(boot, input.uin);
    return boot.globalConfig.ntDataSubdirSizes(input.uin);
  }),

  /**
   * Live total size of the account's user-data directory: emits
   * `{ bytes, done }` every ~100 ms while scanning (huge trees take a while),
   * with a terminal `done: true` event. The UI animates the growing number
   * instead of sitting on a static spinner.
   */
  accountDirSizeProgress: procedure
    .input(z.object({ uin: z.string() }))
    .subscription(({ input }) => {
      return observable<DirSizeProgress>((emit) => {
        const boot = requireBootstrap();
        void ensureUidForUin(boot, input.uin);
        const iterator = boot.globalConfig.accountDirSizeStream(input.uin)[Symbol.asyncIterator]();
        let cancelled = false;
        void (async (): Promise<void> => {
          try {
            for (;;) {
              const next = await iterator.next();
              if (next.done || cancelled) break;
              emit.next(next.value);
            }
            emit.complete();
          } catch (e) {
            emit.error(e);
          }
        })();
        return () => {
          cancelled = true;
          void iterator.return?.(undefined);
        };
      });
    }),

  // ---- user config ----

  readConfig: procedure.query(() => {
    return requireBootstrap().userConfig.read();
  }),

  listAccountConfigs: procedure.query(() => {
    return requireBootstrap().userConfig.listAccountConfigs();
  }),

  deleteAccountConfig: procedure.input(z.object({ configId: z.string() })).mutation(({ input }) => {
    const config = requireBootstrap().userConfig;
    const record = config.listAccountConfigs().find((entry) => entry.configId === input.configId);
    if (!record) return true;
    const current = () => getAppContext().account?.context.uin;
    return withAccountInstance(
      record.uin,
      async () => {
        if (getAppContext().services?.accountConfig.getRecord()?.configId === record.configId)
          throw new Error('请先退出此账号数据源。');
        config.deleteAccountConfig(record.configId);
        return true;
      },
      current,
    );
  }),

  // ---- auto-enter target ----

  getAutoEnter: procedure
    .input(z.object({ startup: z.boolean() }).optional())
    .query(({ input }) => {
      const config = requireBootstrap().userConfig;
      if (!input?.startup) return config.getAutoEnter();
      return getHost().startupReadOnly ? null : config.getStartupAutoEnter();
    }),

  setAutoEnter: procedure
    .input(z.object({ uin: z.string(), dataDir: z.string().optional() }))
    .mutation(({ input }) => {
      const boot = requireBootstrap();
      const dataDir = input.dataDir ?? boot.globalConfig.accountDataDir(input.uin) ?? undefined;
      const configId = accountConfigId(input.uin, dataDir);
      boot.userConfig.setAutoEnter({ configId, uin: input.uin, ...(dataDir ? { dataDir } : {}) });
      logger.info('set auto-enter target from bootstrap router', {
        event: 'router-set-auto-enter',
        accountUin: input.uin,
        dataDir: dataDir ?? null,
        configId,
      });
      return true;
    }),

  clearAutoEnter: procedure
    .input(
      z
        .object({
          configId: z.string().optional(),
          uin: z.string(),
          dataDir: z.string().optional(),
        })
        .optional(),
    )
    .mutation(({ input }) => requireBootstrap().userConfig.clearAutoEnter(input)),

  // ---- version (设置 → 版本) ----

  /** WeQ app version + the runtime versions, for the 版本 page. */
  getVersionInfo: procedure.query(() => {
    const host = getHost();
    return {
      app: host.appVersion(),
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      isDev: !host.isPackaged(),
    };
  }),

  getDevelopmentFeatures: procedure.query(() => ({
    dressTools: developmentDressToolsEnabled(),
  })),

  /**
   * 内置 native 组件的构建信息（构建时间 / 过期时间 / 有效期长度）。
   *
   * 直接读 `.node` 自报的 `getBuildInfo()`，**不经过** native 加载校验 —— 构建
   * 过期时 `loadNative` 会抛错，但版本页仍要能显示过期时间。老 `.node` 没有这个
   * 函数、或读不到时返回 null（版本页显示「未知」）。
   */
  getNativeBuildInfo: procedure.query(() => readNativeBuildInfo()),

  // ---- app settings (设置 → 账号基础 / 全局设置) ----

  /** Full, defaulted global settings (realtime / 自动读取 QQ 内存 / …). */
  getSettings: procedure.query(() => {
    const ctx = getAppContext();
    const host = getHost();
    const settings = requireBootstrap().userConfig.getSettings();
    const remoteAccount = host.accountScoped && host.remoteClient;
    return {
      ...settings,
      ...(host.remoteClient ? { mcp: { ...settings.mcp, token: '' } } : {}),
      ...(remoteAccount
        ? {
            oneBotByUin: {},
            typingStatus: {
              ...settings.typingStatus,
              hidden: settings.typingStatus.hidden.filter(
                (record) => record.accountConfigId === ctx.services?.accountConfig.getConfigId(),
              ),
            },
            ocr: {
              ...settings.ocr,
              autoReceivedTargets: settings.ocr.autoReceivedTargets.filter(
                (record) => record.accountConfigId === ctx.services?.accountConfig.getConfigId(),
              ),
            },
          }
        : {}),
      startupReadOnly: host.startupReadOnly,
      aiApiStatus: aiApiStatus(settings),
    };
  }),

  setContactCard: procedure
    .input(
      z.object({
        visible: z.record(z.boolean()),
        order: z.array(z.string()).max(100),
        groupOrder: z.array(z.string()).max(100),
      }),
    )
    .mutation(
      ({ input }) =>
        requireBootstrap().userConfig.setSettings({
          contactCard: normalizeContactCard(input),
        }).contactCard,
    ),

  setHomeSettings: procedure
    .input(
      z.object({
        preferQqShow: z.boolean().optional(),
        showTags: z.boolean().optional(),
        showGreeting: z.boolean().optional(),
        showHitokoto: z.boolean().optional(),
        blockedWords: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
      }),
    )
    .mutation(({ input }) => {
      const config = requireBootstrap().userConfig;
      return config.setSettings({ home: { ...config.getSettings().home, ...input } }).home;
    }),

  setExportSaveMode: procedure
    .input(z.object({ mode: z.enum(['preset', 'before']) }))
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({ exportSaveMode: input.mode })
        .exportSaveMode;
    }),

  setExportSaveDefaults: procedure.input(exportSavePolicyInput).mutation(({ input }) => {
    if (input.filePath || input.uniqueFileName) throw new Error('全局默认保存位置只能是文件夹。');
    const config = requireBootstrap().userConfig;
    if (input.mode !== 'preset') return config.setSettings({ exportSaveMode: input.mode });
    const host = getHost();
    const selected = input.directory ?? config.getSettings().defaultExportDir ?? host.exportRoot;
    const policy = copyExportSavePolicy({
      mode: 'preset',
      directory: host.exportRoot ? resolveExportSaveDirectory(host.exportRoot, selected) : selected,
    });
    if (policy.directory) assertQqFileWriteAllowed(policy.directory);
    return config.setSettings({ exportSaveMode: policy.mode, defaultExportDir: policy.directory });
  }),

  pickExportSaveDirectory: procedure.mutation(() =>
    getHost().pickDirectory({ title: '选择导出保存位置' }),
  ),

  prepareExportSave: procedure
    .input(
      exportSavePolicyInput.extend({
        ...exportAccountBindingInput.shape,
        output: exportOutputPlanInput.optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const current = bindExportSaveRequest(input, () => {
        const context = getAppContext();
        return {
          uin: context.account?.context.uin.toString(),
          configId: context.services?.accountConfig.getRecord()?.configId,
          services: context.services,
        };
      });
      const host = getHost();
      const settings = requireBootstrap().userConfig.getSettings();
      const manager = getAppContext().services?.exportManager;
      const output = input.output
        ? manager
          ? manager.getOutputShape(input.output)
          : describeExportOutput(input.output, {
              avatar: false,
              transcribe: false,
              ocr: false,
              dress: false,
            })
        : undefined;
      return prepareExportDestination(input, settings.defaultExportDir, host, output, current);
    }),

  /**
   * 设置导出中心的默认保存目录（null = 清除，恢复逐任务弹窗）。
   */
  setDefaultExportDir: procedure
    .input(z.object({ dir: z.string().min(1).nullable() }))
    .mutation(({ input }) => {
      if (input.dir) assertQqFileWriteAllowed(input.dir);
      requireBootstrap().userConfig.setSettings({ defaultExportDir: input.dir });
      return true;
    }),

  /**
   * 弹系统目录选择框并保存为导出默认保存目录。取消返回 null（不修改设置）。
   */
  pickDefaultExportDir: procedure.mutation(async (): Promise<string | null> => {
    const picked = await getHost().pickDirectory({ title: '选择默认导出保存文件夹' });
    if (!picked) return null;
    assertQqFileWriteAllowed(picked);
    requireBootstrap().userConfig.setSettings({ defaultExportDir: picked });
    return picked;
  }),

  // ---- 通话录音（设置 → 通话与录音） ----

  /** 更新通话录音设置；只传要改的字段。 */
  setCallRecording: procedure
    .input(
      z.object({
        mode: z.enum(['self', 'peer', 'mixed']).optional(),
        systemAudio: z.boolean().optional(),
        dir: z.string().min(1).nullable().optional(),
        /** 通话的全部 UDP 流量落盘（pcapng，格式与 UDP 抓包面板导出一致）。 */
        udpTrace: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({ callRecording: input }).callRecording;
    }),

  /**
   * 禁用通话 P2P 直连（排障开关），媒体全程走服务端中继。
   *
   * **必须在发起通话前改**：媒体路径在会话生命周期内由 `CallSession` 自行
   * 维护，进行中的通话不会因为改了这个开关而切换路径。
   */
  setCallDisableP2P: procedure.input(z.object({ disabled: z.boolean() })).mutation(({ input }) => {
    return requireBootstrap().userConfig.setSettings({ callDisableP2P: input.disabled })
      .callDisableP2P;
  }),

  /** 弹系统目录选择框并保存为录音目录。取消返回 null（不修改设置）。 */
  pickCallRecordingDir: procedure.mutation(async (): Promise<string | null> => {
    const picked = await getHost().pickDirectory({ title: '选择通话录音保存文件夹' });
    if (!picked) return null;
    requireBootstrap().userConfig.setSettings({ callRecording: { dir: picked } });
    return picked;
  }),

  /**
   * 导出中心各模式的最近一次灯箱配置（纯 UI 缓存，用于下次打开时回填状态）。
   */
  getExportPresets: procedure.query(() => {
    return requireBootstrap().userConfig.getExportPresets();
  }),

  /**
   * 保存某个导出模式的最近一次灯箱配置（其余模式不变），返回更新后的完整快照。
   */
  setExportPreset: procedure
    .input(
      z.object({
        variant: z.enum(['full', 'scheduled', 'qzone', 'contacts']),
        formats: z.array(messageExportFormatInput.or(z.literal('vcard'))).min(1),
        options: exportPresetOptionsSchema,
        schedule: exportPresetScheduleSchema.optional(),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setExportPreset(input);
    }),

  /**
   * Toggle 启用数据库监听. Persists, then applies live to the open account so the
   * nt_msg.db watcher mounts/unmounts immediately (no re-open needed).
   */
  setRealtimeEnabled: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ realtimeEnabled: input.enabled });
    getAppContext().applyRealtime(input.enabled);
    getAppContext().services?.qqClientSync?.refreshLive();
    return true;
  }),

  /** 各窗口与 Web 客户端读取同一宿主的有效运行态。 */
  getFullModeState: procedure.query(() => ({ allowed: fullModeAllowed(getAppContext()) })),

  setQqStatusIndicatorEnabled: procedure
    .input(z.object({ enabled: z.boolean() }).strict())
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ qqStatusIndicatorEnabled: input.enabled });
      return true;
    }),

  setRestrictedModeBannerEnabled: procedure
    .input(z.object({ enabled: z.boolean() }).strict())
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({
        restrictedModeBannerEnabled: input.enabled,
        notificationEvents: { runtime: { banner: input.enabled } },
      });
      return true;
    }),

  setQqCapabilityMode: procedure
    .input(z.object({ mode: z.enum(QQ_CAPABILITY_MODES), disconnectProxy: z.boolean().optional() }))
    .mutation(({ input }) => setQqCapabilityMode(input.mode, input.disconnectProxy)),

  setPtLoginCredentialsEnabled: procedure
    .input(z.object({ enabled: z.boolean() }).strict())
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ ptLoginCredentialsEnabled: input.enabled });
      return true;
    }),

  setQqSigningMode: procedure
    .input(z.object({ mode: z.enum(['vm', 'sign_core']) }))
    .mutation(
      ({ input }) =>
        requireBootstrap().userConfig.setSettings({ qqSigningMode: input.mode }).qqSigningMode,
    ),

  /** 旧登录入口的快捷开启只选择在线能力档位。 */
  setAutoAttachQq: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    const { userConfig } = requireBootstrap();
    if (userConfig.getSetting('autoAttachQq') !== input.enabled)
      saveQqCapabilityPreference(
        input.enabled
          ? isQqSyncProxyEnabled(requireBootstrap().qqSyncRoot)
            ? 'complete'
            : 'online'
          : 'local',
      );
    return true;
  }),

  getQqClientSyncStatus: procedure.query(async () => {
    const ctx = getAppContext();
    const { qqSyncRoot, userConfig } = requireBootstrap();
    const accountUin = ctx.account ? String(ctx.account.context.uin) : null;
    const accountConfigId = ctx.services?.accountConfig.getRecord()?.configId ?? null;
    const liveAccount = accountUin !== null && !ctx.accountIsStatic;
    const sync = ctx.services?.qqClientSync;
    const protection = ctx.services?.antiRecall.protection();
    const complete = userConfig.getSetting('qqCapabilityMode') === 'complete';
    const status = await qqSyncStatus(qqSyncRoot);
    const uses = {
      sync: complete,
      liveMessages: complete,
      antiRecall: protection?.enabled === true && protection.method !== 'database',
    };
    const connectionExpected =
      liveAccount && Boolean(sync) && (complete || (status.enabled && uses.antiRecall));
    const connected = status.running && liveAccount && status.accounts.includes(accountUin);
    const connecting =
      status.running &&
      liveAccount &&
      !connected &&
      (status.connectingAccounts?.includes(accountUin) ??
        (status.connecting === true && status.accounts.length === 0));
    return {
      ...status,
      accountUin,
      accountConfigId,
      uses,
      connectionExpected,
      connected,
      connecting,
      tasks: sync?.status() ?? null,
    };
  }),

  setQqClientSyncPort: procedure
    .input(z.object({ port: z.number().int().min(1).max(65535) }).strict())
    .mutation(({ input }) => setQqSyncPort(requireBootstrap().qqSyncRoot, input.port)),

  /**
   * 空闲自动上锁阈值（分钟）。0 = 关闭自动上锁。渲染层的 AppLockOverlay
   * 读取该值驱动空闲计时；手动上锁与之无关，始终可用。
   */
  setAutoLockMinutes: procedure
    .input(z.object({ minutes: z.number().int().min(0).max(120) }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ autoLockMinutes: input.minutes });
      return true;
    }),

  /** 应用锁总开关（设置 → 应用锁）。关闭后手动 / 自动上锁都不生效。 */
  setAppLockEnabled: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ appLock: { enabled: input.enabled } });
    return true;
  }),

  /**
   * 应用锁解锁方式（设置 → 应用锁）：'totp' = WeQ 验证器（默认），
   * 'system' = Windows Hello / Touch ID。
   */
  setAppLockMethod: procedure
    .input(z.object({ method: z.enum(['totp', 'system']) }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ appLock: { method: input.method } });
      return true;
    }),

  /**
   * 关闭按钮行为（最小化到托盘 / 直接退出 / 每次询问）。主进程的 window
   * 'close' 拦截会在下一次关闭时读取该值——纯持久化，无需即时应用。
   */
  setWindowCloseBehavior: procedure
    .input(z.object({ behavior: z.enum(['ask', 'tray', 'quit']) }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ windowCloseBehavior: input.behavior });
      return true;
    }),

  setWindowsStyleControls: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ windowsStyleControls: input.enabled });
      refreshWindowControls();
      return true;
    }),

  resetNotificationEvents: procedure.mutation(() => {
    const config = requireBootstrap().userConfig;
    const next = normalizeNotificationEvents(undefined);
    config.setSettings({
      notificationEvents: next,
      restrictedModeBannerEnabled: next.runtime.banner,
      suppressDbDamageReminder: false,
    });
    config.patchSharedPreference('mail', { mailNotifications: true });
    const notifyEnabled = next.recall.banner || next.recall.system;
    config.patchSharedPreference('antiRecall', { notifyEnabled });
    const services = getAppContext().services;
    void services?.mail.setNotifications(true).catch(() => {});
    services?.antiRecall.setNotify({ enabled: notifyEnabled });
    return next;
  }),

  setNotificationEvents: procedure.input(notificationEventUpdateInput).mutation(({ input }) => {
    const config = requireBootstrap().userConfig;
    const current = config.getSettings().notificationEvents;
    const patch = notificationEventPatch(current, input);
    const next = config.setSettings({ notificationEvents: patch }).notificationEvents;
    const services = getAppContext().services;
    if (input.events.includes('mail')) {
      const enabled = next.mail.banner || next.mail.system;
      config.patchSharedPreference('mail', { mailNotifications: enabled });
      void services?.mail.setNotifications(enabled).catch(() => {});
    }
    if (input.events.includes('recall')) {
      const enabled = next.recall.banner || next.recall.system;
      if (services) services.antiRecall.setNotify({ enabled });
      else config.patchSharedPreference('antiRecall', { notifyEnabled: enabled });
    }
    if (input.events.includes('runtime'))
      config.setSettings({ restrictedModeBannerEnabled: next.runtime.banner });
    if (input.events.includes('databaseDamage'))
      config.setSettings({
        suppressDbDamageReminder: !next.databaseDamage.banner && !next.databaseDamage.system,
      });
    return next;
  }),

  notifyConfiguredEvent: procedure
    .input(
      z.object({
        event: z.custom<NotificationEvent>(
          (value) =>
            typeof value === 'string' && NOTIFICATION_EVENTS.includes(value as NotificationEvent),
        ),
        title: z.string().max(512),
        body: z.string().max(2048),
        clickId: z.string().uuid().optional(),
        dedupeKey: z.string().max(512).optional(),
      }),
    )
    .mutation(({ input }) => {
      if (!requireBootstrap().userConfig.getSettings().notificationEvents[input.event].system)
        return false;
      const key = input.dedupeKey && `${input.event}:${input.dedupeKey}`;
      if (key && configuredNotificationKeys.has(key)) return false;
      const shown =
        getHost().showMessageNotification?.({ title: input.title, body: input.body }, () => {
          if (input.clickId) pushNotificationClick(input.clickId);
        }) ?? false;
      if (shown && key) {
        configuredNotificationKeys.add(key);
        if (configuredNotificationKeys.size > 5000)
          configuredNotificationKeys.delete(configuredNotificationKeys.values().next().value!);
      }
      return shown;
    }),

  consumeNotificationClick: procedure.mutation(() => consumeNotificationClick()),
  onNotificationClick: procedure.subscription(() =>
    observable<{ pending: true }>((emit) => {
      const listener = () => emit.next({ pending: true });
      notificationClickEvents.on('click', listener);
      return () => notificationClickEvents.off('click', listener);
    }),
  ),

  setToastDuration: procedure
    .input(
      z.object({
        kind: z.enum(TOAST_TIMED_KINDS),
        seconds: z.number().int().refine(isToastDuration, '请输入 -1 或 1 至 86400 的整数秒数'),
      }),
    )
    .mutation(
      ({ input }) =>
        requireBootstrap().userConfig.setSettings({
          toastDurations: { [`${input.kind}Seconds`]: input.seconds },
        }).toastDurations,
    ),

  /**
   * 是否把纯文本消息里的 Markdown 也渲染。渲染层通过 App.tsx 的 TextMarkdownContext
   * 读取（getSettings 查询失效后自动生效）——纯持久化，无需主进程侧应用。
   */
  setRenderTextMarkdown: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ renderTextMarkdown: input.enabled });
      return true;
    }),

  /**
   * 头像挂件是否叠在聊天页头像上。渲染层通过 App.tsx 的共享 Context
   * 读取——纯持久化，无需主进程侧应用。
   */
  setShowAvatarPendant: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showAvatarPendant: input.enabled });
      return true;
    }),

  /**
   * 聊天头像是否改用 QQ 秀形象（同时不叠加头像挂件）。渲染层通过 App.tsx 的
   * ChatQqShowEnabledContext 读取——纯持久化，无需主进程侧应用。
   */
  setShowChatQqShow: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ showChatQqShow: input.enabled });
    return true;
  }),

  /** QQ 秀 URL 本地映射的有效期（分钟）。 */
  setQqShowCacheMinutes: procedure
    .input(
      z.object({
        minutes: z
          .number()
          .int()
          .min(1)
          .max(365 * 1440),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({ qqShowCacheMinutes: input.minutes })
        .qqShowCacheMinutes;
    }),

  /** 兼容旧客户端的「不再提醒」，新客户端使用数据库异常事件的双渠道设置。 */
  setSuppressDbDamageReminder: procedure
    .input(z.object({ suppressed: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({
        suppressDbDamageReminder: input.suppressed,
        notificationEvents: {
          databaseDamage: {
            banner: !input.suppressed,
            ...(input.suppressed ? { system: false } : {}),
          },
        },
      });
      return true;
    }),

  /**
   * 头像与图片/视频封面是否由渲染层直连 QQ CDN（省服务端带宽，代价是绕开本地缓存）。
   * 渲染层通过 App.tsx 的 PreferCdnContext 读取——纯持久化，无需主进程侧应用。
   */
  setPreferCdn: procedure
    .input(z.object({ enabled: z.boolean(), remote: z.boolean().optional() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings(
        input.remote ? { preferRemoteCdn: input.enabled } : { preferCdn: input.enabled },
      );
      return true;
    }),

  getTypingStatusSettings: procedure.query(() => {
    const settings = requireBootstrap().userConfig.getSettings().typingStatus;
    const host = getHost();
    if (!host.accountScoped || !host.remoteClient) return settings;
    const configId = getAppContext().services?.accountConfig.getConfigId();
    return {
      ...settings,
      hidden: settings.hidden.filter((record) => record.accountConfigId === configId),
    };
  }),

  /** 隐藏正在输入状态的启用范围：off=默认展示 / selected=按会话 / all=全部隐藏。 */
  setTypingStatusMode: procedure
    .input(z.object({ mode: z.enum(['off', 'selected', 'all']) }))
    .mutation(({ input }) => requireBootstrap().userConfig.setTypingStatusMode(input.mode)),

  /** 整体替换「隐藏正在输入状态的会话」清单。 */
  setTypingStatusHidden: procedure
    .input(
      z.object({
        ...optionalAccountBinding,
        hidden: z.array(
          z.object({
            accountUin: z.string().min(1),
            accountConfigId: z.string().min(1),
            uid: z.string().min(1),
            name: z.string(),
          }),
        ),
      }),
    )
    .mutation(({ input }) => {
      assertAccountBinding(input);
      const owner = requireBootstrap().userConfig;
      if (getHost().accountScoped && getHost().remoteClient) {
        const { account, services } = getAppContext();
        if (!account || !services) throw new Error('账号已关闭。');
        const configId = services.accountConfig.getConfigId();
        const uin = String(account.context.uin);
        const result = owner.setTypingStatusHiddenForAccount(uin, configId, input.hidden);
        return {
          ...result,
          hidden: result.hidden.filter((record) => record.accountConfigId === configId),
        };
      }
      if (input.expectedAccountConfigId) {
        return owner.setTypingStatusHiddenForAccount(
          input.expectedAccountUin!,
          input.expectedAccountConfigId,
          input.hidden,
        );
      }
      return owner.setTypingStatusHidden(input.hidden);
    }),

  previewLogRetention: procedure
    .input(
      z.object({
        days: z.number().int().min(0).max(MAX_LOG_RETENTION_DAYS),
        capacityMiB: z.custom<HistoryCapacityMiB>(isHistoryCapacityMiB),
      }),
    )
    .query(
      ({ input }) =>
        planLogRetention({
          logRetentionDays: input.days,
          logCapacityMiB: input.capacityMiB,
        }).preview,
    ),

  setLogRetentionDays: procedure
    .input(
      z.object({
        days: z.number().int().min(0).max(MAX_LOG_RETENTION_DAYS).optional(),
        capacityMiB: z.custom<HistoryCapacityMiB>(isHistoryCapacityMiB).optional(),
        confirmPrune: z.boolean().optional(),
        pruneConfirmation: z.string().nullable().optional(),
      }),
    )
    .mutation(({ input }) => {
      const config = requireBootstrap().userConfig;
      const policy = {
        logRetentionDays: input.days ?? config.getSetting('logRetentionDays'),
        logCapacityMiB: input.capacityMiB ?? config.getSetting('logCapacityMiB'),
      };
      const plan = planLogRetention(policy);
      if (input.pruneConfirmation !== undefined)
        assertLogPruneConfirmed(plan, input.pruneConfirmation);
      if (plan.targets.size && input.confirmPrune === false)
        throw new Error('当前日志会被新保存策略删除，请重新确认后保存');
      config.setSettings(policy);
      return runLogRetentionSweep(policy, plan);
    }),

  setDatabaseReadConcurrency: procedure
    .input(z.object({ concurrency: z.number().int().min(1).max(8) }))
    .mutation(
      ({ input }) =>
        requireBootstrap().userConfig.setSettings({ databaseReadConcurrency: input.concurrency })
          .databaseReadConcurrency,
    ),

  databaseReadCapabilities: procedure.query(() => ({
    parallelAvailable:
      typeof getAppContext().platform?.native.ntHelper.executeDatabaseRead === 'function',
  })),

  setQzonePublicRefreshCooldown: procedure
    .input(
      z.object({ minutes: z.number().int().min(0).max(MAX_QZONE_PUBLIC_REFRESH_COOLDOWN_MINUTES) }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({
        qzonePublicRefreshCooldownMinutes: input.minutes,
      }).qzonePublicRefreshCooldownMinutes;
    }),

  setQzoneForwardQuotePrevious: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({
        qzoneForwardQuotePrevious: input.enabled,
      }).qzoneForwardQuotePrevious;
    }),

  setQzonePersonClickAction: procedure
    .input(z.object({ action: z.enum(['profile', 'space']) }))
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({
        qzonePersonClickAction: input.action,
      }).qzonePersonClickAction;
    }),

  setQzoneNamePriority: procedure
    .input(z.object({ priority: z.enum(['remark', 'nickname']) }))
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({ qzoneNamePriority: input.priority })
        .qzoneNamePriority;
    }),

  setQzonePagination: procedure
    .input(
      z.object({
        windowSeconds: z.number().int().min(1).max(3600),
        maxPages: z.number().int().min(1).max(1000),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({ qzonePagination: input }).qzonePagination;
    }),

  /**
   * 链接卡片显示与自动联网补全分别保存；截图仅在联网补全时使用。
   */
  setLinkPreview: procedure
    .input(
      z.object({
        enabled: z.boolean().optional(),
        autoFetch: z.boolean().optional(),
        screenshot: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ linkPreview: input });
      return true;
    }),

  /** 是否显示会话内消息序号。 */
  setShowMessageSeq: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ showMessageSeq: input.enabled });
    return true;
  }),

  setShowMessageDate: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ showMessageDate: input.enabled });
    return true;
  }),

  setShowMessageTime: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ showMessageTime: input.enabled });
    return true;
  }),

  setShowMessageUnreadBadge: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showMessageUnreadBadge: input.enabled });
      return true;
    }),

  setReadFromFirstUnread: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ readFromFirstUnread: input.enabled });
      return true;
    }),

  setPreserveUnreadUntilRead: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ preserveUnreadUntilRead: input.enabled });
      return true;
    }),

  setShowContactUnreadCount: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showContactUnreadCount: input.enabled });
      return true;
    }),

  setAutoFollowLatestMessages: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ autoFollowLatestMessages: input.enabled });
      return true;
    }),

  setJumpToLatestAfterSend: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ jumpToLatestAfterSend: input.enabled });
      return true;
    }),

  setShowScrollToBottomButton: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showScrollToBottomButton: input.enabled });
      return true;
    }),

  setChatImageCacheMiB: procedure
    .input(z.object({ miB: z.number().int().min(0).max(MAX_CHAT_IMAGE_CACHE_MIB) }))
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({ chatImageCacheMiB: input.miB })
        .chatImageCacheMiB;
    }),

  setChatMessagePrewarmMiB: procedure
    .input(z.object({ miB: z.number().int().min(0).max(MAX_CHAT_MESSAGE_PREWARM_MIB) }))
    .mutation(
      ({ input }) =>
        requireBootstrap().userConfig.setSettings({ chatMessagePrewarmMiB: input.miB })
          .chatMessagePrewarmMiB,
    ),

  setComposerFont: procedure
    .input(
      z.object({
        choice: z.union([z.literal('default'), z.number().int().min(1).max(0xffff)]).optional(),
        size: z.enum(COMPOSER_FONT_SIZES).optional(),
      }),
    )
    .mutation(({ input }) => {
      const { userConfig } = requireBootstrap();
      if (typeof input.choice === 'number') {
        if (!developmentDressToolsEnabled()) throw new Error('当前未开启个性装扮功能');
        if (!userConfig.getSharedPreference('dress').installedFonts?.includes(input.choice))
          throw new Error('这款字体已移除，请重新选择。');
      }
      return userConfig.setSettings({ composerFont: input }).composerFont;
    }),

  setDefaultMessageFont: procedure
    .input(z.object({ font: z.enum(['plain', 'account']) }))
    .mutation(
      ({ input }) =>
        requireBootstrap().userConfig.setSettings({ defaultMessageFont: input.font })
          .defaultMessageFont,
    ),

  setShowGroupAssistantMessageCount: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showGroupAssistantMessageCount: input.enabled });
      return true;
    }),

  setShowMessageBubble: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showMessageBubble: input.enabled });
      return true;
    }),

  setShowMessageFont: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ showMessageFont: input.enabled });
    return true;
  }),

  /** 兼容旧客户端的合并开关，同时更新气泡与字体。 */
  setShowMsgDecoration: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ showMsgDecoration: input.enabled });
      return true;
    }),

  /** 导入/清除外部安卓 chatpic 目录（聊天图片兜底）。`dir` 非空时必须是完整的
   *  chatpic 备份（含 chatraw / chatimg / chatthumb 三个子目录），否则抛错。 */
  setExternalChatpic: procedure
    .input(z.object({ dir: z.string(), enabled: z.boolean() }))
    .mutation(({ input }) => {
      if (input.dir) {
        const check = validateChatpicRoot(input.dir);
        if (!check.ok) throw new Error(check.error);
      }
      requireBootstrap().userConfig.setSettings({
        externalChatpic: { dir: input.dir, enabled: input.enabled },
      });
      return true;
    }),

  /** 弹窗选目录 → 校验三个子目录 → 持久化并自动启用。返回结果供界面提示。 */
  pickExternalChatpicDir: procedure.mutation(async () => {
    const picked = await getHost().pickDirectory({
      title: '选择安卓 chatpic 目录（…/Tencent/MobileQQ/chatpic）',
    });
    if (!picked) return { dir: '', enabled: false, error: '' };
    const check = validateChatpicRoot(picked);
    if (!check.ok) return { dir: '', enabled: false, error: check.error };
    requireBootstrap().userConfig.setSettings({
      externalChatpic: { dir: picked, enabled: true },
    });
    return { dir: picked, enabled: true, error: '' };
  }),

  // ---- 外部 rkey 服务器（NapCat）----
  // 全局配置：rkey 与账号权限关系不大，一份配置所有账号通用。媒体下载在本地
  // rkey（需在线 QQ）不可用时会回退到这里，见 service 侧 external_rkey.ts。

  /** 保存（新增或更新）一条外部 rkey 服务器配置。地址自动剥掉 /get_rkey_server 后缀。 */
  saveExternalRkeyServer: procedure
    .input(
      z.object({
        id: z.string().optional(),
        name: z.string(),
        baseUrl: z.string(),
        accessToken: z.string(),
      }),
    )
    .mutation(({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      const baseUrl = normalizeNapcatBaseUrl(input.baseUrl);
      if (!baseUrl) throw new Error('服务器地址无效');
      const token = input.accessToken.trim();
      if (!token) throw new Error('access_token 不能为空');
      const cfg = userConfig.getSettings().externalRkey;
      const existing = input.id ? cfg.servers.find((s) => s.id === input.id) : undefined;
      const id = existing ? existing.id : randomBytes(16).toString('hex');
      const name = input.name.trim() || hostOfServerUrl(baseUrl);
      const entry = { id, name, baseUrl, accessToken: token };
      const servers = existing
        ? cfg.servers.map((s) => {
            if (s.id !== id) return s;
            // 改了地址或 token，缓存的 rkey 可能来自旧服务器，作废重拉。
            if (s.baseUrl !== baseUrl || s.accessToken !== token) {
              const { privateRkey, groupRkey, expiredTime, fetchedAt, ...rest } = s;
              void privateRkey;
              void groupRkey;
              void expiredTime;
              void fetchedAt;
              return { ...rest, ...entry };
            }
            return { ...s, ...entry };
          })
        : [...cfg.servers, entry];
      // 编辑保留原启用状态；新增不自动启用，由用户决定是否开启。
      const enabledServerId = cfg.enabledServerId;
      userConfig.setSettings({ externalRkey: { servers, enabledServerId } });
      return userConfig.getSettings().externalRkey;
    }),

  /** 删除一条配置；删除的是当前启用项时自动回到「不启用」。 */
  deleteExternalRkeyServer: procedure.input(z.object({ id: z.string() })).mutation(({ input }) => {
    const userConfig = requireBootstrap().userConfig;
    const cfg = userConfig.getSettings().externalRkey;
    const servers = cfg.servers.filter((s) => s.id !== input.id);
    const enabledServerId = cfg.enabledServerId === input.id ? null : cfg.enabledServerId;
    userConfig.setSettings({ externalRkey: { servers, enabledServerId } });
    return userConfig.getSettings().externalRkey;
  }),

  /** 启用/停用某条配置：同时只能启用一条，传 null 表示全部停用。 */
  setExternalRkeyEnabled: procedure
    .input(z.object({ serverId: z.string().nullable() }))
    .mutation(({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      const cfg = userConfig.getSettings().externalRkey;
      const enabledServerId =
        input.serverId && cfg.servers.some((s) => s.id === input.serverId) ? input.serverId : null;
      userConfig.setSettings({ externalRkey: { enabledServerId } });
      return userConfig.getSettings().externalRkey;
    }),

  /** 测试与外部服务器的连通性（只探测，不写缓存、不影响启用状态）。 */
  testExternalRkeyServer: procedure
    .input(z.object({ baseUrl: z.string(), accessToken: z.string() }))
    .mutation(async ({ input }) => {
      const result = await requireBootstrap().externalRkey.test(input.baseUrl, input.accessToken);
      return { ok: true, name: result.name, expiredTime: result.expiredTime };
    }),

  // ---- SSE 消息推送（设置 → SSE 推送）----

  /** 新增 / 编辑一条推送目标；编辑保留原启用状态，新增不自动启用。 */
  saveSsePushServer: procedure
    .input(
      z.object({
        id: z.string().optional(),
        name: z.string(),
        pushUrl: z.string(),
        accessToken: z.string(),
      }),
    )
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      const pushUrl = normalizeSsePushUrl(input.pushUrl);
      if (!pushUrl) throw new Error('推送地址无效，需以 http(s):// 开头');
      const token = input.accessToken.trim();
      const cfg = userConfig.getSettings().ssePush;
      const existing = input.id ? cfg.servers.find((s) => s.id === input.id) : undefined;
      const id = existing ? existing.id : randomBytes(16).toString('hex');
      const name = input.name.trim() || hostOfServerUrl(pushUrl);
      const entry = { id, name, pushUrl, accessToken: token };
      const servers = existing
        ? cfg.servers.map((s) => (s.id === id ? { ...s, ...entry } : s))
        : [...cfg.servers, entry];
      userConfig.setSettings({ ssePush: { servers, enabledServerId: cfg.enabledServerId } });
      const next = userConfig.getSettings().ssePush;
      await getAppContext().applySsePush(next);
      return next;
    }),

  /** 删除一条推送目标；删的是当前启用项时自动回到「未启用」。 */
  deleteSsePushServer: procedure.input(z.object({ id: z.string() })).mutation(async ({ input }) => {
    const userConfig = requireBootstrap().userConfig;
    const cfg = userConfig.getSettings().ssePush;
    const servers = cfg.servers.filter((s) => s.id !== input.id);
    const enabledServerId = cfg.enabledServerId === input.id ? null : cfg.enabledServerId;
    userConfig.setSettings({ ssePush: { servers, enabledServerId } });
    const next = userConfig.getSettings().ssePush;
    await getAppContext().applySsePush(next);
    return next;
  }),

  /**
   * SSE 推送的运行态。SSE 没有监听端口，只能从服务实例判断：
   * `running` = 有账号且已挂上推送目标；`configured` = 配置里选了目标但可能还没账号。
   */
  getSsePushStatus: procedure.query(() => {
    const cfg = requireBootstrap().userConfig.getSettings().ssePush;
    const target = cfg.servers.find((server) => server.id === cfg.enabledServerId);
    return {
      configured: Boolean(target),
      pushUrl: target?.pushUrl ?? null,
      running: isSsePushActive(),
      accountOpen: Boolean(getAppContext().services),
    };
  }),

  /** 启用 / 停用某条推送目标：同时只能启用一条，传 null 表示全部停用。 */
  setSsePushEnabled: procedure
    .input(z.object({ serverId: z.string().nullable() }))
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      const cfg = userConfig.getSettings().ssePush;
      const enabledServerId =
        input.serverId && cfg.servers.some((s) => s.id === input.serverId) ? input.serverId : null;
      userConfig.setSettings({ ssePush: { enabledServerId } });
      const next = userConfig.getSettings().ssePush;
      await getAppContext().applySsePush(next);
      return next;
    }),

  /** 调整防抖毫秒与大量消息阈值（全局调优）。 */
  setSsePushTuning: procedure
    .input(
      z.object({
        debounceMs: z.number().int().min(100).max(60_000),
        massThreshold: z.number().int().min(1).max(10_000),
      }),
    )
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      userConfig.setSettings({
        ssePush: { debounceMs: input.debounceMs, massThreshold: input.massThreshold },
      });
      const next = userConfig.getSettings().ssePush;
      await getAppContext().applySsePush(next);
      return next;
    }),

  /** 测试推送目标连通性：发一条 ping 事件（只探测，不写配置）。 */
  testSsePushServer: procedure
    .input(z.object({ pushUrl: z.string(), accessToken: z.string() }))
    .mutation(async ({ input }) => {
      const result = await testSsePushTarget({
        pushUrl: input.pushUrl,
        accessToken: input.accessToken,
      });
      return { ok: true, latencyMs: result.latencyMs };
    }),

  /**
   * 群关键词提醒的规则（按账号存）。前端在会话设置里改完就整体写回（按群号
   * keyed），主进程的匹配器立即生效（见 {@link getAppContext().applyGroupKeyword}）。
   *
   * 没有打开的账号时返回空表 —— 规则挂在账号记录上，读不到「当前账号」就没有规则。
   */
  getGroupKeywordRules: procedure.query(() => {
    const accountConfig = getAppContext().services?.accountConfig;
    return accountConfig?.getGroupKeywordRules() ?? {};
  }),

  setGroupKeywordRules: procedure
    .input(
      z.object({
        ...optionalAccountBinding,
        groupId: z.string().min(1).optional(),
        rules: z.record(
          z.string(),
          z.object({
            keywords: z
              .array(
                z.object({
                  keyword: z.string().max(200),
                  memberUids: z.array(z.string()).max(2000),
                }),
              )
              .max(64),
          }),
        ),
      }),
    )
    .mutation(async ({ input }) => {
      assertAccountBinding(input);
      const accountConfig = getAppContext().services?.accountConfig;
      if (!accountConfig) {
        throw new OperationError(
          'No account session open — call bootstrap.openAccount first.',
          'expected',
        );
      }
      const rules = input.groupId ? { ...accountConfig.getGroupKeywordRules() } : input.rules;
      if (input.groupId) {
        const rule = input.rules[input.groupId];
        if (rule) rules[input.groupId] = rule;
        else delete rules[input.groupId];
      }
      accountConfig.setGroupKeywordRules(rules);
      const next = accountConfig.getGroupKeywordRules();
      await getAppContext().applyGroupKeyword(next);
      return next;
    }),

  /**
   * 取一条链接的预览卡片（标题/描述/站点/封面）。抓取全程带 SSRF 闸门 —— 只放行
   * 公网 http(s) 的 80/443，重定向逐跳复检，正文只收 text/html（对方给二进制时
   * body 根本不读）。结果按 URL 落盘缓存，命中不出网。不可预览返回 null。
   */
  linkPreview: procedure
    .input(z.object({ url: z.string().trim().max(2048), cacheOnly: z.boolean().optional() }))
    .query(async ({ input }) => {
      const boot = requireBootstrap();
      if (!boot.userConfig.getSettings().linkPreview.enabled) return null;
      return boot.linkPreview.get(input.url, input.cacheOnly);
    }),

  /**
   * 只落一张封面图（不抓页面），返回 `weq-media://linkpreview?id=` 用的缓存 id。
   * 给「QQ 自己已经把标题/封面存在消息里」的那条路用 —— 元数据本地就有，缺的只是
   * 图的字节。走的是抓取路径同一个闸门（公网 http(s) 80/443、魔数校验、大小上限），
   * 因为这个 URL 一样来自不可信的聊天消息。拿不到返回空串。
   */
  linkCover: procedure
    .input(z.object({ url: z.string().trim().max(2048), cacheOnly: z.boolean().optional() }))
    .query(async ({ input }) => {
      const boot = requireBootstrap();
      if (!boot.userConfig.getSettings().linkPreview.enabled) return '';
      return boot.linkPreview.cacheCover(input.url, input.cacheOnly);
    }),

  /**
   * 当前账号的 OneBot 配置 + 运行时状态。
   *
   * 配置存在 WeQ 的 settings 里（`oneBotByUin[uin]`），**执行**在 weqbot daemon：
   * 这里把两边合成一份给页面 —— `config` 是权威配置，`listeners` 是 daemon 里
   * 真实的监听状态（端口可能因启动失败而缺席）。
   */
  getOneBotStatus: procedure.query(async () => {
    const ctx = getAppContext();
    const uin = ctx.account?.context.uin ?? null;
    const config = uin ? requireBootstrap().userConfig.getSettings().oneBotByUin[uin] : undefined;
    const accountOpen = Boolean(ctx.account && !ctx.accountIsStatic);

    let listeners: ControlOneBotListener[] = [];
    let daemonCheck: string | null = null;
    if (uin && accountOpen) {
      try {
        listeners = (await botRuntime.getOneBot(uin)).listeners;
      } catch (cause) {
        // daemon 起不来不是页面的致命错误：配置仍然可编辑，只是看不到实时状态。
        daemonCheck = cause instanceof Error ? cause.message : String(cause);
      }
    }

    return {
      uin,
      accountOpen,
      enabled: Boolean(config),
      config: config ?? null,
      listeners,
      daemonCheck,
    };
  }),

  suggestOneBotPort: procedure
    .input(z.object({ kind: z.enum(['ws', 'http']), host: z.string().trim().max(255).default('') }))
    .query(({ input }) => {
      const { userConfig } = requireBootstrap();
      if (!getAppContext().account) throw new Error('请先打开账号。');
      const host = input.host === 'localhost' || isIP(input.host) ? input.host : '127.0.0.1';
      return suggestOneBotPort(userConfig.getSettings().oneBotByUin, input.kind, host);
    }),

  /**
   * 保存某个账号的 OneBot 配置并立即生效。
   *
   * `config: null` = 删掉这个账号的 OneBot 设置（daemon 侧会把网络全停）。
   */
  saveOneBotConfig: procedure
    .input(z.object({ config: z.unknown().nullable() }))
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      const ctx = getAppContext();
      const uin = ctx.account?.context.uin;
      if (!uin) throw new Error('没有打开的账号，无法保存 OneBot 配置');

      const validated = validateWeqOneBotConfig(input.config, uin);

      // 先落盘再下发：下发失败时页面能明确说「配置已保存，但 daemon 起不来」，
      // 而不是「保存失败」，让用户以为白改了。
      userConfig.saveAccountOneBotConfig(uin, validated);

      if (ctx.account && !ctx.accountIsStatic) {
        try {
          const state = await syncAccountOneBot(ctx, ctx.account, validated);
          return { config: validated, listeners: state?.listeners ?? [], daemonCheck: null };
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          return { config: validated, listeners: [], daemonCheck: message };
        }
      }
      return { config: validated, listeners: [], daemonCheck: null };
    }),

  // ---- MCP server ----

  /**
   * Current MCP server config and listener state. Remote only manages the
   * service itself; the default token can authorize other account sources.
   */
  getMcpStatus: procedure.query(async ({ ctx }) => {
    const mcp = requireBootstrap().userConfig.getSettings().mcp;
    const status = hasDesktopServices() ? await desktopMcpStatus() : null;
    const running = status?.running ?? isMcpRunning();
    const port = status?.port ?? runningMcpConfig()?.port ?? mcp.port;
    const accountOpen = Boolean(getAppContext().services);
    return {
      enabled: mcp.enabled,
      port,
      token: ctx.host?.remoteClient ? '' : mcp.token,
      host: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      running,
      // 没有账号时服务是「已启用但没在监听」，前端据此区分文案。
      accountOpen,
      sharedService: hasDesktopServices(),
      configuredPort: mcp.port,
    };
  }),

  /**
   * Toggle the MCP server. On first enable a bearer token is generated. Persists,
   * then applies live to the open account (starts/stops the HTTP server without
   * re-opening). Throws (e.g. port already in use) so the renderer can report it.
   */
  setMcpEnabled: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const userConfig = requireBootstrap().userConfig;
      const current = userConfig.getSettings().mcp;
      const token =
        input.enabled && !current.token ? randomBytes(32).toString('hex') : current.token;
      userConfig.setSettings({ mcp: { enabled: input.enabled, token } });
      await getAppContext().applyMcp(userConfig.getSettings().mcp);
      const saved = userConfig.getSettings().mcp;
      const hosted = hasDesktopServices() ? await desktopMcpStatus() : null;
      return {
        ...saved,
        token: ctx.host?.remoteClient ? '' : saved.token,
        port: hosted?.port ?? runningMcpConfig()?.port ?? saved.port,
      };
    }),

  /** Change the listen port. Persists and restarts the server if it's running. */
  setMcpPort: procedure
    .input(z.object({ port: z.number().int().min(1).max(65535) }))
    .mutation(async ({ input, ctx }) => {
      const userConfig = requireBootstrap().userConfig;
      userConfig.setSettings({ mcp: { port: input.port } });
      await getAppContext().applyMcp(userConfig.getSettings().mcp);
      const saved = userConfig.getSettings().mcp;
      const hosted = hasDesktopServices() ? await desktopMcpStatus() : null;
      return {
        ...saved,
        token: ctx.host?.remoteClient ? '' : saved.token,
        port: hosted?.port ?? runningMcpConfig()?.port ?? saved.port,
      };
    }),

  /** Generate a fresh bearer token. Persists and restarts the server if running. */
  regenerateMcpToken: procedure.mutation(async () => {
    const userConfig = requireBootstrap().userConfig;
    const previous = userConfig.getSettings().mcp.token;
    const next = randomBytes(32).toString('hex');
    userConfig.setSettings({ mcp: { token: next } });
    if (hasDesktopServices())
      await desktopServiceCommand('mcp.rotate', { previous, next }, () => undefined);
    else await getAppContext().applyMcp(userConfig.getSettings().mcp);
    return userConfig.getSettings().mcp;
  }),

  getMcpAccountGrants: procedure.query(({ ctx }) => {
    if (ctx.authorize) throw new Error('请在桌面管理 MCP 授权。');
    return desktopServiceCommand<{
      accounts: { configId: string; displayName: string; uin: string; static: boolean }[];
      grants: {
        id: string;
        label: string;
        configIds: string[];
        writeConfigIds: string[];
        primary?: true;
      }[];
    }>('mcp.grants', undefined, () => ({ accounts: [], grants: [] }));
  }),

  setMcpAccountGrant: procedure.input(mcpGrantInput).mutation(({ input, ctx }) => {
    if (ctx.authorize || !hasDesktopServices()) throw new Error('请在桌面管理 MCP 授权。');
    return desktopServiceCommand('mcp.grant', input, () => undefined);
  }),

  createMcpAccountToken: procedure
    .input(z.object({ label: z.string().trim().min(1).max(64) }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.authorize || !hasDesktopServices()) throw new Error('请在桌面管理 MCP 授权。');
      const token = await desktopServiceCommand<string>('mcp.create', input.label, () => {
        throw new Error('MCP 服务暂不可用。');
      });
      return { id: mcpCredentialId(token), token };
    }),

  revokeMcpAccountToken: procedure
    .input(z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }))
    .mutation(({ input, ctx }) => {
      if (ctx.authorize || !hasDesktopServices()) throw new Error('请在桌面管理 MCP 授权。');
      return desktopServiceCommand('mcp.revoke', input.id, () => undefined);
    }),

  /** A ready-to-paste client config snippet (Claude Desktop + mcp-remote fallback). */
  getMcpClientConfig: procedure.query(async () => {
    const mcp = requireBootstrap().userConfig.getSettings().mcp;
    const status = hasDesktopServices() ? await desktopMcpStatus() : null;
    const url = `http://127.0.0.1:${status?.port ?? runningMcpConfig()?.port ?? mcp.port}`;
    return JSON.stringify(
      {
        mcpServers: {
          weq: {
            // 原生支持 Streamable HTTP 的客户端直接用 url + headers：
            url,
            headers: { Authorization: `Bearer ${mcp.token}` },
            // 仅支持 stdio 的客户端（如部分旧版 Claude Desktop）改用下面这行：
            // "command": "npx",
            // "args": ["mcp-remote", "<url>", "--header", "Authorization: Bearer <token>"]
          },
        },
      },
      null,
      2,
    );
  }),

  /** 扫描本机已有的 MCP 客户端（Claude Code / Codex / Cursor / VS Code …）。 */
  listMcpAgentTargets: procedure.query(async () => {
    const mcp = requireBootstrap().userConfig.getSettings().mcp;
    const status = hasDesktopServices() ? await desktopMcpStatus() : null;
    return listMcpAgentTargets({
      url: `http://127.0.0.1:${status?.port ?? runningMcpConfig()?.port ?? mcp.port}`,
      token: mcp.token,
    });
  }),

  /**
   * 把 WeQ MCP 服务器写入选中的本机客户端。首次安装会自动启用 MCP 服务器并
   * 生成令牌；每个客户端只保留一个 `weq` 条目，已是最新的条目直接跳过，不会
   * 重复安装。
   */
  installMcpToAgents: procedure
    .input(
      z.object({
        targets: z.array(z.string().min(1)).min(1).max(50),
      }),
    )
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      const current = userConfig.getSettings().mcp;
      if (!current.enabled || !current.token) {
        const token = current.token || randomBytes(32).toString('hex');
        userConfig.setSettings({ mcp: { enabled: true, token } });
      }
      // 无论配置是否刚刚改过都应用一次：`applyMcp` 幂等（配置相同且已在监听
      // 时是 no-op），但配置早就 enabled、服务却没起来的场景（例如刚切换到
      // 备份账号）需要它把服务真正拉起来，否则装好的客户端连不上。
      await getAppContext().applyMcp(userConfig.getSettings().mcp);
      const mcp = userConfig.getSettings().mcp;
      const state = hasDesktopServices() ? await desktopMcpStatus() : null;
      const port = state?.port ?? runningMcpConfig()?.port ?? mcp.port;
      const results = installMcpAgentConfigs(input.targets, {
        url: `http://127.0.0.1:${port}`,
        token: mcp.token,
      });
      return {
        server: { enabled: mcp.enabled, port, token: mcp.token },
        results,
      };
    }),

  // ---- WeQ 助手 (account-bound; renders inside QQ itself) ----

  /** 助手配置与当前宿主进程中的资源服务状态。 */
  getWeqAssistantStatus: procedure.query(async () => {
    const weq = requireBootstrap().userConfig.getSettings().weqAssistant;
    const status = assistantResourceServer.status();
    return {
      enabled: weq.enabled,
      port: weq.port,
      host: '127.0.0.1',
      url: `http://127.0.0.1:${weq.port}`,
      running: status.running,
    };
  }),

  /**
   * Toggle WeQ 助手. On enable (with an account open) it fabricates the built-in
   * conversation in the live QQ db + starts the loopback server; on disable it
   * stops the server (the conversation data is left in place). Persists first,
   * then applies live. Throws so the renderer can report failures.
   */
  setWeqAssistantEnabled: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      userConfig.setSettings({ weqAssistant: { enabled: input.enabled } });
      await getAppContext().applyWeqAssistant(userConfig.getSettings().weqAssistant);
      return userConfig.getSettings().weqAssistant;
    }),

  /**
   * Change the listen port (20000–65535). Persists, then re-applies: restarts
   * the server and rewrites the ARK card's embedded coverUrl / jump url so the
   * message in QQ points at the new port.
   */
  setWeqAssistantPort: procedure
    .input(z.object({ port: z.number().int().min(20000).max(65535) }))
    .mutation(async ({ input }) => {
      const userConfig = requireBootstrap().userConfig;
      userConfig.setSettings({ weqAssistant: { port: input.port } });
      await getAppContext().applyWeqAssistant(userConfig.getSettings().weqAssistant);
      return userConfig.getSettings().weqAssistant;
    }),

  // ---- 系统直接启动 WeQ，不依赖后台服务 ----
  getAutostartStatus: procedure.query(async (): Promise<AppAutostartStatus> => {
    const host = getHost();
    return (
      host.getAutostart?.() ?? {
        supported: false,
        enabled: false,
        registered: false,
        requiresApproval: false,
      }
    );
  }),

  setAutostart: procedure.input(z.object({ enabled: z.boolean() })).mutation(async ({ input }) => {
    const host = getHost();
    if (host.startupReadOnly) throw new Error('请在 WeQ 主窗口修改登录自启设置。');
    if (!host.canAutostart || !host.setAutostart) {
      throw new Error('当前环境不支持登录自启，请使用打包安装版；Web 服务由部署方管理。');
    }
    return host.setAutostart(input.enabled);
  }),

  setShowWindowOnAutostart: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      if (getHost().startupReadOnly) throw new Error('请在 WeQ 主窗口修改登录自启设置。');
      requireBootstrap().userConfig.setSettings({ showWindowOnAutostart: input.enabled });
      return input.enabled;
    }),

  getStartupPage: procedure.query(() => requireBootstrap().userConfig.getStartupPage()),

  setStartupPage: procedure
    .input(z.object({ page: z.enum(['home', 'messages', 'last']) }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({ startupPage: input.page });
      return input.page;
    }),

  // ---- voice transcription models (设置 → 语音转录) ----

  transcribeRecording: procedure
    .input(
      z.object({
        wav: z.instanceof(Uint8Array).refine((value) => {
          if (value.byteLength <= 44 || value.byteLength > 44 + 16_000 * 2 * 62) return false;
          const wav = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          return (
            wav.toString('ascii', 0, 4) === 'RIFF' &&
            wav.readUInt32LE(4) === wav.length - 8 &&
            wav.toString('ascii', 8, 16) === 'WAVEfmt ' &&
            wav.readUInt32LE(16) === 16 &&
            wav.readUInt16LE(20) === 1 &&
            wav.readUInt16LE(22) === 1 &&
            wav.readUInt32LE(24) === 16_000 &&
            wav.readUInt16LE(34) === 16 &&
            wav.toString('ascii', 36, 40) === 'data' &&
            wav.readUInt32LE(40) === wav.length - 44 &&
            wav.length % 2 === 0
          );
        }, '录音格式或时长无效'),
      }),
    )
    .subscription(({ input }) =>
      observable<TranscribeResult>((emit) => {
        const controller = new AbortController();
        const { signal } = controller;
        void (async (): Promise<TranscribeResult> => {
          const boot = requireBootstrap();
          const modelId = boot.userConfig.getLocalModelId('voice');
          const model = getVoiceModel(modelId);
          if (!model || !boot.voiceTranscribe.getModelStatus(modelId)?.downloaded)
            return { success: false, error: '请先在「设置 → 应用 → 增强包」准备本地语音转写' };
          const { model: modelPath, tokens } = boot.voiceTranscribe.resolveModelPaths(modelId);
          if (!modelPath || !tokens) return { success: false, error: '本地语音模型文件缺失' };
          const { transcribeWav } = await import('../../transcribe/engine');
          return transcribeWav(
            Buffer.from(input.wav),
            { model: modelPath, tokens },
            { engine: model.engine, languages: model.languages, signal },
          );
        })().then(
          (result) => {
            if (signal.aborted) return;
            emit.next(result);
            emit.complete();
          },
          (error: unknown) => {
            if (!signal.aborted) emit.error(error);
          },
        );
        return () => controller.abort();
      }),
    ),

  setRecognitionPriority: procedure
    .input(z.object({ kind: z.enum(['ocr', 'voice']), priority: z.enum(['local', 'qq']) }))
    .mutation(({ input }) =>
      requireBootstrap().userConfig.setSettings({
        [input.kind === 'ocr' ? 'ocr' : 'voiceTranscribe']: { priority: input.priority },
      }),
    ),

  setRecognitionConcurrency: procedure
    .input(
      z.object({ kind: z.enum(['ocr', 'voice']), concurrency: z.number().int().min(1).max(32) }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().userConfig.setSettings({
        [input.kind === 'ocr' ? 'ocr' : 'voiceTranscribe']: {
          onlineConcurrency: input.concurrency,
        },
      });
    }),

  setOcrPrefilterEnabled: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) =>
      requireBootstrap().userConfig.setSettings({ ocr: { prefilterEnabled: input.enabled } }),
    ),

  setOcrAutoDownloadOriginal: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) =>
      requireBootstrap().userConfig.setSettings({ ocr: { autoDownloadOriginal: input.enabled } }),
    ),

  setOcrAutoMode: procedure
    .input(z.object({ mode: z.enum(['off', 'preview', 'cached', 'received']) }))
    .mutation(({ input }) => {
      const settings = requireBootstrap().userConfig.setSettings({
        ocr: { autoMode: input.mode },
      });
      autoOcrController.syncSettings();
      return settings.ocr;
    }),

  setOcrAutoIncludeStickers: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      const settings = requireBootstrap().userConfig.setSettings({
        ocr: { autoIncludeStickers: input.enabled },
      });
      autoOcrController.syncSettings();
      return settings.ocr;
    }),

  setOcrAutoReceivedTargets: procedure
    .input(
      z.object({
        ...optionalAccountBinding,
        targets: z.array(
          z.object({
            accountUin: z.string().min(1),
            accountConfigId: z.string().min(1),
            kind: z.enum(['c2c', 'group']),
            id: z.string().min(1),
            name: z.string(),
          }),
        ),
      }),
    )
    .mutation(({ input }) => {
      assertAccountBinding(input);
      const owner = requireBootstrap().userConfig;
      if (getHost().accountScoped && getHost().remoteClient) {
        const { account, services } = getAppContext();
        if (!account || !services) throw new Error('账号已关闭。');
        const configId = services.accountConfig.getConfigId();
        const uin = String(account.context.uin);
        const result = owner.setAutoOcrReceivedTargetsForAccount(uin, configId, input.targets);
        autoOcrController.syncSettings();
        return {
          ...result,
          autoReceivedTargets: result.autoReceivedTargets.filter(
            (record) => record.accountConfigId === configId,
          ),
        };
      }
      if (input.expectedAccountConfigId) {
        const result = owner.setAutoOcrReceivedTargetsForAccount(
          input.expectedAccountUin!,
          input.expectedAccountConfigId,
          input.targets,
        );
        autoOcrController.syncSettings();
        return result;
      }
      const settings = owner.setSettings({
        ocr: { autoReceivedTargets: input.targets },
      });
      autoOcrController.syncSettings();
      return settings.ocr;
    }),

  /** The model registry, each entry enriched with on-disk / in-flight state. */
  voiceModels: procedure.query(() => {
    return requireBootstrap().voiceTranscribe.listModels();
  }),

  /**
   * Start downloading a model (fire-and-forget). Progress is delivered via the
   * `onVoiceModelProgress` subscription; returns immediately so the renderer's
   * mutation doesn't block on a 245 MB download.
   */
  downloadVoiceModel: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const boot = requireBootstrap();
      if (!boot.voiceTranscribe.getModel(input.id)) throw new Error('未知语音模型');
      await startEnhancementDownloads(boot.enhancements.packs, ['voice']);
      return true;
    }),

  /** Subscribe to voice-model download progress (all models share one stream). */
  onVoiceModelProgress: procedure.subscription(() => {
    return observable<VoiceDownloadProgress>((emit) => {
      const handler = (p: VoiceDownloadProgress): void => emit.next(p);
      const svc = requireBootstrap().voiceTranscribe;
      svc.on('progress', handler);
      return () => {
        svc.off('progress', handler);
      };
    });
  }),

  /** Delete a downloaded model's files. No-op while a download is in flight. */
  deleteVoiceModel: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const boot = requireBootstrap();
      if (!boot.voiceTranscribe.getModel(input.id)) return false;
      await boot.enhancements.packs.remove('voice');
      reconcileLocalModelResources(boot);
      return true;
    }),

  /** Set (or clear with '') the selected transcription model id. */
  setVoiceModel: procedure.input(z.object({ modelId: z.string() })).mutation(({ input }) => {
    requireBootstrap().userConfig.setSettings({ voiceTranscribe: { modelId: input.modelId } });
    return true;
  }),

  setAutoTranscribeVoice: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({
        voiceTranscribe: { autoTranscribe: input.enabled },
      });
      return true;
    }),

  // ---- local OCR models (设置 → 模型与识别 → 图片识别) ----
  //
  // 和上面语音那一组同构：同一套「注册表 + 下载 + 进度事件」。引擎（onnxruntime +
  // PP-OCR 后处理）在 app 侧（`main/ocr/`），这里只管模型的下载与落盘。

  /**
   * The OCR model registry (识别 + 筛图两种用途)，各带落盘 / 下载中状态；
   * 外加 `engineBlocker`：**本机能不能跑本地推理引擎** —— 能跑是 null，跑不了是
   * 给人看的原因（如 macOS Intel 上游没发 onnxruntime 二进制）。渲染层据此收起
   * 下载入口，别让用户下完 21 MB 才发现这台机器跑不起来。
   */
  ocrModels: procedure.query(() => {
    return {
      models: requireBootstrap().ocrModels.listModels(),
      engineBlocker: localOcrBlocker(),
    };
  }),

  /**
   * Start downloading an OCR model (fire-and-forget). Progress is delivered via
   * the `onOcrModelProgress` subscription; returns immediately.
   */
  downloadOcrModel: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const boot = requireBootstrap();
      if (!boot.ocrModels.getModel(input.id)) throw new Error('未知文字识别模型');
      await startEnhancementDownloads(boot.enhancements.packs, ['text']);
      return true;
    }),

  /** Subscribe to OCR-model download progress (all models share one stream). */
  onOcrModelProgress: procedure.subscription(() => {
    return observable<OcrDownloadProgress>((emit) => {
      const handler = (p: OcrDownloadProgress): void => emit.next(p);
      const svc = requireBootstrap().ocrModels;
      svc.on('progress', handler);
      return () => {
        svc.off('progress', handler);
      };
    });
  }),

  /** Delete a downloaded OCR model's files. No-op while a download is in flight. */
  deleteOcrModel: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const boot = requireBootstrap();
      if (!boot.ocrModels.getModel(input.id)) return false;
      await boot.enhancements.packs.remove('text');
      reconcileLocalModelResources(boot);
      return true;
    }),

  /**
   * Set (or clear with '') the selected model for one purpose. `kind` picks the
   * settings slot: `ocr` = 识别模型，`filter` = 筛图模型。
   */
  setOcrModel: procedure
    .input(z.object({ kind: z.enum(['ocr', 'filter']), modelId: z.string() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.setSettings({
        ocr: input.kind === 'ocr' ? { modelId: input.modelId } : { filterModelId: input.modelId },
      });
      return true;
    }),

  // ---- agent lab provider config ----

  getAgentLabCatalog: procedure.query(() => {
    return requireBootstrap().agentLabConfig.listCatalog();
  }),

  listAgentLabProviders: procedure.query(() => {
    return requireBootstrap().agentLabConfig.listProviders();
  }),

  getAgentLabDefaultModel: procedure.query(() =>
    requireBootstrap().agentLabConfig.getDefaultModelStatus(),
  ),

  setAgentLabModelTokenDefaults: procedure
    .input(
      z.object({
        defaultContextWindowTokens: z
          .number()
          .int()
          .positive()
          .max(Number.MAX_SAFE_INTEGER)
          .optional(),
        defaultMaxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(Number.MAX_SAFE_INTEGER)
          .nullable()
          .optional(),
      }),
    )
    .mutation(({ input }) => {
      const { defaultContextWindowTokens, defaultMaxOutputTokens } =
        requireBootstrap().userConfig.setSettings({ agentLab: input }).agentLab;
      return { defaultContextWindowTokens, defaultMaxOutputTokens };
    }),

  getDefaultVisionModel: procedure.query(() =>
    requireBootstrap().agentLabConfig.getDefaultVisionModelStatus(),
  ),
  setDefaultVisionModel: procedure
    .input(
      z
        .object({
          ref: z
            .object({ providerId: z.string().trim().min(1), model: z.string().trim().min(1) })
            .strict()
            .nullable(),
        })
        .strict(),
    )
    .mutation(({ input }) => requireBootstrap().agentLabConfig.setDefaultVisionModel(input.ref)),
  getDefaultVisionReasoningEffort: procedure.query(() =>
    requireBootstrap().agentLabConfig.getDefaultVisionReasoningEffort(),
  ),
  setDefaultVisionReasoningEffort: procedure
    .input(z.object({ effort: z.string().trim().min(1).max(64) }).strict())
    .mutation(({ input }) =>
      requireBootstrap().agentLabConfig.setDefaultVisionReasoningEffort(input.effort),
    ),
  getDefaultEmbeddingModel: procedure.query(() =>
    requireBootstrap().agentLabConfig.getDefaultEmbeddingModelStatus(),
  ),
  setDefaultEmbeddingModel: procedure
    .input(
      z
        .object({
          ref: z
            .object({ providerId: z.string().trim().min(1), model: z.string().trim().min(1) })
            .strict()
            .nullable(),
        })
        .strict(),
    )
    .mutation(({ input }) => requireBootstrap().agentLabConfig.setDefaultEmbeddingModel(input.ref)),
  setAiImagePreference: procedure
    .input(
      z
        .object({
          feature: z.enum([
            'assistant',
            'cloneChat',
            'cloneTraining',
            'intent',
            'suggestions',
            'profile',
          ]),
          mode: z.enum(['placeholder', 'ocr', 'vision']),
        })
        .strict(),
    )
    .mutation(({ input }) => {
      if (input.mode === 'placeholder' && ['assistant', 'cloneChat'].includes(input.feature))
        throw new Error('该功能需要读取图片，请选择 OCR 或视觉模型');
      return requireBootstrap().userConfig.setSettings({
        aiImages: { [input.feature]: input.mode },
      });
    }),

  setAgentLabDefaultModel: procedure
    .input(
      z
        .object({
          ref: z
            .object({ providerId: z.string().trim().min(1), model: z.string().trim().min(1) })
            .strict()
            .nullable(),
        })
        .strict(),
    )
    .mutation(({ input }) => requireBootstrap().agentLabConfig.setDefaultModel(input.ref)),

  /** 按填入的 base_url (+ api_key) 拉取厂商可用模型列表（OpenAI 兼容 GET /models）。 */
  fetchAgentLabModels: procedure
    .input(
      z.object({
        baseUrl: z.string().min(1),
        apiKey: z.string().default(''),
        vendor: z.string().optional(),
        modelIds: z.array(z.string().min(1)).max(1000).optional(),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().agentLabConfig.fetchModels(input);
    }),

  saveAgentLabProvider: procedure
    .input(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        vendor: z.string().min(1),
        baseUrl: z.string().min(1),
        apiKey: z.string(),
        timeoutMs: z.number().int().min(1).max(2_147_483_647).nullish(),
        models: z
          .array(
            z.object({
              id: z.string().min(1),
              label: z.string().optional(),
              capabilities: z.array(z.enum(['chat', 'embedding', 'vision'])),
              reasoningEfforts: z.array(z.string().min(1).max(64)).max(32).optional(),
              overrides: z
                .object({
                  capabilities: z.array(z.enum(['chat', 'embedding', 'vision'])).optional(),
                  reasoning: z.boolean().optional(),
                  request: modelRequestPropertiesSchema.optional(),
                })
                .optional(),
              metadata: z
                .object({
                  capabilities: z.object({
                    chat: z.enum(['supported', 'unsupported', 'unknown']),
                    embedding: z.enum(['supported', 'unsupported', 'unknown']),
                    vision: z.enum(['supported', 'unsupported', 'unknown']),
                  }),
                  reasoning: z.object({
                    supported: z.boolean().optional(),
                    mandatory: z.boolean().optional(),
                    controls: z.array(
                      z.object({
                        kind: z.enum(['effort', 'toggle', 'budget', 'adaptive']),
                        source: z.string(),
                        values: z
                          .array(z.union([z.string(), z.number(), z.boolean()]))
                          .nullable()
                          .optional(),
                        default: z
                          .union([z.string(), z.number(), z.boolean()])
                          .nullable()
                          .optional(),
                        min: z.number().optional(),
                        max: z.number().optional(),
                      }),
                    ),
                  }),
                  raw: z.record(z.unknown()),
                  source: z.string(),
                  fetchedAt: z.number(),
                  error: z.string().optional(),
                })
                .optional(),
            }),
          )
          .default([]),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().agentLabConfig.saveProvider(input);
    }),

  deleteAgentLabProvider: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(({ input }) => {
      return requireBootstrap().agentLabConfig.deleteProvider(input.id);
    }),

  /** 「测试连通性」：使用表单当前的服务地址、认证、模型和用途。 */
  testAgentLabProvider: procedure
    .input(
      z.object({
        baseUrl: z.string().min(1),
        apiKey: z.string().default(''),
        model: z.string().min(1),
        providerId: z.string().min(1).optional(),
        providerName: z.string().optional(),
        capability: z.enum(['chat', 'embedding', 'vision']).optional(),
        requestProperties: modelRequestPropertiesSchema.optional(),
      }),
    )
    .mutation(({ input }) => {
      return requireBootstrap().agentLabConfig.testEndpoint(input);
    }),

  detectAgentLabModelCapabilities: procedure
    .input(
      z.object({
        baseUrl: z.string().min(1),
        apiKey: z.string().default(''),
        model: z.string().min(1),
        providerId: z.string().min(1).optional(),
        providerName: z.string().optional(),
        capabilities: z.array(z.enum(['chat', 'embedding', 'vision'])).optional(),
        reasoning: z.boolean().optional(),
        requestProperties: modelRequestPropertiesSchema.optional(),
      }),
    )
    .mutation(({ input }) => requireBootstrap().agentLabConfig.detectCapabilities(input)),

  // ---- TTS 服务商（设置 → 语音配置；克隆体发语音/语音克隆用）----

  /** 厂商模板（新建 provider 一键带入 + 表单字段提示）。 */
  getTtsCatalog: procedure.query(() => {
    return requireBootstrap().tts.listCatalog();
  }),

  /** 已保存的 TTS 服务商列表。 */
  listTtsProviders: procedure.query(() => {
    return requireBootstrap().userConfig.getSettings().voiceTranscribe.ttsProviders;
  }),

  /** 新增/更新一个 TTS 服务商（按 id upsert，保留 createdAt）。 */
  saveTtsProvider: procedure
    .input(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        vendor: z.enum([
          'openai-compatible',
          'gsv2p',
          'minimax',
          'mimo',
          'doubao',
          'gpt-sovits',
          'cosyvoice',
        ]),
        baseUrl: z.string().min(1),
        apiKey: z.string().default(''),
        appId: z.string().optional(),
        resourceId: z.string().optional(),
        model: z.string().optional(),
        cloneModel: z.string().optional(),
        voice: z.string().optional(),
        format: z.string().optional(),
        speed: z.number().optional(),
      }),
    )
    .mutation(({ input }) => {
      const cfg = requireBootstrap().userConfig;
      const now = Date.now();
      const existing = cfg.getSettings().voiceTranscribe.ttsProviders;
      const prior = existing.find((p) => p.id === input.id);
      const saved: TtsProviderConfig = {
        ...input,
        createdAt: prior?.createdAt ?? now,
        updatedAt: now,
      };
      const next = [...existing.filter((p) => p.id !== input.id), saved].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      cfg.setSettings({ voiceTranscribe: { ttsProviders: next } });
      return saved;
    }),

  /** 删除一个 TTS 服务商。 */
  deleteTtsProvider: procedure.input(z.object({ id: z.string().min(1) })).mutation(({ input }) => {
    const cfg = requireBootstrap().userConfig;
    const next = cfg.getSettings().voiceTranscribe.ttsProviders.filter((p) => p.id !== input.id);
    cfg.setSettings({ voiceTranscribe: { ttsProviders: next } });
    return true;
  }),

  /**
   * 输入框「文字转语音」：用**已配置的 TTS 服务商**把一段文字合成成音频。
   *
   * 返回 base64 而不是写临时文件：字节要回到渲染层当成一条普通的「本地音频」走既有
   * 语音发送链路（WebAudio 解码 → 24k WAV → SILK），不落盘、不用管临时文件清理。
   * 没配任何服务商时抛错 —— 前端据此把「文字转语音」那一栏藏起来。
   */
  synthesizeSpeech: procedure
    .input(
      z.object({
        text: z.string().min(1).max(500),
        /** 不传 = 用最近更新的那个（设置里的排序就是更新时间倒序）。 */
        providerId: z.string().optional(),
        /** 覆盖服务商默认音色（preset 模式）。 */
        voice: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const bootstrap = requireBootstrap();
      const providers = bootstrap.userConfig.getSettings().voiceTranscribe.ttsProviders;
      if (providers.length === 0) {
        throw new Error('还没有配置 TTS 服务商：设置 → 语音配置 → TTS 服务商。');
      }
      const cfg = input.providerId
        ? providers.find((p) => p.id === input.providerId)
        : providers[0];
      if (!cfg) throw new Error(`找不到 TTS 服务商：${input.providerId}`);
      const { audio, format } = await bootstrap.tts.synthesize(cfg, input.text, {
        ...(input.voice ? { voice: input.voice } : {}),
        timeoutMs: 60_000,
      });
      if (audio.length === 0) throw new Error('TTS 服务商返回了空音频。');
      return {
        providerId: cfg.id,
        providerName: cfg.name,
        vendor: cfg.vendor,
        format: format || cfg.format || 'mp3',
        audioBase64: Buffer.from(audio).toString('base64'),
      };
    }),

  /** 「测试」：用该配置合成一句样例，返回 base64 供前端试听。 */
  testTtsProvider: procedure
    .input(
      z.object({
        id: z.string().default('test'),
        name: z.string().default('test'),
        vendor: z.enum([
          'openai-compatible',
          'gsv2p',
          'minimax',
          'mimo',
          'doubao',
          'gpt-sovits',
          'cosyvoice',
        ]),
        baseUrl: z.string().min(1),
        apiKey: z.string().default(''),
        appId: z.string().optional(),
        resourceId: z.string().optional(),
        model: z.string().optional(),
        cloneModel: z.string().optional(),
        voice: z.string().optional(),
        format: z.string().optional(),
        speed: z.number().optional(),
      }),
    )
    .mutation(({ input }) => {
      const now = Date.now();
      const cfg: TtsProviderConfig = { ...input, createdAt: now, updatedAt: now };
      return requireBootstrap().tts.testProvider(cfg);
    }),

  // ---- cache directory (设置 → 账号信息 → 账号缓存路径) ----

  /** Effective / override / default cache paths for display. */
  getCacheDir: procedure.query(() => {
    return requireBootstrap().userConfig.getCacheDirInfo();
  }),

  /** Folder dialog → set the cache override. Returns the new path info. */
  pickCacheDir: procedure.mutation(async () => {
    const boot = requireBootstrap();
    const picked = await getHost().pickDirectory({ title: '选择缓存目录' });
    if (picked) boot.userConfig.setCacheDirOverride(picked);
    return boot.userConfig.getCacheDirInfo();
  }),

  /** Clear the cache override (revert to the default). Returns new path info. */
  clearCacheDir: procedure.mutation(() => {
    const boot = requireBootstrap();
    boot.userConfig.setCacheDirOverride(null);
    return boot.userConfig.getCacheDirInfo();
  }),

  /** 应用数据与宿主运行目录的完整占用，含仅统计项目。 */
  listStorageUsage: procedure.query(async () => {
    const items = await requireBootstrap().userConfig.listStorageUsage(storageRoots());
    return items.map((item) =>
      item.requiresExit && !getHost().clearStorageAfterExit
        ? { ...item, clearable: false, reason: '此项需在电脑桌面端退出应用后清除' }
        : item,
    );
  }),

  storageCleanupResult: procedure.query(() => getHost().storageCleanupResult?.() ?? null),

  revealStorageItem: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const item = (await requireBootstrap().userConfig.listStorageUsage(storageRoots())).find(
        (item) => item.id === input.id,
      );
      if (!item) throw new Error('存储项目已变化，请刷新后重试');
      await getHost().revealInFolder(item.path);
      return { ok: true };
    }),

  clearStorageData: procedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1),
        acknowledgeRisk: z.literal(true),
        afterExit: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) =>
      runtimeMaintenance.run(() =>
        maintainDesktopStorage(async () => {
          const host = getHost();
          const items = await requireBootstrap().userConfig.listStorageUsage(storageRoots());
          const targets = selectStorageCleanupTargets(items, input.ids);
          assertQqFileWriteAllowed(targets.map(({ path }) => ({ path, tree: true })));
          if (!host.clearStorageNow || !host.clearStorageAfterExit) {
            if (input.afterExit || targets.some((item) => item.requiresExit))
              throw new Error('请在电脑桌面端清除所选数据');
            const result = await requireBootstrap().userConfig.clearCache(
              input.ids,
              storageRoots(),
            );
            return {
              ...result,
              scheduled: false,
              restartIds: [],
              failed: result.failed.map((id) => ({
                id,
                label: targets.find((item) => item.id === id)?.label ?? id,
                error: '清理失败，请检查宿主日志',
                retryAfterRestart: false,
              })),
            };
          }
          if (input.afterExit) {
            assertRuntimeFilesIdle();
            if (targets.some((item) => item.exitOnly && item.category === 'app-resources')) {
              const { packs } = requireBootstrap().enhancements;
              if (ENHANCEMENT_PACK_IDS.some((id) => packs.isPreparing(id) || packs.isRemoving(id)))
                throw new Error('增强包正在下载或删除，请等待完成后再清理');
            }
            if (targets.some((item) => storageRestartCandidates.get(item.id) !== item.path))
              throw new Error('请先执行直接清理，只能重试其中被占用的剩余项目');
            await host.clearStorageAfterExit(targets);
            return { scheduled: true, cleared: [], failed: [], freedBytes: 0, restartIds: [] };
          }
          const result = await host.clearStorageNow(targets, runtimeFileBusyPaths());
          storageRestartCandidates.clear();
          const restartIds = result.failed.flatMap((failure) => {
            const item = targets.find((target) => target.id === failure.id);
            if (!failure.retryAfterRestart || !item) return [];
            storageRestartCandidates.set(item.id, item.path);
            return [item.id];
          });
          return { ...result, scheduled: false, restartIds };
        }),
      ),
    ),

  /** 旧接口保留为可清理项的子集。 */
  listClearableCache: procedure.query(async () => {
    return requireBootstrap().userConfig.listClearableCache();
  }),

  /** Delete the given clearable cache categories (all when omitted). */
  clearWeqCache: procedure
    .input(z.object({ ids: z.array(z.string()).optional() }).optional())
    .mutation(async ({ input }) => {
      return requireBootstrap().userConfig.clearCache(input?.ids, storageRoots());
    }),

  // ---- filesystem dialog (Tencent Files fallback / manual db pick) ----

  pickTencentFilesRoot: procedure.mutation(async (): Promise<PickRootResult> => {
    const picked = await getHost().pickDirectory({
      title: '选择 QQ 数据目录（存放 QQ 号子目录 / nt_qq 的那一层）',
    });
    if (!picked) return { ok: false, path: null };
    // No folder-name rule: migrated installs may keep any name (`D:\QQData`,
    // `E:\备份\QQ`, …). Only fix the common off-by-one pick — the per-account
    // directory itself — by walking up to its parent.
    const root = normalizeQqDataRoot(picked);
    const boot = requireBootstrap();
    if (boot.userConfig.getSetting('qqCapabilityMode') === 'read-only')
      applyNativeQqReadOnly(requirePlatform(), boot.userConfig, true, root);
    boot.globalConfig.setTencentFilesRootOverride(root);
    logger.info('set QQ data dir override', {
      event: 'pick-root-accepted',
      picked,
      root,
    });
    return { ok: true, path: root };
  }),

  pickMsgDb: procedure.mutation(async () => {
    return getHost().pickFile({ title: '选择 nt_msg.db', extensions: ['db'] });
  }),

  pickStaticDbDir: procedure.mutation(async () => {
    return getHost().pickDirectory({ title: '选择 QQ 数据或本地备份文件夹' });
  }),
  scanStaticDirs: procedure
    .input(z.object({ dirPath: z.string().min(1), recursive: z.boolean().default(false) }))
    .mutation(async ({ input }) => {
      const { configs, options } = backupScanContext();
      return scanBackupCandidates(
        requirePlatform(),
        configs,
        input.dirPath,
        input.recursive,
        options,
      );
    }),
  scanStaticDirsProgress: procedure
    .input(z.object({ dirPath: z.string().min(1), recursive: z.boolean().default(false) }))
    .subscription(({ input }) =>
      observable<BackupScanEvent>((emit) => {
        const controller = new AbortController();
        void (async () => {
          const { configs, options } = backupScanContext();
          await scanBackupCandidates(
            requirePlatform(),
            configs,
            input.dirPath,
            input.recursive,
            options,
            (event) => {
              if (!controller.signal.aborted) emit.next(event);
            },
            controller.signal,
          );
          if (!controller.signal.aborted) emit.complete();
        })().catch((error: unknown) => {
          if (!controller.signal.aborted) emit.error(error);
        });
        return () => controller.abort();
      }),
    ),

  // ---- key correctness probe ----

  /**
   * Test a dbkey against an account's `nt_msg.db` without opening a session.
   * Returns the resolved algorithms on success so `openAccount` can reuse
   * them (no double probe). This is the gate the UI runs before "进入".
   */
  testDatabaseKey: procedure
    .input(z.object({ uin: z.string(), dbKey: z.string(), dbPathOverride: z.string().optional() }))
    .mutation(async ({ input }) => {
      const platform = requirePlatform();
      if (!input.dbPathOverride) await ensureUidForUin(requireBootstrap(), input.uin);
      const dbPath = input.dbPathOverride ?? platform.ntMsgDbPath(input.uin);
      if (!dbPath || !existsSync(dbPath)) {
        return { success: false as const, error: `未找到该账号的 nt_msg.db（uin=${input.uin}）` };
      }
      try {
        const probe = await platform.native.ntHelper.testDatabaseKey(dbPath, input.dbKey);
        if (!probe.success || !probe.pageHmacAlgorithm || !probe.kdfHmacAlgorithm) {
          return { success: false as const, error: '数据库密钥不正确' };
        }
        return {
          success: true as const,
          algo: {
            pageHmacAlgorithm: probe.pageHmacAlgorithm,
            kdfHmacAlgorithm: probe.kdfHmacAlgorithm,
          },
        };
      } catch (e) {
        return { success: false as const, error: e instanceof Error ? e.message : String(e) };
      }
    }),

  // ---- key flows ----

  /**
   * Flow 1, step A — attach to the alive QQ instance and read its session
   * material (a2 / d2 / d2key) straight out of process memory, resolving once
   * the scan is done. On linux a non-root process sudo-elevates via ptrace, so
   * it pops the self-drawn password dialog and can take arbitrarily long (the
   * user typing their password) — the renderer awaits this UNTIMED, then runs
   * `fetchKeyFromInstance` (step B). Idempotent inside the hook.
   *
   * 读到物料后**顺手登记到原生 SSO 会话表**（见 `@weq/service` 的
   * `attachAndRegisterSsoSession`）—— 这是整条在线取密钥链路的关键一步：
   * `fetchKeyFromInstance` 要发的 0xcde_2 走的是 `sendOidbPacket`，而它只认
   * 已登记的 pid，缺了这一步第一包必然报「还没有登记 SSO 会话」。uid 从
   * login.db 解析、guid 从 QQ 数据根离线计算（都不需要额外权限）。
   */
  prepareInstanceAttach: procedure
    .input(z.object({ pid: z.number().int().positive(), uin: z.string() }))
    .mutation(async ({ input }) => {
      const boot = requireBootstrap();
      const platform = requirePlatform();
      logger.info('router preparing instance attach (untimed)', {
        event: 'router-prepare-attach',
        pid: input.pid,
        uin: input.uin,
      });
      try {
        const uid = await ensureUidForUin(boot, input.uin);
        const guid = resolveDeviceGuid(platform.native.ntHelper, platform);
        const { registered } = await attachAndRegisterSsoSession(
          platform.native.ntHelper,
          platform,
          boot.attachHook,
          input.pid,
          input.uin,
          { uid, guid },
        );
        if (!registered) {
          return {
            ok: false as const,
            error:
              '已读取 QQ 进程内存，但会话身份不完整（缺少账号 uid 或设备 guid），' +
              '无法向在线 QQ 请求密钥。请确认 QQ 处于登录状态后重试。',
          };
        }
        return { ok: true as const };
      } catch (e) {
        logger.warn('prepareInstanceAttach failed', {
          event: 'router-prepare-attach-failed',
          pid: input.pid,
          error: e instanceof Error ? e.message : String(e),
        });
        return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
      }
    }),

  /**
   * Flow 1 — alive QQ instance. Caller passes pid + uin; we resolve the
   * account's nt_msg.db via the platform (never trust a client-built path —
   * that leaked Windows separators onto linux), make the pid attached
   * (idempotent inside native), then ask for the key.
   */
  fetchKeyFromInstance: procedure
    .input(z.object({ pid: z.number().int().positive(), uin: z.string() }))
    .mutation(async ({ input }) => {
      const platform = requirePlatform();
      const boot = requireBootstrap();
      // On linux the account dir is derived from uid, which isn't in the config
      // yet during login. Seed it from the decrypted login.db account list so
      // `platform.ntMsgDbPath(uin)` can resolve the dir this call.
      const uid = await ensureUidForUin(boot, input.uin);
      // Resolve the db path from the platform so the layout (win `<uin>/nt_qq/…`
      // vs linux `nt_qq_<hash>/…`) and separators are always correct.
      const dbPath = platform.ntMsgDbPath(input.uin);
      if (!dbPath || !existsSync(dbPath)) {
        logger.warn('key fetch aborted: db file not found', {
          event: 'router-fetch-key-missing-db',
          pid: input.pid,
          uin: input.uin,
          dbPath: dbPath ?? null,
        });
        return {
          success: false as const,
          error: dbPath ? `未找到数据库文件：${dbPath}` : `未找到账号 ${input.uin} 的数据库目录`,
        };
      }
      logger.info('router requested key from running instance', {
        event: 'router-fetch-key-from-instance',
        pid: input.pid,
        dbPath,
      });

      // Attach (idempotent) AND register the native SSO session: 正常的登录流程
      // 会先走 `prepareInstanceAttach`（那一步已登记），但 `fetchKeyFromInstance`
      // 也可以被单独调用（例如重试、其它调用方），不能假定登记一定发生过 ——
      // 缺了登记 0xcde_2 会报
      // 「还没有登记 SSO 会话」。
      const guid = resolveDeviceGuid(platform.native.ntHelper, platform);
      const { registered } = await attachAndRegisterSsoSession(
        platform.native.ntHelper,
        platform,
        boot.attachHook,
        input.pid,
        input.uin,
        { uid, guid },
      );
      if (!registered) {
        return {
          success: false as const,
          error:
            '已读取 QQ 进程内存，但会话身份不完整（缺少账号 uid 或设备 guid），' +
            '无法向在线 QQ 请求密钥。请确认 QQ 处于登录状态后重试。',
        };
      }

      let result = await boot.keys.fetchFromInstance(input.pid, dbPath);
      if (!result.success) {
        // Reconnect using the already-authorized material. A failed business
        // request must not trigger another password prompt automatically.
        logger.warn('key fetch failed; retrying once with the registered session', {
          event: 'router-fetch-key-retry',
          pid: input.pid,
          error: result.error,
        });
        result = await boot.keys.fetchFromInstance(input.pid, dbPath);
      }
      return result;
    }),

  /**
   * Flow 2 — quick login. Subscription so the renderer can show
   * "found these accounts in login.db" before the dbkey lands.
   */
  quickLogin: procedure
    .input(
      z.object({
        uin: z.string(),
        /** 该账号 nt_msg.db 绝对路径（读 key_meta）；缺省按 uin 由平台解析。 */
        dbPath: z.string().optional(),
        timeoutMs: z.number().int().positive().optional(),
      }),
    )
    .subscription(({ input }) => {
      return observable<KeyEvent>((emit) => {
        let cancelled = false;
        let iterator: AsyncIterator<KeyEvent> | null = null;

        void (async (): Promise<void> => {
          try {
            const boot = requireBootstrap();
            // 取 key_meta 要先能定位该账号的 nt_msg.db：linux/darwin 的账号目录是
            // `nt_qq_<md5(uid)>`，所以先把 uin→uid 从 login.db 里 seed 出来，再由
            // 平台解析出 <dbPath>（渲染层显式给了 dbPath 就优先用它）。
            let dbPath = input.dbPath;
            if (!dbPath) {
              await ensureUidForUin(boot, input.uin);
              dbPath = requirePlatform().ntMsgDbPath(input.uin) ?? undefined;
            }
            const stream = boot.keys.quickLoginStream({
              uin: input.uin,
              ...(dbPath !== undefined ? { dbPath } : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            });
            iterator = stream[Symbol.asyncIterator]();
            for (;;) {
              const next = await iterator.next();
              if (next.done || cancelled) break;
              emit.next(next.value);
            }
            emit.complete();
          } catch (e) {
            emit.error(e);
          }
        })();

        return () => {
          cancelled = true;
          void iterator?.return?.();
        };
      });
    }),

  /** Flow 3 — QR login. Same shape as quickLogin. */
  qrLogin: procedure
    .input(
      z
        .object({
          /** 已知账号 uin（可选）：用于解析 nt_msg.db 读 key_meta / 带 uid。 */
          uin: z.string().optional(),
          /** 该账号 nt_msg.db 绝对路径（读 key_meta）。 */
          dbPath: z.string().optional(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .subscription(({ input }) => {
      return observable<KeyEvent>((emit) => {
        let cancelled = false;
        let iterator: AsyncIterator<KeyEvent> | null = null;

        void (async (): Promise<void> => {
          try {
            const boot = requireBootstrap();
            // 已知目标账号时，先 seed uin→uid 再解析它的 nt_msg.db 读 key_meta
            // （linux/darwin 目录按 uid 哈希）；匿名扫码（登录全新账号）没有
            // uin、本机也还没有 nt_msg.db，key_meta 自然为空。
            let dbPath = input?.dbPath;
            if (dbPath === undefined && input?.uin) {
              await ensureUidForUin(boot, input.uin);
              dbPath = requirePlatform().ntMsgDbPath(input.uin) ?? undefined;
            }
            const stream = boot.keys.qrLoginStream({
              ...(input?.uin !== undefined ? { uin: input.uin } : {}),
              ...(dbPath !== undefined ? { dbPath } : {}),
              ...(input?.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            });
            iterator = stream[Symbol.asyncIterator]();
            for (;;) {
              const next = await iterator.next();
              if (next.done || cancelled) break;
              emit.next(next.value);
            }
            emit.complete();
          } catch (e) {
            emit.error(e);
          }
        })();

        return () => {
          cancelled = true;
          void iterator?.return?.();
        };
      });
    }),

  // ---- account open / close ----

  /**
   * Open an account session. Caller supplies uin + dbkey, optionally the
   * pre-probed `algo` (from `testDatabaseKey`) and display metadata that gets
   * persisted into the saved-config record (keyed by data directory).
   *
   * When `algo` is absent we probe it here (also acting as a key-correctness
   * gate). Throws on a wrong key so the renderer surfaces an error dialog.
   */
  openAccount: procedure
    .input(
      z.object({
        uin: z.string(),
        uid: z.string().optional(),
        dbKey: z.string(),
        algo: algoSchema.optional(),
        displayName: z.string().optional(),
        avatarUrl: z.string().optional(),
        dataDir: z.string().optional(),
        /** p_skey the login flow harvested (domain → key). Best-effort. */
        pskey: z.record(z.string(), z.string()).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      if (input.dataDir) requireRemoteSavedDirectory(input.dataDir, input.uin);
      const ctx = getAppContext();
      const platform = requirePlatform();

      // Register the uid→uin mapping BEFORE any path lookup: on linux the
      // account directory is derived from uid, and this is a fresh account
      // whose uid isn't in the saved config yet. Seeding it here lets
      // `platform.ntMsgDbPath(uin)` resolve during this very call. Prefer the
      // uid the caller passed; otherwise recover it from the login.db list.
      // Either way the uid is carried into the saved record below (setAccount
      // metadata), so it survives a restart instead of living only in memory.
      const uid = input.uid || (await ensureUidForUin(requireBootstrap(), input.uin)) || '';
      if (uid) rememberAccountUid(input.uin, uid);

      let algos: Record<string, import('@weq/native').DatabaseAlgorithms> = {};
      if (input.algo) {
        algos = { 'nt_msg.db': input.algo };
      } else {
        const msgDbPath = platform.ntMsgDbPath(input.uin);
        if (!msgDbPath) {
          throw new Error(`nt_msg.db not found for uin=${input.uin}`);
        }
        const probe = await platform.native.ntHelper.testDatabaseKey(msgDbPath, input.dbKey);
        if (!probe.success || !probe.pageHmacAlgorithm || !probe.kdfHmacAlgorithm) {
          throw new Error('数据库密钥不正确，无法打开。');
        }
        algos = {
          'nt_msg.db': {
            pageHmacAlgorithm: probe.pageHmacAlgorithm,
            kdfHmacAlgorithm: probe.kdfHmacAlgorithm,
          },
        };
      }

      const dataDir =
        input.dataDir ?? requireBootstrap().globalConfig.accountDataDir(input.uin) ?? undefined;

      await measureDatabaseStartup('openAccount', () =>
        ctx.setAccount(
          { uin: input.uin, dbKey: input.dbKey, algos },
          {
            ...(uid ? { uid } : {}),
            ...(input.displayName ? { displayName: input.displayName } : {}),
            ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
            ...(dataDir ? { dataDir } : {}),
          },
        ),
      );
      // 顺带把该账号在 login.db 里的 A1 payload（native 已用设备 guid 解出）记进
      // 账号配置。`setAccount` 已经 seed 好记录，这里再 patch。整段 best-effort：
      // 解不出来 / 没有 A1 就跳过，绝不影响开账号。
      {
        const services = ctx.services;
        if (services) {
          try {
            const accounts = await requireBootstrap().detect.listAccounts();
            const row = accounts.find((a) => a.uin === input.uin);
            if (row?.a1Payload) services.accountConfig.setA1Payload(row.a1Payload);
            // 同一个 native 调用顺手带回了设备 guid；已有记录时 setGuid 自身会跳过。
            if (row?.guid) services.accountConfig.setGuid(row.guid);
          } catch (e) {
            logger.warn('failed to resolve a1 payload (non-fatal)', {
              event: 'a1-payload-resolve-failed',
              accountUin: input.uin,
              ...logErrorContext(e),
            });
          }
        }
      }
      // Must land AFTER setAccount — that's what seeds the config record the
      // patch writes into.
      if (input.pskey && Object.keys(input.pskey).length > 0) {
        const services = ctx.services;
        const session = ctx.account;
        services?.accountConfig.setLoginPskey(input.pskey);

        // The login flow already killed QQ, so `monitor.harvest` (which needs a
        // live, hooked pid) will never run for this open — fetch the home-dress
        // snapshot here instead, off the seeded ticket. pid=0 is never dialled:
        // the seed short-circuits the p_skey lookup. Fire-and-forget so a slow
        // CDN can't hold up entering the account.
        if (services && session) {
          void fetchHomeDress(platform.native.ntHelper, session, 0, input.pskey)
            .then(async (dress) => {
              services.accountConfig.setHomeDress(dress);
              // 准备 QQ 同款装扮资源，只加入已装，不自动使用；失败不阻断登录。
              await services.dressInstall.syncFromQq(dress);
              emitDressChanged();
            })
            .catch((e) => {
              logger.warn('home dress fetch from login pskey failed (non-fatal)', {
                event: 'router-home-dress-failed',
                accountUin: input.uin,
                ...logErrorContext(e),
              });
            });
        }
      }
      return ctx.account!.context;
    }),

  closeAccount: procedure.mutation(async () => {
    logger.info('router closing account', { event: 'router-close-account' });
    await getAppContext().clearAccount(true);
    return true;
  }),

  // ---- static (offline) account from local databases ----

  /**
   * Probe a directory of local QQ databases. Tries to read the self row
   * from `profile_info_v6` so the UI can show the resolved UIN / nickname
   * before committing to an open.
   *
   *   - No key, plain SQLite succeeds → returns `{ ok: true, needKey: false, preview }`
   *   - SQLCipher with correct key    → same
   *   - SQLCipher without key (or wrong key) → `{ ok: true, needKey: true }`
   *     (needKey=true is not a hard error; the UI then prompts for a key)
   *   - Missing files / corrupt db   → `{ ok: false, error }`
   */
  testStaticDir: procedure
    .input(
      z.object({
        dirPath: z.string().min(1),
        dbKey: z.string().optional(),
        algo: algoSchema.optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const dbDir = await resolveBackupDirectory(input.dirPath);
      if (!dbDir) return { ok: false as const, error: '未找到 nt_msg.db / profile_info.db' };
      const boot = requireBootstrap();
      const configs = boot.userConfig.listAccountConfigs();
      for (const config of configs) if (config.uid) rememberAccountUid(config.uin, config.uid);
      return probeBackup(requirePlatform(), configs, dbDir, {
        dbKey: input.dbKey,
        allowOnline: fullModeAllowed(getAppContext()),
        attachHook: boot.attachHook,
        resolveOnline: () => resolveOnlineInstances(boot, requirePlatform()),
      });
    }),

  /**
   * Open a static (offline) account. The caller must have already resolved
   * a self preview (UIN + nick) via `testStaticDir`; we don't trust the
   * directory name as a UIN. `dbKey` is required for SQLCipher backups;
   * omit it for already-decrypted plain SQLite folders.
   */
  openStaticAccount: procedure
    .input(
      z.object({
        dirPath: z.string().min(1),
        dbKey: z.string().optional(),
        algo: algoSchema.optional(),
        mobile: z.boolean().optional(),
        preview: z.object({
          uin: z.string().min(1),
          // Needed to derive the account directory on linux (`nt_qq_<hash>` is
          // keyed by uid, not uin) for `isQqLoggedIn`.
          // Optional so a client from an older build still opens.
          uid: z.string().default(''),
          displayName: z.string(),
          avatarUrl: z.string(),
        }),
      }),
    )
    .mutation(async ({ input }) => {
      requireRemoteSavedDirectory(input.dirPath, undefined, true);
      const ctx = getAppContext();
      const dirPath = await resolveBackupDirectory(input.dirPath);
      if (!dirPath) throw new Error('未找到 nt_msg.db / profile_info.db');
      // 真正切换账号前再次在隔离进程验证，避免旧客户端绕过目录探测。
      const loginDbPaths = (() => {
        try {
          return backupLoginDbPaths(requirePlatform());
        } catch {
          return [];
        }
      })();
      // 不把调用方给的 uin 当作必须成立的断言：旧版本可能把 uin 猜错（见
      // static_account_identity_migration），这里以探测出的权威身份为准，否则
      // 老账号会永远打不开。preview 只用来展示，`setStaticAccount` 收到的也是
      // probe 的结果，配置随之被纠正。
      const checked = await runBackupProbe({
        dirPath,
        dbKey: input.dbKey,
        ...(loginDbPaths.length ? { loginDbPaths } : {}),
      });
      if (checked.status === 'needKey') throw new Error('此备份需要数据库密钥，请先验证。');
      if (checked.status === 'error') throw new Error(checked.error);
      const dbKey = checked.dbKey;
      const algos: Record<string, import('@weq/native').DatabaseAlgorithms> | undefined = input.algo
        ? { 'nt_msg.db': input.algo }
        : undefined;

      await measureDatabaseStartup('openAccount', () =>
        ctx.setStaticAccount(dirPath, checked.preview, {
          ...(dbKey ? { dbKey } : {}),
          ...(algos ? { algos } : {}),
          ...(input.mobile || checked.mobile ? { mobile: true } : {}),
        }),
      );
      return ctx.account!.context;
    }),

  /** 仅桌面首屏领走启动页与失败信息，重载不重设栏目、不重复弹错。 */
  desktopStartup: procedure.query(async (): Promise<StartupResult> => {
    const config = requireBootstrap().userConfig;
    if (!getHost().startupReadOnly) {
      // 正常启动已由主进程调度；文件恢复曾失败时，在恢复成功后补上未开始的任务。
      void desktopStartupAccount().start(() =>
        openStartupAccount(config, bootstrapRouter.createCaller({}), process.platform === 'darwin'),
      );
    }
    return desktopStartupAccount().attach(config.getStartupPage());
  }),

  /** 等待后台启动任务后接回实际账号，Web 同时连接也不能重复开库。 */
  currentAccount: procedure.query(async () => {
    await desktopStartupAccount().wait();
    const account = getAppContext().account;
    return account ? { uin: String(account.context.uin) } : null;
  }),

  /** True if an account session is currently open. */
  accountOpen: procedure.query(() => {
    return getAppContext().account !== null;
  }),
});

// Sanity helper — kept exported so consumers can guard against junk paths
// from the dialog without re-importing fs everywhere.
export function tencentFilesLooksReal(root: string): boolean {
  return existsSync(join(root, 'nt_qq')) || existsSync(join(root));
}
