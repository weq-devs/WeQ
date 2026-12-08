import {
  isQqCapabilityMode,
  legacyQqCapabilityMode,
  qqCapabilityAllowsOnline,
  type QqCapabilityMode,
} from '../common/qq_capability_mode';
/**
 * UserConfigService — host-wide preferences.
 *
 * Not per-account. weq is a database viewer, so "switch account" should
 * not change the UI's theme / port / etc. Per-account preference would
 * just confuse the user.
 *
 * Storage layout (under `platform.appDataRoot()`, win32=%APPDATA%/weq):
 *
 *   <root>/config.json     -> preferences (this service owns it)
 *   <root>/cache/<cat>/    -> arbitrary on-disk cache (avatar/preview/...)
 *
 * Callers that need to write cached files (avatars, image previews,
 * generated reports) call `cacheDir(category)` and get back an absolute
 * path with the directory already `mkdir -p`'d. The service does NOT
 * track those files — TTL / pruning belongs in whoever wrote them.
 */

import {
  DEFAULT_HISTORY_CAPACITY_MIB,
  isHistoryCapacityMiB,
  type HistoryCapacityMiB,
} from '../common/settings_catalog/history';
import {
  normalizeNotificationEvents,
  mergeNotificationEventOverrides,
} from '../common/notification_settings';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  existsSync,
  statSync,
  watch,
} from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { clearDressSharedFiles } from './storage_cleanup';
import { join, basename } from 'node:path';
import type {
  ControlHttpClient,
  ControlHttpServer,
  ControlOneBotConfig,
  ControlWsClient,
  ControlWsServer,
} from '@weqbot/control';
import type { Platform, QqSigningMode } from '@weq/platform';
import {
  DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
  isUpdateCheckInterval,
} from '../common/update_settings';
import { DEFAULT_SERVICE_PORTS } from '../common/service_ports';
import { DEFAULT_CONTACT_CARD, normalizeContactCard } from '../common/contact_card';
import type { AgentLabModelRef, AgentLabProviderConfig, TtsProviderConfig } from '@weq/agentlab';
import { normalizeImagePreferences, type AiImagePreferences } from '@weq/agentlab';
import {
  DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
} from '@weq/agentlab/model-metadata';
import type { AccountConfig } from '../account/user_config';
import { normalizeAccountConfig } from '../account/user_config';
import { normalizeDressConfig } from '../account/dress_config';
import {
  DEFAULT_HOME_SETTINGS,
  normalizeHomeSettings,
  type HomeSettings,
} from '../common/home_settings';
import type { ExportFormat } from '../account/export/types';
import {
  DEFAULT_DATABASE_CHECKUP_CONCURRENCY,
  isDatabaseRepairBackupMode,
  normalizeDatabaseCheckupConcurrency,
  type DatabaseRepairBackupMode,
} from '../account/db_repair/maintenance_types';
import {
  DEFAULT_CHAT_IMAGE_CACHE_MIB,
  normalizeChatImageCacheMiB,
} from '../common/chat_image_cache';
import {
  DEFAULT_CHAT_MESSAGE_PREWARM_MIB,
  normalizeChatMessagePrewarmMiB,
} from '../common/chat_message_prewarm';
import { generateWeqAssistantUid } from '../account/weq_assistant';
import { writeFileAtomicSync } from '../common/atomic_write';
import { withSharedConfigLock } from './shared_config_lock';
import { diffSettings, emitSettingsChanged, type SettingsChange } from '../common/settings_changes';
import {
  assertQqFileWriteAllowed,
  beginQqFileWrite,
  qqFileWriteTouchesData,
  configureDatabaseReadConcurrency,
  normalizeDatabaseReadConcurrency,
  DEFAULT_DATABASE_READ_CONCURRENCY,
} from '@weq/db';
import {
  readPreferenceObject,
  type SharedPreferences,
  type SharedPreferenceGroups,
} from '../common/shared_preferences';
import { migrateSharedPreferences } from './shared_preferences_migration';
import {
  displayPreferenceKeys,
  preferenceDefaults,
  validatePreferencePatch,
} from '../common/client_preferences';
import { getLogger, logErrorContext } from '../common/logger';
import {
  listStorageUsage,
  listDressPreviewFiles,
  measureStorage,
  type StorageRoot,
  type StorageUsageItem,
} from './storage_usage';
import { organizeStorageUsage } from './storage_inventory';
import {
  DEFAULT_QZONE_PAGINATION,
  normalizeQzonePagination,
  qzonePaginationLimiter as localPaginationLimiter,
  type QzonePaginationSettings,
} from '../common/qzone_pagination';
// 业务实现收编进 kernel 后，真正的空间请求走的是 kernel 的限流器；用户设置必须
// 同时下发到它，否则「空间翻页限额」这个设置项会变成摆设。
import { qzonePaginationLimiter as kernelPaginationLimiter } from '@weqbot/protocol';
import {
  DEFAULT_QZONE_PUBLIC_REFRESH_COOLDOWN_MINUTES,
  normalizeQzonePublicRefreshCooldown,
} from '../common/qzone_public_settings';
import { normalizeGroupKeywordRules } from '../account/group_keyword';
import {
  DEFAULT_TOAST_DURATIONS,
  normalizeToastDurations,
  type ToastDurations,
} from '../common/toast_settings';

/**
 * 缓存里按 `accountConfigId` 分目录的顶层类别。configId 改变（uin 被纠正）时
 * 需要连同这些目录一起搬迁，见 {@link UserConfigService.renameAccountConfigId}。
 *
 * 新增按 configId 分目录的缓存时**必须同步加进这里**，否则老账号升级后新目录
 * 是空的、旧数据留在孤儿目录里。
 */
export const ACCOUNT_CONFIG_ID_DIRS = [
  'collection-history',
  'dress',
  'agentlab',
  'deleted',
  'anti_recall',
  'export',
  'content-search',
  'intent_sense',
  'roaming-jobs',
  'db_tolerance',
  'db_repair',
  'search-index',
] as const;

export interface AutoEnterTarget {
  configId: string;
  uin: string;
  dataDir?: string;
}

/** 隐藏「正在输入」状态的范围。默认展示；按会话勾选时只隐藏 `hidden` 里的会话。 */
export type TypingStatusMode = 'off' | 'selected' | 'all';

/** 一条「隐藏正在输入状态」的会话条目（跨账号 / 数据源分别记录）。 */
export interface TypingStatusConversation {
  accountUin: string;
  accountConfigId: string;
  uid: string;
  name: string;
}

export interface TypingStatusSettings {
  mode: TypingStatusMode;
  hidden: TypingStatusConversation[];
}

function normalizeTypingMode(value: unknown): TypingStatusMode | null {
  return value === 'off' || value === 'selected' || value === 'all' ? value : null;
}

function normalizeTypingHidden(value: unknown): TypingStatusConversation[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const hidden: TypingStatusConversation[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { accountUin, accountConfigId, uid, name } = item;
    if (
      typeof accountUin !== 'string' ||
      !accountUin ||
      typeof accountConfigId !== 'string' ||
      !accountConfigId ||
      typeof uid !== 'string' ||
      !uid ||
      typeof name !== 'string'
    )
      continue;
    const key = `${accountUin}\u0000${accountConfigId}\u0000${uid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hidden.push({ accountUin, accountConfigId, uid, name });
  }
  return hidden;
}

function normalizeTypingStatus(value: unknown): TypingStatusSettings {
  const settings = isRecord(value) ? value : {};
  const mode = normalizeTypingMode(settings.mode);
  // 旧版是「默认不发送 + 按会话特例开启」的相反语义，迁移时统一回落到新的默认
  // 「不隐藏」（向对方展示输入状态），旧的 enabled 特例不再有意义。
  return {
    mode: mode ?? 'off',
    hidden: normalizeTypingHidden(settings.hidden),
  };
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

function normalizeEnhancementUpdates(value?: DeepPartial<AppSettings['enhancementUpdates']>) {
  const autoUpdatePacks = Array.isArray(value?.autoUpdatePacks)
    ? [...new Set(value.autoUpdatePacks.filter((id) => typeof id === 'string'))]
    : typeof value?.autoInstall === 'boolean'
      ? []
      : [...DEFAULT_APP_SETTINGS.enhancementUpdates.autoUpdatePacks];
  return {
    autoCheck: value?.autoCheck !== false,
    autoUpdatePacks,
    // 旧总开关由宿主读取已安装的包后迁移。
    ...(value?.autoInstall === true ? { autoInstall: true } : {}),
  };
}

function isAgentLabProviderConfig(value: unknown): value is AgentLabProviderConfig {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<AgentLabProviderConfig>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    typeof item.vendor === 'string' &&
    typeof item.baseUrl === 'string' &&
    typeof item.apiKey === 'string' &&
    Array.isArray(item.models) &&
    typeof item.createdAt === 'number' &&
    typeof item.updatedAt === 'number'
  );
}

function normalizeAgentLabProviders(value: unknown): AgentLabProviderConfig[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isAgentLabProviderConfig);
}

function normalizeAgentLabDefaultModel(value: unknown): AgentLabModelRef | null {
  if (!value || typeof value !== 'object') return null;
  const ref = value as Partial<AgentLabModelRef>;
  if (typeof ref.providerId !== 'string' || typeof ref.model !== 'string') return null;
  const providerId = ref.providerId.trim(),
    model = ref.model.trim();
  return providerId && model && !providerId.includes('\0') && !model.includes('\0')
    ? { providerId, model }
    : null;
}

/** Coerce a persisted / patched close-behavior value to the known union, or
 *  `undefined` so the caller falls back to the default / current value. */
function normalizeWindowCloseBehavior(value: unknown): WindowCloseBehavior | undefined {
  return value === 'ask' || value === 'tray' || value === 'quit' ? value : undefined;
}

/** Coerce a persisted / patched app-lock method to the known union. */
function normalizeAppLockMethod(value: unknown): AppLockMethod | undefined {
  return value === 'totp' || value === 'system' ? value : undefined;
}

function isTtsProviderConfig(value: unknown): value is TtsProviderConfig {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TtsProviderConfig>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    typeof item.vendor === 'string' &&
    typeof item.baseUrl === 'string' &&
    typeof item.apiKey === 'string' &&
    typeof item.createdAt === 'number' &&
    typeof item.updatedAt === 'number'
  );
}

export function normalizeTtsProviders(value: unknown): TtsProviderConfig[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isTtsProviderConfig);
}

/** 导出灯箱的选项快照（与渲染层 `ExportOptions` 一一对应，字段缺一不可）。 */
export interface ExportPresetOptions {
  includeIntegrityReport?: boolean;
  range: {
    preset: 'all' | 'today' | '7d' | '30d' | '1y' | 'custom';
    start: number | null;
    end: number | null;
  };
  exportMedia: boolean;
  /** 好友 QQ 空间导出：补全评论 + 点赞（读取时缺省补 false，字段始终存在）。 */
  qzoneInteractions: boolean;
  qzonePosts?: boolean;
  qzoneAlbums?: boolean;
  mediaKinds: {
    image: boolean;
    voice: boolean;
    video: boolean;
    file: boolean;
    sysface: boolean;
  };
  completeMessages: boolean;
  exportAvatar: boolean;
  completeMedia: boolean;
  downloadVideo: boolean;
  downloadFile: boolean;
  downloadPtt: boolean;
  completeDress: boolean;
  transcribeVoice: boolean;
  /** 图片文字识别（自动 OCR）。旧数据缺省补 false。 */
  ocrImages: boolean;
  dress: {
    bubble: boolean;
    font: boolean;
    widget: boolean;
  };
  autoSave: boolean;
  chatlab: boolean;
}

/** 一次完整消息 / QQ空间 / 联系人导出的配置快照。 */
export interface ExportLightboxPreset {
  /** 灯箱里多选的导出格式（至少一种）。 */
  formats: ExportFormat[];
  options: ExportPresetOptions;
}

/** 定时导出在普通快照基础上多一份调度配置。 */
export interface ExportScheduledPreset extends ExportLightboxPreset {
  schedule: {
    mode: 'daily' | 'interval';
    /** HH:MM，daily 模式使用。 */
    time: string;
    /** 间隔小时数，interval 模式使用。 */
    intervalHours: number;
  };
}

/** 按导出模式分别缓存最近一次使用的灯箱配置。 */
export interface ExportPresets {
  full?: ExportLightboxPreset;
  scheduled?: ExportScheduledPreset;
  qzone?: ExportLightboxPreset;
  contacts?: ExportLightboxPreset;
}

export type ExportPresetVariant = keyof ExportPresets;

const EXPORT_RANGE_PRESETS = ['all', 'today', '7d', '30d', '1y', 'custom'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

/** Coerce an unknown persisted options object to a valid preset, or undefined. */
function normalizeExportPresetOptions(value: unknown): ExportPresetOptions | undefined {
  if (!isRecord(value)) return undefined;
  const o = value as Record<string, unknown>;
  const range = o.range as Record<string, unknown> | undefined;
  const mediaKinds = o.mediaKinds as Record<string, unknown> | undefined;
  const dress = o.dress as Record<string, unknown> | undefined;
  if (!isRecord(range) || !isRecord(mediaKinds) || !isRecord(dress)) return undefined;
  const bool = (v: unknown): v is boolean => typeof v === 'boolean';
  if (
    !bool(o.exportMedia) ||
    !bool(o.completeMessages) ||
    !bool(o.exportAvatar) ||
    !bool(o.completeMedia) ||
    !bool(o.downloadVideo) ||
    !bool(o.downloadFile) ||
    !bool(o.downloadPtt) ||
    !bool(o.completeDress) ||
    !bool(o.transcribeVoice) ||
    !bool(o.autoSave) ||
    !bool(o.chatlab)
  ) {
    return undefined;
  }
  if (
    !bool(mediaKinds.image) ||
    !bool(mediaKinds.voice) ||
    !bool(mediaKinds.video) ||
    !bool(mediaKinds.file) ||
    !bool(mediaKinds.sysface) ||
    !bool(dress.bubble) ||
    !bool(dress.font) ||
    !bool(dress.widget)
  ) {
    return undefined;
  }
  if (
    !EXPORT_RANGE_PRESETS.includes(range.preset as (typeof EXPORT_RANGE_PRESETS)[number]) ||
    (typeof range.start !== 'number' && range.start !== null) ||
    (typeof range.end !== 'number' && range.end !== null)
  ) {
    return undefined;
  }
  return {
    range: {
      preset: range.preset as ExportPresetOptions['range']['preset'],
      start: range.start,
      end: range.end,
    },
    exportMedia: o.exportMedia,
    includeIntegrityReport: o.includeIntegrityReport === true,
    qzoneInteractions: typeof o.qzoneInteractions === 'boolean' ? o.qzoneInteractions : false,
    qzonePosts: o.qzonePosts !== false,
    qzoneAlbums: o.qzoneAlbums === true,
    mediaKinds: {
      image: mediaKinds.image,
      voice: mediaKinds.voice,
      video: mediaKinds.video,
      file: mediaKinds.file,
      sysface: mediaKinds.sysface,
    },
    completeMessages: o.completeMessages,
    exportAvatar: o.exportAvatar,
    completeMedia: o.completeMedia,
    downloadVideo: o.downloadVideo,
    downloadFile: o.downloadFile,
    downloadPtt: o.downloadPtt,
    completeDress: o.completeDress,
    transcribeVoice: o.transcribeVoice,
    ocrImages: typeof o.ocrImages === 'boolean' ? o.ocrImages : false,
    dress: {
      bubble: dress.bubble,
      font: dress.font,
      widget: dress.widget,
    },
    autoSave: o.autoSave,
    chatlab: o.chatlab,
  };
}

/** Coerce one persisted variant to a valid preset, or undefined. */
function normalizeExportLightboxPreset(value: unknown): ExportLightboxPreset | undefined {
  if (!isRecord(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (!Array.isArray(p.formats) || p.formats.length === 0) return undefined;
  if (!p.formats.every((f): f is ExportFormat => typeof f === 'string')) return undefined;
  const options = normalizeExportPresetOptions(p.options);
  if (!options) return undefined;
  return { formats: p.formats as ExportFormat[], options };
}

/** Coerce a persisted / patched presets map; malformed variants are dropped. */
export function normalizeExportPresets(value: unknown): ExportPresets {
  if (!isRecord(value)) return {};
  const p = value as Record<string, unknown>;
  const presets: ExportPresets = {};
  const plain = normalizeExportLightboxPreset(p.full);
  if (plain) presets.full = plain;
  const scheduled = normalizeExportLightboxPreset(p.scheduled);
  if (scheduled && isRecord(p.scheduled)) {
    const s = p.scheduled as Record<string, unknown>;
    const schedule = s.schedule as Record<string, unknown> | undefined;
    if (
      isRecord(schedule) &&
      (schedule.mode === 'daily' || schedule.mode === 'interval') &&
      typeof schedule.time === 'string' &&
      typeof schedule.intervalHours === 'number'
    ) {
      presets.scheduled = {
        ...scheduled,
        schedule: {
          mode: schedule.mode,
          time: schedule.time,
          intervalHours: schedule.intervalHours,
        },
      };
    }
  }
  const qzone = normalizeExportLightboxPreset(p.qzone);
  if (qzone) presets.qzone = qzone;
  const contacts = normalizeExportLightboxPreset(p.contacts);
  if (contacts) presets.contacts = contacts;
  return presets;
}

function isExternalRkeyServerConfig(value: unknown): value is ExternalRkeyServerConfig {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ExternalRkeyServerConfig>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    typeof item.baseUrl === 'string' &&
    typeof item.accessToken === 'string'
  );
}

function normalizeExternalRkeyServers(value: unknown): ExternalRkeyServerConfig[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isExternalRkeyServerConfig);
}

function isSsePushServerConfig(value: unknown): value is SsePushServerConfig {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<SsePushServerConfig>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    typeof item.pushUrl === 'string' &&
    typeof item.accessToken === 'string'
  );
}

function normalizeSsePushServers(value: unknown): SsePushServerConfig[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isSsePushServerConfig);
}

/**
 * 校验并兼容旧格式。
 *
 * 三种输入都要认：
 *   1. 新格式（与 weqbot kernel 同形）
 *   2. 旧旧格式：单条 `port` / `token` + `enabled`
 *   3. 旧格式：`webSocketServers` / `httpServers` 两组、且每条带 `id` / `enableCors`
 *
 * 迁移只在读取时做，写回后就是新格式。
 */
function normalizeOneBotConfig(
  value: DeepPartial<OneBotConfig> | LegacyOneBotConfig | undefined,
  fallback: OneBotConfig,
): OneBotConfig {
  if (!value || typeof value !== 'object') return fallback;
  const raw = value as Record<string, unknown>;

  if (isNetworksShaped(raw)) {
    return {
      networks: {
        wsServers: normalizeNetworkList(raw.networks.wsServers, 'wsServers'),
        wsClients: normalizeNetworkList(raw.networks.wsClients, 'wsClients'),
        httpServers: normalizeNetworkList(raw.networks.httpServers, 'httpServers'),
        httpClients: normalizeNetworkList(raw.networks.httpClients, 'httpClients'),
      },
      ...(raw.qzone === false ? { qzone: false } : {}),
      ...(typeof raw.qzoneDomain === 'string' ? { qzoneDomain: raw.qzoneDomain } : {}),
    };
  }

  // 旧格式：全部迁进 `networks`，不丢用户已经配好的端口 / 令牌。
  // 旧条目用的是 `token` / `id` / `enableCors`，不是新 DTO 的 `accessToken`。
  type LegacyServer = {
    id?: string;
    name?: string;
    enabled?: boolean;
    port?: number;
    token?: string;
    enableCors?: boolean;
  };
  const legacyWs = Array.isArray(raw.webSocketServers)
    ? (raw.webSocketServers as LegacyServer[])
    : [];
  const legacyHttp = Array.isArray(raw.httpServers) ? (raw.httpServers as LegacyServer[]) : [];
  const legacySingle = typeof raw.port === 'number' || typeof raw.token === 'string';
  const wsNames = new Set<string>();
  const httpNames = new Set<string>();
  const networkName = (name: unknown, fallback: string, used: Set<string>) => {
    const base = (typeof name === 'string' && name.trim()) || fallback;
    let unique = base;
    for (let suffix = 2; used.has(unique); suffix++) unique = `${base} (${suffix})`;
    used.add(unique);
    return unique;
  };

  const wsServers: ControlWsServer[] = legacySingle
    ? [
        {
          name: networkName(raw.name, 'WebSocket 服务器', wsNames),
          enabled: raw.enabled !== false,
          port: typeof raw.port === 'number' ? raw.port : DEFAULT_SERVICE_PORTS['onebot-ws'],
          accessToken: typeof raw.token === 'string' ? raw.token : undefined,
          messageFormat: 'array',
          reportSelfMessage: true,
        },
      ]
    : legacyWs.map((item) => ({
        name: networkName(item.name, 'WebSocket 服务器', wsNames),
        enabled: raw.enabled !== false && item.enabled !== false,
        port: typeof item.port === 'number' ? item.port : DEFAULT_SERVICE_PORTS['onebot-ws'],
        ...(typeof item.token === 'string' && item.token ? { accessToken: item.token } : {}),
        messageFormat: 'array',
        reportSelfMessage: true,
      }));

  const httpServers: ControlHttpServer[] = legacyHttp.map((item) => ({
    name: networkName(item.name, 'HTTP 服务器', httpNames),
    enabled: raw.enabled !== false && item.enabled !== false,
    port: typeof item.port === 'number' ? item.port : DEFAULT_SERVICE_PORTS['onebot-http'],
    ...(typeof item.token === 'string' && item.token ? { accessToken: item.token } : {}),
    enableCors: item.enableCors !== false,
    messageFormat: 'array',
    reportSelfMessage: true,
  }));

  return {
    networks: { wsServers, wsClients: [], httpServers, httpClients: [] },
  };
}

interface LegacyOneBotConfig {
  enabled?: boolean;
  port?: number;
  token?: string;
  name?: string;
  webSocketServers?: unknown[];
  httpServers?: unknown[];
}

function isNetworksShaped(
  raw: Record<string, unknown>,
): raw is Record<string, unknown> & { networks: Record<string, unknown> } {
  const networks = raw.networks;
  if (!networks || typeof networks !== 'object' || Array.isArray(networks)) return false;
  return ['wsServers', 'wsClients', 'httpServers', 'httpClients'].every((key) =>
    Array.isArray((networks as Record<string, unknown>)[key]),
  );
}

function normalizeNetworkList<T>(value: unknown, label: string): T[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.name !== 'string' || !item.name.trim()) return [];
    // 同名会导致页面上两张卡片无法区分，也拿不到运行状态 —— 直接丢弃重复项。
    if (seen.has(item.name)) return [];
    seen.add(item.name);
    if (label === 'wsServers' || label === 'httpServers') {
      if (typeof item.port !== 'number' || !Number.isSafeInteger(item.port)) return [];
    } else if (typeof item.url !== 'string' || !item.url.trim()) {
      return [];
    }
    void index;
    return [item as T];
  });
}

/**
 * 按账号的 OneBot 配置。
 *
 * 兼容两代旧格式：
 *   - 旧版全局 `oneBot` 保存在 `legacy`，等打开唯一已保存的 QQ 账号时迁入。
 *   - 每个值自己的格式迁移走 {@link normalizeOneBotConfig}。
 */
function normalizeOneBotByUin(
  value: unknown,
  legacyGlobal: DeepPartial<OneBotConfig> | LegacyOneBotConfig | undefined,
  fallback: Record<string, OneBotConfig>,
): Record<string, OneBotConfig> {
  const out: Record<string, OneBotConfig> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [uin, config] of Object.entries(value as Record<string, unknown>)) {
      if (uin !== 'legacy' && !/^\d{5,20}$/.test(uin)) continue;
      out[uin] = normalizeOneBotConfig(
        config as DeepPartial<OneBotConfig> | LegacyOneBotConfig,
        EMPTY_ONEBOT_CONFIG,
      );
    }
  }
  // 旧版全局配置：没有按账号的条目时保留下来，避免升级后配置凭空消失。
  if (legacyGlobal !== undefined && Object.keys(out).length === 0) {
    const migrated = normalizeOneBotConfig(legacyGlobal, EMPTY_ONEBOT_CONFIG);
    if (hasOneBotNetworks(migrated)) out.legacy = migrated;
  }
  return Object.keys(out).length > 0 ? out : fallback;
}

const EMPTY_ONEBOT_CONFIG: OneBotConfig = {
  networks: { wsServers: [], wsClients: [], httpServers: [], httpClients: [] },
};

function hasOneBotNetworks(config: OneBotConfig): boolean {
  const { wsServers, wsClients, httpServers, httpClients } = config.networks;
  return (
    wsServers.length > 0 || wsClients.length > 0 || httpServers.length > 0 || httpClients.length > 0
  );
}

export type RecognitionPriority = 'local' | 'qq';

export interface VoiceTranscribeConfig {
  priority: RecognitionPriority;
  /** 离线转录模型 id（空 = 关）。 */
  modelId: string;
  /** 浏览聊天时自动转换尚无文字的语音。 */
  autoTranscribe: boolean;
  /** 导出时同时向 QQ 发起的在线转录请求数。 */
  onlineConcurrency: number;
  /** TTS 服务商列表（用于克隆体发语音/语音克隆）。 */
  ttsProviders: TtsProviderConfig[];
}

/**
 * 本地图片文字识别（OCR）的模型选择。两个用途各自独立：
 *
 *   - `modelId`       识别模型（出文字 + 像素坐标框）：空 = 未选；
 *   - `filterModelId` 筛图模型（只判断有没有文字，用于批量 OCR 前先筛掉无文字的图）：
 *                     空 = 不过滤。
 *
 * 两个 id 都指向 `@weq/service` 的 OCR 模型注册表（`common/ocr_models.ts`）。
 */
export type AutoOcrMode = 'off' | 'preview' | 'cached' | 'received';

export interface AutoOcrTarget {
  accountUin: string;
  accountConfigId: string;
  kind: 'c2c' | 'group';
  id: string;
  name: string;
}

export interface OcrModelsConfig {
  priority: RecognitionPriority;
  modelId: string;
  filterModelId: string;
  /** 非手动 OCR 前先筛除无文字图片，不改变模型资源选择。 */
  prefilterEnabled: boolean;
  autoDownloadOriginal: boolean;
  /** 导出时同时向 QQ 发起的在线识别请求数。 */
  onlineConcurrency: number;
  /** 图片消息自动 OCR 档位：关闭 / 预览时 / 缓存时 / 收到时。 */
  autoMode: AutoOcrMode;
  /** 自动 OCR 是否包含图片表情（sticker）。 */
  autoIncludeStickers: boolean;
  /** 指定会话收到时自动 OCR 名单（按账号归属，主档位非「收到时」生效）。 */
  autoReceivedTargets: AutoOcrTarget[];
}

function normalizeAutoOcrMode(value: unknown, fallback: AutoOcrMode): AutoOcrMode {
  return value === 'off' || value === 'preview' || value === 'cached' || value === 'received'
    ? value
    : fallback;
}

function normalizeAutoOcrTargets(value: unknown): AutoOcrTarget[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: AutoOcrTarget[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { accountUin, accountConfigId, kind, id, name } = item;
    if (
      typeof accountUin !== 'string' ||
      !accountUin ||
      typeof accountConfigId !== 'string' ||
      !accountConfigId ||
      (kind !== 'c2c' && kind !== 'group') ||
      typeof id !== 'string' ||
      !id ||
      typeof name !== 'string'
    )
      continue;
    const key = `${accountUin}\u0000${accountConfigId}\u0000${kind}\u0000${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ accountUin, accountConfigId, kind, id, name });
  }
  return out;
}

function recognitionPriority(value: unknown, fallback: RecognitionPriority): RecognitionPriority {
  return value === 'local' || value === 'qq' ? value : fallback;
}

function recognitionConcurrency(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 32
    ? value
    : fallback;
}

/** 各功能引用的共享本地资源；模型文件仍由原有 ModelStore / 意图引擎管理。 */
export interface LocalModelResources {
  voice: string;
  ocr: string;
  filter: string;
  /** auto 保留旧版自研模型优先、Laya 兜底的行为。 */
  intent: string;
}

const DEFAULT_LOCAL_MODEL_RESOURCES: LocalModelResources = {
  voice: '',
  ocr: 'ppocr-v6-small',
  filter: 'ppocr-v6-det-tiny',
  intent: 'auto',
};

function localModelResources(settings: AppSettingsPatch | undefined): LocalModelResources {
  const refs = settings?.modelResources;
  const stringOr = (value: unknown, fallback: string): string =>
    typeof value === 'string' ? value : fallback;
  return {
    voice: stringOr(
      refs?.voice,
      stringOr(settings?.voiceTranscribe?.modelId, DEFAULT_LOCAL_MODEL_RESOURCES.voice),
    ),
    ocr: stringOr(refs?.ocr, stringOr(settings?.ocr?.modelId, DEFAULT_LOCAL_MODEL_RESOURCES.ocr)),
    filter: stringOr(
      refs?.filter,
      stringOr(settings?.ocr?.filterModelId, DEFAULT_LOCAL_MODEL_RESOURCES.filter),
    ),
    intent: stringOr(refs?.intent, DEFAULT_LOCAL_MODEL_RESOURCES.intent),
  };
}

/**
 * Local MCP server config. The server is account-bound — it only listens while
 * an account is open and stops when the account switches / logs out. Bound to
 * 127.0.0.1 and gated by a bearer `token` (generated on first enable).
 */
export interface McpServerConfig {
  enabled: boolean;
  port: number;
  token: string;
}

/** 一条 OneBot v11 正向 WebSocket 服务器配置（与 `@weqbot/onebot` 同形）。 */
export type OneBotWebSocketServerConfig = ControlWsServer;

/** 一条 OneBot v11 反向 WebSocket 客户端配置。 */
export type OneBotWebSocketClientConfig = ControlWsClient;

/** 一条 OneBot v11 HTTP API 服务器配置。 */
export type OneBotHttpServerConfig = ControlHttpServer;

/** 一条 OneBot v11 HTTP 上报配置。 */
export type OneBotHttpClientConfig = ControlHttpClient;

/**
 * 一个账号的 OneBot v11 配置。
 *
 * 形状与 `@weqbot/onebot` 的 `OneBotConfig` 完全一致 —— WeQ 只负责编辑与保存，
 * 真正的执行在 weqbot daemon 里（见 `bot_runtime`）。所以这里不再有自己的
 * 字段名，直接复用 kernel 的 DTO，避免两侧映射漂移。
 */
export type OneBotConfig = ControlOneBotConfig;

/**
 * WeQ 助手 config. When enabled (and an account is open) we fabricate a built-in
 * "WeQ助手" public-account conversation inside the LIVE QQ databases and run a
 * loopback HTTP server on `port` that QQ fetches for the card cover / jump page.
 * `msgId` caches the fabricated ARK message id so port changes can rewrite it in
 * place. Account-bound + off by default.
 */
export interface WeqAssistantConfig {
  enabled: boolean;
  port: number;
}

export interface AgentLabSettings {
  providers: AgentLabProviderConfig[];
  defaultModel: AgentLabModelRef | null;
  defaultVisionModel: AgentLabModelRef | null;
  defaultVisionReasoningEffort: string;
  defaultEmbeddingModel: AgentLabModelRef | null;
  defaultContextWindowTokens: number;
  defaultMaxOutputTokens: number | null;
}

function normalizeReasoningEffortValue(value: unknown): string {
  if (typeof value !== 'string') return 'off';
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 64 ? trimmed : 'off';
}

function modelTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * 关闭主窗口（标题栏 ✕）时的行为：
 *   - 'ask'  每次询问，弹窗让用户选择（最小化到托盘 / 完全退出），可记住选择
 *   - 'tray' 最小化到系统托盘，进程常驻后台，可从托盘恢复（默认）
 *   - 'quit' 直接完全退出应用
 */
export type WindowCloseBehavior = 'ask' | 'tray' | 'quit';

/** 应用锁的解锁方式。 */
export type AppLockMethod = 'totp' | 'system';

/** 应用锁配置（设置 → 应用锁）。 */
export interface AppLockConfig {
  /** 应用锁总开关。关闭后手动上锁与空闲自动上锁都不生效。 */
  enabled: boolean;
  /**
   * 解锁方式：
   *   - 'totp'   WeQ 自带的验证器（RFC 6238 TOTP），默认值，不依赖系统能力
   *   - 'system' 系统认证（Windows Hello / Touch ID）
   */
  method: AppLockMethod;
}

/** 聊天里裸链接的展示方式（见 bootstrap/link_preview.ts）。 */
export interface LinkPreviewConfig {
  /** 显示 QQ 随消息保存的元数据或本地预览。关掉则只显示可点击的链接。 */
  enabled: boolean;
  /** 浏览消息时是否允许联网补齐未缓存的网页元数据及封面。 */
  autoFetch: boolean;
  /** 页面没有 og:image 时，用离屏窗口截一张网页图当封面。默认关——它要真的把页面跑起来。 */
  screenshot: boolean;
}

export type ComposerFontChoice = 'default' | 'legacy-dress' | number;
export const COMPOSER_FONT_SIZES = ['none', 'mixed', 'huge'] as const;
export type ComposerFontSize = (typeof COMPOSER_FONT_SIZES)[number];

export interface ComposerFontSettings {
  choice: ComposerFontChoice;
  size: ComposerFontSize;
}

export type AppSettingsPatch = Omit<DeepPartial<AppSettings>, 'composerFont'> & {
  composerFont?: {
    choice?: ComposerFontChoice | 'plain' | 'qq';
    size?: ComposerFontSize;
    send?: boolean;
    preview?: boolean;
  };
  sendWithQqFont?: boolean;
  sendWithDressFont?: boolean;
};

function messageFontSettings(settings?: AppSettingsPatch) {
  const { choice, send, size } = settings?.composerFont ?? {};
  const legacyQq = settings?.sendWithQqFont;
  const legacyDress = settings?.sendWithDressFont;
  const legacySend = send ?? (legacyDress ? true : legacyQq);
  const groupChoice =
    choice === 'plain' || choice === 'qq'
      ? 'default'
      : (choice ?? (legacyDress ? 'legacy-dress' : undefined));
  const defaultFont =
    choice === 'plain' || legacySend === false
      ? 'plain'
      : choice === 'qq' || legacySend === true
        ? 'account'
        : undefined;
  return {
    groupChoice:
      groupChoice ?? (legacyDress === false || legacyQq !== undefined ? 'default' : undefined),
    defaultFont: settings?.defaultMessageFont ?? defaultFont,
    size: size && COMPOSER_FONT_SIZES.includes(size) ? size : undefined,
  } as const;
}

const LEGACY_QQ_STATUS_INDICATORS = [
  'restrictedModeIndicatorEnabled',
  'qqProxyIndicatorEnabled',
] as const;
type LegacyQqStatusIndicators = Partial<
  Record<(typeof LEGACY_QQ_STATUS_INDICATORS)[number], boolean>
>;

/** 任一窗口提示曾被关闭时，合并后继续隐藏，直到用户主动打开。 */
export function qqStatusIndicatorPreference(
  settings?: Record<string, unknown>,
): boolean | undefined {
  if (typeof settings?.qqStatusIndicatorEnabled === 'boolean')
    return settings.qqStatusIndicatorEnabled;
  const legacy = LEGACY_QQ_STATUS_INDICATORS.map((key) => settings?.[key]);
  return legacy.some((value) => typeof value === 'boolean') ? !legacy.includes(false) : undefined;
}

export interface AppSettings {
  sharedPreferences: SharedPreferences;
  contactCard: import('../common/contact_card').ContactCardSettings;
  /** 软件更新是否包含测试发布，默认关闭。 */
  updateCheckPrerelease: boolean;
  /** 自动检查更新间隔（分钟），-1 表示永不。 */
  updateCheckIntervalMinutes: number;
  enhancementUpdates: { autoCheck: boolean; autoUpdatePacks: string[]; autoInstall?: boolean };
  /** 横幅完成态停留秒数，-1 表示不自动关闭。 */
  toastDurations: ToastDurations;
  notificationEvents: import('../common/notification_settings').NotificationEvents;
  exportSaveMode: import('../account/export/save_output').ExportSaveMode;
  realtimeEnabled: boolean;
  /**
   * QQ 在线能力开关（设置 → 常规 → QQ 在线能力）。
   *
   * 默认**关闭**：是否读取登录中的 QQ 进程内存，由用户在**首次运行欢迎框**里
   * 自己选择（见 {@link WELCOME_POLICY_VERSION}）。开启后后台自动读进程内存，
   * 采集 a2 / d2 / d2key 与 rKey / ClientKey / 装扮快照等凭证，驱动漫游消息、
   * 媒体补全、发送消息 / 群操作 / 群管理、一键反馈 bug、群相册、Web 凭证
   * （skey/pskey）等在线功能。
   * 关闭后停止在线凭据读取，业务入口仍需检查来源和实际凭据状态。
   * 登录时的数据库密钥提取仍独立于此策略。
   */
  autoAttachQq: boolean;
  qqCapabilityMode: QqCapabilityMode;
  /** 仅在低于在线模式且用户明确开启时，尝试通过 QQ 本地 pt_login 端口取 Web 凭据。 */
  ptLoginCredentialsEnabled: boolean;
  qqSigningMode: QqSigningMode;
  /** 当前账号在线能力或代理需要关注时显示窗口提示。 */
  qqStatusIndicatorEnabled: boolean;
  /** 进入受限状态的被动横幅；不隐藏真实授权请求或主动错误。 */
  restrictedModeBannerEnabled: boolean;
  /** 仅桌面客户端启动时启用本机 Web 服务；默认关闭。 */
  webServiceAutoStart: boolean;
  /** 系统登录自启时显示主窗口，默认关闭；手动打开不受影响。 */
  showWindowOnAutostart: boolean;
  /** 正常退出后重新启动的工作区栏目；异常恢复始终还原现场。 */
  startupPage: 'home' | 'messages' | 'last';
  /** 通过本机代理同步本人消息及已读到 QQ。 */
  qqClientSyncEnabled: boolean;
  qqLiveMessagesEnabled: boolean;
  /**
   * 空闲自动上锁阈值（分钟）。0 = 关闭自动上锁（仍可在左栏手动上锁）。
   * 解锁方式见 {@link AppLockConfig.method}，无绕过入口。
   */
  autoLockMinutes: number;
  appLock: AppLockConfig;
  modelResources: LocalModelResources;
  voiceTranscribe: VoiceTranscribeConfig;
  /** 本地图片文字识别（OCR）的模型选择。 */
  ocr: OcrModelsConfig;
  mcp: McpServerConfig;
  /**
   * 按账号存的 OneBot 配置。
   *
   * 网络配置天然属于账号（端口、令牌、要连的客户端都跟着这个号走），用一份全局
   * 配置在切号时会把 A 号的端口套到 B 号上。键是 uin。
   */
  oneBotByUin: Record<string, OneBotConfig>;
  weqAssistant: WeqAssistantConfig;
  agentLab: AgentLabSettings;
  aiImages: AiImagePreferences;
  /** 点击关闭按钮时的行为。默认 'tray'（最小化到托盘，后台服务继续运行）。 */
  windowCloseBehavior: WindowCloseBehavior;
  /** macOS / Linux 使用右上角仿 Windows 窗口按钮，账号选择页不受影响。 */
  windowsStyleControls: boolean;
  /**
   * 是否把纯文本消息里的 Markdown 也渲染出来。这是 WeQ 自己的 feature——QQ 的语义里
   * 只有 markdownElement 才是 Markdown，纯文本就该是纯文本（关掉后别人发的 ``` 或 **
   * 会原样显示）。默认开启。markdownElement 不受此开关影响，始终按 Markdown 渲染。
   */
  renderTextMarkdown: boolean;
  /**
   * 是否显示聊天头像挂件，包括消息记录、本地个性装扮和自己账号的静态挂件。
   */
  showAvatarPendant: boolean;
  /**
   * 是否用 QQ 秀形象替换聊天头像（同时不叠加头像挂件）。默认开启；
   * 形象 URL 按 uin 缓存在本地，个性主页也读这份缓存。
   */
  showChatQqShow: boolean;
  /** QQ 秀形象 URL 本地映射的有效期（分钟）。默认 5。 */
  qqShowCacheMinutes: number;
  /** 旧版天数配置，仅用于读取和恢复时迁移。 */
  qqShowCacheDays?: number;
  linkPreview: LinkPreviewConfig;
  /**
   * 头像与聊天图片/视频封面直接由前端向 QQ CDN 取，不经本进程代理。
   *
   * 默认关闭。开着时省的是**服务端带宽**——web 部署下每张头像都由服务器下下来再吐给
   * 浏览器，量大时带宽扛不住；打开后浏览器直连 CDN。代价是本地 `nt_data/avatar` 与
   * 媒体缓存都绕过了（离线不可用），且要把 rkey 交到渲染层拼 URL。
   *
   * 只覆盖「静态 CDN 直链」这三类：用户头像、群头像、图片/视频封面。语音要服务端解
   * SILK，视频原片与文件走 OIDB 现签 URL，都不受此开关影响。任一 CDN 请求失败都会
   * 自动回退到原来的 `weq-media://` 代理路径。
   */
  preferCdn: boolean;
  preferRemoteCdn: boolean;
  /** 聊天首页展示与一言屏蔽词，全局偏好。 */
  home: HomeSettings;
  /** 私聊输入状态广播：默认展示，可整体或按会话隐藏「正在输入」。 */
  typingStatus: TypingStatusSettings;
  /** 旧版合并开关，仅用于兼容旧配置和客户端。 */
  showMsgDecoration: boolean;
  /** 按消息记录渲染气泡；本地个性装扮可覆盖。 */
  showMessageBubble: boolean;
  /** 按消息记录渲染字体；本地个性装扮可覆盖。 */
  showMessageFont: boolean;
  /** Show the original conversation sequence beside each message. */
  showMessageSeq: boolean;
  /** 逐条显示 yyyy-mm-dd 格式的北京时间日期，与时间开关独立。 */
  showMessageDate: boolean;
  /** 逐条显示精确到秒的北京时间，与序号开关独立。 */
  showMessageTime: boolean;
  /** 左栏「消息」入口显示汇总未读角标，不改变阅读状态。 */
  showMessageUnreadBadge: boolean;
  /** 联系人界面的好友与群聊显示未读消息数，不改变阅读状态。 */
  showContactUnreadCount: boolean;
  /** 进入会话时恢复阅读位置，从第一条新消息继续阅读。 */
  readFromFirstUnread: boolean;
  /** 逐步确认前台视口内连续读到的消息，依赖从首条未读开始。 */
  preserveUnreadUntilRead: boolean;
  /** 停留在消息底部时自动跟随新消息。 */
  autoFollowLatestMessages: boolean;
  /** 发送成功后定位到当前会话的最新消息。 */
  jumpToLatestAfterSend: boolean;
  /** 向下浏览消息时显示定位到底部按钮，不影响新消息提醒。 */
  showScrollToBottomButton: boolean;
  /** 每个渲染窗口的聊天图片与表情预览保留预算（MiB，按解码像素估算）。 */
  chatImageCacheMiB: number;
  chatMessagePrewarmMiB: number;
  /** 输入框发送与预览共用的全局字体选择。 */
  composerFont: ComposerFontSettings;
  defaultMessageFont: 'plain' | 'account';
  /** 群助手入口显示汇总未读消息数，而不是仅显示圆点。 */
  showGroupAssistantMessageCount: boolean;
  /**
   * 外部安卓 chatpic 目录（聊天图片本地 miss 后、CDN 下载前的兜底）。
   * 见 account/chatpic.ts 的寻址与校验。
   */
  externalChatpic: ExternalChatpicConfig;
  /**
   * 外部 rkey 服务器（目前支持 NapCat）。全局配置——rkey 与账号权限关系不大，
   * 一份配置对所有账号生效。服务器地址 + access_token 之外，还缓存最近一次
   * 拉取的 rkey（私聊/群聊）与过期时间，供媒体补全在没有在线 QQ 时兜底。
   */
  externalRkey: ExternalRkeyConfig;
  ssePush: SsePushConfig;
  /**
   * Linux 下是否不再弹「关闭 ptrace 保护」的引导弹窗。首次检测到直连注入被内核
   * 拒绝（EPERM/EACCES）时弹窗引导用户关闭 yama ptrace_scope；选择「不再提醒」
   * 后写入这里，之后被拒时直接走 sudo 提权、不再弹引导。
   *
   * 注意语义边界：它**只静音引导弹窗**，不代表"跳过直连、直接要密码"。直连尝试
   * 永远在提权之前发生——用户即使勾过这里，只要 ptrace_scope 已经放开就仍然免密；
   * 顺序由 `bootstrap/attach_flow.ts` 的 `runUnprivilegedAttach` 钉住。
   */
  suppressAttachHint: boolean;
  /**
   * 旧版数据库异常提醒开关；仅供迁移和旧客户端兼容。
   * 当前双渠道选择保存在 notificationEvents.databaseDamage，健康检查和报告不受影响。
   */
  suppressDbDamageReminder: boolean;
  /**
   * 导出中心的默认保存目录。设置后，导出任务完成保存（单文件/整目录）直接拷贝到
   * 该目录，不再逐个弹系统保存对话框；未设置时保持原有逐任务选择路径的行为。
   */
  defaultExportDir: string | null;
  /**
   * 日志保留天数（设置 → 日志）。默认 {@link DEFAULT_LOG_RETENTION_DAYS} 天，
   * 0 = 永久保留。WeQ 自身的 `logs/` 与原生组件日志目录都按此清理，判断依据是
   * 文件名里的日期（包括 WeQ 的 `.log.gz` 历史分段）。
   */
  logRetentionDays: number;
  /** WeQ 应用日志容量上限，0 表示不限容量。 */
  logCapacityMiB: HistoryCapacityMiB;
  /** 同一数据库的并行只读上限；宿主级设置，所有账号和客户端共用。 */
  databaseReadConcurrency: number;
  /** 同一轮维护同时体检的数据库数量上限。 */
  databaseCheckupConcurrency: number;
  /** 数据库修复前保留备份的范围。 */
  databaseRepairBackupMode: DatabaseRepairBackupMode;
  /** App-wide online Qzone page request budget, shared across accounts and exports. */
  qzonePagination: QzonePaginationSettings;
  /** 空友爱看自动换首页的冷却分钟数；0 表示每次进入都刷新。 */
  qzonePublicRefreshCooldownMinutes: number;
  /** 转发说说时自动引用上一人的文案。 */
  qzoneForwardQuotePrevious: boolean;
  /** 点击空间中的他人昵称或头像时的默认操作；当前空间主人始终显示名片。 */
  qzonePersonClickAction: 'profile' | 'space';
  /** QQ 空间人物名称在备注和昵称之间的显示优先级。 */
  qzoneNamePriority: 'remark' | 'nickname';
  /** 通话录音（设置 → 通话与录音，通话窗口的录音抽屉共用同一份）。 */
  callRecording: CallRecordingConfig;
  /**
   * 是否禁用通话的 P2P 直连，强制媒体全程走服务端中继。
   *
   * **排障开关，默认 `false`。** 2026-10-28 实测：P2P 直连上行只有 7.5 fps /
   * 208 kbps（目标 12 fps / 300 kbps），而对端经服务端中继下发给我们的是满
   * 12 fps / 679 kbps —— 直连质量不一定更好，取决于两端的 NAT 与链路。
   *
   * 打开后 `CallSession` 既不学对端直连地址也不进入 `probing` / `direct`，
   * 媒体只发 GCS。代价是所有流量都过腾讯服务器，延迟略高、且占用服务端带宽。
   */
  callDisableP2P: boolean;
}

/**
 * 通话录音的混音来源。
 *
 *   - `self`  只录本端麦克风（自己说的话）；
 *   - `peer`  只录对端（对方说的话）；
 *   - `mixed` 双方叠加。
 */
export type CallRecordingMode = 'self' | 'peer' | 'mixed';

/** 通话录音配置。 */
export interface CallRecordingConfig {
  /** 混音来源，默认 `mixed`。 */
  mode: CallRecordingMode;
  /**
   * 是否把电脑正在播放的声音一并录进去。
   *
   * 只影响录音，**不影响通话上行** —— 系统声音不该被发给对方。平台能力见
   * `call_system_audio.ts`：Linux 走 PulseAudio 的默认监视源，Windows 走
   * Electron 的 loopback，macOS 没有系统音频采集能力（需要虚拟声卡）。
   */
  systemAudio: boolean;
  /**
   * 录音保存目录；null 表示默认目录
   * （`<appDataRoot>/recordings/<本机 QQ 号>`）。
   */
  dir: string | null;
  /**
   * 是否把 WeQ 自己发起的通话的全部 UDP 流量写成 pcapng
   * （`<录音目录>/udp/<时间>_<对端>.pcapng`）。
   *
   * 与「UDP 抓包」面板的 pcapng 导出同一套格式，Wireshark 可直接打开。默认关闭 ——
   * 视频通话一小时的抓包文件是 GB 级，不该替所有人默默写盘。
   */
  udpTrace: boolean;
}

/** 归一化通话录音模式；非法值返回 undefined，交给调用方回落到默认值。 */
export function normalizeCallRecordingMode(value: unknown): CallRecordingMode | undefined {
  return value === 'self' || value === 'peer' || value === 'mixed' ? value : undefined;
}

/** 归一化录音保存目录：空串 / 非字符串一律当「未设置」。 */
function normalizeRecordingDir(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const dir = value.trim();
  return dir ? dir : null;
}

/** 归一化整份通话录音配置（缺字段用默认值补齐）。 */
export function normalizeCallRecording(
  value: Partial<CallRecordingConfig> | undefined,
  fallback: CallRecordingConfig = DEFAULT_APP_SETTINGS.callRecording,
): CallRecordingConfig {
  return {
    mode: normalizeCallRecordingMode(value?.mode) ?? fallback.mode,
    systemAudio: typeof value?.systemAudio === 'boolean' ? value.systemAudio : fallback.systemAudio,
    dir: value?.dir !== undefined ? normalizeRecordingDir(value.dir) : fallback.dir,
    udpTrace: typeof value?.udpTrace === 'boolean' ? value.udpTrace : fallback.udpTrace,
  };
}

/** 日志保留天数的默认值（7 天）。 */
export const DEFAULT_LOG_RETENTION_DAYS = 7;

/** 日志保留天数的上限——再长会让日志目录失去「自己会瘦下来」的意义。 */
export const MAX_LOG_RETENTION_DAYS = 365;

/** 归一化日志保留天数：整数、0..{@link MAX_LOG_RETENTION_DAYS}，非法值返回 undefined。 */
function normalizeLogRetentionDays(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const days = Math.floor(value);
  if (days < 0 || days > MAX_LOG_RETENTION_DAYS) return undefined;
  return days;
}

/**
 * 「数据库损坏弹窗不再提醒」这条偏好的**策略版本**。
 *
 * 版本 1 = 旧版：弹窗里只有"去设置页开宽容级别"这一条出路，用户点「不再提醒」
 * 之后就再也看不到提醒了。
 *
 * 版本 2 = 现在：弹窗的主按钮是「尝试修复」（设置 → 数据与存储 → 维护工具 → 数据库修复），真正能把数据
 * 找回来。旧版里勾过"不再提醒"的用户并不知道有这回事，所以升级到本版本时**一次性**
 * 把那个开关清掉，让他们至少能再看到一次新入口；之后再点"不再提醒"就照旧尊重。
 */
export const DB_DAMAGE_REMINDER_POLICY_VERSION = 2;

/** 旧欢迎引导使用的最后一版内存扫描策略。 */
export const WELCOME_POLICY_VERSION = 2;

/** 旧配置没有已确认策略或当前 QQ 能力档位时，将自动扫描恢复为关闭。 */
export function planWelcomePolicyMigration(config: UserConfig): Partial<UserConfig> | null {
  const seen = config.welcomePolicyVersion ?? 1;
  if (seen >= WELCOME_POLICY_VERSION || isQqCapabilityMode(config.settings?.qqCapabilityMode))
    return null;
  // settings 不存在时，新默认值本身就是关的，无需写入。
  if (!config.settings || config.settings.autoAttachQq === false) return null;
  // settings 是浅合并：必须整份带过去，只改 autoAttachQq 一个字段。
  return { settings: { ...config.settings, autoAttachQq: false } };
}

/**
 * 外部安卓 chatpic 目录（`…/Tencent/MobileQQ/chatpic` 的完整备份）。
 * 聊天图片在本机 `nt_data` 里找不到时，先到这里按 md5 寻址，再回退 CDN。
 */
export interface ExternalChatpicConfig {
  /** 导入的 chatpic 根目录（须含 chatraw / chatimg / chatthumb 三个子目录）。 */
  dir: string;
  /** 是否允许把该目录作为本地媒体兜底。 */
  enabled: boolean;
}

/**
 * 一条外部 rkey 服务器配置（NapCat HTTP 服务器）。
 *
 * 除连接信息外，这里还承担「全局 rkey 存储」：每次向服务器拉取成功后把
 * private/group 两条 rkey 与其过期时间缓存下来，之后即使 QQ 进程不在线也能
 * 直接用缓存补全媒体，直到过期。
 */
export interface ExternalRkeyServerConfig {
  /** 稳定 id（uuid），用于列表增删与「启用」标记。 */
  id: string;
  /** 展示名（默认取地址的主机部分，可手改）。 */
  name: string;
  /** NapCat HTTP 服务器地址（不含 /get_rkey_server 后缀，保存时会自动去掉）。 */
  baseUrl: string;
  /** NapCat 的 access_token。 */
  accessToken: string;
  /** 缓存的私聊图片 rkey（自带 &rkey= 前缀）。 */
  privateRkey?: string;
  /** 缓存的群聊图片 rkey（自带 &rkey= 前缀）。 */
  groupRkey?: string;
  /** 缓存 rkey 的过期时间（unix 秒）。 */
  expiredTime?: number;
  /** 最近一次成功拉取的时间（unix ms）。 */
  fetchedAt?: number;
}

export interface ExternalRkeyConfig {
  /** 已导入的服务器配置（可多个）。 */
  servers: ExternalRkeyServerConfig[];
  /** 当前启用的服务器 id；null = 不启用（可导入多个但只启用一个）。 */
  enabledServerId: string | null;
}

/** 一条 SSE 消息推送目标：WeQ 把新消息 POST 到 `pushUrl`，带 `accessToken` 鉴权。 */
export interface SsePushServerConfig {
  /** 稳定 id（随机 hex），用于列表增删与「启用」标记。 */
  id: string;
  /** 展示名（默认取推送地址的主机部分，可手改）。 */
  name: string;
  /** 推送地址（接收端 HTTP 接口，保存时自动补协议 / 去尾部斜杠）。 */
  pushUrl: string;
  /** 接收端要求的 access_token。 */
  accessToken: string;
}

/** 设置 → SSE 消息推送。全局配置，一份对当前账号生效。 */
export interface SsePushConfig {
  /** 已配置的推送目标（可多个，同时只启用一个）。 */
  servers: SsePushServerConfig[];
  /** 当前启用的推送目标 id；null = 停用。 */
  enabledServerId: string | null;
  /** 防抖毫秒：收到新消息后等待这段「空闲」再合并推送（默认 2000）。 */
  debounceMs: number;
  /**
   * 大量消息阈值：某个会话的 seq 一次跳变超过该值时，不再逐条推送，
   * 而是合并成一条 `mass` 事件并预览最新一条（典型场景：QQ 刚启动正在写表）。
   */
  massThreshold: number;
}

/**
 * 群关键词提醒规则。类型与归一化实现都搬到了匹配内核
 * （`account/group_keyword.ts`），这里重新导出以保持既有引用不破。
 *
 * 规则**按账号存**（`config/accounts/<configId>.json` 的 `groupKeyword`），不再
 * 走全局 settings —— 关注哪些群天然跟账号绑定，全局一份会让两个号互相串。
 */
export type { GroupKeywordRules } from '../account/group_keyword';
export { normalizeGroupKeywordRules } from '../account/group_keyword';

/** 旧默认 14 天迁移为 5 分钟，其他自定义天数保留。 */
function normalizeQqShowCacheMinutes(value: unknown, legacyDays?: unknown): number | null {
  if (value === undefined && typeof legacyDays === 'number' && Number.isFinite(legacyDays)) {
    const days = Math.round(legacyDays);
    return days >= 1 && days <= 365 ? (days === 14 ? 5 : days * 1440) : null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const minutes = Math.round(value);
  return minutes >= 1 && minutes <= 365 * 1440 ? minutes : null;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  sharedPreferences: {},
  contactCard: DEFAULT_CONTACT_CARD,
  updateCheckPrerelease: false,
  updateCheckIntervalMinutes: DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
  enhancementUpdates: { autoCheck: true, autoUpdatePacks: ['text', 'dress', 'market-emoji'] },
  toastDurations: { ...DEFAULT_TOAST_DURATIONS },
  notificationEvents: normalizeNotificationEvents(undefined),
  exportSaveMode: 'before',
  realtimeEnabled: true,
  // 默认关闭：是否扫描 QQ 内存由首次运行欢迎框征得同意后再打开，见
  // WELCOME_POLICY_VERSION / planWelcomePolicyMigration。
  autoAttachQq: false,
  qqCapabilityMode: 'local',
  ptLoginCredentialsEnabled: false,
  qqSigningMode: 'vm',
  restrictedModeBannerEnabled: true,
  qqStatusIndicatorEnabled: true,
  webServiceAutoStart: false,
  showWindowOnAutostart: false,
  startupPage: 'messages',
  qqClientSyncEnabled: false,
  qqLiveMessagesEnabled: false,
  autoLockMinutes: 0,
  appLock: { enabled: false, method: 'totp' },
  modelResources: { ...DEFAULT_LOCAL_MODEL_RESOURCES },
  voiceTranscribe: {
    priority: 'qq',
    modelId: DEFAULT_LOCAL_MODEL_RESOURCES.voice,
    autoTranscribe: false,
    onlineConcurrency: 5,
    ttsProviders: [],
  },
  // 文字识别和筛图各自引用模型，增强包装好后即可使用。
  ocr: {
    priority: 'qq',
    modelId: DEFAULT_LOCAL_MODEL_RESOURCES.ocr,
    filterModelId: DEFAULT_LOCAL_MODEL_RESOURCES.filter,
    prefilterEnabled: false,
    autoDownloadOriginal: true,
    onlineConcurrency: 5,
    autoMode: 'off',
    autoIncludeStickers: false,
    autoReceivedTargets: [],
  },
  // 8765 在 Windows 上常被百度输入法等占用，默认改用不常冲突的高端口；
  // 即便仍冲突，启动时也会自动向上探测可用端口（见 mcp/server.ts）。
  mcp: { enabled: false, port: DEFAULT_SERVICE_PORTS.mcp, token: '' },
  oneBotByUin: {},
  // 20000+ 不常用端口；若被占用，宿主内的助手资源服务自动向上探测。
  weqAssistant: { enabled: false, port: DEFAULT_SERVICE_PORTS['weq-assistant'] },
  agentLab: {
    providers: [],
    defaultModel: null,
    defaultVisionModel: null,
    defaultVisionReasoningEffort: 'off',
    defaultEmbeddingModel: null,
    defaultContextWindowTokens: DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
    defaultMaxOutputTokens: DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
  },
  aiImages: normalizeImagePreferences(null),
  windowCloseBehavior: 'tray',
  windowsStyleControls: false,
  renderTextMarkdown: false,
  showAvatarPendant: preferenceDefaults.showAvatarPendant,
  showChatQqShow: true,
  qqShowCacheMinutes: 5,
  linkPreview: { enabled: true, autoFetch: false, screenshot: false },
  preferCdn: false,
  preferRemoteCdn: true,
  home: DEFAULT_HOME_SETTINGS,
  typingStatus: { mode: 'off', hidden: [] },
  showMsgDecoration: true,
  showMessageBubble: true,
  showMessageFont: preferenceDefaults.showMessageFont,
  showMessageSeq: false,
  showMessageDate: false,
  showMessageTime: false,
  showMessageUnreadBadge: true,
  showContactUnreadCount: false,
  readFromFirstUnread: false,
  preserveUnreadUntilRead: true,
  jumpToLatestAfterSend: true,
  autoFollowLatestMessages: true,
  showScrollToBottomButton: true,
  chatImageCacheMiB: DEFAULT_CHAT_IMAGE_CACHE_MIB,
  chatMessagePrewarmMiB: DEFAULT_CHAT_MESSAGE_PREWARM_MIB,
  composerFont: { choice: 'default', size: 'none' },
  defaultMessageFont: 'plain',
  showGroupAssistantMessageCount: false,
  externalChatpic: { dir: '', enabled: false },
  externalRkey: { servers: [], enabledServerId: null },
  ssePush: { servers: [], enabledServerId: null, debounceMs: 2000, massThreshold: 50 },
  suppressAttachHint: false,
  suppressDbDamageReminder: false,
  defaultExportDir: null,
  logRetentionDays: DEFAULT_LOG_RETENTION_DAYS,
  logCapacityMiB: DEFAULT_HISTORY_CAPACITY_MIB,
  databaseReadConcurrency: DEFAULT_DATABASE_READ_CONCURRENCY,
  databaseCheckupConcurrency: DEFAULT_DATABASE_CHECKUP_CONCURRENCY,
  databaseRepairBackupMode: 'deep',
  qzonePagination: { ...DEFAULT_QZONE_PAGINATION },
  qzonePublicRefreshCooldownMinutes: DEFAULT_QZONE_PUBLIC_REFRESH_COOLDOWN_MINUTES,
  qzoneForwardQuotePrevious: false,
  qzonePersonClickAction: 'space',
  qzoneNamePriority: 'remark',
  // 默认双方混音；电脑声音默认不录（Linux / Windows 都要多占一路采集）。
  callRecording: { mode: 'mixed', systemAudio: false, dir: null, udpTrace: false },
  // 默认允许 P2P 直连；禁用是排障开关，见 AppSettings.callDisableP2P。
  callDisableP2P: false,
};

export interface UserConfig {
  desktopPreferencesSeeded?: boolean;
  sharedPreferenceRestoreReceipts?: string[];
  settingsRevision?: number;
  /** 全局恢复已提交，等待宿主性能监视应用档位。 */
  performanceRecordingResetRevision?: number;
  globalClientPreferencesMigrated?: boolean;
  sharedPreferencesMigration?: { version: 1; configId: string | null; receipt?: string };
  autoEnter?: AutoEnterTarget | null;
  /** 登录页退出后仅跳过下一次启动，不改变自动进入偏好。 */
  skipAutoEnterOnce?: boolean;
  tencentFilesRootOverride?: string | null;
  settings?: AppSettingsPatch & LegacyQqStatusIndicators;
  composerMarketPacks?: import('../account/emoji').MarketPackDetail[];
  hiddenComposerMarketPackIds?: string[];
  cacheDirOverride?: string | null;
  dbRepairCacheDir?: string | null;
  /** 旧版欢迎引导保存的内存扫描策略版本。 */
  welcomePolicyVersion?: number;
  /**
   * WeQ 验证器（应用锁，RFC 6238 TOTP）的 Base32 密钥。仅主进程读写，
   * 不通过 getSettings 暴露给渲染层，避免解锁凭证泄漏进 UI。
   */
  totpSecret?: string;
  /**
   * 本机 WeQ助手 的固定 uid（`u_` + 22 位 [A-Za-z0-9-_]）。首次启用助手时随机生成一次并
   * 写在这里，之后恒定复用——见 {@link UserConfigService.getWeqAssistantUid}。
   */
  weqAssistantUid?: string;
  /**
   * 导出中心最近一次使用的灯箱配置（按模式缓存）。下次打开面板时自动回填，
   * 省去每次重新勾选。纯 UI 缓存，不影响导出流程本身。
   */
  exportPresets?: ExportPresets;
  /**
   * 已经落地的「数据库损坏提醒」策略版本（缺省 = 1，见
   * {@link DB_DAMAGE_REMINDER_POLICY_VERSION}）。只由迁移写，不通过 getSettings 暴露。
   */
  dbDamageReminderPolicyVersion?: number;
}

/**
 * 一次性的偏好迁移：把「数据库损坏弹窗不再提醒」清掉（只在旧版本配置上触发一次）。
 *
 * 抽成纯函数是为了能离线单测 —— 这段逻辑的代价很实在（写用户配置），不能靠"跑一遍
 * 看看"。返回 null 表示不用动（已经是当前版本）。
 *
 * 为什么**无论有没有勾过都写版本号**：只写"被重置过"的那种配置会让后来手动勾上的
 * 用户在下一次启动时又被重置（缺省版本 = 1），于是这个开关永远关不严。第一次启动新
 * 版本就记下版本号，之后一切照用户的选择。
 */
export function planDbDamageReminderPolicyReset(config: UserConfig): Partial<UserConfig> | null {
  const seen = config.dbDamageReminderPolicyVersion ?? 1;
  if (seen >= DB_DAMAGE_REMINDER_POLICY_VERSION) return null;
  const patch: Partial<UserConfig> = {
    dbDamageReminderPolicyVersion: DB_DAMAGE_REMINDER_POLICY_VERSION,
  };
  // 只覆盖这一个字段，其它偏好原样带过去（write 是浅合并，settings 必须整份给）。
  if (config.settings?.suppressDbDamageReminder === true) {
    patch.settings = { ...config.settings, suppressDbDamageReminder: false };
  }
  return patch;
}

/** 把空间翻页限额同时下发给本地（导出/后台任务）与 kernel（真正发请求的那个）。 */
function applyQzonePagination(value: QzonePaginationSettings | undefined): void {
  const settings = normalizeQzonePagination(value);
  localPaginationLimiter.configure(settings);
  kernelPaginationLimiter.configure(settings);
}

export class UserConfigService {
  private readonly root: string;
  private readonly configPath: string;
  private cached: UserConfig | undefined;
  private settingsCache?: { source: UserConfig['settings']; value: AppSettings };
  private readFailure: unknown;
  private skipAutoEnterThisStartup: boolean | undefined;
  private startupPageThisStartup: AppSettings['startupPage'] | undefined;
  private readonly logger = getLogger().child({ scope: 'user-config' });
  private inSharedWrite = false;

  constructor(
    platform: Pick<Platform, 'appDataRoot'>,
    private readonly shared = false,
  ) {
    this.root = platform.appDataRoot();
    this.configPath = join(this.root, 'config.json');
    // 群关键词迁移先跑：它从 settings 里搬走旧键，而设置类迁移不保证原样保留
    // settings（都用 `getSettings()` 重建），跑在后面有丢掉旧规则的风险。
    this.updateShared(() => {
      this.migrateGroupKeywordToAccounts();
      this.runConfigMigrations();
      try {
        this.migrateGlobalClientPreferences();
      } catch (error) {
        this.logger.warn('旧全局偏好迁移失败，保留原件等待重试', logErrorContext(error));
      }
    });
    applyQzonePagination(this.getSettings().qzonePagination);
    configureDatabaseReadConcurrency(this.getSettings().databaseReadConcurrency);
  }

  private clearReadCache(): void {
    this.cached = undefined;
    this.settingsCache = undefined;
    this.readFailure = undefined;
  }

  private updateShared<T>(apply: () => T): T {
    if (!this.shared || this.inSharedWrite) return apply();
    return withSharedConfigLock(this.root, () => {
      this.clearReadCache();
      this.inSharedWrite = true;
      try {
        return apply();
      } finally {
        this.inSharedWrite = false;
      }
    });
  }

  watchSharedSettings(): () => void {
    if (!this.shared) return () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watcher = watch(this.root, { persistent: false }, (_event, file) => {
      if (file && file !== 'config.json') return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const previous = this.cached?.settings;
        this.clearReadCache();
        const change = diffSettings(previous, this.read().settings);
        if (!change.fields.length && !change.groups.length) return;
        const settings = this.getSettings();
        applyQzonePagination(settings.qzonePagination);
        configureDatabaseReadConcurrency(settings.databaseReadConcurrency);
        emitSettingsChanged(change);
      }, 50);
      timer.unref();
    });
    watcher.on('error', (error) => this.logger.warn('跨窗口配置监听失败', logErrorContext(error)));
    return () => {
      clearTimeout(timer);
      watcher.close();
    };
  }

  getSharedPreference<K extends keyof SharedPreferenceGroups>(key: K): SharedPreferenceGroups[K] {
    return structuredClone(
      this.read().settings?.sharedPreferences?.[key] ?? {},
    ) as SharedPreferenceGroups[K];
  }

  sharedPreferenceRevision(): number {
    const value = this.read().settingsRevision;
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : (statSync(this.configPath, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  }

  patchSharedPreference<K extends keyof SharedPreferenceGroups>(
    key: K,
    patch: SharedPreferenceGroups[K],
  ): void {
    this.updateShared(() => this.applySharedPreference(key, patch, false));
  }

  private applySharedPreference<K extends keyof SharedPreferenceGroups>(
    key: K,
    patch: SharedPreferenceGroups[K],
    replace: boolean,
  ): void {
    const settings = this.read().settings ?? {};
    const groups = settings.sharedPreferences ?? {};
    const value = replace ? structuredClone(patch) : { ...groups[key], ...patch };
    if (JSON.stringify(groups[key]) === JSON.stringify(value)) return;
    this.write({ settings: { ...settings, sharedPreferences: { ...groups, [key]: value } } });
  }

  replaceSharedPreference<K extends keyof SharedPreferenceGroups>(
    key: K,
    value: SharedPreferenceGroups[K],
  ): void {
    this.updateShared(() => this.applySharedPreference(key, value, true));
  }

  migrateSharedAccountPreferences(configId: string): void {
    this.updateShared(() =>
      migrateSharedPreferences(this, this.root, this.cacheBaseDir(), configId),
    );
  }

  sharedAppearanceDir(): string {
    const path = join(this.root, 'config', 'appearance');
    mkdirSync(path, { recursive: true });
    return path;
  }

  private migrateGlobalClientPreferences(): void {
    if (this.read().globalClientPreferencesMigrated) return;
    const legacy = readPreferenceObject(join(this.root, 'client-state', 'global.json'));
    if (!legacy.values || typeof legacy.values !== 'object' || Array.isArray(legacy.values)) {
      this.write({ settings: this.read().settings ?? {}, globalClientPreferencesMigrated: true });
      return;
    }
    const current = this.getSharedPreference('client');
    validatePreferencePatch(legacy.values);
    const settings = this.read().settings ?? {};
    const display = Object.fromEntries(
      Object.entries(legacy.values).filter(
        ([key]) =>
          displayPreferenceKeys.includes(key as keyof typeof legacy.values) &&
          !Object.hasOwn(settings, key),
      ),
    );
    const client = Object.fromEntries(
      Object.entries(legacy.values).filter(
        ([key]) =>
          !displayPreferenceKeys.includes(key as keyof typeof legacy.values) &&
          key !== 'contactOrder',
      ),
    );
    this.write({
      settings: {
        ...settings,
        ...display,
        sharedPreferences: { ...settings.sharedPreferences, client: { ...client, ...current } },
      },
      globalClientPreferencesMigrated: true,
    });
  }

  /**
   * 启动时把配置推到当前版本。失败绝不影响启动 —— 迁移失败的结果只是"下次再试"。
   */
  private runConfigMigrations(): void {
    try {
      const patch = planDbDamageReminderPolicyReset(this.read());
      if (patch) {
        const resetReminder = patch.settings !== undefined;
        this.write(patch);
        this.logger.info('applied the db damage reminder policy migration', {
          event: 'config-migration-db-damage-reminder',
          version: DB_DAMAGE_REMINDER_POLICY_VERSION,
          resetReminder,
        });
      }
    } catch (error) {
      this.logger.warn('failed to apply the db damage reminder policy migration', {
        event: 'config-migration-failed',
        ...logErrorContext(error),
      });
    }

    try {
      const patch = planWelcomePolicyMigration(this.read());
      if (patch) {
        this.write(patch);
        this.logger.info('applied the welcome policy migration (memory scan now opt-in)', {
          event: 'config-migration-welcome-policy',
          version: WELCOME_POLICY_VERSION,
          resetAutoAttach: patch.settings !== undefined,
        });
      }
    } catch (error) {
      this.logger.warn('failed to apply the welcome policy migration', {
        event: 'config-migration-failed',
        ...logErrorContext(error),
      });
    }
  }

  /**
   * 一次性迁移：把旧版「全局群关键词提醒」搬进按账号存的记录。
   *
   * 旧版把规则放在 `settings.groupKeyword.rules`（全机器一份，与账号无关），两个
   * 号加同一个群时会互相串。现在规则按账号存（`config/accounts/<configId>.json`）。
   *
   * 迁移策略：把这批规则**复制给所有已存账号**记录（它们过去共享同一份，复制是
   * 语义等价的），然后从 settings 里删掉旧键。只搬一次 —— 旧键没了就是标志。
   *
   * 不能依赖 `setSettings` 去顺带清理：那会把整份 settings 覆盖写回，其它偏好
   * 只要没显式带上就会丢；这里只动 settings 里这一个键。
   *
   * best-effort：读写失败的账号跳过，绝不抛给调用方（迁移失败只是"下次再试"）。
   */
  private migrateGroupKeywordToAccounts(): void {
    const cfg = this.read();
    const legacy = (cfg.settings as { groupKeyword?: unknown } | undefined)?.groupKeyword;
    if (legacy === undefined) return;
    const rules = normalizeGroupKeywordRules(
      (legacy as { rules?: unknown } | null | undefined)?.rules,
    );

    let written = 0;
    if (Object.keys(rules).length > 0) {
      const dir = join(this.root, 'config', 'accounts');
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        files = []; // 还没有账号记录目录
      }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const filePath = join(dir, file);
        try {
          const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as AccountConfig;
          if (raw.groupKeyword !== undefined) continue; // 已经按账号配过了，不动它
          const config = normalizeAccountConfig(raw);
          if (!config.configId) config.configId = basename(file, '.json');
          writeFileAtomicSync(
            filePath,
            JSON.stringify({ ...config, groupKeyword: rules }, null, 2),
          );
          written++;
        } catch (error) {
          this.logger.warn('skipped account config during group keyword migration', {
            event: 'config-migration-group-keyword-skip',
            file,
            ...logErrorContext(error),
          });
        }
      }
    }

    // 删掉 settings 里的旧键（只动这一个键，其余偏好原样保留）。
    const settings = { ...(cfg.settings ?? {}) } as Record<string, unknown>;
    delete settings.groupKeyword;
    this.write({ settings });
    this.logger.info('migrated global group keyword rules into per-account config', {
      event: 'config-migration-group-keyword',
      groupCount: Object.keys(rules).length,
      accounts: written,
    });
  }

  /**
   * 把一条静态账号记录的 configId 换成新值，并搬走所有由 configId 派生的目录。
   *
   * 背景：`configId = ${uin}_${hash(dataDir)}`，uin 一变 id 就变。旧版安卓备份的
   * uin 是从 `profile_info.db` 猜的，可能猜错；新版改用密钥推导链 + 消息库自证，
   * 拿到正确的 uin 后必须同步搬迁，否则删除记录、防撤回、装扮、导出历史、宽容授权、
   * 修复备份这些按 id 隔离的数据全都会变成孤儿。
   *
   * 目标 id 已存在时**不动**（用户可能已经重新扫描过，那份才是新的），返回 null。
   * best-effort：单个目录搬迁失败只记日志，不影响账号记录本身的改写。
   */
  renameAccountConfigId(
    oldConfigId: string,
    patch: { uin: string; configId: string; uid?: string },
  ): string | null {
    if (!oldConfigId || !patch.configId || oldConfigId === patch.configId) return null;
    if (existsSync(join(this.root, 'config', 'accounts', `${patch.configId}.json`))) return null;

    const oldPath = join(this.root, 'config', 'accounts', `${oldConfigId}.json`);
    let record: AccountConfig;
    try {
      record = normalizeAccountConfig(JSON.parse(readFileSync(oldPath, 'utf-8')) as AccountConfig);
    } catch (error) {
      this.logger.warn('skipped account config while rewriting its id', {
        event: 'rename-account-config-skip',
        configId: oldConfigId,
        ...logErrorContext(error),
      });
      return null;
    }

    const next: AccountConfig = {
      ...record,
      uin: patch.uin,
      configId: patch.configId,
      ...(patch.uid ? { uid: patch.uid } : {}),
    };
    try {
      writeFileAtomicSync(
        join(this.root, 'config', 'accounts', `${patch.configId}.json`),
        JSON.stringify(next, null, 2),
      );
      unlinkSync(oldPath);
    } catch (error) {
      this.logger.warn('failed to rewrite account config id', {
        event: 'rename-account-config-write-failed',
        configId: oldConfigId,
        ...logErrorContext(error),
      });
      return null;
    }

    // 搬迁由 configId 派生的缓存目录与装扮配置目录。
    const moved: string[] = [];
    for (const kind of ACCOUNT_CONFIG_ID_DIRS) {
      const from = join(this.cacheBaseDir(), kind, oldConfigId);
      const to = join(this.cacheBaseDir(), kind, patch.configId);
      if (this.renameDir(from, to)) moved.push(kind);
    }
    // 装扮配置放在 appDataRoot/config/accounts/<id>/，与账号记录同级的目录。
    if (
      this.renameDir(
        join(this.root, 'config', 'accounts', oldConfigId),
        join(this.root, 'config', 'accounts', patch.configId),
      )
    )
      moved.push('dress-config');

    // 自动进入目标还指着旧 id 的话一起改掉，否则下次启动会找不到账号。
    const autoEnter = this.read().autoEnter;
    if (autoEnter?.configId === oldConfigId) {
      this.write({ autoEnter: { ...autoEnter, configId: patch.configId, uin: patch.uin } });
    }

    this.logger.info('renamed static account config id', {
      event: 'rename-account-config',
      from: oldConfigId,
      to: patch.configId,
      accountUin: patch.uin,
      movedDirs: moved,
    });
    return patch.configId;
  }

  /** 目录改名；源不存在或目标已存在时跳过（不覆盖已有数据）。 */
  private renameDir(from: string, to: string): boolean {
    if (!existsSync(from) || existsSync(to)) return false;
    try {
      renameSync(from, to);
      return true;
    } catch (error) {
      this.logger.warn('failed to move account cache directory', {
        event: 'rename-account-config-dir-failed',
        from,
        to,
        ...logErrorContext(error),
      });
      return false;
    }
  }

  /**
   * 把 uid 补写进该 uin 的所有已存账号记录（`config/accounts/*.json`）。
   *
   * uid 是账号身份的一部分（linux 的账号目录由它派生），但解析出它的地方
   * （`login.db`）往往早于账号真正打开 —— 那时还没有会话级的
   * `AccountConfigService` 可用。以前它只进内存映射，重启就丢；这里顺手落盘，
   * 让后续开账号 / 抓包不再依赖当场解析 login.db。
   *
   * best-effort：读不动 / 写不动的记录跳过，绝不抛给调用方。
   */
  setAccountUid(uin: string, uid: string): void {
    if (!uin || !uid) return;
    const dir = join(this.root, 'config', 'accounts');
    let updated = 0;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return; // 还没有账号记录目录
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(dir, file);
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as AccountConfig;
        if (raw.uin !== uin || raw.uid === uid) continue;
        const config = normalizeAccountConfig(raw);
        if (!config.configId) config.configId = basename(file, '.json');
        writeFileAtomicSync(filePath, JSON.stringify({ ...config, uid }, null, 2));
        updated++;
      } catch (error) {
        this.logger.warn('skipped account config while storing uid', {
          event: 'set-account-uid-skip',
          file,
          ...logErrorContext(error),
        });
      }
    }
    if (updated > 0) {
      this.logger.info('stored account uid into saved account records', {
        event: 'set-account-uid',
        accountUin: uin,
        files: updated,
      });
    }
  }

  /**
   * 设备 guid 变了（维护与诊断工具 → QQ 登录账号管理里换的）：把所有账号记录里那份
   *「发包身份用的 guid」同步成新值，并作废按旧 guid 解出来的 A1 payload 缓存。
   *
   * 为什么必须一起改：`guid` 是服务端认设备的依据，WeQ 自己发包（快登 / 抓包 /
   * 在线识别）读的就是这份配置；不同步的话，换完 guid 反而让旧缓存和磁盘不一致 ——
   * 服务端会看到"同一份凭据来自两台设备"。A1 payload 是用 guid 当 AES 密钥解出来的，
   * 新 guid 解不开旧 payload，所以一并作废（下次开会话会重新解密）。
   *
   * best-effort：读写失败的记录跳过，绝不抛给调用方。
   */
  rotateAccountGuids(guid: string): void {
    if (!guid) return;
    const dir = join(this.root, 'config', 'accounts');
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return; // 还没有账号记录目录
    }
    let updated = 0;
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(dir, file);
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as AccountConfig;
        if (raw.guid === guid && raw.a1Payload === undefined) continue;
        const config = normalizeAccountConfig(raw);
        if (!config.configId) config.configId = basename(file, '.json');
        // 按旧 guid 解出来的 A1 payload 已经失效：删掉，让下次开会话重解。
        const { a1Payload: _stale, ...rest } = config;
        writeFileAtomicSync(filePath, JSON.stringify({ ...rest, guid }, null, 2));
        updated++;
      } catch (error) {
        this.logger.warn('skipped account config while rotating guid', {
          event: 'set-account-guid-skip',
          file,
          ...logErrorContext(error),
        });
      }
    }
    if (updated > 0) {
      this.logger.info('synced account configs to the new device guid', {
        event: 'set-account-guid',
        files: updated,
      });
    }
  }

  /**
   * 某账号的 A1 被清掉了（`login.db [1004]` 被写成 NULL）：把 WeQ 缓存的那份 A1
   * payload 一并作废 —— 留着的话快速登录会拿一个 QQ 那边已经不认的凭据去换票据。
   *
   * best-effort。
   */
  clearAccountA1Payload(uin: string): void {
    if (!uin) return;
    const dir = join(this.root, 'config', 'accounts');
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return;
    }
    let updated = 0;
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(dir, file);
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as AccountConfig;
        if (raw.uin !== uin || raw.a1Payload === undefined) continue;
        const { a1Payload: _dropped, ...rest } = raw;
        writeFileAtomicSync(filePath, JSON.stringify(rest, null, 2));
        updated++;
      } catch (error) {
        this.logger.warn('skipped account config while clearing a1 payload', {
          event: 'clear-account-a1-skip',
          file,
          ...logErrorContext(error),
        });
      }
    }
    if (updated > 0) {
      this.logger.info('cleared cached a1 payload for account', {
        event: 'clear-account-a1',
        accountUin: uin,
        files: updated,
      });
    }
  }

  listAccountConfigs(): AccountConfig[] {
    const dir = join(this.root, 'config', 'accounts');
    try {
      const files = readdirSync(dir);
      const configs: AccountConfig[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const raw = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as AccountConfig;
          const parsed = normalizeAccountConfig(raw);
          if (!parsed.configId) parsed.configId = basename(file, '.json');
          configs.push(parsed);
        } catch (error) {
          this.logger.warn('skipped invalid account config file', {
            event: 'list-account-configs-skip',
            file,
            ...logErrorContext(error),
          });
        }
      }
      return configs.sort((a, b) => b.lastLoginAt - a.lastLoginAt);
    } catch {
      return [];
    }
  }

  /** 旧全局配置没有账号字段。只有已保存账号唯一时才可自动归属。 */
  oneBotConfigOnAccountOpen(uin: string): OneBotConfig | undefined {
    return this.updateShared(() => {
      const { legacy, ...accounts } = this.getSettings().oneBotByUin;
      if (accounts[uin] || !legacy) return accounts[uin];

      const savedUins = new Set(this.listAccountConfigs().map((account) => account.uin));
      if (savedUins.size !== 1 || !savedUins.has(uin)) return undefined;

      return this.setSettings({ oneBotByUin: { ...accounts, [uin]: legacy } }).oneBotByUin[uin];
    });
  }

  saveAccountOneBotConfig(uin: string, config: OneBotConfig): void {
    this.updateShared(() =>
      this.setSettings({ oneBotByUin: { ...this.getSettings().oneBotByUin, [uin]: config } }),
    );
  }

  deleteAccountConfig(configId: string): void {
    const filePath = join(this.root, 'config', 'accounts', `${configId}.json`);
    try {
      unlinkSync(filePath);
      this.logger.info('deleted account config', {
        event: 'delete-account-config',
        configId,
        filePath,
      });
    } catch {
      /* ignore if file doesn't exist */
    }
    const cfg = this.read();
    if (cfg.autoEnter && cfg.autoEnter.configId === configId) {
      this.write({ autoEnter: null });
    }
  }

  getAutoEnter(): AutoEnterTarget | null {
    return this.read().autoEnter ?? null;
  }

  getStartupPage(): AppSettings['startupPage'] {
    if (this.startupPageThisStartup === undefined) {
      this.startupPageThisStartup = this.getSettings().startupPage;
    }
    return this.startupPageThisStartup;
  }

  getStartupAutoEnter(): AutoEnterTarget | null {
    if (this.skipAutoEnterThisStartup === undefined) {
      this.skipAutoEnterThisStartup = this.read().skipAutoEnterOnce === true;
      if (this.skipAutoEnterThisStartup) this.write({ skipAutoEnterOnce: false });
    }
    return this.skipAutoEnterThisStartup ? null : this.getAutoEnter();
  }

  setSkipAutoEnterOnce(skip: boolean): void {
    if ((this.read().skipAutoEnterOnce === true) !== skip) {
      this.write({ skipAutoEnterOnce: skip });
    }
  }

  setAutoEnter(target: AutoEnterTarget): void {
    this.write({ autoEnter: target });
    this.logger.info('updated auto-enter target', {
      event: 'set-auto-enter',
      configId: target.configId,
      accountUin: target.uin,
      dataDir: target.dataDir ?? null,
    });
  }

  clearAutoEnter(expected?: { configId?: string; uin: string; dataDir?: string }): boolean {
    return this.updateShared(() => {
      const current = this.getAutoEnter();
      if (
        expected &&
        (current?.uin !== expected.uin ||
          current.configId !== expected.configId ||
          current.dataDir !== expected.dataDir)
      )
        return false;
      this.write({ autoEnter: null });
      this.logger.info('cleared auto-enter target', { event: 'clear-auto-enter' });
      return true;
    });
  }

  read(): UserConfig {
    if (this.cached) return this.cached;
    let raw: string;
    try {
      raw = readFileSync(this.configPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.readFailure = error;
      this.cached = {};
      return this.cached;
    }
    try {
      this.cached = JSON.parse(raw) as UserConfig;
      if (!this.cached || typeof this.cached !== 'object' || Array.isArray(this.cached))
        throw new Error('配置必须是 JSON 对象');
    } catch (error) {
      this.readFailure = error;
      this.logger.warn('failed to parse config.json; using empty config', {
        event: 'config-parse-failed',
        configPath: this.configPath,
        ...logErrorContext(error),
      });
      this.cached = {};
    }
    return this.cached;
  }

  reload(): void {
    this.clearReadCache();
    emitSettingsChanged();
  }

  write(patch: Partial<UserConfig>, settingsChange?: SettingsChange): UserConfig {
    return this.updateShared(() => this.writeConfig(patch, settingsChange));
  }

  private writeConfig(patch: Partial<UserConfig>, settingsChange?: SettingsChange): UserConfig {
    const current = this.read();
    if (this.readFailure)
      throw new Error('配置文件读取失败，已保留原件并阻止覆盖；请修复文件后重新加载。', {
        cause: this.readFailure,
      });
    const next: UserConfig = { ...current, ...patch };
    if (patch.settings)
      next.settingsRevision = Math.max(Date.now(), this.sharedPreferenceRevision() + 1);
    mkdirSync(this.root, { recursive: true });
    try {
      writeFileAtomicSync(this.configPath, JSON.stringify(next, null, 2));
    } catch (error) {
      this.logger.error('failed to write user config', {
        event: 'config-write-failed',
        configPath: this.configPath,
        patchKeys: Object.keys(patch),
        ...logErrorContext(error),
      });
      throw error;
    }
    this.cached = next;
    if (Object.hasOwn(patch, 'settings')) this.settingsCache = undefined;
    if (patch.settings)
      emitSettingsChanged(settingsChange ?? diffSettings(current.settings, patch.settings));
    this.logger.info('wrote user config', {
      event: 'config-write',
      configPath: this.configPath,
      patchKeys: Object.keys(patch),
    });
    return next;
  }

  cacheDir(category: string): string {
    const dir = join(this.cacheBaseDir(), category);
    assertQqFileWriteAllowed({ path: dir, tree: true });
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  getSettings(): AppSettings {
    return structuredClone(this.settingsSnapshot());
  }

  /** 高频调用可只取所需字段，返回的对象仍由调用方独立持有。 */
  getSetting<K extends keyof AppSettings>(key: K): AppSettings[K] {
    const value = this.settingsSnapshot()[key];
    return value !== null && typeof value === 'object' ? structuredClone(value) : value;
  }

  /** 同时移除已装条目与当前选择，字体素材仍可用于历史消息。 */
  removeComposerFont(itemId: number): ComposerFontSettings {
    const dress = normalizeDressConfig(this.getSharedPreference('dress'));
    const current = this.getSetting('composerFont');
    if (!dress.installedFonts.includes(itemId)) return current;
    const selected =
      current.choice === itemId ||
      (current.choice === 'legacy-dress' && dress.activeFont === itemId);
    dress.installedFonts = dress.installedFonts.filter((id) => id !== itemId);
    delete dress.fontMeta[itemId];
    if (dress.activeFont === itemId) dress.activeFont = 0;
    return this.setSettings({
      composerFont: selected ? { choice: 'default' } : undefined,
      sharedPreferences: { dress },
    }).composerFont;
  }

  private settingsSnapshot(): AppSettings {
    const s = this.read().settings;
    const cached = this.settingsCache;
    if (cached && cached.source === s) return cached.value;
    const d = DEFAULT_APP_SETTINGS;
    const resources = localModelResources(s);
    // 只补资源引用，不重写原始 provider / 密钥和未知旧字段；不搬动任何模型文件。
    if (s && !s.modelResources) {
      this.write({ settings: { ...s, modelResources: resources } });
      return this.settingsSnapshot();
    }
    // 三端现在都能读内存：macOS 需要 root **且**目标未开启强化运行时保护
    // （QQ 已开启，所以要先关 SIP），但门槛只是「能不能读」，不再是平台开关 ——
    // 由用户在设置里自己决定，这里不再按平台归一化。
    //
    // 兼容旧键名：这个开关历史上叫 `autoInjectQq`（注入时代），旧配置里存的
    // 是那个键，读的时候一并认，免得升级后被静默重置成默认值。
    const legacyAutoAttachQq = (s as { autoInjectQq?: boolean } | undefined)?.autoInjectQq;
    const qqCapabilityMode = isQqCapabilityMode(s?.qqCapabilityMode)
      ? s.qqCapabilityMode
      : legacyQqCapabilityMode((s?.autoAttachQq ?? legacyAutoAttachQq) === true, false);
    const autoAttachQq = qqCapabilityAllowsOnline(qqCapabilityMode);
    //
    // 同一个道理：这个开关原名 `suppressPtraceHint`（把「引导提权」笼统叫成 ptrace），
    // 改名后旧配置里仍是原名，读的时候一并认，勾过「不再提醒」的用户不该被重置。
    const legacySuppressAttachHint = (s as { suppressPtraceHint?: boolean } | undefined)
      ?.suppressPtraceHint;
    const suppressAttachHint =
      s?.suppressAttachHint ?? legacySuppressAttachHint ?? d.suppressAttachHint;
    const fonts = messageFontSettings(s);
    const value: AppSettings = {
      sharedPreferences: s?.sharedPreferences ?? {},
      realtimeEnabled: s?.realtimeEnabled ?? d.realtimeEnabled,
      contactCard: normalizeContactCard(s?.contactCard),
      updateCheckPrerelease: s?.updateCheckPrerelease === true,
      updateCheckIntervalMinutes: isUpdateCheckInterval(s?.updateCheckIntervalMinutes)
        ? s.updateCheckIntervalMinutes
        : d.updateCheckIntervalMinutes,
      enhancementUpdates: normalizeEnhancementUpdates(s?.enhancementUpdates),
      toastDurations: normalizeToastDurations(s?.toastDurations),
      notificationEvents: normalizeNotificationEvents(s?.notificationEvents, {
        messageNotifications: s?.sharedPreferences?.client?.messageNotifications,
        mailNotifications: s?.sharedPreferences?.mail?.mailNotifications,
        recallNotifications: s?.sharedPreferences?.antiRecall?.notifyEnabled,
        restrictedModeBannerEnabled: s?.restrictedModeBannerEnabled,
        suppressDbDamageReminder: s?.suppressDbDamageReminder,
      }),
      exportSaveMode:
        s?.exportSaveMode === 'before' || s?.exportSaveMode === 'preset'
          ? s.exportSaveMode
          : d.exportSaveMode,
      autoAttachQq,
      qqCapabilityMode,
      ptLoginCredentialsEnabled: s?.ptLoginCredentialsEnabled === true,
      qqSigningMode: s?.qqSigningMode === 'sign_core' ? 'sign_core' : d.qqSigningMode,
      qqStatusIndicatorEnabled: qqStatusIndicatorPreference(s) ?? d.qqStatusIndicatorEnabled,
      restrictedModeBannerEnabled: s?.restrictedModeBannerEnabled !== false,
      webServiceAutoStart: s?.webServiceAutoStart === true,
      showWindowOnAutostart: s?.showWindowOnAutostart === true,
      startupPage:
        s?.startupPage === 'home' || s?.startupPage === 'messages' || s?.startupPage === 'last'
          ? s.startupPage
          : d.startupPage,
      qqClientSyncEnabled: s?.qqClientSyncEnabled ?? d.qqClientSyncEnabled,
      qqLiveMessagesEnabled: s?.qqLiveMessagesEnabled ?? d.qqLiveMessagesEnabled,
      autoLockMinutes: s?.autoLockMinutes ?? d.autoLockMinutes,
      appLock: {
        enabled: s?.appLock?.enabled ?? d.appLock.enabled,
        method: normalizeAppLockMethod(s?.appLock?.method) ?? d.appLock.method,
      },
      windowCloseBehavior:
        normalizeWindowCloseBehavior(s?.windowCloseBehavior) ?? d.windowCloseBehavior,
      windowsStyleControls: s?.windowsStyleControls === true,
      renderTextMarkdown: s?.renderTextMarkdown ?? d.renderTextMarkdown,
      showAvatarPendant: s?.showAvatarPendant ?? d.showAvatarPendant,
      showChatQqShow: s?.showChatQqShow ?? d.showChatQqShow,
      qqShowCacheMinutes:
        normalizeQqShowCacheMinutes(s?.qqShowCacheMinutes, s?.qqShowCacheDays) ??
        d.qqShowCacheMinutes,
      preferCdn: s?.preferCdn ?? d.preferCdn,
      preferRemoteCdn: s?.preferRemoteCdn ?? d.preferRemoteCdn,
      home: normalizeHomeSettings(s?.home),
      typingStatus: normalizeTypingStatus(s?.typingStatus),
      showMsgDecoration: s?.showMsgDecoration ?? d.showMsgDecoration,
      showMessageBubble: s?.showMessageBubble ?? s?.showMsgDecoration ?? d.showMessageBubble,
      showMessageFont: s?.showMessageFont ?? s?.showMsgDecoration ?? d.showMessageFont,
      showMessageSeq: s?.showMessageSeq ?? d.showMessageSeq,
      showMessageDate: s?.showMessageDate ?? d.showMessageDate,
      showMessageTime: s?.showMessageTime ?? d.showMessageTime,
      showMessageUnreadBadge: s?.showMessageUnreadBadge ?? d.showMessageUnreadBadge,
      showContactUnreadCount: s?.showContactUnreadCount ?? d.showContactUnreadCount,
      readFromFirstUnread: s?.readFromFirstUnread ?? d.readFromFirstUnread,
      preserveUnreadUntilRead: s?.preserveUnreadUntilRead ?? d.preserveUnreadUntilRead,
      jumpToLatestAfterSend: s?.jumpToLatestAfterSend ?? d.jumpToLatestAfterSend,
      autoFollowLatestMessages: s?.autoFollowLatestMessages ?? d.autoFollowLatestMessages,
      showScrollToBottomButton: s?.showScrollToBottomButton ?? d.showScrollToBottomButton,
      chatImageCacheMiB: normalizeChatImageCacheMiB(s?.chatImageCacheMiB),
      chatMessagePrewarmMiB: normalizeChatMessagePrewarmMiB(s?.chatMessagePrewarmMiB),
      composerFont: {
        choice: fonts.groupChoice ?? d.composerFont.choice,
        size: fonts.size ?? d.composerFont.size,
      },
      defaultMessageFont: fonts.defaultFont ?? d.defaultMessageFont,
      showGroupAssistantMessageCount:
        s?.showGroupAssistantMessageCount ?? d.showGroupAssistantMessageCount,
      externalChatpic: {
        dir: s?.externalChatpic?.dir ?? d.externalChatpic.dir,
        enabled: s?.externalChatpic?.enabled ?? d.externalChatpic.enabled,
      },
      externalRkey: {
        servers: normalizeExternalRkeyServers(s?.externalRkey?.servers),
        enabledServerId: s?.externalRkey?.enabledServerId ?? d.externalRkey.enabledServerId,
      },
      ssePush: {
        servers: normalizeSsePushServers(s?.ssePush?.servers),
        enabledServerId: s?.ssePush?.enabledServerId ?? d.ssePush.enabledServerId,
        debounceMs:
          typeof s?.ssePush?.debounceMs === 'number' && s.ssePush.debounceMs > 0
            ? s.ssePush.debounceMs
            : d.ssePush.debounceMs,
        massThreshold:
          typeof s?.ssePush?.massThreshold === 'number' && s.ssePush.massThreshold > 0
            ? s.ssePush.massThreshold
            : d.ssePush.massThreshold,
      },
      suppressAttachHint,
      suppressDbDamageReminder: s?.suppressDbDamageReminder ?? d.suppressDbDamageReminder,
      defaultExportDir: s?.defaultExportDir ?? d.defaultExportDir,
      logRetentionDays: normalizeLogRetentionDays(s?.logRetentionDays) ?? d.logRetentionDays,
      logCapacityMiB: isHistoryCapacityMiB(s?.logCapacityMiB) ? s.logCapacityMiB : d.logCapacityMiB,
      databaseReadConcurrency: normalizeDatabaseReadConcurrency(s?.databaseReadConcurrency),
      databaseCheckupConcurrency: normalizeDatabaseCheckupConcurrency(
        s?.databaseCheckupConcurrency,
      ),
      databaseRepairBackupMode: isDatabaseRepairBackupMode(s?.databaseRepairBackupMode)
        ? s.databaseRepairBackupMode
        : d.databaseRepairBackupMode,
      qzonePagination: normalizeQzonePagination(s?.qzonePagination),
      qzonePublicRefreshCooldownMinutes: normalizeQzonePublicRefreshCooldown(
        s?.qzonePublicRefreshCooldownMinutes,
      ),
      qzoneForwardQuotePrevious: s?.qzoneForwardQuotePrevious === true,
      qzonePersonClickAction: s?.qzonePersonClickAction === 'profile' ? 'profile' : 'space',
      qzoneNamePriority: s?.qzoneNamePriority === 'nickname' ? 'nickname' : d.qzoneNamePriority,
      callRecording: normalizeCallRecording(s?.callRecording, d.callRecording),
      callDisableP2P: typeof s?.callDisableP2P === 'boolean' ? s.callDisableP2P : d.callDisableP2P,
      linkPreview: {
        enabled: s?.linkPreview?.enabled ?? d.linkPreview.enabled,
        autoFetch: s?.linkPreview?.autoFetch ?? d.linkPreview.autoFetch,
        screenshot: s?.linkPreview?.screenshot ?? d.linkPreview.screenshot,
      },
      modelResources: resources,
      voiceTranscribe: {
        modelId: resources.voice,
        priority: recognitionPriority(s?.voiceTranscribe?.priority, d.voiceTranscribe.priority),
        onlineConcurrency: recognitionConcurrency(
          s?.voiceTranscribe?.onlineConcurrency,
          d.voiceTranscribe.onlineConcurrency,
        ),
        autoTranscribe:
          typeof s?.voiceTranscribe?.autoTranscribe === 'boolean'
            ? s.voiceTranscribe.autoTranscribe
            : d.voiceTranscribe.autoTranscribe,
        ttsProviders:
          normalizeTtsProviders(s?.voiceTranscribe?.ttsProviders) ?? d.voiceTranscribe.ttsProviders,
      },
      ocr: {
        modelId: resources.ocr,
        filterModelId: resources.filter,
        priority: recognitionPriority(s?.ocr?.priority, d.ocr.priority),
        prefilterEnabled:
          typeof s?.ocr?.prefilterEnabled === 'boolean'
            ? s.ocr.prefilterEnabled
            : d.ocr.prefilterEnabled,
        autoDownloadOriginal:
          typeof s?.ocr?.autoDownloadOriginal === 'boolean'
            ? s.ocr.autoDownloadOriginal
            : d.ocr.autoDownloadOriginal,
        onlineConcurrency: recognitionConcurrency(
          s?.ocr?.onlineConcurrency,
          d.ocr.onlineConcurrency,
        ),
        autoMode: normalizeAutoOcrMode(s?.ocr?.autoMode, d.ocr.autoMode),
        autoIncludeStickers:
          typeof s?.ocr?.autoIncludeStickers === 'boolean'
            ? s.ocr.autoIncludeStickers
            : d.ocr.autoIncludeStickers,
        autoReceivedTargets: normalizeAutoOcrTargets(s?.ocr?.autoReceivedTargets),
      },
      mcp: {
        enabled: s?.mcp?.enabled ?? d.mcp.enabled,
        port: s?.mcp?.port ?? d.mcp.port,
        token: s?.mcp?.token ?? d.mcp.token,
      },
      oneBotByUin: normalizeOneBotByUin(
        s?.oneBotByUin,
        (s as { oneBot?: unknown } | undefined)?.oneBot as never,
        d.oneBotByUin,
      ),
      weqAssistant: {
        enabled: s?.weqAssistant?.enabled ?? d.weqAssistant.enabled,
        port: s?.weqAssistant?.port ?? d.weqAssistant.port,
      },
      agentLab: {
        providers: normalizeAgentLabProviders(s?.agentLab?.providers) ?? d.agentLab.providers,
        defaultModel: normalizeAgentLabDefaultModel(s?.agentLab?.defaultModel),
        defaultVisionModel: normalizeAgentLabDefaultModel(s?.agentLab?.defaultVisionModel),
        defaultVisionReasoningEffort: normalizeReasoningEffortValue(
          s?.agentLab?.defaultVisionReasoningEffort,
        ),
        defaultEmbeddingModel: normalizeAgentLabDefaultModel(s?.agentLab?.defaultEmbeddingModel),
        defaultContextWindowTokens:
          modelTokenCount(s?.agentLab?.defaultContextWindowTokens) ??
          d.agentLab.defaultContextWindowTokens,
        defaultMaxOutputTokens:
          s?.agentLab?.defaultMaxOutputTokens === null
            ? null
            : (modelTokenCount(s?.agentLab?.defaultMaxOutputTokens) ??
              d.agentLab.defaultMaxOutputTokens),
      },
      aiImages: normalizeImagePreferences(s?.aiImages),
    };
    this.settingsCache = { source: s, value };
    return value;
  }

  /** WeQ 验证器（应用锁 TOTP）的 Base32 密钥，未配置时为 null。 */
  getTotpSecret(): string | null {
    return this.read().totpSecret ?? null;
  }

  /** 写入 / 清除 WeQ 验证器密钥。传 null 表示解除绑定。 */
  setTotpSecret(secret: string | null): void {
    this.write({ totpSecret: secret ?? undefined });
  }

  migrateQqCapabilityMode(proxyEnabled: boolean): void {
    this.updateShared(() => {
      if (isQqCapabilityMode(this.read().settings?.qqCapabilityMode)) return;
      this.applySettings({
        qqCapabilityMode: legacyQqCapabilityMode(this.getSetting('autoAttachQq'), proxyEnabled),
      });
    });
  }

  setSettings(patch: AppSettingsPatch): AppSettings {
    return this.updateShared(() => this.applySettings(patch));
  }

  /** 读取、确认及写入共用一把锁，避免覆盖确认后从另一窗口保存的设置。 */
  updateSettings(plan: (current: AppSettings) => AppSettingsPatch | undefined): void {
    this.updateShared(() => {
      const patch = plan(this.getSettings());
      if (patch) this.applySettings(patch);
    });
  }

  private applySettings(patch: AppSettingsPatch): AppSettings {
    const current = this.getSettings();
    const resources: LocalModelResources = {
      voice:
        patch.modelResources?.voice ??
        patch.voiceTranscribe?.modelId ??
        current.modelResources.voice,
      ocr: patch.modelResources?.ocr ?? patch.ocr?.modelId ?? current.modelResources.ocr,
      filter:
        patch.modelResources?.filter ?? patch.ocr?.filterModelId ?? current.modelResources.filter,
      intent: patch.modelResources?.intent ?? current.modelResources.intent,
    };
    const qqCapabilityMode =
      patch.qqCapabilityMode ??
      (patch.autoAttachQq !== undefined && patch.autoAttachQq !== current.autoAttachQq
        ? legacyQqCapabilityMode(patch.autoAttachQq, false)
        : current.qqCapabilityMode);
    const autoAttachQq = qqCapabilityAllowsOnline(qqCapabilityMode);
    const fonts = messageFontSettings(patch);
    const next: AppSettings = {
      sharedPreferences: {
        ...current.sharedPreferences,
        ...Object.fromEntries(
          Object.entries(patch.sharedPreferences ?? {}).map(([key, value]) => [
            key,
            { ...current.sharedPreferences[key as keyof SharedPreferences], ...value },
          ]),
        ),
      } as SharedPreferences,
      contactCard: normalizeContactCard({
        ...current.contactCard,
        ...patch.contactCard,
        visible: { ...current.contactCard.visible, ...patch.contactCard?.visible },
      }),
      updateCheckPrerelease: patch.updateCheckPrerelease ?? current.updateCheckPrerelease,
      updateCheckIntervalMinutes: isUpdateCheckInterval(patch.updateCheckIntervalMinutes)
        ? patch.updateCheckIntervalMinutes
        : current.updateCheckIntervalMinutes,
      enhancementUpdates: normalizeEnhancementUpdates({
        ...current.enhancementUpdates,
        ...patch.enhancementUpdates,
        ...(patch.enhancementUpdates?.autoUpdatePacks ? { autoInstall: undefined } : {}),
      }),
      toastDurations: normalizeToastDurations(patch.toastDurations, current.toastDurations),
      notificationEvents: normalizeNotificationEvents(
        mergeNotificationEventOverrides(current.notificationEvents, patch.notificationEvents),
      ),
      exportSaveMode: patch.exportSaveMode ?? current.exportSaveMode,
      realtimeEnabled: patch.realtimeEnabled ?? current.realtimeEnabled,
      autoAttachQq,
      qqCapabilityMode,
      ptLoginCredentialsEnabled:
        patch.ptLoginCredentialsEnabled ?? current.ptLoginCredentialsEnabled,
      qqSigningMode: patch.qqSigningMode ?? current.qqSigningMode,
      qqStatusIndicatorEnabled: patch.qqStatusIndicatorEnabled ?? current.qqStatusIndicatorEnabled,
      restrictedModeBannerEnabled:
        patch.restrictedModeBannerEnabled ?? current.restrictedModeBannerEnabled,
      webServiceAutoStart: patch.webServiceAutoStart ?? current.webServiceAutoStart,
      showWindowOnAutostart: patch.showWindowOnAutostart ?? current.showWindowOnAutostart,
      startupPage: patch.startupPage ?? current.startupPage,
      qqClientSyncEnabled: patch.qqClientSyncEnabled ?? current.qqClientSyncEnabled,
      qqLiveMessagesEnabled: patch.qqLiveMessagesEnabled ?? current.qqLiveMessagesEnabled,
      autoLockMinutes: patch.autoLockMinutes ?? current.autoLockMinutes,
      appLock: {
        enabled: patch.appLock?.enabled ?? current.appLock.enabled,
        method: normalizeAppLockMethod(patch.appLock?.method) ?? current.appLock.method,
      },
      windowCloseBehavior:
        normalizeWindowCloseBehavior(patch.windowCloseBehavior) ?? current.windowCloseBehavior,
      windowsStyleControls: patch.windowsStyleControls ?? current.windowsStyleControls,
      renderTextMarkdown: patch.renderTextMarkdown ?? current.renderTextMarkdown,
      showAvatarPendant: patch.showAvatarPendant ?? current.showAvatarPendant,
      showChatQqShow: patch.showChatQqShow ?? current.showChatQqShow,
      qqShowCacheMinutes:
        normalizeQqShowCacheMinutes(patch.qqShowCacheMinutes, patch.qqShowCacheDays) ??
        current.qqShowCacheMinutes,
      preferCdn: patch.preferCdn ?? current.preferCdn,
      preferRemoteCdn: patch.preferRemoteCdn ?? current.preferRemoteCdn,
      home: normalizeHomeSettings({ ...current.home, ...patch.home }),
      typingStatus: normalizeTypingStatus(patch.typingStatus ?? current.typingStatus),
      showMsgDecoration: patch.showMsgDecoration ?? current.showMsgDecoration,
      showMessageBubble:
        patch.showMessageBubble ?? patch.showMsgDecoration ?? current.showMessageBubble,
      showMessageFont: patch.showMessageFont ?? patch.showMsgDecoration ?? current.showMessageFont,
      showMessageSeq: patch.showMessageSeq ?? current.showMessageSeq,
      showMessageDate: patch.showMessageDate ?? current.showMessageDate,
      showMessageTime: patch.showMessageTime ?? current.showMessageTime,
      showMessageUnreadBadge: patch.showMessageUnreadBadge ?? current.showMessageUnreadBadge,
      showContactUnreadCount: patch.showContactUnreadCount ?? current.showContactUnreadCount,
      readFromFirstUnread: patch.readFromFirstUnread ?? current.readFromFirstUnread,
      preserveUnreadUntilRead: patch.preserveUnreadUntilRead ?? current.preserveUnreadUntilRead,
      jumpToLatestAfterSend: patch.jumpToLatestAfterSend ?? current.jumpToLatestAfterSend,
      autoFollowLatestMessages: patch.autoFollowLatestMessages ?? current.autoFollowLatestMessages,
      showScrollToBottomButton: patch.showScrollToBottomButton ?? current.showScrollToBottomButton,
      chatImageCacheMiB: normalizeChatImageCacheMiB(
        patch.chatImageCacheMiB ?? current.chatImageCacheMiB,
      ),
      chatMessagePrewarmMiB: normalizeChatMessagePrewarmMiB(
        patch.chatMessagePrewarmMiB ?? current.chatMessagePrewarmMiB,
      ),
      composerFont: {
        choice: fonts.groupChoice ?? current.composerFont.choice,
        size: fonts.size ?? current.composerFont.size,
      },
      defaultMessageFont: fonts.defaultFont ?? current.defaultMessageFont,
      showGroupAssistantMessageCount:
        patch.showGroupAssistantMessageCount ?? current.showGroupAssistantMessageCount,
      externalChatpic: {
        dir: patch.externalChatpic?.dir ?? current.externalChatpic.dir,
        enabled: patch.externalChatpic?.enabled ?? current.externalChatpic.enabled,
      },
      externalRkey: {
        servers:
          patch.externalRkey?.servers !== undefined
            ? normalizeExternalRkeyServers(patch.externalRkey.servers)
            : current.externalRkey.servers,
        enabledServerId:
          patch.externalRkey?.enabledServerId !== undefined
            ? patch.externalRkey.enabledServerId
            : current.externalRkey.enabledServerId,
      },
      ssePush: {
        servers:
          patch.ssePush?.servers !== undefined
            ? normalizeSsePushServers(patch.ssePush.servers)
            : current.ssePush.servers,
        enabledServerId:
          patch.ssePush?.enabledServerId !== undefined
            ? patch.ssePush.enabledServerId
            : current.ssePush.enabledServerId,
        debounceMs:
          patch.ssePush?.debounceMs !== undefined && patch.ssePush.debounceMs > 0
            ? patch.ssePush.debounceMs
            : current.ssePush.debounceMs,
        massThreshold:
          patch.ssePush?.massThreshold !== undefined && patch.ssePush.massThreshold > 0
            ? patch.ssePush.massThreshold
            : current.ssePush.massThreshold,
      },
      suppressAttachHint: patch.suppressAttachHint ?? current.suppressAttachHint,
      suppressDbDamageReminder: patch.suppressDbDamageReminder ?? current.suppressDbDamageReminder,
      defaultExportDir:
        patch.defaultExportDir !== undefined ? patch.defaultExportDir : current.defaultExportDir,
      logRetentionDays:
        normalizeLogRetentionDays(patch.logRetentionDays) ?? current.logRetentionDays,
      logCapacityMiB: isHistoryCapacityMiB(patch.logCapacityMiB)
        ? patch.logCapacityMiB
        : current.logCapacityMiB,
      databaseReadConcurrency: normalizeDatabaseReadConcurrency(
        patch.databaseReadConcurrency,
        current.databaseReadConcurrency,
      ),
      databaseCheckupConcurrency: normalizeDatabaseCheckupConcurrency(
        patch.databaseCheckupConcurrency,
        current.databaseCheckupConcurrency,
      ),
      databaseRepairBackupMode: isDatabaseRepairBackupMode(patch.databaseRepairBackupMode)
        ? patch.databaseRepairBackupMode
        : current.databaseRepairBackupMode,
      qzonePagination: normalizeQzonePagination(patch.qzonePagination, current.qzonePagination),
      qzonePublicRefreshCooldownMinutes: normalizeQzonePublicRefreshCooldown(
        patch.qzonePublicRefreshCooldownMinutes,
        current.qzonePublicRefreshCooldownMinutes,
      ),
      qzoneForwardQuotePrevious:
        patch.qzoneForwardQuotePrevious ?? current.qzoneForwardQuotePrevious,
      qzonePersonClickAction:
        patch.qzonePersonClickAction === 'profile' || patch.qzonePersonClickAction === 'space'
          ? patch.qzonePersonClickAction
          : current.qzonePersonClickAction,
      qzoneNamePriority:
        patch.qzoneNamePriority === 'remark' || patch.qzoneNamePriority === 'nickname'
          ? patch.qzoneNamePriority
          : current.qzoneNamePriority,
      callRecording: normalizeCallRecording(
        { ...current.callRecording, ...patch.callRecording },
        current.callRecording,
      ),
      callDisableP2P:
        typeof patch.callDisableP2P === 'boolean' ? patch.callDisableP2P : current.callDisableP2P,
      linkPreview: {
        enabled: patch.linkPreview?.enabled ?? current.linkPreview.enabled,
        autoFetch: patch.linkPreview?.autoFetch ?? current.linkPreview.autoFetch,
        screenshot: patch.linkPreview?.screenshot ?? current.linkPreview.screenshot,
      },
      modelResources: resources,
      voiceTranscribe: {
        modelId: resources.voice,
        priority: recognitionPriority(
          patch.voiceTranscribe?.priority,
          current.voiceTranscribe.priority,
        ),
        onlineConcurrency: recognitionConcurrency(
          patch.voiceTranscribe?.onlineConcurrency,
          current.voiceTranscribe.onlineConcurrency,
        ),
        autoTranscribe:
          patch.voiceTranscribe?.autoTranscribe ?? current.voiceTranscribe.autoTranscribe,
        ttsProviders:
          patch.voiceTranscribe?.ttsProviders !== undefined
            ? normalizeTtsProviders(patch.voiceTranscribe.ttsProviders)
            : current.voiceTranscribe.ttsProviders,
      },
      ocr: {
        modelId: resources.ocr,
        filterModelId: resources.filter,
        priority: recognitionPriority(patch.ocr?.priority, current.ocr.priority),
        prefilterEnabled:
          typeof patch.ocr?.prefilterEnabled === 'boolean'
            ? patch.ocr.prefilterEnabled
            : current.ocr.prefilterEnabled,
        autoDownloadOriginal:
          typeof patch.ocr?.autoDownloadOriginal === 'boolean'
            ? patch.ocr.autoDownloadOriginal
            : current.ocr.autoDownloadOriginal,
        onlineConcurrency: recognitionConcurrency(
          patch.ocr?.onlineConcurrency,
          current.ocr.onlineConcurrency,
        ),
        autoMode: normalizeAutoOcrMode(patch.ocr?.autoMode, current.ocr.autoMode),
        autoIncludeStickers:
          typeof patch.ocr?.autoIncludeStickers === 'boolean'
            ? patch.ocr.autoIncludeStickers
            : current.ocr.autoIncludeStickers,
        autoReceivedTargets:
          patch.ocr?.autoReceivedTargets !== undefined
            ? normalizeAutoOcrTargets(patch.ocr.autoReceivedTargets)
            : current.ocr.autoReceivedTargets,
      },
      mcp: {
        enabled: patch.mcp?.enabled ?? current.mcp.enabled,
        port: patch.mcp?.port ?? current.mcp.port,
        token: patch.mcp?.token ?? current.mcp.token,
      },
      oneBotByUin: normalizeOneBotByUin(
        patch.oneBotByUin ?? current.oneBotByUin,
        undefined,
        current.oneBotByUin,
      ),
      weqAssistant: {
        enabled: patch.weqAssistant?.enabled ?? current.weqAssistant.enabled,
        port: patch.weqAssistant?.port ?? current.weqAssistant.port,
      },
      agentLab: {
        providers:
          patch.agentLab?.providers !== undefined
            ? normalizeAgentLabProviders(patch.agentLab.providers)
            : current.agentLab.providers,
        defaultModel:
          patch.agentLab?.defaultModel !== undefined
            ? normalizeAgentLabDefaultModel(patch.agentLab.defaultModel)
            : current.agentLab.defaultModel,
        defaultVisionModel:
          patch.agentLab?.defaultVisionModel !== undefined
            ? normalizeAgentLabDefaultModel(patch.agentLab.defaultVisionModel)
            : current.agentLab.defaultVisionModel,
        defaultVisionReasoningEffort:
          patch.agentLab?.defaultVisionReasoningEffort !== undefined
            ? normalizeReasoningEffortValue(patch.agentLab.defaultVisionReasoningEffort)
            : current.agentLab.defaultVisionReasoningEffort,
        defaultEmbeddingModel:
          patch.agentLab?.defaultEmbeddingModel !== undefined
            ? normalizeAgentLabDefaultModel(patch.agentLab.defaultEmbeddingModel)
            : current.agentLab.defaultEmbeddingModel,
        defaultContextWindowTokens:
          modelTokenCount(patch.agentLab?.defaultContextWindowTokens) ??
          current.agentLab.defaultContextWindowTokens,
        defaultMaxOutputTokens:
          patch.agentLab?.defaultMaxOutputTokens === null
            ? null
            : (modelTokenCount(patch.agentLab?.defaultMaxOutputTokens) ??
              current.agentLab.defaultMaxOutputTokens),
      },
      aiImages: normalizeImagePreferences({ ...current.aiImages, ...patch.aiImages }),
    };
    const stored: DeepPartial<AppSettings> = { ...next };
    if (
      patch.qqCapabilityMode === undefined &&
      patch.autoAttachQq === undefined &&
      this.read().settings?.qqCapabilityMode === undefined
    )
      delete stored.qqCapabilityMode;
    // 首次打开旧账号前的无关设置保存，不提前固化尚未迁入的通知值。
    if (
      patch.notificationEvents === undefined &&
      this.read().settings?.notificationEvents === undefined
    )
      delete stored.notificationEvents;
    else
      stored.notificationEvents = mergeNotificationEventOverrides(
        this.read().settings?.notificationEvents,
        patch.notificationEvents,
      );
    // 比较生效值，首次保存补齐的默认字段不算实际变化。
    this.write({ settings: stored }, diffSettings(current, next));
    applyQzonePagination(next.qzonePagination);
    configureDatabaseReadConcurrency(next.databaseReadConcurrency);
    this.logger.info('updated app settings', {
      event: 'set-settings',
      patchKeys: Object.keys(patch),
      realtimeEnabled: next.realtimeEnabled,
      autoAttachQq: next.autoAttachQq,
      autoLockMinutes: next.autoLockMinutes,
      voiceModelId: next.voiceTranscribe.modelId,
      ttsProviderCount: next.voiceTranscribe.ttsProviders.length,
      ocrModelId: next.ocr.modelId,
      ocrFilterModelId: next.ocr.filterModelId,
      mcpEnabled: next.mcp.enabled,
      mcpPort: next.mcp.port,
      agentLabProviderCount: next.agentLab.providers.length,
      externalRkeyServerCount: next.externalRkey.servers.length,
      ssePushServerCount: next.ssePush.servers.length,
      ssePushEnabled: next.ssePush.enabledServerId !== null,
      externalRkeyEnabled: next.externalRkey.enabledServerId !== null,
    });
    return next;
  }

  /** 修改「隐藏正在输入状态」的启用范围。 */
  setTypingStatusMode(mode: TypingStatusMode): TypingStatusSettings {
    const current = this.getSettings().typingStatus;
    return this.setSettings({ typingStatus: { ...current, mode } }).typingStatus;
  }

  /** 整体替换「隐藏正在输入状态」的会话清单。 */
  setTypingStatusHidden(hidden: TypingStatusConversation[]): TypingStatusSettings {
    const current = this.getSettings().typingStatus;
    return this.setSettings({ typingStatus: { ...current, hidden } }).typingStatus;
  }

  setTypingStatusHiddenForAccount(
    accountUin: string,
    accountConfigId: string,
    hidden: TypingStatusConversation[],
  ): TypingStatusSettings {
    if (
      hidden.some((row) => row.accountUin !== accountUin || row.accountConfigId !== accountConfigId)
    )
      throw new Error('会话选择与目标账号不一致');
    const others = this.getSettings().typingStatus.hidden.filter(
      (row) => row.accountUin !== accountUin || row.accountConfigId !== accountConfigId,
    );
    return this.setTypingStatusHidden([...others, ...hidden]);
  }

  setAutoOcrReceivedTargetsForAccount(
    accountUin: string,
    accountConfigId: string,
    targets: AutoOcrTarget[],
  ): OcrModelsConfig {
    if (
      targets.some(
        (row) => row.accountUin !== accountUin || row.accountConfigId !== accountConfigId,
      )
    )
      throw new Error('会话选择与目标账号不一致');
    const others = this.getSettings().ocr.autoReceivedTargets.filter(
      (row) => row.accountUin !== accountUin || row.accountConfigId !== accountConfigId,
    );
    return this.setSettings({ ocr: { autoReceivedTargets: [...others, ...targets] } }).ocr;
  }

  getLocalModelId(kind: keyof LocalModelResources): string {
    return this.getSettings().modelResources[kind];
  }

  /** 导出中心各模式的最近一次灯箱配置；无缓存时返回空对象。 */
  getExportPresets(): ExportPresets {
    return normalizeExportPresets(this.read().exportPresets);
  }

  /** 覆盖某一个导出模式的最近一次配置快照，其余模式保持不变。 */
  setExportPreset(input: {
    variant: ExportPresetVariant;
    formats: ExportFormat[];
    options: ExportPresetOptions;
    schedule?: ExportScheduledPreset['schedule'];
  }): ExportPresets {
    const current = this.getExportPresets();
    const next: ExportPresets = { ...current };
    const preset: ExportLightboxPreset = {
      formats: input.formats.length > 0 ? input.formats : ['json'],
      options: input.options,
    };
    if (input.variant === 'scheduled') {
      next.scheduled = {
        ...preset,
        schedule: input.schedule ?? { mode: 'daily', time: '03:00', intervalHours: 6 },
      };
    } else {
      next[input.variant] = preset;
    }
    this.write({ exportPresets: next });
    this.logger.info('saved export lightbox preset', {
      event: 'export-preset-set',
      variant: input.variant,
      formats: preset.formats,
    });
    return next;
  }

  /**
   * 本机 WeQ助手 的固定 uid。首次调用时随机生成（`u_` + 22 位 [A-Za-z0-9-_]）并持久化，
   * 之后恒定返回同一个值。uid 必须稳定：一旦变化，QQ 库里会残留旧 uid 的孤儿会话，
   * 且头像文件的 hash 路径（md5³(uid)）也会随之改变。全网各安装各自随机，避免共用同一
   * 硬编码 uid 触发 QQ 风控。
   */
  getWeqAssistantUid(): string {
    const existing = this.read().weqAssistantUid;
    if (existing?.trim()) return existing;
    const uid = generateWeqAssistantUid();
    this.write({ weqAssistantUid: uid });
    this.logger.info('generated weq assistant uid', { event: 'weq-assistant-uid-generated' });
    return uid;
  }

  private defaultCacheBase(): string {
    return join(this.root, 'cache');
  }

  cacheBaseDir(): string {
    const o = this.read().cacheDirOverride;
    if (!o?.trim()) return this.defaultCacheBase();
    if (
      this.getSetting('qqCapabilityMode') === 'read-only' &&
      qqFileWriteTouchesData({ path: o, tree: true })
    )
      return this.defaultCacheBase();
    return o;
  }
  appDataRoot(): string {
    return this.root;
  }

  getCacheDirInfo(): { effective: string; override: string | null; default: string } {
    const def = this.defaultCacheBase();
    const o = this.read().cacheDirOverride ?? null;
    return { effective: this.cacheBaseDir(), override: o, default: def };
  }

  setCacheDirOverride(dir: string | null): void {
    if (dir?.trim()) assertQqFileWriteAllowed({ path: dir, tree: true });
    this.write({ cacheDirOverride: dir?.trim() ? dir : null });
    this.logger.info('updated cache directory override', {
      event: 'set-cache-dir-override',
      dir: dir?.trim() ? dir : null,
    });
  }

  getDbRepairCacheDir(): string | null {
    return this.read().dbRepairCacheDir?.trim() || null;
  }

  setDbRepairCacheDir(dir: string | null): void {
    this.write({ dbRepairCacheDir: dir?.trim() || null });
  }

  /** 统计应用数据、当前及默认缓存、宿主运行目录；不扫描 QQ 原始数据或用户导出目录。 */
  async listStorageUsage(extraRoots: readonly StorageRoot[] = []): Promise<StorageUsageItem[]> {
    const scratch = this.getDbRepairCacheDir();
    const repairRoots: StorageRoot[] = scratch
      ? [
          {
            path: join(scratch, 'db_repair'),
            label: '自定义数据库修复缓存',
            clearableAfterExit: true,
            confirmation:
              '将删除修复备份与临时工作文件，失去对应记录的回滚能力；不会删除 QQ 原始数据库。',
          },
        ]
      : [];
    return organizeStorageUsage(
      await listStorageUsage(this.root, this.cacheBaseDir(), [...extraRoots, ...repairRoots]),
    );
  }

  /** 兼容旧客户端，仍只返回可清理项。 */
  async listClearableCache(): Promise<StorageUsageItem[]> {
    return (await this.listStorageUsage()).filter((item) => item.clearable && !item.requiresExit);
  }

  /** 只处理普通缓存；空数组不清理，省略 ids 表示全部普通缓存，风险数据永不混入。 */
  async clearCache(
    ids?: string[],
    extraRoots: readonly StorageRoot[] = [],
  ): Promise<{ freedBytes: number; cleared: string[]; failed: string[] }> {
    const items = await this.listStorageUsage(extraRoots);
    const selected = ids === undefined ? undefined : new Set(ids);
    const targets = items.filter(
      (item) => item.clearable && !item.requiresExit && (!selected || selected.has(item.id)),
    );
    let freedBytes = 0;
    const cleared: string[] = [];
    const failed: string[] = [];
    for (const item of targets) {
      const { id, path: dir } = item;
      if (!existsSync(dir)) continue;
      let finishWrite: (() => void) | undefined;
      try {
        finishWrite = beginQqFileWrite({ path: dir, tree: true });
        if (item.cleanupKind === 'dress-previews') {
          const previews = await listDressPreviewFiles(dir);
          if (previews.incomplete) throw new Error('装扮预览目录读取不完整，未清理');
          for (const file of previews.files) await rm(file, { force: true });
        } else if (item.cleanupKind === 'dress-shared') {
          await clearDressSharedFiles(dir);
        } else {
          await rm(dir, { recursive: true, force: true });
          await mkdir(dir, { recursive: true });
        }
        const remaining =
          item.cleanupKind === 'dress-previews'
            ? await listDressPreviewFiles(dir)
            : await measureStorage(
                dir,
                new Set(item.cleanupKind === 'dress-shared' ? [join(dir, 'index')] : []),
              );
        freedBytes += Math.max(0, item.bytes - remaining.bytes);
        cleared.push(id);
      } catch (error) {
        failed.push(id);
        this.logger.error('failed to clear cache category', {
          event: 'clear-cache-failed',
          category: id,
          dir,
          ...logErrorContext(error),
        });
      } finally {
        finishWrite?.();
      }
    }
    this.logger.info('cleared weq cache', {
      event: 'clear-cache',
      cleared,
      freedBytes,
    });
    return { freedBytes, cleared, failed };
  }
}
