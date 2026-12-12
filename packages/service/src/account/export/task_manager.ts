/**
 * Export task manager: schedule, track, pause/cancel conversation exports.
 * Tasks persist to JSON and survive restarts.
 *
 * A task runs as a sequence of *phases*, each with its own progress:
 *
 *   1. backfill（可选，最先）—— 消息补全，把 seq 空窗拉回漫游缓存；
 *   2. 并行扫描 —— 装扮用量 / 媒体清单 / 消息计数同时进行；
 *   3. 主并行阶段 —— 消息导出、装扮资源导出、媒体搬运、图片/视频/文件/语音
 *      四路补全下载、语音解码 / 转写、头像 / 表情导出全部并发执行。
 *
 * The renderer shows one progress bar per stage, plus a per-stage scrolling log
 * (Docker TUI style). A plain export (no avatars / no media) is just the single
 * `message` stage writing one file into the cache.
 */

import { EventEmitter } from 'node:events';
import { exportTaskDisplay } from '../../common/task_display';
import { randomUUID } from 'node:crypto';
import {
  readFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  rmSync,
  readdirSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fileExtension, sanitizeSegment, uniqueName } from '../../common/path_sanitize';
import type { MsgService } from '../msg';
import { iterateConv, type SenderResolveDeps } from './sender_resolve';
import type { GapFetchedMessage, GapHistoryService } from '../gap_history';
import type { AvatarCacheService } from '../../bootstrap/media_cache';
import type { MediaDownloadService } from '../media_download';
import { exportGroupToJson } from './json_exporter';
import { exportGroupToTxt, exportConversationToTxt } from './txt_exporter';
import { exportGroupToJsonl } from './jsonl_exporter';
import { exportJsonConversation } from './json_meta_exporter';
import { exportArchiveConversation } from './archive_message';
import { sourceValue } from './archive_value';
import { writeArchiveView, openArchiveView, type ArchiveViewWriter } from './archive_view_writer';
import { sha256, type ExportProfile, type ArchiveOptions, type ArchiveEntry } from './archive';
import { finalizeArchiveMessages } from './archive_finalize';
import { readArchiveHeader, scanArchiveFile } from './archive_stream';
import {
  selectedResourceEntries,
  writeResourceDirectoryArchive,
  type ResourceDirectoryEntry,
} from './archive_directory';
import { collectContentResources } from './content_resources';
import { listFormalArchives, resolveArchiveTargets } from './archive_catalog';
import { updateArchiveFile } from './archive_update';
import { updateArchiveBundle, type DomainArchiveTarget } from './archive_bundle_update';
import {
  normalizeExportContent,
  exportContentFlags,
  hasExportContent,
  hasExportResources,
  requiresStructuredExport,
  withoutStructuredContent,
  type ExportContentPolicy,
} from '../../common/export_content';
import { exportGroupToCsv, csvFraming, renderCsvRow } from './csv_exporter';
import { exportToXlsx } from './xlsx_exporter';
import { exportToChatlab, type ChatlabDeps } from './chatlab_exporter';
import { exportToHtml } from './html_exporter';
import { rewriteVoiceTranscripts } from './voice_rewrite';
import {
  collectQzone,
  type QzoneExportDeps,
  type QzonePageCapture,
  type QzoneRawKind,
  writeQzone,
  type QzoneExportData,
} from './qzone_export';
import { QzoneMediaStore } from './qzone_media_store';
import { exportQzoneAlbums } from './qzone_albums';
import { createAtomicExportBundle, type AtomicExportBundle } from './atomic_bundle';
import { QzoneHistoryStore } from './qzone_history';
import { createExportWriter } from './stream_utils';
import { MessageAudit, type MessageCoverage } from './message_audit';
import { exportReport, exportReportHtml, supportsExportReport } from './export_report';
import { exportOptionsHash, fileSha256, roamingDigest, messageSelectionHash } from './resume';
import { networkScope, transferBehavior } from '../../common/network_scope';
import {
  transferRestricted,
  transferCanResume,
  transferOwner,
  watchTransferPolicy,
} from '../../common/transfer_policy';
import { MessageJournal } from './message_journal';
import {
  beginQqFileWrite,
  isLikelyCorruptionError,
  withDatabaseWorkload,
  withRecordedGroupSenderNames,
  type ForwardCacheKind,
} from '@weq/db';
import {
  DatabaseRecoveryGate,
  DatabaseRecoveryStopped,
  type DatabaseRecoveryDecision,
  type DatabaseRecoveryRecord,
  type DatabaseRecoveryRequest,
} from './database_recovery';
import { ExportCheckpoint } from './checkpoint';
import { checkpointCollection, checkpointContacts, checkpointQzone } from './domain_checkpoint';
import type { MailArchiveOptions } from '../mail/export';
import type { MailExportFilter } from '../mail/types';
import { findExportBaseline, listExportBaselines } from './baseline';
import { prepareDirectOutput, type DirectOutput } from './direct_output';
import { inspectDestination } from './storage_preflight';
import {
  copyExportSavePolicy,
  publishStagedDownload,
  saveExportOutput,
  inventoryExportOutput,
  type ExportSavePolicy,
  type ExportSaveState,
  type ExportSaveProgress,
} from './save_output';
import { sequenceCoverage } from './sequence_coverage';
import {
  describeExportOutput,
  messageOutputFlags,
  exportOutputFileName,
  type ExportOutputPlan,
  type ExportOutputCapabilities,
  type ExportOutputShape,
} from './output_shape';
import { writeFileAtomic, writeFileAtomicSync } from '../../common/atomic_write';
import { writeZipFile } from '../../common/zip';
import {
  collectFriends,
  collectGroupMembers,
  collectGroupDirectory,
  writeFriends,
  writeGroupMembers,
  writeGroupDirectory,
  normaliseContactsFormats,
  type ContactsExportDeps,
  type ContactsExportSelection,
} from './contacts_export';
import {
  exportCollections,
  type CollectionExportDeps,
  type CollectionFormat,
} from './collection_export';
import { exportAvatars, exportGuildAvatars } from './avatar_export';
import {
  copyFoundMedia,
  decodeFoundVoices,
  transcribeFoundVoices,
  TRANSCRIPTS_FILE,
  downloadMissingImages,
  downloadMissingVideos,
  downloadMissingFiles,
  downloadMissingVoices,
  type DecodeSilk,
  type TranscribeVoiceFn,
  type OnlineTranscribeFn,
  type MediaFailure,
} from './media_export';
import {
  scanConvMedia,
  mediaDirsFromAccountDir,
  mediaDirsFromNtDataDir,
  type MediaDirs,
  type MediaScanResult,
} from './media_scan';
import {
  ocrFoundImages,
  OCR_RESULTS_FILE,
  type OcrFilterFn,
  type OcrImageFn,
  type OcrOnlineImageFn,
} from './ocr_export';
import type { OcrResultCache } from '../../common/ocr_cache';
import { GROUP_PTT_RKEY_TYPE, PRIVATE_PTT_RKEY_TYPE } from '../media_download';
import { rewriteOcrTexts } from './ocr_rewrite';
import { exportSysFaces, exportMarketFaces } from './sysface_export';
import {
  resolveOwnOriginals,
  scopeDirName,
  scopeLabel,
  writeEmojiBundle,
  type EmojiExportItem,
  type EmojiExportScope,
} from './emoji_export';
import type { MediaUrlService } from '../media_url';
import { toExportedMessage, type RoamMessageSource } from './message_source';
import { expandForwards } from './forward_expand';
import type { Framing } from './run_export';
import { bigintReplacer } from './serialize';
import { messageToText, annotateExportPaths, collectFaceIds } from './element_text';
import { backfillConversationMessages, type MessageBackfillDeps } from './msg_backfill';
import type { DressService } from '../dress_service';
import type { MsgDecoration } from '@weq/codec';
import {
  collectDressUsage,
  exportDressAssets,
  type DressExportKinds,
  type DressExportManifest,
  type DressExportResult,
} from './dress_export';
import type {
  ConvKind,
  ExportedMessage,
  ExportFormat,
  ExportResult,
  ExportTimeRange,
  GroupExportOptions,
} from './types';
import { GuildMsgSource, type GuildExportTaskMeta } from './guild_source';
import type { GeneratedContentSnapshot } from '../generated_content';
import {
  bundleGeneratedResources,
  discoverGeneratedResources,
  type GeneratedResourceCache,
  type GeneratedResourceManifest,
  type GeneratedResourceReference,
  type GeneratedResourceSource,
} from './generated_resources';
import {
  GENERATED_EXPORT_FORMATS,
  writeGeneratedContent,
  type GeneratedExportFormat,
} from './generated_export';
import type { GuildDirectService } from '../guild_direct';

/** 每个任务保留的任务日志行数上限（内存环形缓冲，防列表 IPC 膨胀）。 */
const MAX_TASK_LOGS = 400;
/** 多格式导出并行度：DB 读已有并发调度，小并发即可隐藏格式写出的 IO 等待。 */
const MESSAGE_FORMAT_CONCURRENCY = 2;
import type { MessageFilter } from '../message_filter';

export type TaskStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type { ConvKind };

/** A single stage of a task's pipeline. */
export type StageKey =
  | 'backfill'
  | 'dress'
  | 'message'
  | 'media'
  | 'avatar'
  | 'record'
  | 'image'
  | 'video'
  | 'file'
  | 'ptt'
  | 'transcribe'
  /** 图片文字识别：预筛选（只留检测到文字的图）。 */
  | 'ocrfilter'
  /** 图片文字识别：识别（在线优先、本地兜底）。 */
  | 'ocr'
  | 'sysface'
  /** 消息导出：资源回写、归档发布与文件校验。 */
  | 'finalize'
  | 'sticker'
  /** 导出表情包：扫描本地表情资源。 */
  | 'emojiscan'
  /** 导出表情包：下载补全缺失的原图。 */
  | 'emojidownload'
  /** 导出表情包：写盘 / 缩略图补全。 */
  | 'emojiwrite'
  | 'emojizip';

/** 任务日志级别。 */
export type TaskLogLevel = 'info' | 'warn' | 'error';

/** 一行任务日志（前端按 stage 滚动展示，Docker TUI 风格）。 */
export interface TaskLogLine {
  /** Unix 毫秒时间戳。 */
  ts: number;
  /** 任务内单调递增序号（前端 React key / 排序用）。 */
  seq: number;
  /** 所属子任务；`task` = 任务级日志（扫描摘要 / 起止等）。 */
  stage: StageKey | 'task';
  level: TaskLogLevel;
  text: string;
}

export interface TaskStage {
  key: StageKey;
  label: string;
  status: 'pending' | 'running' | 'completed' | 'skipped' | 'failed';
  current: number;
  total: number;
  /** Items that failed in this stage (e.g. images that couldn't be downloaded). */
  failed?: number;
  /** Short note (e.g. "已导出 1234 条", "下载 3/40", "下载接口修复中"). */
  note?: string;
  /** Per-file failure details (capped). Drives the failure-detail lightbox. */
  failures?: MediaFailure[];
}

/** 一套待下载的商城表情包（前端勾选后传入）。 */
export interface MarketPackDownloadItem {
  /** 表情包 ID（packId）。 */
  id: string;
  /** 表情包名称（用作输出子文件夹名）。 */
  name: string;
}

/** 导出的表情包来源（与 service 层 EmojiExportScope 对齐）。 */
export type EmojiPackScope = 'own' | 'received';
export type EmojiPackFormat = 'directory' | 'zip';

/** 「导出表情包」的导出能力（由 app 注入，桥接 EmojiService / 平台目录）。 */
export interface EmojiPackDeps {
  /** 我自己的表情：emoji.db 收藏表 + 本地 personal_emoji 目录。 */
  listOwnItems(): Promise<import('./emoji_export').EmojiExportItem[]>;
  /** 收到的表情：扫描本地 emoji-recv 目录。 */
  listReceivedItems(): Promise<import('./emoji_export').EmojiExportItem[]>;
  /** 下载一张在线原图到 destPath（返回是否成功）。 */
  downloadImage(url: string, destPath: string, signal?: AbortSignal): Promise<boolean>;
}

/**
 * 商城表情解密下载能力（由 app 注入，桥接 EmojiService）。所有方法纯离线：
 * 密钥由资源时间戳派生 / 爆破，图片走公开 CDN 加密流 + QQTEA 解密。
 */
export interface MarketPackDeps {
  /** 拉 android.json 取该包的表情列表（hash + 名）。失败/不存在返回 null。 */
  getPackDetail(packId: string): Promise<{ items: Array<{ hash: string; name: string }> } | null>;
  /** 恢复该包的图片解密密钥（每包一次）。失败返回 null。 */
  getPackKey(packId: string): Promise<{ key: string } | null>;
  /** 下载并解密一张表情，返回落盘的 GIF 缓存路径。失败返回 null。 */
  getPackImagePath(packId: string, hash: string, key?: string): Promise<string | null>;
}

/** Media-export options threaded from the lightbox. */
export interface MediaExportOptions {
  completeDressKinds?: DressExportKinds;
  /** Export media files alongside the messages (turns the output into a bundle). */
  exportMedia: boolean;
  /** 导出媒体时按类别筛选（图片 / 语音 / 视频 / 文件 / QQ 系统表情）。 */
  mediaKinds?: {
    image: boolean;
    voice: boolean;
    video: boolean;
    file: boolean;
    sysface: boolean;
  };
  /** 消息补全：扫描 seq 空窗，从 QQ 服务端拉取本机缺失的消息（需在线 QQ）。 */
  completeMessages: boolean;
  /** CDN-complete images missing from the local cache (needs a live rkey). */
  completeMedia: boolean;
  /** Reserved: include videos when downloading (download deferred). */
  downloadVideo: boolean;
  /** Reserved: include files when downloading (download deferred). */
  downloadFile: boolean;
  /** Include missing voices when downloading (OIDB-resolve + SILK-decode). */
  downloadPtt: boolean;
  /** 下载本地未缓存的装扮资源（关闭时只导出已缓存的部分）。 */
  completeDress?: boolean;
  /** Transcribe locally-found voice clips into a `transcripts.json` (needs a model). */
  transcribeVoice: boolean;
  /**
   * 在线转写：语音转录时优先向 QQ 服务端要文本（需 QQ 在线 + 抓包已 arm），
   * 漏包 / 过期的再用本地模型补全。缺省关闭。
   */
  onlineTranscribe?: boolean;
  voicePriority?: 'local' | 'qq';
  /** 在线转写的并发请求数（默认 5）。 */
  onlineConcurrency?: number;
  /**
   * 图片文字识别（自动 OCR）：把图片里的文字识别出来，写进 bundle 的 `ocr.json`
   * （逐行文字 + 像素坐标框），并把消息文件里的 `[图片: 名字]` 锚点回写成文字。
   * 在线 QQ 在线时可以直接用服务端的图片 OCR，否则用设置里下好的本地识别模型。
   */
  ocrImages?: boolean;
  /**
   * 在线识别：识别图片时优先把图交给 QQ 服务端（OIDB 0xe07_0），没拿到的回退本地
   * 模型。前提是 QQ 在线且有发包物料；不开启就是纯本地识别。
   */
  onlineOcr?: boolean;
  ocrPriority?: 'local' | 'qq';
  /** 在线识别的并发请求数（默认 5）。 */
  onlineOcrConcurrency?: number;
  /**
   * 预筛选：识别之前先跑一遍超轻量检测模型，把没有文字的图（风景 / 人像）甩掉。
   * 由渲染层按「筛图模型下好了没」传进来；缺省 = 不筛（每张图都送给识别模型）。
   */
  ocrPrefilter?: boolean;
}

export interface ExportTask {
  useRecordedSenderName?: boolean;
  display?: import('../../common/task_display').TaskDisplay;
  scheduleName?: string;
  databaseRecovery?: DatabaseRecoveryRequest;
  databaseRecoveryRecords?: DatabaseRecoveryRecord[];
  workBundleId?: string;
  networkClientId?: string;
  networkPaused?: boolean;
  networkOverride?: boolean;
  /** 自动调度等后台任务保留记录，但不在创建时展开任务列表。 */
  autoOpenTaskList?: boolean;
  /** 由保存原页展示，直到交给统一任务列表。 */
  foreground?: boolean;
  foregroundBrowserOutput?: boolean;
  content?: ExportContentPolicy;
  completeAvatar?: boolean;
  resourceArchive?: ArchiveOptions;
  profile?: ExportProfile;
  incrementalSupport?: boolean;
  archiveId?: string;
  resourceOnly?: boolean;
  scanId?: string;
  scanStartedAt?: number;
  extra?: import('../../common/export_content').ExportExtraOptions;
  archiveTargets?: Partial<Record<'json' | 'jsonl' | 'jsonl.gz', string>>;
  domainUpdate?: DomainArchiveTarget;
  archivePublished?: boolean;
  publishedOutputs?: Record<string, string>;
  includeIntegrityReport?: boolean;
  /** 独立资源任务；仅声明了 resume 请求的执行器可以在重启后重建。 */
  resource?: {
    source?: ExportResourceSource;
    /** 保存显式选中的文件或媒体。 */
    saveSelection?: boolean;
    resume?: ResumableResourceRequest;
    stagedInput?: true;
    fileNameFromResult?: boolean;
    networkTransfer?: { batch?: boolean; bytes?: number };
    kind:
      | 'group-albums'
      | 'group-files'
      | 'database'
      | 'assistant-artifact'
      | 'market-image'
      | 'mail-attachment'
      | 'mail-messages'
      | 'decoration'
      | 'qzone-albums'
      | 'favorite-emoji'
      | 'annual-report'
      | 'analytics-report'
      | 'persona-bot'
      | 'composition'
      | 'media';
    failed?: number;
    output?: Extract<ExportOutputShape, { kind: 'file' }>;
    cacheDirectory?: string;
    directDownload?: boolean;
    /** 原始资源身份，用于从消息定位已保存的文件，不能仅按同名文件匹配。 */
    sourceKey?: string;
    /** 跨入口复用已保存文件的稳定标识（群文件 ID、文件 token、内容哈希等）。 */
    fileKeys?: string[];
    /** 单文件成品落盘时的字节数，用于复核本机文件未被改写。 */
    savedSize?: number;
    /** 仅保留进度关联用的短标识，字节计数不随任务持久化。 */
    transferTargets?: string[];
  };
  save?: ExportSaveState;
  directOutput?: DirectOutput;
  journalPath?: string;
  outputDirectory?: string;
  skippedStages?: StageKey[];
  /** 用户跳过前的原选项随任务持久化，完成后补传时恢复。 */
  skippedStageOptions?: Pick<ExportTask, 'media' | 'dress' | 'exportAvatar'>;
  partialReady?: boolean;
  outputHashes?: Record<string, string>;
  baselineDirectory?: string;
  mergeWarnings?: ReturnType<MessageJournal['mergeWarnings']>;
  resumeBinding?: { source: string; options: string; roaming?: string };
  formatCheckpoints?: Record<
    string,
    { sha256: string; result: ExportResult; senders: string[]; faces: string[] }
  >;
  sourceChanged?: boolean;
  backfillSummary?: import('./msg_backfill').MessageBackfillSummary;
  sequenceCoverage?: ReturnType<typeof sequenceCoverage>;
  reportVersion?: 1;
  reportPath?: string;
  reportHtmlPath?: string;
  messageCoverage?: MessageCoverage;
  formatCounts?: Record<string, number>;
  id: string;
  kind: ConvKind;
  conv: string; // groupCode or peerUid
  name: string;
  format: ExportFormat;
  /** 多格式导出（同一次任务写多个文件进同一 bundle；缺省 = [format]）。 */
  formats?: ExportFormat[];
  status: TaskStatus;
  progress: number; // 0-100 (the active stage's percent, for a coarse summary)
  current: number; // messages exported
  total: number; // total messages (estimate)
  error?: string;
  filePath?: string; // message file path when completed
  /** True when sender avatars were requested. */
  exportAvatar?: boolean;
  /** ChatLab interchange format (json/jsonl carry ChatLab structure, not raw). */
  chatlab?: boolean;
  /** 好友 QQ 空间说说导出（`conv` = 好友 uin；走独立的 Web 拉取流水线）。 */
  qzone?: boolean;
  qzonePosts?: boolean;
  qzoneAlbums?: boolean;
  qzoneTids?: string[];
  /** 好友空间导出：按 tid 补全评论 / 点赞（空间动态页 HTML 解析，best-effort）。 */
  qzoneInteractions?: boolean;
  /** 名单导出（好友 / 群成员 / 群聊目录）；只有 group 时 conv 为单个群号。 */
  contacts?: ContactsExportSelection;
  /** 收藏导出（QQ 收藏；走独立的收藏库拉取流水线）。`kinds` 为空 = 全部类型。 */
  collection?: { kinds?: string[]; cids?: string[] };
  /** 导出装扮资源（气泡 / 字体 / 挂件，只导出会话实际用到的款）。 */
  dress?: DressExportKinds;
  /** 商城表情批量下载（`conv` 占位为 'marketpack'；走独立的解密下载流水线）。
   *  每套包一个以包名命名的子文件夹，内含解密后的 GIF。 */
  marketpack?: { packs: MarketPackDownloadItem[] };
  /** 导出表情包（`conv` 占位为 'emojipack'；走独立的表情导出流水线）。
   *  产物 = bundle 下的「我的表情 / 收到的表情」子目录。 */
  emojipack?: { scopes: EmojiPackScope[]; format?: EmojiPackFormat };
  /** Media export options, when 导出媒体 is on. */
  media?: MediaExportOptions;
  /** Inclusive send-time window for this export, if narrowed from 全部时间. */
  range?: ExportTimeRange;
  filter?: MessageFilter;
  /** 频道私聊导出任务（kind 仍为 'c2c'，conv = peerTinyId，消息源走 guild_msg.db）。 */
  guild?: GuildExportTaskMeta;
  /** 确认时复制的本地生成记录，不通过 QQ 消息管线回读。 */
  generated?: GeneratedContentSnapshot;
  generatedResourceCache?: GeneratedResourceCache[];
  generatedResourceReport?: GeneratedResourceManifest;
  /** Bundle folder (message file + avatars/ + media/) when avatars or media are on. */
  bundleDir?: string;
  /** Number of avatars written, when avatars were exported. */
  avatarCount?: number;
  /** Per-stage progress; the renderer shows one bar per entry. */
  stages: TaskStage[];
  createdAt: number;
  updatedAt: number;
}

export interface TaskProgress {
  taskId: string;
  status: TaskStatus;
  progress: number;
  current: number;
  message: string;
  /** 一次性提示（如「可能被限流」），前端收到后 toast。 */
  notice?: string;
}

export interface ResourceExportSummary {
  onPublished?(directory: string, taskId: string): void;
  metadata?: ResourceDirectoryEntry[];
  fileName?: string;
  fileKeys?: string[];
  fileSize?: number;
  total: number;
  ok: number;
  failed: Array<{ fileName: string; error: string }>;
  /** 文件生成成功与包内条目完整性分别计数；不放宽单文件发布校验。 */
  contents?: {
    total: number;
    ok: number;
    failed: Array<{ fileName: string; error: string }>;
  };
}

export type ExportMessageSource = {
  kind: 'conversation';
  conversationKind: 'c2c' | 'group';
  conv: string;
  msgId: string;
  seq?: string;
};

type AlbumExportSource =
  | { kind: 'group-album'; groupCode: string; albumId?: string }
  | { kind: 'qzone-album'; uin: string; topicId?: string };

export type ExportResourceSource =
  | ExportMessageSource
  | { kind: 'group-files'; groupCode: string; fileId?: string; folderId?: string }
  | AlbumExportSource
  | { kind: 'album-selection'; albums: AlbumExportSource[] }
  | { kind: 'qzone-videos'; uin: string; tid?: string }
  | { kind: 'mail'; mailId: string };

function resourceSource(request?: ResumableResourceRequest): ExportResourceSource | undefined {
  switch (request?.type) {
    case 'media-file':
      return request.source.kind === 'group-file'
        ? {
            kind: 'group-files',
            groupCode: request.source.groupCode,
            fileId: request.source.fileId,
            folderId: request.source.folderId,
          }
        : undefined;
    case 'group-files':
      return {
        kind: 'group-files',
        groupCode: request.groupCode,
        fileId: request.files?.length === 1 ? request.files[0]?.fileId : undefined,
      };
    case 'group-albums':
      return {
        kind: 'group-album',
        groupCode: request.groupCode,
        albumId: request.albums.length === 1 ? request.albums[0]?.id : undefined,
      };
    case 'qzone-album-media':
      return { kind: 'qzone-album', uin: request.hostUin, topicId: request.topicId };
    case 'qzone-albums':
      return {
        kind: 'qzone-album',
        uin: request.hostUin,
        topicId: request.albums.length === 1 ? request.albums[0]?.id : undefined,
      };
    case 'album-references': {
      const albums = new Map<string, AlbumExportSource>();
      for (const item of request.items) {
        const source =
          'groupCode' in item
            ? { kind: 'group-album' as const, groupCode: item.groupCode, albumId: item.albumId }
            : { kind: 'qzone-album' as const, uin: item.uin, topicId: item.albumId };
        albums.set(JSON.stringify(source), source);
      }
      const sources = [...albums.values()];
      return sources.length === 1
        ? sources[0]
        : sources.length > 1
          ? { kind: 'album-selection', albums: sources }
          : undefined;
    }
    case 'qzone-videos':
      return { kind: 'qzone-videos', uin: request.hostUin };
    case 'mail-attachment':
      return { kind: 'mail', mailId: request.mailId };
  }
}

export type ResumableResourceRequest =
  | { type: 'favorite-emoji' }
  | { type: 'assistant-artifact'; id: string; name: string; fileName: string }
  | { type: 'database'; mode: 'safe' | 'fast'; items: Array<{ dbPath: string; name: string }> }
  | { type: 'annual-report'; extension: 'html' | 'pdf' | 'png'; fileName: string }
  | { type: 'analytics-report'; fileName: string }
  | { type: 'composition' }
  | { type: 'persona-bot'; personaId: string }
  | { type: 'decoration'; fileName: string }
  | {
      type: 'qzone-videos';
      hostUin: string;
      items: Array<{ id: string; name: string; video: boolean }>;
      fileName?: string;
    }
  | {
      type: 'dress-download';
      kind: 'bubble' | 'font' | 'widget' | 'callbg';
      items: Array<{ itemId: number; name: string; video?: boolean }>;
      bundleName: string;
    }
  | { type: 'market-image'; packId: string; hash: string; name: string; fileName: string }
  | {
      type: 'mail-attachment';
      mailId: string;
      sourceKey: string;
      name: string;
      size: number;
      big: boolean;
      fileName: string;
    }
  | {
      type: 'qzone-album-media';
      hostUin: string;
      topicId: string;
      items: Array<{ key: string; name?: string; isVideo: boolean }>;
      fileName?: string;
    }
  | {
      type: 'media-file';
      source:
        | {
            kind: 'group-file';
            groupCode: string;
            fileId: string;
            fileName: string;
            busId?: number;
            folderId?: string;
          }
        | {
            kind: 'chat-file';
            msgId: string;
            name?: string;
            conv?: string;
            token?: string;
            fwdMsgId?: string;
            fwdKind?: ForwardCacheKind;
            fwdResId?: string;
          }
        | { kind: 'url'; url: string; name?: string };
      fileName: string;
    }
  | {
      type: 'group-files';
      groupCode: string;
      files?: Array<{ fileId: string; fileName: string; busId?: number; path?: string[] }>;
      concurrency?: number;
    }
  | {
      type: 'group-albums';
      groupCode: string;
      albums: ResourceAlbumSelection[];
      concurrency?: number;
    }
  | { type: 'qzone-albums'; hostUin: string; albums: ResourceAlbumSelection[] }
  | {
      type: 'album-references';
      items: Array<
        | {
            kind: 'group-album' | 'group-photo';
            groupCode: string;
            albumId: string;
            mediaKey?: string;
            name?: string;
          }
        | {
            kind: 'qzone-album' | 'qzone-photo';
            uin: string;
            albumId: string;
            mediaKey?: string;
            name?: string;
          }
      >;
    }
  | {
      type: 'mail';
      ids: string[] | null;
      filter?: MailExportFilter;
      expandThreads?: boolean;
      archive?: MailArchiveOptions;
    };

type ResourceAlbumSelection = { id: string; title?: string; mediaKeys?: string[] };

function resourceResumeKind(request: ResumableResourceRequest) {
  if (request.type === 'qzone-videos') return 'media';
  if (request.type === 'dress-download') return 'decoration';
  if (request.type === 'mail') return 'mail-messages';
  if (request.type === 'qzone-album-media') return 'qzone-albums';
  if (request.type === 'media-file') return 'media';
  if (request.type === 'album-references')
    return request.items.every((item) => item.kind.startsWith('qzone-'))
      ? 'qzone-albums'
      : 'group-albums';
  return request.type;
}

export interface ResourceExportRunContext {
  checkpoint?: ExportCheckpoint;
  stagedInput?: Buffer;
  archive?: ArchiveOptions;
  directory: string;
  signal: AbortSignal;
  progress(current: number, total: number): void;
  transferProgress?(received: number, total?: number, item?: string): void;
  transferItemFinished?(item: string, success: boolean): void;
}

interface TransferBytes {
  received: number;
  total?: number;
}
interface ResourceTransfer {
  bytes: TransferBytes;
  files: Map<string, TransferBytes>;
  completedBytes: number;
  completedKnown: number;
}

function tracksResourceTransfer(task: ExportTask): boolean {
  const kind = task.resource?.kind;
  return (
    Boolean(task.resource?.transferTargets?.length) ||
    kind === 'media' ||
    kind === 'group-files' ||
    kind === 'group-albums' ||
    kind === 'mail-attachment' ||
    kind === 'qzone-albums'
  );
}

/** 任务列表 wire 视图：ExportTask + 内存日志（不持久化，重启后清空）。 */
export interface ExportTaskView
  extends Omit<ExportTask, 'generated' | 'generatedResourceCache' | 'generatedResourceReport'> {
  generatedResources?: { total: number; copied: number; missing: number };
  generated?: Omit<GeneratedContentSnapshot, 'messages'> & { messageCount: number };
  logs: TaskLogLine[];
  canResume: boolean;
  canPause: boolean;
  canIncremental?: boolean;
  canFinalize?: boolean;
  isFinalizing: boolean;
  resumeMode?: 'checkpoint' | 'restart';
}

/** Main-process dependencies injected for media export (silk-wasm lives in the app). */
export interface MediaDeps {
  resumeResource?: (
    request: ResumableResourceRequest,
    context: ResourceExportRunContext,
  ) => Promise<ResourceExportSummary>;
  exportAccountUin?: string;
  fetchForward?: (resId: string) => Promise<import('../forward').FetchedForwardRecord[]>;
  exportSavePolicy?: () => ExportSavePolicy;
  resolveSaveDirectory?: (directory: string) => string;
  avatarCache?: AvatarCacheService;
  avatarLocal?: (
    uin: string,
    variant: 'big' | 'small',
  ) => Promise<import('../avatar_resource').AvatarLocalFile | null>;
  mediaDownload?: MediaDownloadService;
  /** OIDB-backed video / file download URL resolver (needs online QQ). */
  mediaUrl?: MediaUrlService;
  /** Absolute media base dirs for the open account (`…/<uin>/nt_qq/nt_data/*`). */
  accountDir?: string;
  /** Account built-in system-emoji resource dir (platform.emojiResourceDir), for HTML face images. */
  emojiDir?: string | null;
  /**
   * Pre-resolved `nt_data` directory for the open account. Preferred over
   * `accountDir` because the platform already knows the per-OS account layout
   * (linux's hashed `nt_qq_<hash>/nt_data` has no `nt_qq` middle segment).
   * When set, media scanning uses this directly; `accountDir` is the fallback.
   */
  ntDataDir?: string;
  /** SILK → WAV decode (writes to a given path). Injected from the app. */
  decodeSilk?: DecodeSilk;
  /** SILK voice → text transcription (native engine; injected from the app). */
  transcribe?: TranscribeVoiceFn;
  voiceModelReady?: () => boolean;
  /**
   * 在线转写（QQ 服务端 ASR）—— 由 app 注入：native 发包 + 网卡抓 push。
   * 抓包会话需在导出前先 arm；不可用时抛错，转写阶段自动回退本地模型。
   */
  onlineTranscribe?: OnlineTranscribeFn;
  /**
   * 本地 OCR 识别引擎（原生 onnxruntime，住在 app 侧）：输入本机图片路径，
   * 输出逐行文字 + 像素坐标框。`@weq/service` 保持零原生，同语音那条线的分工。
   */
  ocrLocal?: OcrImageFn;
  /**
   * 筛图引擎（超轻量检测模型，同样由 app 注入）：批量识别之前先判断「这张图里有没有
   * 文字」，把风景 / 人像这类直接甩掉。缺省 = 不筛（全部送识别）。
   */
  ocrFilter?: OcrFilterFn;
  /** 宿主的全局非手动 OCR 策略；不由旧任务或调用端参数覆盖。 */
  ocrPrefilterEnabled?: () => boolean;
  /**
   * 在线图片 OCR（OIDB 0xe07_0）—— 由 app 注入；服务端自己去取图，所以本机没有
   * 该图也能识别（前提是 CDN 直链还没过期）。并发 / 连续失败放弃由导出阶段控制。
   */
  onlineOcr?: OcrOnlineImageFn;
  /**
   * 识别结果缓存（`userConfig.cacheDir('ocr')`）—— 与灯箱 / MCP 共用的一份。
   * 命中的图整条流水线都不用跑；过期图（CDN 失效 + 本机没本体）只有它还能出文字。
   */
  ocrCache?: OcrResultCache;
  /**
   * 当前筛图模型 id 的取值函数 —— 只给缓存分格用（换了模型旧结论自动失效）。
   * 用函数而不是字符串：任务跑的中途也能换模型。
   */
  ocrFilterModelId?: () => string | null;
  /** ChatLab name / role / profile resolvers (account-side; injected from the app). */
  chatlab?: ChatlabDeps;
  /** 频道私聊（guild direct）导出源——guild_msg.db / guild1.db，由 app 注入。 */
  guildDirect?: GuildDirectService;
  /** QQ 空间说说拉取能力（Web CGI；需在线 QQ，由 app 注入）。 */
  qzone?: QzoneExportDeps;
  /** 联系人（好友 / 群成员）资料库拉取能力（由 app 注入）。 */
  contacts?: ContactsExportDeps;
  /** 收藏（QQ 收藏）拉取能力（由 app 注入；返回已拍平的行）。 */
  collection?: CollectionExportDeps;
  /** 装扮安装/解析服务（本地 bundle → nt_helper → protocol），导出装扮阶段用。 */
  dressInstall?: DressService;
  /** 商城表情解密下载能力（由 app 注入，桥接 EmojiService）。 */
  marketpack?: MarketPackDeps;
  /** 导出表情包能力（由 app 注入，桥接 EmojiService + 平台表情目录）。 */
  emojipack?: EmojiPackDeps;
  /** 当前账号生成资源的既有句柄解析器；只读本地，不调用模型或隐式下载。 */
  generatedResource?: (
    ref: GeneratedResourceReference,
  ) => GeneratedResourceSource | null | Promise<GeneratedResourceSource | null>;
  /**
   * 商城表情「单张贴图」解析（桥接 EmojiService.getMarketFace）：返回该贴图的
   * 本地解密路径（weq 缓存 → QQ 本地缓存 → CDN 明文 GIF/PNG）。HTML 导出把
   * 会话里用到的商城表情也归类进「QQ系统表情」资源、复制进 bundle 时用它解析。
   */
  marketFace?: (pack: string, hash: string, localOnly?: boolean) => Promise<string | null>;
  marketFaceVariants?: (pack: string, hash: string) => Promise<string[]>;
  /** 消息补全能力（由 app 注入，桥接聊天页 GapHistoryService：缓存+拉取共用）。 */
  messageBackfill?: MessageBackfillDeps;
  /** 漫游缓存元素回退（缺失消息补全的消息不在本地 msg 表，导出下载用它定位媒体元素）。 */
  gapHistory?: Pick<GapHistoryService, 'findMediaElement'>;
}

function foregroundOutputPending(task: ExportTask): boolean {
  return (
    task.foregroundBrowserOutput ??
    (!task.save || task.save.status === 'pending' || task.save.status === 'saving')
  );
}

export class ExportTaskManager extends EventEmitter {
  private journals = new Map<string, MessageJournal>();
  private resourceMetadata = new Map<string, Map<string, ResourceDirectoryEntry>>();
  private finalizing = new Set<string>();
  private startedAt = Date.now();
  private filteredSources = new Map<string, MsgService>();
  private databaseRecoveryGates = new Map<string, DatabaseRecoveryGate>();
  private queueReleases = new Map<string, () => void>();
  private executions = new Map<string, Promise<void>>();
  private tasks = new Map<string, ExportTask>();
  private readonly resourceTransfers = new Map<ExportTask, ResourceTransfer>();
  private readonly saveTransfers = new Map<string, ExportSaveProgress>();
  private readonly transferListeners = new Set<() => void>();
  private abortControllers = new Map<string, AbortController>();
  /** 任务日志（内存环形缓冲，不随 export_tasks.json 持久化）。 */
  private taskLogs = new Map<string, TaskLogLine[]>();
  /** 频道私聊导出任务的消息源缓存（taskId → guild_msg.db 适配源）。 */
  private guildSources = new Map<string, GuildMsgSource>();
  /**
   * 全局任务执行队列（并发 1）：同一时刻只跑一个任务。多会话同时导出时，
   * 后面的任务排队，避免 A 任务的补全还没拉完、B 任务的装扮/消息/媒体已经
   * 开工（既让「补全永远第一步」在全局成立，也避免并发轰炸 QQ 服务端）。
   */
  private queue: Promise<void> = Promise.resolve();
  private persistPath: string;
  private outputSaves = new Map<string, Promise<string>>();
  private networkRunners = new Map<string, () => Promise<void>>();

  private checkpoint(task: ExportTask, signal?: AbortSignal): ExportCheckpoint {
    return new ExportCheckpoint(
      join(this.cacheDir, `resume-${task.id}-${task.scanId ?? 'initial'}`),
      signal,
    );
  }

  private resumableResource(task: ExportTask): boolean {
    return Boolean(
      task.resource?.resume && (this.networkRunners.has(task.id) || this.deps.resumeResource),
    );
  }

  private resourceInputPath(id: string) {
    if (!/^resource-[a-f0-9-]{36}$/i.test(id)) throw new Error('资源任务标识无效。');
    return join(this.cacheDir, '.resource-inputs', id);
  }

  private resumableBundle(task: ExportTask): AtomicExportBundle {
    task.workBundleId ??= task.domainUpdate
      ? `${task.id}-${task.scanId}`
      : task.generated && task.bundleDir
        ? `${task.id}-retry-${randomUUID()}`
        : task.id;
    this.saveTasks();
    return createAtomicExportBundle(this.cacheDir, task.workBundleId, true);
  }

  private clearResumeState(task: ExportTask): void {
    try {
      rmSync(this.checkpoint(task).directory, { recursive: true, force: true });
      if (task.status === 'cancelled') {
        for (const id of new Set([task.id, task.workBundleId ?? `${task.id}-${task.scanId}`]))
          rmSync(join(this.cacheDir, `.bundle-${id}.partial`), { recursive: true, force: true });
        this.clearDirectDownloadStage(task);
      }
    } catch {
      this.log(task.id, 'task', '导出已结束，续作缓存清理未完成；删除任务时将重试。', 'warn');
    }
  }

  private releaseTask(task: ExportTask): void {
    delete task.databaseRecovery;
    this.databaseRecoveryGates.delete(task.id);
    this.abortControllers.delete(task.id);
    this.finalizing.delete(task.id);
    if (task.status === 'completed' || task.status === 'cancelled') this.clearResumeState(task);
  }

  private directDownloadTarget(task: ExportTask): string | undefined {
    const path = task.save?.policy.filePath;
    if (!task.resource?.directDownload || !path) return undefined;
    const root = dirname(path);
    if (!lstatSync(root).isDirectory()) throw new Error('保存目录不可用，请重新选择。');
    return join(realpathSync(this.deps.resolveSaveDirectory?.(root) ?? root), basename(path));
  }

  private clearDirectDownloadStage(task: ExportTask): void {
    const target = this.directDownloadTarget(task);
    if (target)
      rmSync(join(dirname(target), `.bundle-${task.id}.partial`), { recursive: true, force: true });
  }

  constructor(
    private msgs: MsgService,
    private cacheDir: string,
    /** Main-process deps for avatar / media export (optional — plain exports need none). */
    private deps: MediaDeps = {},
  ) {
    super();
    this.persistPath = join(cacheDir, 'export_tasks.json');
    this.loadTasks();
    const weak = new WeakRef(this);
    const unwatch = watchTransferPolicy(() => {
      const owner = weak.deref();
      if (owner) owner.applyNetworkPolicy();
      else unwatch();
    });
    queueMicrotask(() => {
      for (const task of this.tasks.values()) {
        if (task.status === 'completed' && task.save?.status === 'pending')
          void this.saveTaskOutput(task.id).catch(() => undefined);
      }
    });
  }

  private loadTasks(): void {
    if (!existsSync(this.persistPath)) return;
    try {
      // A `writeFileSync('w')` truncates before writing, so a process killed
      // mid-save leaves a 0-byte / partial file. Treat empty content as "no
      // tasks" instead of throwing on `JSON.parse('')`.
      const raw = readFileSync(this.persistPath, 'utf-8').trim();
      if (!raw) return;
      const data = JSON.parse(raw) as ExportTask[];
      for (const t of data) {
        // 等待中的 Promise 和本次任务授权不能跨进程恢复。
        delete t.databaseRecovery;
        if (!supportsExportReport(t)) {
          delete t.reportVersion;
          delete t.reportPath;
          delete t.reportHtmlPath;
        }
        // 旧任务只保留产物，不延续已经移除的保存策略或自动写入未知位置。
        if (t.save && !['before', 'preset'].includes(t.save.policy.mode)) {
          t.save = {
            ...t.save,
            policy: { mode: 'before' },
            status: t.save.status === 'saved' ? 'saved' : 'interrupted',
            error: t.save.status === 'saved' ? undefined : '请重新选择保存位置。',
          };
        }
        t.networkOverride = false;
        const incomplete =
          t.status === 'running' || t.status === 'pending' || t.status === 'paused';
        if (t.status === 'running' || t.status === 'pending') {
          t.status = 'paused'; // crashed or queued tasks require explicit continuation
        }
        if (t.status === 'paused' && t.resource && !t.resource.resume) {
          t.status = 'failed';
          t.error = '上次资源处理已中断，原来源无法重新定位，请回到发起处重新选择。';
        }
        // 进程退出后没有原页接管未结束的保存。
        if (
          t.foreground &&
          (incomplete || (t.status === 'completed' && foregroundOutputPending(t)))
        )
          t.foreground = false;
        if (!Array.isArray(t.stages)) t.stages = []; // back-compat with pre-stages tasks
        if (t.save?.status === 'saving') {
          t.save.status = 'interrupted';
          t.save.error = '上次保存被中断；导出结果仍保留，请明确重试保存。';
        }
        this.tasks.set(t.id, t);
      }
    } catch (e) {
      console.error('[ExportTaskManager] failed to load tasks:', e);
    }
  }

  private saveTasks(): boolean {
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      for (const task of this.tasks.values()) {
        if (supportsExportReport(task) && task.createdAt >= this.startedAt) task.reportVersion = 1;
        if (
          task.journalPath &&
          ['completed', 'paused'].includes(task.status) &&
          !this.abortControllers.has(task.id) &&
          !this.finalizing.has(task.id) &&
          existsSync(task.journalPath)
        ) {
          try {
            const manifestPath = join(dirname(task.journalPath), 'baseline.json');
            const manifest = JSON.stringify({
              version: 1,
              owner: this.deps.exportAccountUin ?? '',
              kind: task.kind,
              conv: task.conv,
              name: task.name,
              formats: task.formats ?? [task.format],
              messageCount: task.current,
              range: task.range ?? null,
              selection: messageSelectionHash(task),
              journal: basename(task.journalPath),
              updatedAt: task.updatedAt,
            });
            if (!existsSync(manifestPath) || readFileSync(manifestPath, 'utf8') !== manifest)
              writeFileAtomicSync(manifestPath, manifest);
          } catch (error) {
            console.warn('[ExportTaskManager] baseline manifest unavailable:', error);
          }
        }
        if (
          supportsExportReport(task) &&
          task.reportVersion &&
          ['completed', 'failed', 'cancelled', 'paused'].includes(task.status)
        ) {
          const desiredPath = task.bundleDir
            ? join(task.bundleDir, 'export-report.json')
            : task.filePath
              ? `${task.filePath}.report.json`
              : join(this.cacheDir, `report-${task.id}.json`);
          const externalOutput = Boolean(
            task.directOutput || task.archiveTargets || task.domainUpdate,
          );
          const path =
            externalOutput && !existsSync(dirname(desiredPath))
              ? join(this.cacheDir, `report-${task.id}.json`)
              : desiredPath;
          const report = JSON.stringify(exportReport(task), null, 2);
          const html = exportReportHtml(task);
          try {
            let htmlPath =
              task.reportHtmlPath && dirname(task.reportHtmlPath) === dirname(path)
                ? task.reportHtmlPath
                : join(dirname(path), `${basename(path, '.json')}.html`);
            for (let suffix = 1; existsSync(htmlPath); suffix++) {
              const regular = lstatSync(htmlPath).isFile();
              if (
                regular &&
                (task.reportHtmlPath === htmlPath || readFileSync(htmlPath, 'utf8') === html)
              )
                break;
              htmlPath = join(
                dirname(path),
                `export-report-${sanitizeSegment(task.id, 'task', { maxLen: 96 })}-${suffix}.html`,
              );
            }
            if (!existsSync(path) || readFileSync(path, 'utf8') !== report)
              writeFileAtomicSync(path, report);
            task.reportPath = path;
            if (!existsSync(htmlPath) || readFileSync(htmlPath, 'utf8') !== html)
              writeFileAtomicSync(htmlPath, html);
            task.reportHtmlPath = htmlPath;
          } catch (error) {
            if (!externalOutput) throw error;
            const fallback = join(this.cacheDir, `report-${task.id}.json`);
            writeFileAtomicSync(fallback, report);
            task.reportPath = fallback;
            const fallbackHtml = join(this.cacheDir, `report-${task.id}.html`);
            writeFileAtomicSync(fallbackHtml, html);
            task.reportHtmlPath = fallbackHtml;
          }
        }
      }
      writeFileAtomicSync(this.persistPath, JSON.stringify([...this.tasks.values()], null, 2));
      return true;
    } catch (e) {
      console.error('[ExportTaskManager] failed to save tasks:', e);
      return false;
    }
  }

  /** 排队执行一个任务运行器（并发 1；异常吞掉，由 runXTask 内部 catch 处理）。 */
  private enqueue(run: () => Promise<void>, id: string): void {
    this.queue = this.queue
      .then(() => {
        const task = this.tasks.get(id);
        if (task?.status !== 'pending') return;
        const yielded = this.queueYield(id);
        const execution = networkScope.run(
          {
            clientId: task?.networkClientId,
            restricted: transferRestricted(task?.networkClientId),
            intent: task?.networkOverride ? 'interactive' : 'batch',
            override: task?.networkOverride,
          },
          () => withDatabaseWorkload('bulk', run),
        );
        this.executions.set(id, execution);
        void execution
          .finally(() => {
            this.executions.delete(id);
            this.queueReleases.delete(id);
          })
          .catch(() => undefined);
        return Promise.race([execution, yielded]);
      })
      .catch(() => undefined);
  }

  private queueYield(id: string): Promise<void> {
    return new Promise((resolve) => this.queueReleases.set(id, resolve));
  }

  private networkTask(task: ExportTask): boolean {
    const behavior = transferBehavior();
    const media = task.media;
    const resource = task.resource;
    const network = resource?.networkTransfer;
    return Boolean(
      (behavior.dataSaverPauseBatch &&
        (task.qzone ||
          task.collection ||
          task.marketpack ||
          task.completeAvatar ||
          media?.completeMedia ||
          (media?.completeMessages && task.filter?.messageIds === undefined) ||
          media?.completeDress ||
          media?.onlineTranscribe)) ||
        (network
          ? (network.batch && behavior.dataSaverPauseBatch) ||
            (behavior.dataSaverPauseLarge &&
              (network.bytes ?? 0) >= behavior.dataSaverLargeMiB * 1024 * 1024)
          : behavior.dataSaverPauseBatch &&
            resource &&
            (['group-albums', 'qzone-albums', 'mail-messages'].includes(resource.kind) ||
              (resource.kind === 'group-files' && !resource.output))),
    );
  }

  private deferForNetwork(id: string): boolean {
    const task = this.tasks.get(id);
    if (
      !task ||
      !this.networkTask(task) ||
      task.networkOverride ||
      !transferRestricted(task.networkClientId)
    )
      return false;
    if (task.status === 'running') this.pauseTask(id, true);
    if (task.status === 'pending') task.status = 'paused';
    if (task.status === 'paused') {
      task.networkPaused = true;
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: 'paused',
        progress: task.progress,
        current: task.current,
        message: transferBehavior().dataSaverAutoResume
          ? '省流量模式已暂停，限制解除后自动继续'
          : '省流量模式已暂停，请手动继续',
      });
    }
    return true;
  }

  private applyNetworkPolicy() {
    for (const task of this.tasks.values()) {
      if (
        task.networkPaused &&
        transferBehavior().dataSaverAutoResume &&
        (!this.networkTask(task) || transferCanResume(task.networkClientId))
      ) {
        this.resumeTask(task.id, false, true);
      } else if (
        (task.status === 'running' || task.status === 'pending') &&
        !task.networkOverride
      ) {
        this.deferForNetwork(task.id);
      }
    }
  }

  override emit(event: 'progress', data: TaskProgress): boolean {
    const emitted = super.emit(event, data);
    const task = this.tasks.get(data.taskId);
    if (task && data.status !== 'pending' && data.status !== 'running')
      this.resourceTransfers.delete(task);
    if (data.status === 'completed' && task?.save?.status === 'pending')
      void this.saveTaskOutput(task.id).catch(() => undefined);
    return emitted;
  }

  private registerTask(task: ExportTask, policy?: ExportSavePolicy | null): void {
    task.networkClientId = transferOwner();
    if (policy === null) {
      // 当前设备下载只生成任务缓存，不应用宿主的保存策略。
      this.tasks.set(task.id, task);
      return;
    }
    const resolved = copyExportSavePolicy(
      policy ?? this.deps.exportSavePolicy?.() ?? { mode: 'before' },
    );
    const kind = task.contacts
      ? 'contacts'
      : task.qzone ||
          task.generated ||
          task.collection ||
          task.marketpack ||
          task.emojipack ||
          task.resource
        ? 'bundle'
        : 'messages';
    const output =
      task.resource?.output ??
      (task.emojipack?.format === 'zip'
        ? { kind: 'file' as const, name: task.name, extension: 'zip' }
        : this.getOutputShape({
            kind,
            name: task.name,
            format: task.format,
            formats: task.formats,
            contactScope: task.contacts?.scope,
            exportAvatar: task.exportAvatar,
            media: task.media,
            dress: task.dress,
            content: task.content,
          }));
    if (resolved.filePath) {
      if (output.kind === 'directory') throw new Error('本次结果包含多个文件，请选择保存文件夹。');
    }
    if (resolved.directory && this.deps.resolveSaveDirectory)
      resolved.directory = this.deps.resolveSaveDirectory(resolved.directory);
    if (resolved.directory && output.kind === 'file') {
      resolved.filePath = join(resolved.directory, exportOutputFileName(output, task.id));
      resolved.uniqueFileName = true;
      delete resolved.directory;
    }
    if (resolved.filePath && this.deps.resolveSaveDirectory)
      resolved.filePath = resolved.uniqueFileName
        ? join(
            this.deps.resolveSaveDirectory(dirname(resolved.filePath)),
            basename(resolved.filePath),
          )
        : this.deps.resolveSaveDirectory(resolved.filePath);
    task.save = {
      policy: resolved,
      status: 'pending',
    };
    this.tasks.set(task.id, task);
  }

  private outputCapabilities(): ExportOutputCapabilities {
    return {
      avatar: Boolean(this.deps.avatarCache),
      transcribe: Boolean(this.deps.transcribe),
      ocr: Boolean(this.deps.ocrLocal || this.deps.onlineOcr),
      dress: Boolean(this.deps.dressInstall),
    };
  }

  getOutputShape(plan: ExportOutputPlan) {
    return describeExportOutput(plan, this.outputCapabilities());
  }

  formalArchivePath(id: string): string | undefined {
    const task = this.tasks.get(id);
    if (!task?.archiveId || task.chatlab || !task.outputDirectory) return undefined;
    const formats = task.formats ?? [task.format],
      paths = this.exportFilePaths(task, task.outputDirectory);
    const index = formats.includes('jsonl.gz')
      ? formats.indexOf('jsonl.gz')
      : formats.includes('jsonl')
        ? formats.indexOf('jsonl')
        : formats.indexOf('json');
    return index >= 0 ? paths[index] : undefined;
  }

  /** 保存结果是独立状态；失败不抹掉已经完成的导出，也不清理唯一缓存结果。 */
  async saveTaskOutput(
    taskId: string,
    directory?: string,
    filePath?: string,
    uniqueFileName = false,
  ): Promise<string> {
    const active = this.outputSaves.get(taskId);
    if (active) return active;
    const task = this.tasks.get(taskId);
    if (
      !task ||
      (task.status !== 'completed' && !(task.status === 'paused' && task.partialReady)) ||
      this.abortControllers.has(taskId) ||
      this.finalizing.has(taskId) ||
      (!task.filePath && !task.bundleDir)
    )
      return Promise.reject(new Error('请等待导出或暂停收尾完成后保存现有进度。'));
    if (directory && filePath) throw new Error('保存位置只能选择文件或目录之一。');
    if (uniqueFileName && !filePath) throw new Error('自动文件命名仅支持单文件位置。');
    let selectedFile =
      filePath ?? (directory === undefined ? task.save?.policy.filePath : undefined);
    if (!selectedFile && directory && !task.bundleDir && task.filePath) {
      selectedFile = join(
        directory,
        exportOutputFileName(
          {
            kind: 'file',
            name: task.name,
            extension: fileExtension(task.filePath).slice(1) || task.format,
          },
          task.id,
        ),
      );
    }
    const selected = selectedFile ?? directory ?? task.save?.policy.directory;
    if (!selected) return Promise.reject(new Error('请先选择保存位置。'));
    const unique = Boolean(
      selectedFile &&
        (filePath === undefined
          ? directory !== undefined || task.save?.policy.uniqueFileName
          : uniqueFileName),
    );
    const target = this.deps.resolveSaveDirectory
      ? unique
        ? join(this.deps.resolveSaveDirectory(dirname(selected)), basename(selected))
        : this.deps.resolveSaveDirectory(selected)
      : selected;
    const policy = copyExportSavePolicy({
      mode: 'before',
      ...(selectedFile
        ? { filePath: target, ...(unique ? { uniqueFileName: true } : {}) }
        : { directory: target }),
    });
    const previousPath = task.save?.path;
    const previousSavedAt = task.save?.savedAt;
    task.save = {
      policy: task.save?.policy ?? policy,
      status: 'saving',
      ...(previousPath ? { path: previousPath } : {}),
      ...(previousSavedAt !== undefined ? { savedAt: previousSavedAt } : {}),
    };
    this.saveTasks();
    const write = () =>
      saveExportOutput(task, selectedFile ? { filePath: target, unique } : target, undefined, {
        requireExistingDirectory: true,
        onProgress: (progress) => {
          this.saveTransfers.set(taskId, progress);
          this.resourceTransferChanged();
        },
      });
    const saving = write()
      .then((path) => {
        task.save = {
          policy: task.save?.policy ?? policy,
          status: 'saved',
          path,
          savedAt: Date.now(),
        };
        return path;
      })
      .catch((error: unknown) => {
        task.save = {
          policy: task.save?.policy ?? policy,
          status: 'failed',
          ...(previousPath ? { path: previousPath } : {}),
          ...(previousSavedAt !== undefined ? { savedAt: previousSavedAt } : {}),
          error: error instanceof Error ? error.message : String(error),
        };
        throw error;
      })
      .finally(() => {
        this.outputSaves.delete(taskId);
        this.saveTransfers.delete(taskId);
        this.resourceTransferChanged();
        this.saveTasks();
        super.emit('progress', {
          taskId,
          status: task.status,
          progress: task.progress,
          current: task.current,
          message:
            task.save?.status === 'saved'
              ? '导出结果已保存'
              : '导出已完成，保存失败，可重新选择位置',
        });
      });
    this.outputSaves.set(taskId, saving);
    super.emit('progress', {
      taskId,
      status: task.status,
      progress: task.progress,
      current: task.current,
      message: '正在保存导出结果',
    });
    return saving;
  }

  listTasks(visibleOnly = false): ExportTaskView[] {
    return [...this.tasks.values()]
      .filter((task) => !visibleOnly || !task.foreground)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((task): ExportTaskView => {
        const canResume = this.canResume(task);
        // 列表轮询只投影身份与计数，完整过程和正文留在服务端持久快照中。
        let summary: ExportTaskView['generated'];
        if (task.generated) {
          const { messages, ...metadata } = task.generated;
          summary = { ...metadata, messageCount: messages.length };
        }
        const view = { ...task };
        if (task.resource) {
          view.resource = {
            ...task.resource,
            source: task.resource.source ?? resourceSource(task.resource.resume),
          };
          delete view.resource.resume;
        }
        delete view.generatedResourceCache;
        delete view.generatedResourceReport;
        return {
          ...view,
          display: exportTaskDisplay(task),
          generated: summary,
          ...(task.generatedResourceReport
            ? {
                generatedResources: {
                  total: task.generatedResourceReport.entries.length,
                  copied: task.generatedResourceReport.entries.filter(
                    (entry) => entry.status === 'copied' && entry.offline?.complete !== false,
                  ).length,
                  missing: task.generatedResourceReport.entries.filter(
                    (entry) => entry.status === 'missing' || entry.offline?.complete === false,
                  ).length,
                },
              }
            : {}),
          canResume,
          canPause: !task.resource || Boolean(task.resource.resume),
          canIncremental: this.canIncremental(task),
          canFinalize:
            !task.contacts &&
            !task.generated &&
            !task.qzone &&
            !task.collection &&
            task.status === 'paused' &&
            canResume &&
            Boolean(
              task.journalPath || (task.archiveId && task.incrementalSupport && task.current > 0),
            ),
          isFinalizing: this.isTaskFinalizing(task.id),
          ...(canResume
            ? {
                resumeMode:
                  task.status === 'cancelled' || (task.resource && !task.resource.resume)
                    ? 'restart'
                    : 'checkpoint',
              }
            : {}),
          logs: this.taskLogs.get(task.id) ?? [],
        };
      });
  }

  getTask(id: string): ExportTask | null {
    return this.tasks.get(id) ?? null;
  }

  isTaskFinalizing(id: string): boolean {
    return this.finalizing.has(id);
  }

  backgroundResourceTask(id: string, unfinishedOnly = false): boolean {
    const task = this.tasks.get(id);
    if (!task?.resource || !task.foreground) return false;
    if (
      unfinishedOnly &&
      (task.status === 'cancelled' ||
        task.status === 'failed' ||
        (task.status === 'completed' && !foregroundOutputPending(task)))
    )
      return false;
    const updatedAt = task.updatedAt;
    task.foreground = false;
    task.updatedAt = Date.now();
    if (!this.saveTasks()) {
      task.foreground = true;
      task.updatedAt = updatedAt;
      throw new Error('无法保存后台任务记录，请重试。');
    }
    this.emit('progress', {
      taskId: id,
      status: task.status,
      progress: task.progress,
      current: task.current,
      message: '已交给后台',
    });
    return true;
  }

  browserOutputTaken(id: string) {
    const task = this.tasks.get(id);
    if (!task?.foregroundBrowserOutput) return;
    task.foregroundBrowserOutput = false;
    if (!this.saveTasks()) task.foregroundBrowserOutput = true;
  }

  subscribeResourceTransfers(listener: () => void): () => void {
    this.transferListeners.add(listener);
    return () => this.transferListeners.delete(listener);
  }

  private resourceTransferChanged(): void {
    for (const listener of this.transferListeners) listener();
  }

  private beginResourceTransfer(task: ExportTask): ResourceTransfer {
    const transfer = {
      bytes: { received: 0 },
      files: new Map<string, TransferBytes>(),
      completedBytes: 0,
      completedKnown: 0,
    };
    this.resourceTransfers.set(task, transfer);
    this.resourceTransferChanged();
    return transfer;
  }

  activeSaveTransfers() {
    return this.saveTransfers.entries();
  }

  activeResourceTransfers() {
    return [...this.resourceTransfers.entries()].flatMap(([task, transfer]) => {
      if (task.status !== 'pending' && task.status !== 'running') return [];
      let bytes = transfer.bytes;
      let itemTransfer = false;
      if (task.resource?.kind === 'group-files' && task.total > 0) {
        const files = [...transfer.files.values()];
        if (
          transfer.completedKnown + files.length === task.total &&
          files.every((file) => file.total)
        )
          bytes = files.reduce<{ received: number; total: number }>(
            (sum, file) => ({
              received: sum.received + file.received,
              total: sum.total + file.total!,
            }),
            { received: transfer.completedBytes, total: transfer.completedBytes },
          );
      }
      const activeFiles = transfer.files.size;
      if (bytes.total === undefined && activeFiles) {
        itemTransfer = true;
        bytes =
          activeFiles === 1
            ? (transfer.files.values().next().value ?? bytes)
            : {
                received: [...transfer.files.values()].reduce(
                  (sum, file) => sum + file.received,
                  0,
                ),
              };
      }
      return [
        {
          id: task.id,
          targets: task.resource?.transferTargets,
          status: task.status,
          ...bytes,
          itemTransfer,
          processed: task.current,
          items: task.total,
          files: [...transfer.files].map(([target, progress]) => ({ target, ...progress })),
        },
      ];
    });
  }

  async preflight(opts: {
    kind: 'group' | 'c2c';
    conv: string;
    range?: ExportTimeRange;
    filter?: MessageFilter;
    formats?: ExportFormat[];
    exportMedia?: boolean;
  }) {
    if (opts.range?.start != null && opts.range.end != null && opts.range.start > opts.range.end)
      throw new Error('开始日期不能晚于结束日期。');
    if (
      existsSync(this.cacheDir) &&
      !(await import('node:fs')).statSync(this.cacheDir).isDirectory()
    )
      throw new Error('导出目录被普通文件占用。');
    const { availableBytes } = inspectDestination(this.cacheDir);
    const count = await this.msgs.countConv(opts.kind, opts.conv, {
      startTime: opts.range?.start ?? undefined,
      endTime: opts.range?.end ?? undefined,
    });
    const sample = await this.msgs.browse(
      opts.kind,
      opts.conv,
      { ...opts.filter, start: opts.range?.start ?? undefined, end: opts.range?.end ?? undefined },
      undefined,
      100,
    );
    const bytes = sample.items.reduce(
      (sum, message) =>
        sum + Buffer.byteLength(JSON.stringify(toExportedMessage(message), bigintReplacer)),
      0,
    );
    const matched =
      opts.filter && Object.values(opts.filter).some(Boolean)
        ? sample.hasMore
          ? null
          : sample.items.length
        : count;
    const estimatedBytes =
      matched === null
        ? null
        : Math.ceil(
            (sample.items.length ? bytes / sample.items.length : 0) *
              matched *
              2 *
              (opts.formats?.length || 1),
          );
    return {
      destination: this.cacheDir,
      availableBytes,
      sourceMessages: count,
      matchingMessages: matched,
      matchingLowerBound: sample.items.length,
      estimatedMessageBytes: estimatedBytes,
      estimateBasis:
        'up to 100 matching local messages, serialized JSON bytes with a 2x allowance; excludes media/avatars/dress and new roaming messages',
      mediaBytes: opts.exportMedia ? null : 0,
      spaceWarning: estimatedBytes !== null && estimatedBytes > availableBytes,
    };
  }

  async startTask(opts: {
    useRecordedSenderName?: boolean;
    scheduleName?: string;
    autoOpenTaskList?: boolean;
    extra?: import('../../common/export_content').ExportExtraOptions;
    content?: ExportContentPolicy;
    completeAvatar?: boolean;
    profile?: ExportProfile;
    incrementalSupport?: boolean;
    includeIntegrityReport?: boolean;
    baselineDirectory?: string;
    savePolicy?: ExportSavePolicy;
    kind: ConvKind;
    conv: string;
    name: string;
    format: ExportFormat;
    /** 多格式导出：一次任务产出多个格式文件（媒体 / 头像只带一份）。 */
    formats?: ExportFormat[];
    total: number;
    exportAvatar?: boolean;
    /** ChatLab format (json/jsonl carry ChatLab structure). */
    chatlab?: boolean;
    /** 好友 QQ 空间说说导出（走独立流水线）。 */
    qzone?: boolean;
    qzonePosts?: boolean;
    qzoneAlbums?: boolean;
    qzoneTids?: string[];
    /** 好友空间导出：按 tid 补全评论 / 点赞（需在线 QQ；deps.qzone.fetchInteractions）。 */
    qzoneInteractions?: boolean;
    /** 联系人导出（好友 / 群成员；走独立流水线）。 */
    contacts?: ContactsExportSelection;
    /** 收藏导出（QQ 收藏；走独立流水线）。 */
    collection?: { kinds?: string[]; cids?: string[] };
    /** 导出装扮资源（气泡 / 字体 / 挂件，只导出会话实际用到的款）。 */
    dress?: DressExportKinds;
    media?: MediaExportOptions;
    range?: ExportTimeRange;
    filter?: MessageFilter;
    /** 频道私聊导出：会话身份快照（消息源走 guild_msg.db，无漫游补全）。 */
    guild?: GuildExportTaskMeta;
    generated?: GeneratedContentSnapshot;
  }): Promise<string> {
    if (opts.filter?.forwardTarget && opts.filter.messageIds?.length !== 1)
      throw new Error('聊天记录导出必须锁定一条承载消息，请重新选择卡片。');
    if (opts.filter?.forwardTarget && opts.baselineDirectory)
      throw new Error('聊天记录卡片单独导出，不能合入会话归档。');
    const localMessagesOnly =
      opts.filter?.messageIds !== undefined ||
      Boolean(opts.guild) ||
      opts.kind === 'official' ||
      opts.kind === 'service';
    if (opts.content && !opts.qzone && !opts.contacts && !opts.collection && !opts.generated) {
      const content = normalizeExportContent(opts.content, {}, localMessagesOnly);
      if (!hasExportContent(content)) throw new Error('请至少选择一项导出内容。');
      const flags = exportContentFlags(content);
      opts = {
        ...opts,
        content,
        exportAvatar: flags.exportAvatar,
        completeAvatar: flags.completeAvatar,
        dress: flags.dress,
        media: {
          transcribeVoice: false,
          ...opts.media,
          exportMedia: flags.exportMedia,
          completeMessages: flags.completeMessages,
          completeMedia: flags.completeMedia,
          downloadPtt: flags.downloadPtt,
          downloadVideo: flags.downloadVideo,
          downloadFile: flags.downloadFile,
          mediaKinds: flags.mediaKinds,
          completeDress: flags.completeDress,
          completeDressKinds: flags.completeDressKinds,
        },
      };
    }
    if (localMessagesOnly && opts.media?.completeMessages) {
      opts = { ...opts, media: { ...opts.media, completeMessages: false } };
    }
    const requestedFormats = opts.formats ?? [opts.format];
    if (
      opts.content?.messages === 'none' &&
      requestedFormats.some((format) => format === 'chatlab.json' || format === 'chatlab.jsonl')
    )
      throw new Error('ChatLab 需要导出消息正文，请选择消息正文或移除 ChatLab 格式。');
    const resourceOnly = opts.formats?.length === 0;
    if (opts.chatlab && (opts.formats ?? [opts.format]).includes('jsonl.gz'))
      throw new Error('旧版 ChatLab 模式不支持 JSONL.GZ。');
    if (
      resourceOnly &&
      (!opts.content ||
        !hasExportResources(opts.content) ||
        opts.qzone ||
        opts.contacts ||
        opts.collection ||
        opts.generated)
    )
      throw new Error('请至少选择一种导出格式或资源内容。');
    if (
      opts.content &&
      requiresStructuredExport(opts.content) &&
      (opts.chatlab ||
        !(opts.formats ?? [opts.format]).some(
          (format) => format === 'json' || format === 'jsonl' || format === 'jsonl.gz',
        ))
    )
      throw new Error('所选附加数据需要 WeQ JSON/JSONL，请选择格式或关闭相应附加数据。');
    const structuredFormats = (opts.formats?.length ? opts.formats : [opts.format]).filter(
      (format) => format === 'json' || format === 'jsonl' || format === 'jsonl.gz',
    );
    if (
      Object.values(opts.extra ?? {}).some(Boolean) &&
      (opts.chatlab || !structuredFormats.length)
    )
      throw new Error('所选附加数据需要 WeQ JSON/JSONL，请选择格式或关闭相应附加数据。');
    const archiveSettings = {
      autoOpenTaskList: opts.autoOpenTaskList,
      scanId: randomUUID(),
      scanStartedAt: Date.now(),
      extra: opts.extra ? structuredClone(opts.extra) : undefined,
      profile: 'full',
      incrementalSupport: !opts.chatlab && structuredFormats.length > 0,
      archiveId: randomUUID(),
    } as const;
    // 清洗 conv (uid/uin/groupCode) 以避免 Windows 文件名非法字符（陌生人 uid 含 *）
    const safeConv = sanitizeSegment(opts.conv, 'conversation');
    const id = opts.guild
      ? `guild-${safeConv}-${Date.now()}-${randomUUID().slice(0, 8)}`
      : `${opts.kind}-${safeConv}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const wantMedia = Boolean(opts.media?.exportMedia);
    const wantAvatars = Boolean(opts.exportAvatar);
    const wantTranscribe = Boolean(opts.media?.transcribeVoice);
    const wantOcr = Boolean(opts.media?.ocrImages);
    const wantDress = Boolean(
      opts.dress && (opts.dress.bubble || opts.dress.font || opts.dress.widget),
    );

    if (opts.generated) {
      const formats = [...new Set(opts.formats?.length ? opts.formats : [opts.format])];
      if (
        formats.some((format) => !(GENERATED_EXPORT_FORMATS as readonly string[]).includes(format))
      )
        throw new Error('本地生成对话不支持该导出格式。');
      const snapshot = structuredClone(opts.generated);
      const resources = discoverGeneratedResources(snapshot).map((reference) => ({ reference }));
      const task: ExportTask = {
        ...archiveSettings,
        id,
        kind: opts.kind,
        conv: opts.conv,
        name: opts.name,
        format: formats[0]!,
        formats,
        generated: snapshot,
        generatedResourceCache: resources,
        status: 'pending',
        current: 0,
        progress: 0,
        total: snapshot.messages.length,
        stages: [
          ...(resources.length
            ? [
                {
                  key: 'media' as const,
                  label: '保存生成资源',
                  status: 'pending' as const,
                  current: 0,
                  total: resources.length,
                },
              ]
            : []),
          {
            key: 'message',
            label: '导出本地生成对话',
            status: 'pending',
            current: 0,
            total: snapshot.messages.length,
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.registerTask(task, opts.savePolicy);
      this.log(id, 'task', `任务已创建：本地生成对话「${opts.name}」`);
      this.saveTasks();
      this.enqueue(() => this.runGeneratedTask(id), id);
      return id;
    }

    // 收藏导出是独立流水线（单文件表格产物，无媒体 / 头像），不复用消息流水线。
    if (opts.collection) {
      const colTask: ExportTask = {
        ...archiveSettings,
        id,
        kind: opts.kind,
        conv: opts.conv,
        name: opts.name,
        format: opts.format,
        ...(opts.formats?.length ? { formats: opts.formats } : {}),
        status: 'pending',
        progress: 0,
        current: 0,
        total: opts.total,
        collection: opts.collection,
        stages: [
          { key: 'message', label: '导出收藏', status: 'pending', current: 0, total: opts.total },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.registerTask(colTask, opts.savePolicy);
      this.log(id, 'task', `任务已创建：导出收藏「${opts.name}」（${opts.format}）`);
      this.saveTasks();
      this.enqueue(() => this.runCollectionTask(id), id);
      return id;
    }

    // 联系人导出（好友 / 群成员）是独立流水线（写表 + 可选头像），不复用消息流水线。
    if (opts.contacts) {
      if (opts.contacts.scope === 'groups' && wantAvatars)
        throw new Error('群聊名单导出不支持联系人头像下载。');
      const formats = normaliseContactsFormats(
        opts.formats?.length ? opts.formats : [opts.format],
        opts.contacts.scope !== 'friends',
      );
      const cStages: TaskStage[] = [
        {
          key: 'message',
          label: opts.contacts.scope === 'groups' ? '导出群聊名单' : '导出联系人',
          status: 'pending',
          current: 0,
          total: opts.total,
        },
      ];
      if (wantAvatars)
        cStages.push({ key: 'avatar', label: '下载头像', status: 'pending', current: 0, total: 0 });
      const cTask: ExportTask = {
        ...archiveSettings,
        id,
        kind: opts.kind,
        conv: opts.conv,
        name: opts.name,
        format: formats[0]!,
        formats,
        status: 'pending',
        progress: 0,
        current: 0,
        total: opts.total,
        contacts: structuredClone(opts.contacts),
        exportAvatar: wantAvatars,
        completeAvatar: opts.completeAvatar,
        stages: cStages,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.registerTask(cTask, opts.savePolicy);
      this.log(id, 'task', `任务已创建：导出联系人「${opts.name}」（${opts.format}）`);
      this.saveTasks();
      this.enqueue(() => this.runContactsTask(id), id);
      return id;
    }

    // 好友空间导出是独立的两段式流水线（说说 + 可选配图），不复用消息流水线。
    if (opts.qzone) {
      if (opts.qzonePosts === false && !opts.qzoneAlbums) throw new Error('至少选择说说或相册。');
      const qStages: TaskStage[] = [
        { key: 'message', label: '导出说说', status: 'pending', current: 0, total: opts.total },
      ];
      if (wantMedia)
        qStages.push({ key: 'media', label: '下载媒体', status: 'pending', current: 0, total: 0 });
      if (opts.qzoneAlbums)
        qStages.push({ key: 'file', label: '导出相册', status: 'pending', current: 0, total: 0 });
      const qTask: ExportTask = {
        ...archiveSettings,
        id,
        kind: opts.kind,
        conv: opts.conv,
        name: opts.name,
        format: opts.format,
        ...(opts.formats?.length ? { formats: [...opts.formats] } : {}),
        status: 'pending',
        progress: 0,
        current: 0,
        total: opts.qzoneTids === undefined ? opts.total : new Set(opts.qzoneTids).size,
        qzone: true,
        ...(opts.qzonePosts === false ? { qzonePosts: false } : {}),
        ...(opts.qzoneAlbums ? { qzoneAlbums: true } : {}),
        ...(opts.qzoneTids !== undefined ? { qzoneTids: [...new Set(opts.qzoneTids)] } : {}),
        ...(opts.qzoneInteractions ? { qzoneInteractions: true } : {}),
        ...(opts.media ? { media: structuredClone(opts.media) } : {}),
        ...(opts.range && opts.qzoneTids === undefined ? { range: { ...opts.range } } : {}),
        stages: qStages,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.registerTask(qTask, opts.savePolicy);
      this.log(id, 'task', `任务已创建：导出 QQ 空间「${opts.name}」（${opts.format}）`);
      this.saveTasks();
      this.enqueue(() => this.runQzoneTask(id), id);
      return id;
    }

    // Stage order is the display order. message + 搬运媒体 run first (sequential);
    // the rest (avatar / record / image / video / file / transcribe) run together.
    const stages: TaskStage[] = [
      { key: 'message', label: '导出消息', status: 'pending', current: 0, total: opts.total },
    ];
    // 消息补全必须在所有步骤之前：先把 seq 空窗从服务端拉回漫游缓存，后面导出
    // 的消息 / 媒体扫描才能带上这些补全消息。
    if (opts.media?.completeMessages) {
      stages.unshift({
        key: 'backfill',
        label: '补全缺失消息',
        status: 'pending',
        current: 0,
        total: 0,
      });
    }
    // 装扮导出跑在消息流之前：先扫描「实际用到的款」并把原始资源导出到
    // dress/ 目录，HTML 消息流写入时才能引用清单生成 CSS。
    if (wantDress) {
      // message 永远是最后一个元素，插到它前面。
      stages.splice(stages.length - 1, 0, {
        key: 'dress',
        label: '导出装扮',
        status: 'pending',
        current: 0,
        total: 0,
      });
    }
    if (wantMedia) {
      stages.push({ key: 'media', label: '搬运媒体', status: 'pending', current: 0, total: 0 });
    }
    if (wantAvatars) {
      stages.push({ key: 'avatar', label: '下载头像', status: 'pending', current: 0, total: 0 });
    }
    if (wantMedia) {
      stages.push({ key: 'record', label: '解码语音', status: 'pending', current: 0, total: 0 });
      if (
        opts.media?.completeMedia ||
        opts.media?.downloadVideo ||
        opts.media?.downloadFile ||
        opts.media?.downloadPtt
      ) {
        stages.push({ key: 'image', label: '补全图片', status: 'pending', current: 0, total: 0 });
        stages.push({ key: 'video', label: '补全视频', status: 'pending', current: 0, total: 0 });
        stages.push({ key: 'file', label: '补全文件', status: 'pending', current: 0, total: 0 });
        stages.push({ key: 'ptt', label: '补全语音', status: 'pending', current: 0, total: 0 });
      }
    }
    if (wantTranscribe) {
      stages.push({
        key: 'transcribe',
        label: '语音转写',
        status: 'pending',
        current: 0,
        total: 0,
      });
    }
    // 图片文字识别：先预筛选（只留检测到文字的图），再识别（在线优先 / 本地兜底）。
    // 它只看图片元素，不依赖「导出媒体」的类别勾选，所以单独两个阶段。
    if (wantOcr) {
      stages.push({
        key: 'ocrfilter',
        label: '筛选文字图',
        status: 'pending',
        current: 0,
        total: 0,
      });
      stages.push({
        key: 'ocr',
        label: '图片文字识别',
        status: 'pending',
        current: 0,
        total: 0,
      });
    }
    // QQ 系统表情（小黄脸）：导出消息时收集用到的 faceId，导出后把这些表情图片
    // 复制进 bundle 的 media/face/。由媒体子选项「QQ系统表情」控制（HTML 默认开）。
    if (opts.media?.mediaKinds?.sysface) {
      stages.push({ key: 'sysface', label: '导出表情', status: 'pending', current: 0, total: 0 });
    }
    stages.push({ key: 'finalize', label: '收尾与校验', status: 'pending', current: 0, total: 4 });
    const task: ExportTask = {
      ...archiveSettings,
      content: opts.content ? structuredClone(opts.content) : undefined,
      resourceOnly,
      scheduleName: opts.scheduleName,
      completeAvatar: opts.completeAvatar,
      id,
      kind: opts.kind,
      conv: opts.conv,
      name: opts.name,
      ...(opts.baselineDirectory
        ? {
            baselineDirectory:
              this.deps.resolveSaveDirectory?.(opts.baselineDirectory) ?? opts.baselineDirectory,
          }
        : {}),
      format: opts.format,
      includeIntegrityReport: opts.includeIntegrityReport,
      ...(opts.formats !== undefined ? { formats: [...opts.formats] } : {}),
      status: 'pending',
      progress: 0,
      current: 0,
      total: opts.total,
      exportAvatar: opts.exportAvatar ?? false,
      useRecordedSenderName: opts.kind === 'group' && opts.useRecordedSenderName ? true : undefined,
      ...(opts.chatlab ? { chatlab: true } : {}),
      ...(opts.media ? { media: opts.media } : {}),
      ...(wantDress && opts.dress ? { dress: opts.dress } : {}),
      ...(opts.range ? { range: opts.range } : {}),
      ...(opts.guild ? { guild: opts.guild } : {}),
      ...(opts.filter
        ? {
            filter: {
              ...opts.filter,
              ...(opts.filter.messageIds ? { messageIds: [...opts.filter.messageIds] } : {}),
              ...(opts.filter.forwardTarget
                ? { forwardTarget: structuredClone(opts.filter.forwardTarget) }
                : {}),
            },
          }
        : {}),
      stages,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (task.baselineDirectory && !task.chatlab) {
      task.archiveTargets = await resolveArchiveTargets(
        task.baselineDirectory,
        { kind: task.guild ? 'guild-direct' : task.kind, conv: task.guild?.nodeId ?? task.conv },
        task.formats ?? [task.format],
      );
      if (task.archiveTargets) {
        const selected = Object.values(task.archiveTargets)[0]!;
        const format = Object.entries(task.archiveTargets).find(
          ([, path]) => path === selected,
        )![0] as 'json' | 'jsonl' | 'jsonl.gz';
        task.archiveId = String((await readArchiveHeader(selected, format)).archiveId);
      }
    }
    this.registerTask(task, opts.savePolicy);
    this.log(id, 'task', `任务已创建：导出「${opts.name}」（${opts.format}）`);
    this.saveTasks();
    this.enqueue(() => this.runTask(id), id);
    return id;
  }

  /**
   * 商城表情批量下载：为选中的表情包建一个独立任务（单 `sticker` 阶段），交给
   * {@link runMarketPackTask} 并发解密下载。产物为 bundle 目录，每套一个以包名
   * 命名的子文件夹。返回 taskId。
   */
  async startMarketPackDownload(
    packs: MarketPackDownloadItem[],
    savePolicy?: ExportSavePolicy,
    includeIntegrityReport?: boolean,
  ): Promise<string> {
    const id = `marketpack-${Date.now()}-${randomUUID()}`;
    const task: ExportTask = {
      id,
      kind: 'c2c',
      conv: 'marketpack',
      name: packs.length === 1 ? packs[0]!.name : `商城表情 ${packs.length} 套`,
      format: 'json', // 占位（产物是 GIF 文件夹，非消息文件）；TaskList 只读 bundleDir。
      status: 'pending',
      progress: 0,
      current: 0,
      total: packs.length,
      marketpack: { packs: structuredClone(packs) },
      includeIntegrityReport,
      stages: [{ key: 'sticker', label: '下载表情', status: 'pending', current: 0, total: 0 }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.registerTask(task, savePolicy);
    this.log(id, 'task', `任务已创建：商城表情下载 ${packs.length} 套`);
    this.saveTasks();
    this.networkRunners.set(id, () => this.runMarketPackTask(id));
    this.enqueue(this.networkRunners.get(id)!, id);
    return id;
  }

  /** 独立资源沿用同一个任务管理器；单文件下载只在目标卷上暂存。 */
  async startResourceExport(opts: {
    display?: import('../../common/task_display').TaskDisplay;
    resume?: ResumableResourceRequest;
    stagedInput?: Uint8Array;
    networkTransfer?: { batch?: boolean; bytes?: number };
    archive?: ArchiveOptions;
    name: string;
    includeIntegrityReport?: boolean;
    foreground?: boolean;
    browserOutput?: boolean;
    saveSelection?: boolean;
    kind: NonNullable<ExportTask['resource']>['kind'];
    savePolicy?: ExportSavePolicy;
    output?: Extract<ExportOutputShape, { kind: 'file' }>;
    /** 先选目录，待资源生成后用实际文件名与扩展名保存。 */
    fileNameFromResult?: boolean;
    sourceKey?: string;
    fileKeys?: string[];
    source?: ExportResourceSource;
    transferTarget?: string | readonly string[];
    run(context: ResourceExportRunContext): Promise<ResourceExportSummary>;
    onPublished?(directory: string): void;
  }): Promise<string> {
    const id = `resource-${randomUUID()}`;
    if (opts.resume && resourceResumeKind(opts.resume) !== opts.kind)
      throw new Error('资源续作类型与导出任务不匹配。');
    const output = opts.output ? structuredClone(opts.output) : undefined;
    if (opts.fileNameFromResult && (!output || opts.savePolicy?.filePath))
      throw new Error('自动识别文件格式的下载需要先选择文件夹。');
    if (
      opts.archive?.formats?.length === 0 &&
      Object.values(opts.archive.extra ?? {}).some(Boolean)
    )
      throw new Error('所选附加数据需要 WeQ JSON/JSONL，请选择清单格式或关闭相应附加数据。');
    if (output) exportOutputFileName(output);
    const task: ExportTask = {
      ...(!output
        ? {
            archiveId: randomUUID(),
            profile: opts.archive?.profile ?? 'basic',
            incrementalSupport: opts.archive?.incrementalSupport ?? false,
            resourceArchive: opts.archive,
            extra: opts.archive?.extra ? structuredClone(opts.archive.extra) : undefined,
          }
        : {}),
      id,
      kind: 'c2c',
      conv: opts.kind,
      name: opts.name,
      display: opts.display ? structuredClone(opts.display) : undefined,
      format: opts.archive?.formats?.[0] ?? 'json',
      resource: {
        ...(opts.resume ? { resume: structuredClone(opts.resume) } : {}),
        ...(opts.stagedInput ? { stagedInput: true } : {}),
        ...(opts.fileNameFromResult ? { fileNameFromResult: true } : {}),
        ...(opts.saveSelection ? { saveSelection: true } : {}),
        networkTransfer: opts.networkTransfer,
        source: opts.source ?? resourceSource(opts.resume),
        kind: opts.kind,
        ...(output ? { output } : {}),
        ...(output &&
        !opts.browserOutput &&
        (opts.kind === 'media' || opts.kind === 'mail-attachment')
          ? { directDownload: true }
          : {}),
        ...(opts.sourceKey ? { sourceKey: opts.sourceKey } : {}),
        ...(opts.fileKeys?.length ? { fileKeys: [...new Set(opts.fileKeys.filter(Boolean))] } : {}),
        ...(opts.transferTarget?.length
          ? {
              transferTargets:
                typeof opts.transferTarget === 'string'
                  ? [opts.transferTarget]
                  : [...opts.transferTarget],
            }
          : {}),
      },
      includeIntegrityReport: opts.includeIntegrityReport,
      ...(opts.foreground ? { foreground: true, autoOpenTaskList: false } : {}),
      ...(opts.foreground && opts.browserOutput ? { foregroundBrowserOutput: true } : {}),
      status: 'pending',
      progress: 0,
      current: 0,
      total: 0,
      stages: [
        {
          key: 'file',
          label:
            opts.kind === 'database'
              ? '解密数据库'
              : opts.kind === 'favorite-emoji'
                ? '导出收藏表情'
                : opts.kind === 'persona-bot'
                  ? '打包机器人'
                  : opts.kind === 'composition'
                    ? '导出合成记录'
                    : opts.kind === 'assistant-artifact' ||
                        opts.kind === 'annual-report' ||
                        opts.kind === 'analytics-report'
                      ? '保存报告'
                      : '下载资源',
          status: 'pending',
          current: 0,
          total: 0,
        },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (opts.stagedInput) {
      if (!opts.resume || !opts.stagedInput.length) throw new Error('资源任务缺少可续作的输入。');
      await writeFileAtomic(this.resourceInputPath(id), opts.stagedInput);
    }
    try {
      this.registerTask(task, opts.browserOutput ? null : opts.savePolicy);
    } catch (error) {
      if (opts.stagedInput) rmSync(this.resourceInputPath(id), { force: true });
      throw error;
    }
    this.log(id, 'task', `资源任务已创建：${task.name}`);
    if (tracksResourceTransfer(task)) this.beginResourceTransfer(task);
    this.saveTasks();
    const run = opts.run;
    this.networkRunners.set(id, () =>
      this.runResourceTask(task, run, opts.onPublished, opts.fileNameFromResult),
    );
    this.enqueue(this.networkRunners.get(id)!, id);
    return id;
  }

  private async runResourceTask(
    task: ExportTask,
    run: (context: ResourceExportRunContext) => Promise<ResourceExportSummary>,
    onPublished?: (directory: string) => void,
    fileNameFromResult = false,
  ): Promise<void> {
    if (this.deferForNetwork(task.id)) return;
    if (this.tasks.get(task.id) !== task || task.status !== 'pending') return;
    const abort = new AbortController();
    this.abortControllers.set(task.id, abort);
    task.status = 'running';
    const transfer = tracksResourceTransfer(task) ? this.beginResourceTransfer(task) : undefined;
    const stage = task.stages[0]!;
    stage.status = 'running';
    this.saveTasks();
    let bundle: AtomicExportBundle | undefined;
    try {
      const target = this.directDownloadTarget(task);
      if (target && !task.save?.policy.uniqueFileName && existsSync(target))
        throw new Error('保存位置已有同名文件，请选择其他名称。');
      bundle = createAtomicExportBundle(
        target ? dirname(target) : this.cacheDir,
        task.id,
        Boolean(target || task.resource?.resume),
      );
      const directory = join(bundle.stageDir, 'files');
      mkdirSync(directory, { recursive: true });
      const summary = await run({
        checkpoint: task.resource?.resume ? this.checkpoint(task, abort.signal) : undefined,
        stagedInput: task.resource?.stagedInput
          ? await readFile(this.resourceInputPath(task.id), { signal: abort.signal })
          : undefined,
        archive: {
          ...task.resourceArchive,
          ...(await this.archiveOptions(task)),
          ...(task.resourceArchive?.selection ? { selection: task.resourceArchive.selection } : {}),
        },
        directory,
        signal: abort.signal,
        transferProgress: (received, total, item) => {
          if (!transfer || abort.signal.aborted) return;
          if (item) transfer.files.set(item, { received, total });
          else transfer.bytes = { received, total };
          this.resourceTransferChanged();
        },
        transferItemFinished: (item, success) => {
          const bytes = transfer?.files.get(item);
          if (!transfer || !bytes) return;
          if (success && bytes.total && bytes.total === bytes.received) {
            transfer.completedKnown++;
            transfer.completedBytes += bytes.received;
          }
          transfer.files.delete(item);
          this.resourceTransferChanged();
        },
        progress: (current, total) => {
          if (abort.signal.aborted) return;
          task.current = stage.current = current;
          task.total = stage.total = total;
          task.progress = total ? Math.min(99, Math.floor((current / total) * 100)) : 0;
          task.updatedAt = Date.now();
          this.emit('progress', {
            taskId: task.id,
            status: task.status,
            progress: task.progress,
            current,
            message: `已处理 ${current}/${total}`,
          });
        },
      });
      abort.signal.throwIfAborted();
      for (const counts of [summary, ...(summary.contents ? [summary.contents] : [])])
        if (
          !Number.isSafeInteger(counts.total) ||
          !Number.isSafeInteger(counts.ok) ||
          counts.ok < 0 ||
          counts.total < counts.ok ||
          counts.total !== counts.ok + counts.failed.length
        )
          throw new Error('资源下载计数不完整，未发布结果。');
      const output = task.resource?.output;
      if (summary.contents && !output) throw new Error('包内条目统计只适用于单文件产物。');
      if (output) {
        if (
          summary.total !== 1 ||
          summary.ok !== 1 ||
          summary.failed.length ||
          !summary.fileName ||
          basename(summary.fileName) !== summary.fileName ||
          summary.fileName === '.' ||
          summary.fileName === '..'
        )
          throw new Error(
            summary.failed[0]?.error
              ? `单文件资源生成失败：${summary.failed[0].error}`
              : '单文件资源未成功生成，不能作为完整文件发布。',
          );
        const entries = readdirSync(directory);
        const stagedStat =
          entries.length === 1 && entries[0] === summary.fileName
            ? lstatSync(join(directory, summary.fileName))
            : null;
        if (!stagedStat?.isFile()) throw new Error('单文件资源缺失或包含额外产物，未发布结果。');
        const resolvedSize =
          typeof summary.fileSize === 'number' && Number.isSafeInteger(summary.fileSize)
            ? summary.fileSize
            : stagedStat.size;
        if (resolvedSize >= 0) task.resource!.savedSize = resolvedSize;
        if (summary.fileKeys?.length) {
          task.resource!.fileKeys = [
            ...new Set([...(task.resource!.fileKeys ?? []), ...summary.fileKeys.filter(Boolean)]),
          ];
        }
        if (fileNameFromResult) {
          const actual = this.getOutputShape({
            kind: 'file',
            name: task.name,
            fileName: summary.fileName,
          });
          if (actual.kind !== 'file') throw new Error('资源输出形态无效。');
          const policy = task.save?.policy;
          if (policy?.uniqueFileName && policy.filePath)
            policy.filePath = join(dirname(policy.filePath), exportOutputFileName(actual));
          task.resource!.output = actual;
        }
      } else if (
        task.resource?.kind !== 'mail-messages' &&
        task.resourceArchive?.formats?.length !== 0
      ) {
        await writeResourceDirectoryArchive(
          bundle.stageDir,
          task.format === 'jsonl' || task.format === 'jsonl.gz' ? task.format : 'json',
          {
            ...task.resourceArchive,
            ...(await this.archiveOptions(task)),
            ...(task.resourceArchive?.selection
              ? { selection: task.resourceArchive.selection }
              : {}),
          },
          summary.failed,
          summary.metadata,
          abort.signal,
        );
      }
      if (target && task.save) {
        this.finalizing.add(task.id);
        const path = await publishStagedDownload(
          join(directory, summary.fileName!),
          target,
          Boolean(task.save.policy.uniqueFileName),
          abort.signal,
        );
        task.filePath = path;
        task.save = { policy: task.save.policy, status: 'saved', path, savedAt: Date.now() };
      } else {
        bundle.publish();
        task.resource!.cacheDirectory = bundle.finalDir;
        if (output) task.filePath = join(bundle.finalDir, 'files', summary.fileName!);
        else task.bundleDir = bundle.finalDir;
        onPublished?.(join(bundle.finalDir, 'files'));
        summary.onPublished?.(join(bundle.finalDir, 'files'), task.id);
      }
      const counts = summary.contents ?? summary;
      task.current = stage.current = counts.ok;
      task.total = stage.total = counts.total;
      task.resource!.failed = stage.failed = counts.failed.length;
      stage.failures = counts.failed
        .slice(0, 100)
        .map((item) => ({ stage: 'file', fileName: item.fileName, error: item.error }));
      stage.status = 'completed';
      stage.note = `成功 ${counts.ok} 个，失败 ${counts.failed.length} 个`;
      task.progress = 100;
      task.status = 'completed';
      this.log(task.id, 'file', stage.note, counts.failed.length ? 'warn' : 'info');
      if (target) this.saveTasks();
    } catch (error) {
      if (abort.signal.aborted) {
        if (task.status === 'running') task.status = 'paused';
        stage.status = 'pending';
        task.error =
          this.tasks.get(task.id)?.status === 'cancelled'
            ? undefined
            : task.resource?.resume
              ? '已暂停，已完成的资源会在继续时复用。'
              : '资源处理已中断；尚未生成完整结果，请重新选择资源创建任务。';
      } else {
        task.status = 'failed';
        stage.status = 'failed';
        task.error = error instanceof Error ? error.message : String(error);
        this.log(task.id, 'file', task.error, 'error');
      }
    } finally {
      this.resourceTransfers.delete(task);
      try {
        if (
          (task.resource?.directDownload && task.status === 'completed') ||
          !task.resource?.resume ||
          this.tasks.get(task.id)?.status === 'cancelled'
        )
          bundle?.discard();
      } catch {
        this.log(task.id, 'file', '下载临时文件清理失败，删除任务时将重试。', 'warn');
      }
      this.releaseTask(task);
      task.updatedAt = Date.now();
      if (this.saveTasks() && task.status === 'completed') {
        this.networkRunners.delete(task.id);
        if (task.resource?.resume) this.clearResumeState(task);
        try {
          if (task.resource?.stagedInput) rmSync(this.resourceInputPath(task.id), { force: true });
        } catch {
          this.log(task.id, 'file', '输入快照清理失败，删除任务时将重试。', 'warn');
        }
      }
      this.emit('progress', {
        taskId: task.id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message: task.error ?? stage.note ?? '资源下载已结束',
      });
    }
  }

  /**
   * 导出表情包：把选中的来源（自己的 / 收到的）导出到 bundle 目录下的两个子
   * 目录。自己的表情 = emoji.db 收藏 + 本地 ori + CDN 补全 + 缩略图兜底；收到的
   * 表情 = 扫描本地 emoji-recv + 缩略图补全。走独立的 `emojiscan` /
   * `emojidownload` / `emojiwrite` 三段流水线，返回 taskId。
   */
  async startEmojiPackExport(
    scopes: EmojiPackScope[],
    savePolicy?: ExportSavePolicy,
    format: EmojiPackFormat = 'directory',
    includeIntegrityReport?: boolean,
  ): Promise<string> {
    if (!['directory', 'zip'].includes(format)) throw new Error('不支持的表情包导出格式');
    const wanted =
      scopes.length > 0 ? [...new Set(scopes)] : (['own', 'received'] as EmojiPackScope[]);
    const id = `emojipack-${Date.now()}-${randomUUID()}`;
    const name = wanted.map((s) => scopeLabel(s)).join(' + ');
    const stages: TaskStage[] = [
      { key: 'emojiscan', label: '扫描表情', status: 'pending', current: 0, total: 0 },
    ];
    if (wanted.includes('own')) {
      stages.push({
        key: 'emojidownload',
        label: '补全原图',
        status: 'pending',
        current: 0,
        total: 0,
      });
    }
    stages.push({ key: 'emojiwrite', label: '导出图片', status: 'pending', current: 0, total: 0 });
    if (format === 'zip')
      stages.push({ key: 'emojizip', label: '打包 ZIP', status: 'pending', current: 0, total: 0 });
    const task: ExportTask = {
      id,
      kind: 'c2c',
      conv: 'emojipack',
      includeIntegrityReport,
      name,
      format: 'json', // 占位（产物是图片文件夹，非消息文件）；TaskList 只读 bundleDir。
      status: 'pending',
      progress: 0,
      current: 0,
      total: 0,
      emojipack: { scopes: wanted, format },
      stages,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.registerTask(task, savePolicy);
    this.log(id, 'task', `任务已创建：导出表情包（${name}）`);
    this.saveTasks();
    this.networkRunners.set(id, () => this.runEmojiPackTask(id));
    this.enqueue(this.networkRunners.get(id)!, id);
    return id;
  }

  // ---- stage helpers ----

  private stage(task: ExportTask, key: StageKey): TaskStage | undefined {
    return task.stages.find((s) => s.key === key);
  }

  /** 该任务的导出消息源：guild 任务用 guild_msg.db 适配源，其余用主库 MsgService。 */
  private msgsFor(task: ExportTask): MsgService {
    if (!task.guild) {
      let source = this.filteredSources.get(task.id);
      if (!source) {
        const gate = this.databaseRecoveryFor(task);
        const base = this.msgs.salvage;
        const salvage =
          base && (task.kind === 'group' || task.kind === 'c2c')
            ? {
                ...base,
                binding: { ...base.binding, level: () => 2, beforeSkip: gate.beforeSkip },
                tableSkipped: () => gate.tableSkipped,
                onUnreadable: (error: unknown) =>
                  gate.unreadable(
                    this.msgs.exportDatabasePath(task.kind as 'group' | 'c2c', task.conv),
                    task.kind === 'group' ? 'group_msg_table' : 'c2c_msg_table',
                    error,
                  ),
              }
            : base;
        source =
          typeof this.msgs.withExportFilter === 'function'
            ? this.msgs.withExportFilter(
                task.filter,
                this.abortControllers.get(task.id)?.signal,
                salvage,
              )
            : Object.assign(Object.create(this.msgs) as MsgService, {
                exportFilter: task.filter,
                exportSignal: this.abortControllers.get(task.id)?.signal,
                salvage,
              });
        this.filteredSources.set(task.id, source);
      }
      source.exportJournal = this.journals.get(task.id);
      source.exportFetchForward =
        task.filter?.forwardTarget || task.media?.completeMessages
          ? this.deps.fetchForward
          : undefined;
      return source;
    }
    let src = this.guildSources.get(task.id);
    if (!src) {
      const svc = this.deps.guildDirect;
      if (!svc) throw new Error('频道私聊导出需要注入 guildDirect 服务');
      src = new GuildMsgSource(
        svc,
        task.guild,
        task.filter,
        this.abortControllers.get(task.id)?.signal,
      );
      this.guildSources.set(task.id, src);
    }
    // 适配源只实现 c2c 分支用到的成员子集；按 kind='c2c' 的调用契约使用。
    src.exportJournal = this.journals.get(task.id);
    return src as unknown as MsgService;
  }

  private databaseRecoveryFor(task: ExportTask): DatabaseRecoveryGate {
    let gate = this.databaseRecoveryGates.get(task.id);
    if (!gate) {
      const signal = this.abortControllers.get(task.id)?.signal;
      if (!signal) throw new Error('任务尚未开始读取');
      gate = new DatabaseRecoveryGate(
        signal,
        (request) => {
          task.databaseRecovery = request;
          if (request) this.queueReleases.get(task.id)?.();
          if (!signal.aborted) task.status = request ? 'paused' : 'running';
          task.updatedAt = Date.now();
          this.saveTasks();
          this.emit('progress', {
            taskId: task.id,
            status: task.status,
            progress: task.progress,
            current: task.current,
            message: request ? '数据库读取异常，等待处理' : '继续读取',
          });
        },
        (record) => {
          task.reportVersion = 1;
          task.databaseRecoveryRecords ??= [];
          const records = task.databaseRecoveryRecords;
          if (!records.some((entry) => JSON.stringify(entry) === JSON.stringify(record)))
            records.push(record);
          this.log(
            task.id,
            'message',
            record.kind === 'table'
              ? '本次任务不再读取该表，已有消息保留；结果为部分导出。'
              : `已确认跳过未读键区间：${record.ranges?.map((range) => `(${range.lo}, ${range.hi}]`).join('、')}；结果为部分导出。`,
            'warn',
          );
          this.saveTasks();
        },
        () => Math.max(task.current, this.journals.get(task.id)?.count ?? 0) > 0,
      );
      this.databaseRecoveryGates.set(task.id, gate);
    }
    return gate;
  }

  async resolveDatabaseRecovery(
    id: string,
    requestId: string,
    decision: DatabaseRecoveryDecision,
    skipRemaining = false,
  ): Promise<boolean> {
    const task = this.tasks.get(id);
    if (
      !task?.databaseRecovery ||
      task.databaseRecovery.id !== requestId ||
      task.databaseRecovery.decisionPending
    )
      return false;
    if (decision === 'skip') {
      if (!task.databaseRecovery.canSkip) return false;
      task.databaseRecovery.decisionPending = true;
      this.saveTasks();
      // 等待用户时让出导出队列；继续时重新排队，避免一次恢复多项重任务。
      return new Promise<boolean>((resolve) => {
        this.queue = this.queue
          .then(async () => {
            const yielded = this.queueYield(id);
            const accepted =
              this.databaseRecoveryGates.get(id)?.respond(requestId, decision, skipRemaining) ??
              false;
            resolve(accepted);
            if (accepted) await Promise.race([this.executions.get(id), yielded]);
          })
          .catch(() => {
            resolve(false);
          });
      });
    }
    const accepted =
      this.databaseRecoveryGates.get(id)?.respond(requestId, decision, skipRemaining) ?? false;
    if (accepted) {
      // 修复工具打开前先等写入器结束、消息日志落盘，不能边导出边修复。
      while (this.abortControllers.has(id)) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return accepted;
  }

  /** 结构化导出（json / chatlab / html）的昵称解析：guild 任务覆盖 self / peer 身份。 */
  private senderDeps(task: ExportTask): SenderResolveDeps | undefined {
    const base = this.deps.chatlab;
    const g = task.guild;
    if (!g || !base) return base;
    return {
      ...base,
      self: async () => {
        if (g.selfTinyId) {
          return {
            uid: g.selfTinyId,
            uin: '',
            nick: g.selfNick || '',
            avatar: g.selfAvatarUrl ?? undefined,
          };
        }
        return base.self ? base.self() : null;
      },
      resolveProfile: async (uid: string) => {
        if (uid === g.peerTinyId) {
          return {
            uin: '',
            nick: g.peerNick || g.peerTinyId,
            avatar: g.peerAvatarUrl ?? undefined,
          };
        }
        return base.resolveProfile ? base.resolveProfile(uid) : null;
      },
    };
  }

  /**
   * 惰性、记忆化的漫游补全消息来源：消息导出与媒体扫描各自会读一遍，这里只
   * 真正查一次缓存（读整个会话的 [1, uint32 max] 区间，一次索引区间扫描）。
   */
  private roamSource(task: ExportTask): RoamMessageSource {
    const deps = this.deps.messageBackfill;
    let promise: Promise<GapFetchedMessage[]> | null = null;
    return () => {
      if (!deps || task.guild || (task.kind !== 'group' && task.kind !== 'c2c')) return [];
      promise ??= deps.cachedForExport
        ? deps.cachedForExport(task.kind, task.conv)
        : deps.cached(task.kind, task.conv, 1, 0xffffffff);
      return promise;
    };
  }

  /** A single stage's completion percent (0–100). */
  private stagePercent(s: TaskStage): number {
    if (s.status === 'completed' || s.status === 'skipped') return 100;
    if (s.status === 'pending' || s.total <= 0) return 0;
    return Math.min(100, Math.max(0, Math.floor((s.current / s.total) * 100)));
  }

  /**
   * 追加一行任务日志（环形缓冲，上限 {@link MAX_TASK_LOGS}）。日志不单独推
   * 事件：随下一次 touchStage / 终态 `progress` 事件触发的 listExportTasks
   * 重新拉取一并下发，避免每行日志都触发一次 IPC 往返。
   */
  private log(
    id: string,
    stage: StageKey | 'task',
    text: string,
    level: TaskLogLevel = 'info',
  ): void {
    const arr = this.taskLogs.get(id) ?? [];
    const seq = arr.length > 0 ? arr[arr.length - 1]!.seq + 1 : 1;
    const line: TaskLogLine = { ts: Date.now(), seq, stage, level, text };
    arr.push(line);
    if (arr.length > MAX_TASK_LOGS) arr.splice(0, arr.length - MAX_TASK_LOGS);
    this.taskLogs.set(id, arr);
  }

  /**
   * 把本次导出的「跳过区间」写进任务日志。
   *
   * 这是用户能看到"这次导出少了哪一段"的两个地方之一（另一个是设置 → 数据库宽容
   * 的账本）。口径必须与 native / 账本一致：只说**键区间与键跨度**，不说行数 ——
   * 区间内部有多少行读不出来就是不知道，而键跨度也不是行数的上界（同一个键可能对应
   * 多行 —— 共享 `seq` 的灰条、贴表情）。
   *
   * 取走即清（`takeSalvageSkips`），一次导出的账目不会串到下一次任务。
   */
  private logSalvageSkips(taskId: string): void {
    const task = this.tasks.get(taskId);
    const skips = (task ? this.msgsFor(task) : this.msgs).takeSalvageSkips();
    if (skips.length === 0) return;
    const ranges = skips.reduce((sum, s) => sum + s.ranges.length, 0);
    const span = skips.reduce((sum, s) => sum + s.span, 0);
    const convs = [...new Set(skips.map((s) => s.conv))];
    this.log(
      taskId,
      'message',
      `损坏降级：跳过 ${ranges} 处读不出来的区间（键跨度合计 ${span}，不是条数），` +
        `涉及会话 ${convs.join('、')}。导出的消息可能不完整，明细见本任务完整性报告。`,
      'warn',
    );
  }

  /**
   * Coarse overall percent — the mean of every stage's percent. With the
   * post-message stages running concurrently, a single "active stage" percent
   * would jump around; averaging keeps the summary bar smooth and monotonic-ish.
   */
  private overallProgress(task: ExportTask): number {
    if (task.status === 'completed') return 100;
    if (task.stages.length === 0) return task.progress;
    let sum = 0;
    for (const s of task.stages) sum += this.stagePercent(s);
    return Math.min(99, Math.floor(sum / task.stages.length));
  }

  /** Push a stage update + emit progress (debounced writes happen on stage edges). */
  private touchStage(
    task: ExportTask,
    key: StageKey,
    patch: Partial<TaskStage>,
    opts: { persist?: boolean } = {},
  ): void {
    const s = this.stage(task, key);
    if (!s) return;
    const prevStatus = s.status;
    Object.assign(s, patch);
    // 阶段状态翻转时补一条生命周期日志，保证每个阶段都有可看的日志。
    if (patch.status && patch.status !== prevStatus) {
      if (patch.status === 'running') {
        this.log(task.id, key, `开始：${s.label}`);
      } else if (patch.status === 'completed') {
        this.log(task.id, key, `${s.label} 完成${s.note ? `：${s.note}` : ''}`);
      } else if (patch.status === 'failed') {
        this.log(task.id, key, `${s.label} 失败${s.note ? `：${s.note}` : ''}`, 'error');
      } else if (patch.status === 'skipped') {
        this.log(task.id, key, `${s.label} 已跳过${s.note ? `：${s.note}` : ''}`, 'warn');
      }
    }
    task.progress = this.overallProgress(task);
    task.updatedAt = Date.now();
    if (opts.persist) this.saveTasks();
    this.emit('progress', {
      taskId: task.id,
      status: task.status,
      progress: task.progress,
      current: task.current,
      message: s.note ?? s.label,
    });
  }

  private runTask(id: string): Promise<void> {
    return this.tasks.get(id)?.useRecordedSenderName
      ? withRecordedGroupSenderNames(() => this.runTaskInScope(id))
      : this.runTaskInScope(id);
  }

  private async runTaskInScope(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task || task.status === 'cancelled') return;

    // 旧版精确导出任务可能已保存会话补全选项及其阶段；续作时不再执行。
    if (task.filter?.messageIds !== undefined) {
      if (task.media?.completeMessages) task.media.completeMessages = false;
      if (task.content?.messages === 'cloud') task.content.messages = 'local';
      task.stages = task.stages.filter((stage) => stage.key !== 'backfill');
      if (task.skippedStages?.includes('backfill'))
        task.skippedStages = task.skippedStages.filter((key) => key !== 'backfill');
    }
    task.status = 'running';
    task.partialReady = false;
    // 旧任务没有收尾阶段；续作时也必须重新校验本轮生成的文件。
    const finalizeStage = this.stage(task, 'finalize');
    const finalize: TaskStage = {
      key: 'finalize',
      label: '收尾与校验',
      status: 'pending',
      current: 0,
      total: 4,
    };
    if (finalizeStage) Object.assign(finalizeStage, finalize, { note: undefined });
    else task.stages.push(finalize);
    task.progress = this.overallProgress(task);
    task.updatedAt = Date.now();
    this.saveTasks();

    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    this.filteredSources.delete(id);
    this.guildSources.delete(id);
    const aborted = (): boolean => abort.signal.aborted;
    const paused = (): boolean => this.tasks.get(id)?.status === 'paused';

    let finishWrite: (() => void) | undefined;
    try {
      const explicitTargets = [
        task.outputDirectory,
        task.bundleDir,
        task.filePath,
        task.directOutput?.journalDirectory,
        ...Object.values(task.archiveTargets ?? {}),
        task.save?.policy.filePath,
        task.save?.policy.directory,
      ].filter((path): path is string => Boolean(path));
      finishWrite = beginQqFileWrite(explicitTargets);
      const sourceStamp = task.guild
        ? this.deps.guildDirect?.exportSourceStamp?.()
        : this.msgs.exportSourceStamp?.(task.kind, task.conv);
      if (sourceStamp) {
        const binding = {
          source: sourceStamp,
          options: exportOptionsHash(task),
        };
        if (
          task.resumeBinding &&
          (task.resumeBinding.source !== binding.source ||
            task.resumeBinding.options !== binding.options)
        ) {
          task.formatCheckpoints = {};
          this.log(id, 'task', '来源或选项已有变化，保留消息断点并重新生成所选格式');
        }
        task.resumeBinding = { ...task.resumeBinding, ...binding };
        if (supportsExportReport(task)) task.reportVersion = 1;
        this.saveTasks();
      }
      // 先让出事件循环：任务创建 / 列表刷新的 IPC 响应要先回到渲染进程，
      // 否则下面可能长时间阻塞的 seq 空窗扫描会让任务卡片迟迟不出现。
      await new Promise<void>((resolve) => setImmediate(resolve));

      const {
        avatarCache,
        mediaDownload,
        accountDir,
        ntDataDir,
        decodeSilk,
        transcribe,
        onlineTranscribe,
        ocrLocal,
        ocrFilter,
        onlineOcr,
        ocrCache,
        ocrFilterModelId,
      } = this.deps;
      const { wantAvatars, wantMedia, wantTranscribe, wantOcr, wantDress, wantSysFaces, isBundle } =
        messageOutputFlags(task, this.outputCapabilities());
      const needsScan =
        wantMedia ||
        wantTranscribe ||
        wantOcr ||
        Boolean(
          task.content &&
            Object.entries(task.content.details ?? {}).some(
              ([key, tier]) => key.endsWith('Variants') && tier !== 'none',
            ),
        );
      const formats = task.resourceOnly ? [] : task.formats?.length ? task.formats : [task.format];
      if (
        task.archiveTargets &&
        Object.values(task.archiveTargets).some((path) => !existsSync(dirname(path)))
      )
        throw new Error('归档目录不可用，请恢复原位置后继续。');
      if (task.archiveTargets && !task.outputDirectory) {
        const root = dirname(Object.values(task.archiveTargets)[0]!);
        task.outputDirectory = join(root, `.weq-update-${task.id}`);
        mkdirSync(task.outputDirectory);
      }
      if (task.directOutput?.filePath && isBundle) {
        const previous = task.directOutput;
        const expanded = prepareDirectOutput(
          { mode: 'before', directory: dirname(previous.filePath!) },
          id,
          task.name,
        );
        if (!expanded) throw new Error('无法为多文件结果准备目标目录。');
        expanded.journalDirectory = previous.journalDirectory;
        task.directOutput = expanded;
        task.outputDirectory = expanded.directory;
        task.formatCheckpoints = {};
      }
      // Avatars / media / transcription → output is a bundle folder; else a lone
      // file. 系统表情也产出 media/face/，需要 bundle。HTML 始终是 bundle。
      // 多格式同任务：多个文件必须放同一个 bundle 目录。
      if (
        !task.directOutput &&
        !task.outputDirectory &&
        !task.filePath &&
        !Object.keys(task.formatCheckpoints ?? {}).length &&
        task.save
      ) {
        try {
          task.directOutput = prepareDirectOutput(task.save.policy, id, task.name);
        } catch (error) {
          this.log(id, 'task', `目标位置不可写，保留任务结果供重新保存：${String(error)}`, 'warn');
        }
      }
      const outDir =
        task.outputDirectory ??
        task.directOutput?.directory ??
        task.bundleDir ??
        (task.filePath ? dirname(task.filePath) : undefined) ??
        join(this.cacheDir, isBundle ? `bundle-${id}` : `task-${id}`);
      task.outputDirectory = outDir;
      if (task.directOutput) {
        if (
          !existsSync(outDir) ||
          !lstatSync(outDir).isDirectory() ||
          !existsSync(task.directOutput.journalDirectory)
        )
          throw new Error('目标目录或进度目录不可用，请恢复原位置后继续。');
      } else mkdirSync(outDir, { recursive: true });
      for (const [path, hash] of Object.entries(task.outputHashes ?? {})) {
        if (!this.exportFilePaths(task, outDir).includes(path)) continue;
        if (existsSync(path) && (await fileSha256(path, abort.signal)) !== hash)
          throw new Error('目标导出文件已有修改，请保留该文件并使用其他位置导出。');
      }
      task.outputHashes = undefined;
      if (isBundle) task.bundleDir = outDir;
      task.filePath = this.exportFilePaths(task, outDir)[0];
      const mediaRoot = join(outDir, 'media');
      const senders =
        wantAvatars ||
        task.content?.details?.avatarProperties === 'local' ||
        task.content?.details?.avatarVariants === 'local'
          ? new Set<string>()
          : undefined;
      const faces =
        wantSysFaces || task.content?.details?.qqFaceVariants === 'local'
          ? new Set<string>()
          : undefined;

      // Defensive: a stage created for a capability that isn't injected (no
      // avatar cache / no transcription engine) is skipped up-front, so the
      // overall summary can still reach 100%.
      if (task.exportAvatar && !avatarCache) {
        const s = this.stage(task, 'avatar');
        if (s) {
          s.status = 'skipped';
          s.note = '头像服务不可用';
        }
      }
      if (task.media?.transcribeVoice && !transcribe) {
        const s = this.stage(task, 'transcribe');
        if (s) {
          s.status = 'skipped';
          s.note = '转录引擎不可用';
        }
      }
      if (task.media?.ocrImages && !wantOcr) {
        for (const key of ['ocrfilter', 'ocr'] as StageKey[]) {
          const s = this.stage(task, key);
          if (s) {
            s.status = 'skipped';
            s.note = '识别引擎不可用';
          }
        }
      }
      if (task.dress && !this.deps.dressInstall) {
        const s = this.stage(task, 'dress');
        if (s) {
          s.status = 'skipped';
          s.note = '装扮服务不可用';
        }
      }

      // ---- stage: 消息补全 (runs FIRST — fills the roam cache so the message
      // stage + media scan below can include the backfilled messages) ----
      const wantBackfill = Boolean(
        task.media?.completeMessages &&
          !task.guild &&
          (task.kind === 'group' || task.kind === 'c2c'),
      );
      let backfillWindow: import('./msg_backfill').BackfillSeqWindow | undefined;
      let rateLimitedNotified = false;
      if (wantBackfill && this.stage(task, 'backfill')?.status !== 'completed') {
        const backfillDeps = this.deps.messageBackfill;
        const s = this.stage(task, 'backfill');
        if (!backfillDeps) {
          if (s) {
            s.status = 'skipped';
            s.note = '消息补全能力不可用';
          }
        } else {
          this.touchStage(
            task,
            'backfill',
            { status: 'running', note: '扫描 seq 空窗…' },
            { persist: true },
          );
          try {
            let backfilled = 0;
            let backfillDone = 0;
            let backfillTotal = 0;
            const summary = await backfillConversationMessages({
              kind: task.kind === 'group' ? 'group' : 'c2c',
              conv: task.conv,
              // 按导出时间范围收窄 seq 扫描：补全只拉时间窗内的缺失消息。
              listSeqWindow: async () => {
                const startTime = task.range?.start ?? undefined;
                const endTime = task.range?.end ?? undefined;
                const window = await (task.kind === 'group'
                  ? this.msgsFor(task).getGroupSeqDesc(task.conv, { startTime, endTime })
                  : this.msgsFor(task).getC2cSeqDesc(task.conv, { startTime, endTime }));
                backfillWindow = window;
                return window;
              },
              fetch: (k, c, start, end) => backfillDeps.fetch(k, c, start, end),
              concurrency: 8,
              signal: abort.signal,
              onPlan: (total) => {
                backfillTotal = total;
                this.log(id, 'backfill', `扫描到 ${total} 个空窗 seq，开始从服务端拉取…`);
                this.touchStage(task, 'backfill', {
                  total,
                  current: 0,
                  note: `共 ${total} 个空窗 seq`,
                });
              },
              onWindow: (fetched, windowSeqs) => {
                if (aborted()) return;
                backfilled += fetched;
                backfillDone += windowSeqs;
                this.log(
                  id,
                  'backfill',
                  fetched > 0
                    ? `窗口（${windowSeqs} seq）拉取 ${fetched} 条，累计 ${backfilled} 条`
                    : `窗口（${windowSeqs} seq）命中缓存 / 无新消息`,
                );
                this.touchStage(task, 'backfill', {
                  current: backfillDone,
                  total: backfillTotal,
                  note: `已拉取 ${backfilled} 条…`,
                });
              },
              onWindowError: (windowSeqs, message) => {
                if (aborted()) return;
                this.log(
                  id,
                  'backfill',
                  `窗口（${windowSeqs} seq）拉取异常（不阻断补全）：${message}`,
                  'warn',
                );
              },
              onRateLimited: () => {
                if (rateLimitedNotified) return;
                rateLimitedNotified = true;
                this.log(id, 'backfill', '请求响应较慢，可能被限流，已放慢节奏等待', 'warn');
                this.emit('progress', {
                  taskId: task.id,
                  status: 'running',
                  progress: task.progress,
                  current: task.current,
                  message: '消息补全可能被限流，请耐心等待',
                  notice: `「${task.name}」消息补全请求响应较慢，可能被限流，请耐心等待拉取完成`,
                });
              },
            });
            task.backfillSummary = summary;
            if (aborted()) {
              if (!paused()) task.status = 'cancelled';
              return;
            }
            const tail = summary.stoppedByEmpty
              ? '，更早窗口连续返回空，完整性未核验'
              : summary.stoppedByError
                ? '，在线状态中断'
                : '';
            const errTail = summary.windowErrors > 0 ? `，失败 ${summary.windowErrors} 窗` : '';
            this.log(
              id,
              'backfill',
              `补全完成：新拉取 ${summary.fetched} 条，请求 ${summary.requests} 次，空窗 ${summary.emptyWindows} 次${tail}${errTail}`,
            );
            this.touchStage(
              task,
              'backfill',
              {
                status: 'completed',
                current: backfillTotal || summary.fetched,
                total: backfillTotal || summary.fetched,
                note: `已补全 ${summary.fetched} 条${tail}${errTail}`,
              },
              { persist: true },
            );
          } catch (e) {
            // 补全失败不阻断导出：以本地已有消息继续，阶段标记失败供 UI 查看。
            if (s) {
              s.status = 'failed';
              s.note = e instanceof Error ? e.message : String(e);
              this.saveTasks();
            }
            this.log(
              id,
              'backfill',
              `消息补全失败（不阻断导出）：${s?.note ?? (e instanceof Error ? e.message : String(e))}`,
              'error',
            );
          }
        }
      }

      // 漫游补全消息的来源：装扮扫描 / 媒体扫描 / 消息导出 / 计数共用（惰性只查一次）。
      const selectedCached = task.filter?.messageIds?.some((id) => id.startsWith('roaming:'));
      if (selectedCached && !this.deps.messageBackfill)
        throw new Error('当前数据源无法读取所选缓存消息');
      const roam =
        wantBackfill ||
        selectedCached ||
        (task.skippedStages?.includes('backfill') && this.deps.messageBackfill)
          ? this.roamSource(task)
          : undefined;
      if (roam && task.resumeBinding) {
        const cached = await roam();
        const digest = roamingDigest(cached);
        if (backfillWindow)
          task.sequenceCoverage = sequenceCoverage(
            backfillWindow,
            cached,
            task.kind === 'group' ? 'group' : 'c2c',
            task.conv,
            task.range,
          );
        backfillWindow = undefined;
        if (task.resumeBinding.roaming && task.resumeBinding.roaming !== digest)
          task.formatCheckpoints = {};
        task.resumeBinding.roaming = digest;
        this.saveTasks();
      }
      if (wantBackfill) {
        this.log(id, 'task', '补全完成，进入并行阶段：装扮 / 媒体 / 消息同时进行');
      }

      // ================= 并行扫描阶段 =================
      // 装扮用量 / 媒体清单 / 消息计数互不依赖，并行推进；媒体目录解析失败时
      // 直接把所有媒体相关阶段跳过（保持原有兜底语义）。
      let dressUsage: Awaited<ReturnType<typeof collectDressUsage>> | null = null;
      let dressManifest: DressExportManifest | null = null;
      let scan: MediaScanResult | null = null;

      const dirs: MediaDirs | null = needsScan
        ? ntDataDir
          ? mediaDirsFromNtDataDir(ntDataDir)
          : accountDir
            ? mediaDirsFromAccountDir(accountDir)
            : null
        : null;
      if (needsScan && !dirs) {
        // Can't locate on-disk media — skip every media-dependent stage.
        for (const key of [
          'media',
          'record',
          'image',
          'video',
          'file',
          'transcribe',
          'ocrfilter',
          'ocr',
        ] as StageKey[]) {
          const s = this.stage(task, key);
          if (s) {
            s.status = 'skipped';
            s.note = '无法定位媒体目录';
          }
        }
      }

      if (wantDress && task.dress && this.deps.dressInstall) {
        this.touchStage(
          task,
          'dress',
          { status: 'running', total: 0, note: '扫描会话装扮…' },
          { persist: true },
        );
      }
      const scanStage: StageKey | null =
        needsScan && dirs ? (wantMedia ? 'media' : wantOcr ? 'ocrfilter' : 'transcribe') : null;
      if (scanStage) {
        this.touchStage(
          task,
          scanStage,
          { status: 'running', note: '扫描媒体…' },
          { persist: true },
        );
      }

      const dressScanKinds = task.content
        ? {
            bubble: Boolean(
              task.dress?.bubble || task.content.details?.bubbleProperties === 'local',
            ),
            font: Boolean(task.dress?.font || task.content.details?.fontProperties === 'local'),
            widget: Boolean(
              task.dress?.widget || task.content.details?.widgetProperties === 'local',
            ),
          }
        : task.dress;
      const dressScanPromise =
        dressScanKinds && this.deps.dressInstall
          ? collectDressUsage(
              this.msgsFor(task),
              task.kind,
              task.conv,
              dressScanKinds,
              task.range,
              roam,
            )
          : Promise.resolve(null);
      const mediaScanPromise = scanStage
        ? scanConvMedia(this.msgsFor(task), task.kind, task.conv, dirs!, {
            pageSize: 2000,
            range: task.range,
            roam,
            includeVariants: Boolean(task.content),
          })
        : Promise.resolve(null);
      // 预计算导出总量（本地消息按时间窗计数 + 漫游补全消息），让 message 阶段
      // 从一开始就有分母，且不会出现“已导出条数超过总量”的倒挂。
      const countPromise = (async (): Promise<number> => {
        if (task.filter?.messageIds) return task.filter.messageIds.length;
        if (task.kind !== 'group' && task.kind !== 'c2c') return task.total;
        try {
          let total = await this.msgsFor(task).countConv(task.kind, task.conv, {
            startTime: task.range?.start ?? undefined,
            endTime: task.range?.end ?? undefined,
          });
          if (roam) {
            total += (await roam()).filter(
              (m) =>
                m.conv === task.conv &&
                (task.range == null ||
                  ((task.range.start == null || Number(m.sendTime) >= task.range.start) &&
                    (task.range.end == null || Number(m.sendTime) <= task.range.end))),
            ).length;
          }
          return total;
        } catch {
          return 0; // 计数失败不阻塞导出，仅退回无分母进度
        }
      })();

      const [dressUsageResult, scanResult, messageTotal] = await Promise.all([
        dressScanPromise,
        mediaScanPromise,
        countPromise,
      ]);
      if (aborted()) {
        if (!paused()) task.status = 'cancelled';
        return;
      }
      dressUsage = dressUsageResult;
      scan = scanResult;
      task.total = messageTotal;
      if (scan) {
        this.log(
          id,
          scanStage ?? 'media',
          `媒体扫描：引用 ${scan.totalRefs} → 去重 ${scan.uniqueFiles}，本地命中 ${scan.foundFiles}，缺失 ${scan.missingFiles}（过期 ${scan.expiredFiles} · 可下载 ${scan.downloadableFiles}），耗时 ${scan.durationMs}ms`,
        );
        this.log(
          id,
          scanStage ?? 'media',
          `媒体索引：${scan.indexedDirs} 个目录 / ${scan.indexedFiles} 个文件（收集 ${scan.collectMs}ms · 建索引 ${scan.indexBuildMs}ms · 匹配 ${scan.matchMs}ms）`,
        );
      }
      const dressUsed = dressUsage
        ? dressUsage.bubbles.size + dressUsage.fonts.size + dressUsage.widgets.size
        : 0;
      if (dressUsage) {
        this.log(
          id,
          'dress',
          `装扮扫描：气泡 ${dressUsage.bubbles.size} · 字体 ${dressUsage.fonts.size} · 挂件 ${dressUsage.widgets.size}`,
        );
        if (dressUsed === 0) {
          this.touchStage(
            task,
            'dress',
            { status: 'completed', current: 0, total: 0, note: '会话未使用装扮' },
            { persist: true },
          );
        }
      }

      // ================= 主并行阶段 =================
      // 消息导出 / 装扮资产 / 媒体搬运 / 四路补全下载 / 语音解码·转写全部并发；
      // sysface / avatar 依赖消息导出收集的 faceId / 发言者，完成后接续执行。
      const jobs: Array<() => Promise<void>> = [];
      let dressExportPromise: Promise<DressExportResult | null> | null = null;

      // ---- 装扮资产导出（与消息导出、媒体补全并发，不再单独串行） ----
      if (wantDress && dressUsage && dressUsed > 0 && task.dress && this.deps.dressInstall) {
        const kinds = task.dress;
        this.touchStage(
          task,
          'dress',
          { status: 'running', total: dressUsed, current: 0, note: '准备 0 项装扮资源' },
          { persist: true },
        );
        dressExportPromise = (async (): Promise<DressExportResult | null> => {
          try {
            const r = await exportDressAssets(
              this.deps.dressInstall!,
              outDir,
              dressUsage!,
              kinds,
              (done, total, note) => {
                if (aborted()) return;
                this.touchStage(task, 'dress', {
                  current: done,
                  total,
                  note: `${note} · ${done}/${total}`,
                });
                this.log(id, 'dress', `${note}（${done}/${total}）`);
              },
              task.media?.completeDressKinds ?? task.media?.completeDress !== false,
            );
            dressManifest = r.manifest;
            this.touchStage(
              task,
              'dress',
              {
                status: 'completed',
                current: r.ok,
                total: dressUsed,
                failed: r.failed,
                note: `已导出 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
              },
              { persist: true },
            );
            if (r.failed > 0) this.log(id, 'dress', `${r.failed} 项装扮资源导出失败`, 'warn');
            return r;
          } catch (e) {
            // 装扮失败不阻断导出：阶段标记失败供 UI 查看。
            const s = this.stage(task, 'dress');
            if (s) {
              s.status = 'failed';
              s.note = e instanceof Error ? e.message : String(e);
              this.saveTasks();
            }
            this.log(
              id,
              'dress',
              `装扮导出失败（不阻断导出）：${e instanceof Error ? e.message : String(e)}`,
              'error',
            );
            return null;
          }
        })();
        jobs.push(async () => {
          await dressExportPromise;
        });
      }

      // ---- 消息导出（HTML + 装扮需等 manifest；其余格式仅等装扮用量扫描） ----
      if (
        !task.archiveId ||
        task.guild ||
        task.kind === 'official' ||
        task.kind === 'service' ||
        formats.some((format) => !['json', 'jsonl', 'jsonl.gz'].includes(format))
      ) {
        const journalDir = task.directOutput?.journalDirectory ?? outDir;
        if (task.journalPath && task.current > 0 && !existsSync(task.journalPath))
          throw new Error('原消息进度记录已丢失，请恢复进度目录后继续。');
        task.journalPath = join(journalDir, `messages-${messageSelectionHash(task)}.jsonl`);
        if (task.baselineDirectory && !existsSync(task.journalPath)) {
          const source = this.baselineFor(task);
          const active = [...this.tasks.values()].some(
            (candidate) =>
              candidate.journalPath === source &&
              (this.abortControllers.has(candidate.id) || this.finalizing.has(candidate.id)),
          );
          if (active) throw new Error('基线任务仍在写入，请暂停或完成后再选择。');
          const { copyFile, constants, rename, unlink } = await import('node:fs/promises');
          const importing = `${task.journalPath}.${randomUUID()}.import`;
          try {
            await copyFile(source, importing, constants.COPYFILE_EXCL);
            await rename(importing, task.journalPath);
          } finally {
            await unlink(importing).catch(() => {});
          }
        }
        if (!existsSync(task.journalPath)) task.formatCheckpoints = {};
        this.journals.set(
          id,
          new MessageJournal(task.journalPath, abort.signal, !!task.filter?.messageIds),
        );
        this.saveTasks();
      }
      const messageJob = (async (): Promise<ExportResult | null> => {
        if (task.format === 'html' && dressExportPromise) await dressExportPromise;
        this.touchStage(
          task,
          'message',
          {
            status: 'running',
            total: messageTotal * formats.length,
            note: formats.length > 1 ? `开始导出 ${formats.length} 种格式` : '开始导出',
          },
          { persist: true },
        );
        const result = await this.exportMessages(
          task,
          outDir,
          senders,
          wantMedia,
          (current, note) => {
            if (aborted()) return;
            this.touchStage(task, 'message', { current, note });
          },
          faces,
          roam,
          dressUsage?.byMsg,
          dressManifest,
          task.dress,
        );
        if (task.filter?.forwardTarget && result.messageCount === 0)
          throw new Error('未找到聊天记录的承载消息，请重新打开消息菜单后重试导出。');
        task.filePath = task.resourceOnly ? undefined : result.filePath;
        task.current = result.messageCount;
        task.total = result.messageCount;
        task.messageCoverage = result.coverage;
        if (aborted()) {
          if (!paused()) task.status = 'cancelled';
          return null;
        }
        this.touchStage(
          task,
          'message',
          {
            status: 'completed',
            current: result.messageCount,
            total: result.messageCount,
            note:
              formats.length > 1
                ? `${result.messageCount} 条 × ${formats.length} 种格式`
                : `${result.messageCount} 条`,
          },
          { persist: true },
        );
        this.log(
          id,
          'message',
          `消息导出完成：${result.messageCount} 条，耗时 ${Math.round(result.durationMs / 1000)}s`,
        );
        this.logSalvageSkips(id);
        if (isBundle) task.bundleDir = outDir;
        return result;
      })();

      // ---- 搬运媒体（并发）：本地已找到的图片/视频/文件复制进 bundle ----
      if (wantMedia && scan) {
        const scanRes = scan;
        const kinds = task.media?.mediaKinds;
        const found = scanRes.found.filter((r) => {
          if (r.kind === 'ptt') return false;
          if ((r.kind === 'pic' || r.kind === 'emoji') && kinds?.image === false) return false;
          if (r.kind === 'video' && kinds?.video === false) return false;
          if (r.kind === 'file' && kinds?.file === false) return false;
          return true;
        });
        jobs.push(async () => {
          if (found.length === 0) {
            this.log(id, 'media', '搬运媒体：本地没有已找到的媒体文件（跳过）');
            this.touchStage(
              task,
              'media',
              {
                status: 'completed',
                current: 0,
                total: 0,
                note: '本地无媒体文件',
              },
              { persist: true },
            );
            return;
          }
          this.log(id, 'media', `搬运媒体：共 ${found.length} 项本地媒体，开始复制…`);
          this.touchStage(
            task,
            'media',
            {
              status: 'running',
              total: found.length,
              current: 0,
              note: `搬运 0/${found.length}`,
            },
            { persist: true },
          );
          const r = await copyFoundMedia(
            scanRes,
            mediaRoot,
            (done, total) => {
              if (aborted()) return;
              this.touchStage(task, 'media', {
                current: done,
                total,
                note: `搬运 ${done}/${total}`,
              });
            },
            8,
            kinds,
            (text, level) => this.log(id, 'media', text, level ?? 'info'),
          );
          this.touchStage(
            task,
            'media',
            {
              status: 'completed',
              current: r.total,
              total: r.total,
              failed: r.failed,
              note: `已搬运 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
              ...(r.failures ? { failures: r.failures } : {}),
            },
            { persist: true },
          );
          this.log(id, 'media', `搬运完成：成功 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`);
        });
      }

      if (wantSysFaces && faces) {
        jobs.push(async () => {
          // 表情集合由消息导出收集，等 message 阶段完成后接续执行。
          // 纯数字 = 系统表情(小黄脸)；`pack:hash` = 商城表情贴图，都归类在「QQ系统表情」。
          await messageJob.catch(() => null);
          if (aborted()) return;
          if (faces.size === 0) {
            const s0 = this.stage(task, 'sysface');
            if (s0) {
              s0.status = 'completed';
              s0.current = 0;
              s0.total = 0;
              s0.note = '会话未使用表情';
              this.saveTasks();
            }
            this.log(id, 'sysface', '会话未使用系统表情 / 商城表情，跳过导出');
            return;
          }
          const sysIds: string[] = [];
          const mfaceRefs: string[] = [];
          for (const ref of faces) {
            if (/^\d+$/.test(ref)) sysIds.push(ref);
            else if (ref.includes(':')) mfaceRefs.push(ref);
          }
          this.touchStage(
            task,
            'sysface',
            { status: 'running', total: faces.size, current: 0, note: `导出 0/${faces.size}` },
            { persist: true },
          );
          this.log(
            id,
            'sysface',
            `导出表情：系统 ${sysIds.length} 个 · 商城 ${mfaceRefs.length} 张`,
          );
          let ok = 0;
          let failed = 0;
          if (sysIds.length > 0) {
            const emojiDir = this.deps.emojiDir;
            if (!emojiDir) {
              failed += sysIds.length;
              this.log(id, 'sysface', '未找到系统表情资源目录，跳过系统表情', 'warn');
            } else {
              const r = await exportSysFaces(sysIds, emojiDir, mediaRoot, (done, total) => {
                if (aborted()) return;
                this.touchStage(task, 'sysface', {
                  current: done,
                  total,
                  note: `导出 ${done}/${total}`,
                });
              });
              ok += r.ok;
              failed += r.failed;
            }
          }
          if (mfaceRefs.length > 0) {
            const resolve = this.deps.marketFace
              ? (pack: string, hash: string) =>
                  this.deps.marketFace!(pack, hash, task.content?.qqFaces === 'local')
              : undefined;
            if (!resolve) {
              failed += mfaceRefs.length;
              this.log(id, 'sysface', '商城表情服务不可用，跳过商城表情', 'warn');
            } else {
              const r = await exportMarketFaces(mfaceRefs, resolve, mediaRoot, (done, total) => {
                if (aborted()) return;
                this.touchStage(task, 'sysface', {
                  current: done,
                  total,
                  note: `导出 ${done}/${total}`,
                });
              });
              ok += r.ok;
              failed += r.failed;
            }
          }
          this.touchStage(
            task,
            'sysface',
            {
              status: 'completed',
              current: faces.size,
              total: faces.size,
              failed,
              note: `已导出 ${ok}${failed ? ` · 失败 ${failed}` : ''}`,
            },
            { persist: true },
          );
        });
      }

      // 频道私聊导出头像：会话只有双方（对方 + 自己），且没有 uin 可拼 qlogo，
      // 头像依据身份快照里的公开 URL（avatar_meta / 主帐号 qlogo）写进 avatars/ 目录。
      if (wantAvatars && task.guild && avatarCache) {
        jobs.push(async () => {
          // 与 c2c 一样等 message 阶段结束后执行（为了序列与步骤视图一致）。
          await messageJob.catch(() => null);
          if (aborted()) return;
          const g = task.guild!;
          const targets: Array<{ id: string; url: string | null }> = [
            { id: g.peerTinyId, url: g.peerAvatarUrl },
            ...(g.selfTinyId ? [{ id: g.selfTinyId, url: g.selfAvatarUrl ?? null }] : []),
          ];
          const usable = targets.filter((t) => t.url);
          if (usable.length === 0) {
            const s0 = this.stage(task, 'avatar');
            if (s0) {
              s0.status = 'completed';
              s0.current = 0;
              s0.total = 0;
              s0.note = '无可用头像来源';
              this.saveTasks();
            }
            this.log(id, 'avatar', '频道私聊会话无可用头像来源，跳过头像下载');
            return;
          }
          this.log(id, 'avatar', `下载头像：共 ${usable.length} 位成员（频道私聊）`);
          this.touchStage(
            task,
            'avatar',
            {
              status: 'running',
              total: usable.length,
              current: 0,
              note: `下载 0/${usable.length}`,
            },
            { persist: true },
          );
          const r = await exportGuildAvatars(avatarCache, usable, outDir, {
            localOnly: task.completeAvatar === false,
            signal: abort.signal,
            onProgress: (done, total) => {
              if (aborted()) return;
              this.touchStage(task, 'avatar', {
                current: done,
                total,
                note: `下载 ${done}/${total}`,
              });
              if (done % 50 === 0 || done === total) {
                this.log(id, 'avatar', `下载头像 ${done}/${total}`);
              }
            },
          });
          task.avatarCount = r.ok;
          this.touchStage(
            task,
            'avatar',
            {
              status: 'completed',
              current: r.total,
              total: r.total,
              failed: r.failed,
              note: `已下载 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
            },
            { persist: true },
          );
        });
      } else if (wantAvatars && senders && avatarCache) {
        jobs.push(async () => {
          // 发言者集合由消息导出收集，等 message 阶段完成后接续执行。
          await messageJob.catch(() => null);
          if (aborted()) return;
          if (senders.size === 0) {
            const s0 = this.stage(task, 'avatar');
            if (s0) {
              s0.status = 'completed';
              s0.current = 0;
              s0.total = 0;
              s0.note = '会话无发言者';
              this.saveTasks();
            }
            this.log(id, 'avatar', '会话无发言者，跳过头像下载');
            return;
          }
          this.log(id, 'avatar', `下载头像：共 ${senders.size} 个发言者`);
          this.touchStage(
            task,
            'avatar',
            { status: 'running', total: senders.size, current: 0, note: `下载 0/${senders.size}` },
            { persist: true },
          );
          const r = await exportAvatars(avatarCache, senders, outDir, {
            localOnly: task.completeAvatar === false,
            localFile: this.deps.avatarLocal
              ? async (uin) => (await this.deps.avatarLocal!(uin, 'big'))?.path ?? null
              : undefined,
            signal: abort.signal,
            onProgress: (done, total) => {
              if (aborted()) return;
              this.touchStage(task, 'avatar', {
                current: done,
                total,
                note: `下载 ${done}/${total}`,
              });
              if (done % 50 === 0 || done === total) {
                this.log(id, 'avatar', `下载头像 ${done}/${total}`);
              }
            },
          });
          task.avatarCount = r.ok;
          this.touchStage(
            task,
            'avatar',
            {
              status: 'completed',
              current: r.total,
              total: r.total,
              failed: r.failed,
              note: `已下载 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
            },
            { persist: true },
          );
        });
      }

      // 语音类别被取消勾选时，record 阶段不会启动——提前标 skipped，避免整体
      // 进度永远到不了 100%。
      if (wantMedia && scan && task.media?.mediaKinds?.voice === false) {
        const recS = this.stage(task, 'record');
        if (recS) {
          recS.status = 'skipped';
          recS.note = '未勾选语音';
        }
      }

      if (wantMedia && scan && task.media?.mediaKinds?.voice !== false) {
        const found = scan;
        // 解码语音 — SILK-decode locally-found voices.
        jobs.push(async () => {
          const voices = found.found.filter((r) => r.kind === 'ptt');
          const recStage = this.stage(task, 'record');
          if (!decodeSilk) {
            if (recStage) {
              recStage.status = 'skipped';
              recStage.note = '解码不可用';
            }
            return;
          }
          this.log(id, 'record', `解码语音：共 ${voices.length} 条本地语音`);
          this.touchStage(
            task,
            'record',
            {
              status: 'running',
              total: voices.length,
              current: 0,
              note: `解码 0/${voices.length}`,
            },
            { persist: true },
          );
          const r = await decodeFoundVoices(
            found,
            mediaRoot,
            decodeSilk,
            (done, total) => {
              if (aborted()) return;
              this.touchStage(task, 'record', {
                current: done,
                total,
                note: `解码 ${done}/${total}`,
              });
            },
            4,
            (text, level) => this.log(id, 'record', text, level ?? 'info'),
          );
          this.touchStage(
            task,
            'record',
            {
              status: 'completed',
              current: r.total,
              total: r.total,
              failed: r.failed,
              note: `已解码 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
              ...(r.failures ? { failures: r.failures } : {}),
            },
            { persist: true },
          );
        });

        if (
          task.media?.completeMedia ||
          task.media?.downloadVideo ||
          task.media?.downloadFile ||
          task.media?.downloadPtt
        ) {
          if (task.media?.completeMedia) {
            // 补全图片 — CDN-complete missing images.
            jobs.push(async () => {
              const imgStage = this.stage(task, 'image');
              if (!mediaDownload) {
                if (imgStage) {
                  imgStage.status = 'skipped';
                  imgStage.note = '下载不可用';
                }
                return;
              }
              const missing = found.downloadList.filter(
                (r) => r.kind === 'pic' || r.kind === 'emoji',
              );
              this.log(
                id,
                'image',
                missing.length > 0
                  ? `补全图片：共 ${missing.length} 张缺失`
                  : '补全图片：无缺失图片',
              );
              this.touchStage(
                task,
                'image',
                {
                  status: 'running',
                  total: missing.length,
                  current: 0,
                  note: `下载 0/${missing.length}`,
                },
                { persist: true },
              );
              const r = await downloadMissingImages(
                found,
                mediaRoot,
                mediaDownload,
                (done, total) => {
                  if (aborted()) return;
                  this.touchStage(task, 'image', {
                    current: done,
                    total,
                    note: `下载 ${done}/${total}`,
                  });
                },
                8,
                (text, level) => this.log(id, 'image', text, level ?? 'info'),
                abort.signal,
              );
              this.touchStage(
                task,
                'image',
                {
                  status: 'completed',
                  current: r.total,
                  total: r.total,
                  failed: r.failed,
                  note: `已补全 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
                  ...(r.failures ? { failures: r.failures } : {}),
                },
                { persist: true },
              );
            });
          }
          // 补全视频 / 文件 — OIDB-resolve + download (each gated by its toggle).
          jobs.push(() =>
            this.runUrlDownloadStage(
              task,
              'video',
              found,
              mediaRoot,
              Boolean(task.media?.downloadVideo),
              aborted,
              (text, level) => this.log(id, 'video', text, level ?? 'info'),
            ),
          );
          jobs.push(() =>
            this.runUrlDownloadStage(
              task,
              'file',
              found,
              mediaRoot,
              Boolean(task.media?.downloadFile),
              aborted,
              (text, level) => this.log(id, 'file', text, level ?? 'info'),
            ),
          );
          // 补全语音 — OIDB-resolve + SILK-decode into media/record/*.wav.
          jobs.push(() =>
            this.runUrlDownloadStage(
              task,
              'ptt',
              found,
              mediaRoot,
              Boolean(task.media?.downloadPtt),
              aborted,
              (text, level) => this.log(id, 'ptt', text, level ?? 'info'),
            ),
          );
        }
      }

      if (wantTranscribe && transcribe && scan) {
        const found = scan;
        jobs.push(async () => {
          // 候选 = 本机有本体的 + 本机没有的（后者里有「已经转过文字」的白拿结果，
          // 也可能在线那条腿还能救回来，见 `transcribeFoundVoices`）。
          const voices = [...found.found, ...found.missing].filter((r) => r.kind === 'ptt');
          const stored = voices.filter((r) => r.transcript).length;
          const offDisk = voices.filter((r) => !r.path).length;
          this.log(
            id,
            'transcribe',
            `语音转写：共 ${voices.length} 条语音（已存转写 ${stored} 条` +
              (offDisk > 0 ? ` · 本机没有文件 ${offDisk} 条` : '') +
              '）',
          );
          this.touchStage(
            task,
            'transcribe',
            {
              status: 'running',
              total: voices.length,
              current: 0,
              note: `转写 0/${voices.length}`,
            },
            { persist: true },
          );
          const useOnline = Boolean(task.media?.onlineTranscribe && onlineTranscribe);
          if (useOnline) {
            this.log(
              id,
              'transcribe',
              `QQ 在线转写可用（并发 ${task.media?.onlineConcurrency ?? 5}） · ${task.media?.voicePriority === 'local' ? '本地模型' : 'QQ 在线'}优先`,
            );
          }
          const r = await transcribeFoundVoices(
            found,
            outDir,
            this.deps.voiceModelReady?.() === false ? undefined : transcribe,
            (done, total) => {
              if (aborted()) return;
              this.touchStage(task, 'transcribe', {
                current: done,
                total,
                note: `转写 ${done}/${total}`,
              });
            },
            2,
            async (ref, text) => {
              // Cache the result on the element (wire tag 45923) so this clip is
              // skipped on any later export — and shows up in chat right away.
              await this.msgsFor(task).setPttTranscript(BigInt(ref.msgId), ref.fileName, text, {
                ifEmpty: true,
              });
            },
            (text, level) => this.log(id, 'transcribe', text, level ?? 'info'),
            useOnline ? onlineTranscribe : undefined,
            task.media?.onlineConcurrency ?? 5,
            // 本机没有 SILK 时现取一份：语音下载缓存按 fileToken 存，重复调用不会重复下。
            mediaDownload
              ? (ref) =>
                  mediaDownload
                    .download(ref.fileToken, {
                      ext: '.silk',
                      rkeyTypes: [PRIVATE_PTT_RKEY_TYPE, GROUP_PTT_RKEY_TYPE],
                    })
                    .catch(() => null)
              : undefined,
            task.media?.voicePriority,
          );
          // 回写：消息文件早在转写跑的时候就落盘了，这里把 `[语音: 名字]` 锚点
          // 换成转写文本。必须等 messageJob 结束（否则可能改写正在写入的文件），
          // 且要在任务标记 completed 之前 —— 前端一看到 completed 就会自动保存
          // 整个 bundle，晚了用户就已经把旧文件拷走了。
          // 消息导出失败 / 被取消时不回写：整个任务随后也会判失败，产物不完整。
          const messagesWritten = await messageJob.then(
            () => true,
            () => false,
          );
          if (messagesWritten && !aborted()) {
            this.touchStage(
              task,
              'transcribe',
              { status: 'running', note: '正在把转写写回导出文件…' },
              { persist: true },
            );
            try {
              const transcripts = JSON.parse(
                readFileSync(join(outDir, TRANSCRIPTS_FILE), 'utf-8'),
              ) as Record<string, string>;
              const w = rewriteVoiceTranscripts(this.exportFilePaths(task, outDir), transcripts, {
                plainText: true,
                chatlabJson: task.chatlab === true,
                chatlabFiles: this.chatlabOutputPaths(task, outDir),
                onLog: (text, level) => this.log(id, 'transcribe', text, level ?? 'info'),
              });
              if (w.replaced > 0) {
                this.log(id, 'transcribe', `已把 ${w.replaced} 条转写写回 ${w.files} 个导出文件`);
              }
            } catch (e) {
              // 回写失败不阻断导出：文件里保留文件名锚点，转写结果仍在 transcripts.json。
              this.log(
                id,
                'transcribe',
                `转写回写失败（不影响导出）：${e instanceof Error ? e.message : String(e)}`,
                'warn',
              );
            }
          }
          this.touchStage(
            task,
            'transcribe',
            {
              status: 'completed',
              current: r.total,
              total: r.total,
              failed: r.failed,
              note:
                `已转写 ${r.ok}/${r.total}` +
                (r.failed ? ` · 失败 ${r.failed}` : '') +
                // total 里还含「本机没有文件、也没法取回」的那些（不是失败，是没辙）。
                (r.total > r.ok + r.failed ? ` · 无源 ${r.total - r.ok - r.failed}` : ''),
              ...(r.failures ? { failures: r.failures } : {}),
            },
            { persist: true },
          );
        });
      }

      // ---- 图片文字识别（预筛选 → 在线优先 → 本地兜底），与转写等阶段并发 ----
      if (wantOcr && scan) {
        const scene = scan;
        const prefilterEnabled = this.deps.ocrPrefilterEnabled?.() ?? task.media?.ocrPrefilter;
        const usePrefilter = Boolean(prefilterEnabled && ocrFilter);
        const useOnlineOcr = Boolean(task.media?.onlineOcr && onlineOcr);
        jobs.push(async () => {
          const filterStage = this.stage(task, 'ocrfilter');
          const ocrStage = this.stage(task, 'ocr');
          const localCount = scene.found.filter((r) => r.kind === 'pic' && r.path).length;
          if (filterStage) {
            if (usePrefilter) {
              this.touchStage(
                task,
                'ocrfilter',
                {
                  status: 'running',
                  current: 0,
                  total: localCount,
                  note: `预筛 0/${localCount}`,
                },
                { persist: true },
              );
            } else if (task.media?.ocrImages) {
              this.touchStage(
                task,
                'ocrfilter',
                {
                  status: 'skipped',
                  current: 0,
                  total: 0,
                  note: prefilterEnabled ? '筛图模型不可用' : '已关闭 OCR 前筛图',
                },
                { persist: true },
              );
            }
          }
          if (ocrStage) {
            this.touchStage(
              task,
              'ocr',
              { status: 'running', current: 0, total: 0, note: '准备识别…' },
              { persist: true },
            );
          }
          if (useOnlineOcr) {
            this.log(
              id,
              'ocr',
              `QQ 在线识别可用（并发 ${task.media?.onlineOcrConcurrency ?? 5}） · ${task.media?.ocrPriority === 'local' ? '本地模型' : 'QQ 在线'}优先`,
            );
          }

          let r: Awaited<ReturnType<typeof ocrFoundImages>>;
          try {
            r = await ocrFoundImages(scene, outDir, {
              ...(ocrCache ? { cache: ocrCache } : {}),
              ...(ocrCache && ocrFilterModelId ? { filterModelId: ocrFilterModelId } : {}),
              ...(usePrefilter && ocrFilter ? { filter: ocrFilter } : {}),
              ...(ocrLocal ? { local: ocrLocal } : {}),
              ...(useOnlineOcr && onlineOcr ? { online: onlineOcr } : {}),
              onlineConcurrency: task.media?.onlineOcrConcurrency ?? 5,
              priority: task.media?.ocrPriority,
              onFilterProgress: (done, total) => {
                if (aborted()) return;
                this.touchStage(task, 'ocrfilter', {
                  current: done,
                  total,
                  note: `预筛 ${done}/${total}`,
                });
              },
              onProgress: (done, total) => {
                if (aborted()) return;
                this.touchStage(task, 'ocr', {
                  current: done,
                  total,
                  note: `识别 ${done}/${total}`,
                });
              },
              onLog: (text, level) => this.log(id, 'ocr', text, level ?? 'info'),
            });
          } catch (e) {
            // 识别整体失败不阻断导出：产物里没有 ocr.json，消息仍是完整可读的。
            const message = e instanceof Error ? e.message : String(e);
            for (const key of ['ocrfilter', 'ocr'] as StageKey[]) {
              const s = this.stage(task, key);
              if (!s || s.status === 'skipped' || s.status === 'completed') continue;
              this.touchStage(task, key, { status: 'failed', note: message }, { persist: true });
            }
            this.log(id, 'ocr', `图片文字识别失败（不阻断导出）：${message}`, 'error');
            return;
          }

          if (filterStage && usePrefilter && filterStage.status !== 'skipped') {
            const f = r.filter;
            this.touchStage(
              task,
              'ocrfilter',
              {
                status: 'completed',
                current: f ? f.scanned : 0,
                total: f ? f.scanned : 0,
                failed: f ? f.failed : 0,
                note: f
                  ? f.unavailable
                    ? '筛图模型不可用，本次跳过预筛选'
                    : `有文字 ${f.withText} · 跳过 ${f.skipped}`
                  : '没有需要筛的图片',
              },
              { persist: true },
            );
          }

          // 回写：与语音转写同一套时序 —— 必须等消息文件落盘，且要在阶段标记
          // completed 之前（前端一看到 completed 就会自动保存整个 bundle）。
          const messagesWritten = await messageJob.then(
            () => true,
            () => false,
          );
          if (messagesWritten && !aborted() && r.stage.ok > 0) {
            this.touchStage(
              task,
              'ocr',
              { status: 'running', note: '正在把识别结果写回导出文件…' },
              { persist: true },
            );
            try {
              const parsed = JSON.parse(readFileSync(join(outDir, OCR_RESULTS_FILE), 'utf-8')) as {
                images?: Record<string, { text?: string }>;
              };
              const w = rewriteOcrTexts(this.exportFilePaths(task, outDir), parsed.images ?? {}, {
                plainText: true,
                chatlabJson: task.chatlab === true,
                chatlabFiles: this.chatlabOutputPaths(task, outDir),
                onLog: (text, level) => this.log(id, 'ocr', text, level ?? 'info'),
              });
              if (w.replaced > 0) {
                this.log(id, 'ocr', `已把 ${w.replaced} 张图片的文字写回 ${w.files} 个导出文件`);
              }
            } catch (e) {
              // 回写失败不阻断导出：识别结果仍在 ocr.json 里。
              this.log(
                id,
                'ocr',
                `识别结果回写失败（不影响导出）：${e instanceof Error ? e.message : String(e)}`,
                'warn',
              );
            }
          }

          this.touchStage(
            task,
            'ocr',
            {
              status: 'completed',
              current: r.stage.total,
              total: r.stage.total,
              failed: r.stage.failed,
              note:
                `已识别 ${r.stage.ok} 张出文字（在线 ${r.online} · 本地 ${r.local}）` +
                (r.timeouts > 0 ? ` · 超时 ${r.timeouts}` : '') +
                (r.cached > 0 ? ` · 缓存命中 ${r.cached}` : '') +
                (r.stage.failed ? ` · 失败 ${r.stage.failed}` : ''),
              ...(r.stage.failures ? { failures: r.stage.failures } : {}),
            },
            { persist: true },
          );
        });
      }

      // Run the batch concurrently; one stage's failure shouldn't sink the rest.
      const settled = await Promise.allSettled([...jobs.map((j) => j()), messageJob]);
      const firstError = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (firstError) throw firstError.reason;
      if (aborted()) {
        if (!paused()) task.status = 'cancelled';
        return;
      }
      this.touchStage(
        task,
        'finalize',
        { status: 'running', current: 0, note: '整理资源与回写归档…' },
        { persist: true },
      );

      if (task.resourceOnly && task.content && !aborted())
        await collectContentResources(outDir, task.content, {
          scan,
          senders,
          avatarLocal: this.deps.avatarLocal,
          dress: this.deps.dressInstall,
          usage: dressUsage,
          dressManifest,
          faces,
          emojiDir: this.deps.emojiDir,
          marketFaceVariants: this.deps.marketFaceVariants,
          signal: abort.signal,
          copyPrimary: false,
        });
      if (!task.resourceOnly && task.archiveId && !task.chatlab && !aborted()) {
        const archive = await this.archiveOptions(task);
        if (
          task.content &&
          !formats.some(
            (format) => format === 'json' || format === 'jsonl' || format === 'jsonl.gz',
          )
        )
          await exportArchiveConversation(
            this.msgsFor(task),
            {
              kind: task.kind,
              conv: task.conv,
              outputPath: task.filePath!,
              format: 'json',
              archive,
              range: task.range,
              roam,
              write: false,
              onResource: (resource) => this.rememberResource(task.id, resource),
            },
            this.senderDeps(task) ?? {},
          );
        const metadata =
          this.resourceMetadata.get(task.id) ?? new Map<string, ResourceDirectoryEntry>();
        if (task.content)
          for (const resource of await collectContentResources(outDir, task.content, {
            scan,
            senders,
            avatarLocal: this.deps.avatarLocal,
            dress: this.deps.dressInstall,
            usage: dressUsage,
            dressManifest,
            faces,
            emojiDir: this.deps.emojiDir,
            marketFaceVariants: this.deps.marketFaceVariants,
            signal: abort.signal,
          }))
            metadata.set(resource.sourceId, resource);
        const additionalEntries = await selectedResourceEntries(
          outDir,
          [...metadata.values()],
          archive,
        );
        const readResult = <T>(file: string): T | undefined =>
          existsSync(join(outDir, file))
            ? (JSON.parse(readFileSync(join(outDir, file), 'utf8')) as T)
            : undefined;
        const transcripts = readResult<Record<string, string>>('transcripts.json');
        const ocr = readResult<{ images?: Record<string, { text?: string }> }>(
          OCR_RESULTS_FILE,
        )?.images;
        const paths = this.exportFilePaths(task, outDir);
        const needsFinalization =
          additionalEntries.length > 0 ||
          wantMedia ||
          Object.values(transcripts ?? {}).some(Boolean) ||
          Object.values(ocr ?? {}).some((value) => Boolean(value.text));
        for (const [index, format] of formats.entries())
          if (
            needsFinalization &&
            (format === 'json' || format === 'jsonl' || format === 'jsonl.gz')
          ) {
            await finalizeArchiveMessages(paths[index]!, format, {
              media: wantMedia,
              transcripts,
              ocr,
              signal: abort.signal,
              additionalEntries,
            });
          }
        const viewFormats = formats
          .map((format, index) => ({ format, index }))
          .filter(
            ({ format }) =>
              format !== 'json' &&
              format !== 'jsonl' &&
              format !== 'jsonl.gz' &&
              format !== 'vcard' &&
              format !== 'chatlab.json' &&
              format !== 'chatlab.jsonl' &&
              task.content?.messages === 'none',
          );
        if (viewFormats.length > 0) {
          // 多个派生视图共享同一次归档扫描：逐条扇出到各格式写入器；单个视图
          // 失败（含打开失败）只作废该文件，其余视图照常收尾，最后抛出第一个错误。
          const views = await Promise.all(
            viewFormats.map(async ({ format, index }) => {
              const view: {
                format: ExportFormat;
                error: unknown;
                writer?: ArchiveViewWriter;
              } = { format, error: undefined };
              try {
                view.writer = await openArchiveView(
                  paths[index]!,
                  format as 'txt' | 'csv' | 'xlsx' | 'html',
                );
              } catch (error) {
                view.error = error;
              }
              return view;
            }),
          );
          const active = new Set(views.filter((view) => view.writer && !view.error));
          const emitAll = async (entry: ArchiveEntry): Promise<void> => {
            await Promise.all(
              [...active].map(async (view) => {
                try {
                  await view.writer!.emit(entry);
                } catch (error) {
                  active.delete(view);
                  view.error = error;
                  await view.writer!.abort();
                }
              }),
            );
          };
          try {
            await exportArchiveConversation(
              this.msgsFor(task),
              {
                kind: task.kind,
                conv: task.conv,
                outputPath: paths[viewFormats[0]!.index]!,
                format: 'json',
                archive,
                range: task.range,
                roam,
                profiles: this.deps.contacts,
                write: false,
                onEntry: emitAll,
              },
              this.senderDeps(task) ?? {},
            );
            for (const entry of additionalEntries) await emitAll(entry);
          } catch (error) {
            for (const view of views) await view.writer?.abort();
            throw error;
          }
          for (const view of active)
            try {
              await view.writer!.commit();
            } catch (error) {
              view.error = error;
              await view.writer!.abort();
            }
          const failedView = views.find((view) => view.error);
          if (failedView) throw failedView.error;
        }
        this.resourceMetadata.delete(task.id);
      }

      // 防御：所有子任务都已 settle，不应再有阶段处于 running / pending。
      // 若仍有（例如某阶段因条件未启动），记录警告便于排查，而不是静默完成。
      const dangling = task.stages.filter(
        (s) => s.key !== 'finalize' && (s.status === 'running' || s.status === 'pending'),
      );
      if (dangling.length > 0) {
        this.log(
          id,
          'task',
          `警告：阶段 ${dangling.map((s) => s.label).join('、')} 仍处于未完成状态`,
          'warn',
        );
      }

      if (aborted()) {
        if (!paused()) task.status = 'cancelled';
        return;
      }
      this.touchStage(task, 'finalize', { current: 1, note: '发布归档文件…' });
      if (task.archiveTargets) {
        const targets = task.archiveTargets;
        const root = dirname(Object.values(targets)[0]!);
        const staged = this.exportFilePaths(task, outDir);
        const published: Record<string, string> = {};
        const { copyFile, constants } = await import('node:fs/promises');
        for (const [index, format] of formats.entries()) {
          if (format === 'json' || format === 'jsonl' || format === 'jsonl.gz') {
            const target = targets[format];
            if (!target) throw new Error('未选择该格式的正式归档。');
            const updated = await updateArchiveFile(target, staged[index]!, format, abort.signal);
            task.current = Math.max(task.current, updated.messageCount);
            task.total = Math.max(task.total ?? 0, task.current);
            task.formatCounts ??= {};
            task.formatCounts[format] = updated.messageCount;
            published[format] = target;
          } else {
            const target = join(
              root,
              `${sanitizeSegment(task.name, 'export')}-${task.id}.${format}`,
            );
            await copyFile(staged[index]!, target, constants.COPYFILE_EXCL);
            published[format] = target;
          }
        }
        task.publishedOutputs = published;
        task.archivePublished = true;
        task.outputDirectory = root;
        task.filePath = published[formats[0]!];
        task.bundleDir = existsSync(join(root, '.weq-export')) ? root : undefined;
        task.formatCheckpoints = {};
        if (task.save) {
          task.save.status = 'saved';
          task.save.path = task.bundleDir ?? task.filePath;
        }
        rmSync(outDir, { recursive: true });
      }
      this.touchStage(task, 'finalize', { current: 2, note: '检查消息完整性…' });
      for (const key of task.skippedStages ?? []) {
        const stage = this.stage(task, key);
        if (stage) {
          stage.status = 'skipped';
          stage.note = '用户跳过';
        }
      }
      const journal = this.journals.get(id);
      if (journal && (task.kind === 'group' || task.kind === 'c2c')) {
        const previous = task.mergeWarnings;
        task.mergeWarnings = await journal.inspectWarnings(task.kind, task.conv);
        if (!journal.sourceCompared && previous) {
          task.mergeWarnings.conflictingMessages = previous.conflictingMessages;
          task.mergeWarnings.conflictMessageIds = previous.conflictMessageIds;
        }
        const warnings = task.mergeWarnings;
        if (warnings.conflictingMessages || warnings.sequenceGapCount) {
          const notice = `归档保留原消息：${warnings.conflictingMessages} 条消息内容与现有记录不同；发现 ${warnings.sequenceGapCount} 段可疑序号缺口（不代表已证实丢失消息）${supportsExportReport(task) ? '，请查看完整性报告' : ''}。`;
          this.log(id, 'message', notice, 'warn');
          this.emit('progress', {
            taskId: id,
            status: task.status,
            current: task.current,
            progress: task.progress,
            message: notice,
            notice,
          });
        }
      }
      task.sourceChanged =
        !!task.resumeBinding &&
        Boolean(
          task.guild
            ? this.deps.guildDirect?.exportSourceStamp?.() !== task.resumeBinding.source
            : this.msgs.exportSourceStamp &&
                task.resumeBinding.source !== this.msgs.exportSourceStamp(task.kind, task.conv),
        );
      this.touchStage(task, 'finalize', { current: 3, note: '校验导出文件…' });
      task.outputHashes = await this.hashMessageOutputs(task);
      if (aborted()) {
        if (!paused()) task.status = 'cancelled';
        return;
      }
      task.status = 'completed';
      task.progress = 100;
      if (task.directOutput && task.save) {
        task.save.status = 'saved';
        task.save.path = task.bundleDir ?? task.filePath;
        delete task.save.error;
      }
      this.log(
        id,
        'task',
        `导出完成：${task.current} 条${task.bundleDir ? '（含资源 bundle）' : ''}`,
      );
      // 终态只在 finally 持久化后统一推送，避免提前触发自动保存。
      Object.assign(this.stage(task, 'finalize')!, {
        status: 'completed',
        current: 4,
        note: '收尾完成',
      });
      this.log(id, 'finalize', '收尾与校验完成');
    } catch (e) {
      if (aborted() && (paused() || task.status === 'cancelled')) return;
      let failure = e;
      if (isLikelyCorruptionError(failure)) {
        try {
          await this.databaseRecoveryFor(task).failedRead(failure);
        } catch (decision) {
          failure = decision;
        }
      }
      if (failure instanceof DatabaseRecoveryStopped) {
        task.status = 'paused';
        task.error = failure.message;
        abort.abort();
        this.log(id, 'task', task.error, 'warn');
        return;
      }
      task.status = 'failed';
      task.error = String((failure as Error)?.message ?? failure);
      // Mark the running stage failed so the UI shows where it broke.
      const running = task.stages.find((s) => s.status === 'running');
      if (running) {
        running.status = 'failed';
        running.note = task.error;
      }
      this.log(id, 'task', `导出失败：${task.error}`, 'error');
    } finally {
      finishWrite?.();
      if (aborted() && !paused()) task.status = 'cancelled';
      if (paused()) {
        const journal = this.journals.get(id);
        task.current = Math.max(
          task.current,
          journal?.count ?? 0,
          ...Object.values(task.formatCheckpoints ?? {}).map(
            (checkpoint) => checkpoint.result.messageCount,
          ),
        );
        if (
          journal &&
          (journal.sourceCompared || !task.mergeWarnings) &&
          (task.kind === 'group' || task.kind === 'c2c')
        )
          task.mergeWarnings = journal.mergeWarnings(task.kind, task.conv);
      }
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.journals.delete(id);
      this.filteredSources.delete(id);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message:
          task.status === 'completed'
            ? '导出完成'
            : paused()
              ? (task.error ?? '已暂停，可继续或收尾')
              : (task.error ?? '已取消'),
      });
    }
  }

  /**
   * QQ 空间说说导出：翻页拉说说 → 写 json/txt/html →（可选）下载配图。
   * 独立于消息流水线；`conv` 是目标空间 uin（好友或自己），拉取能力走注入的
   * `deps.qzone`。含 html 格式时强制下载配图。
   */
  private async runQzoneTask(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task || task.status === 'cancelled') return;

    task.status = 'running';
    task.updatedAt = Date.now();
    this.saveTasks();

    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    const aborted = (): boolean => abort.signal.aborted;
    let bundle: AtomicExportBundle | null = null;

    try {
      if (!this.deps.qzone) throw new Error('QQ 空间拉取能力不可用（需在线 QQ）。');
      const checkpoint = this.checkpoint(task, abort.signal);
      const qzone = checkpointQzone(this.deps.qzone, checkpoint, existsSync(checkpoint.directory));
      // HTML 导出靠本地配图渲染，含 html 格式时强制下载配图（不管用户是否勾选）。
      const formats = task.formats?.length ? task.formats : [task.format];
      const wantMedia = Boolean(task.media?.exportMedia) || formats.includes('html');
      // HTML 需要完整渲染：含 html 格式时同样强制拉取评论 / 点赞（能力不可用时跳过）。
      const wantInteraction = Boolean(
        (task.qzoneInteractions || formats.includes('html')) &&
          (qzone.fetchInteractions || qzone.fetchLikes || qzone.fetchLikesResult),
      );
      // 每次空间导出都包含正文与 coverage，必须在私有 staging 中全部完成后整体发布。
      bundle = this.resumableBundle(task);
      const outDir = bundle.stageDir;
      const mediaRoot = wantMedia ? join(outDir, 'media') : undefined;
      const mediaStore =
        wantMedia || task.qzoneAlbums
          ? new QzoneMediaStore(join(outDir, 'media'), checkpoint)
          : undefined;
      const history =
        task.qzonePosts !== false && task.qzoneTids === undefined
          ? new QzoneHistoryStore(checkpoint.directory, task.conv)
          : null;
      const resume = history?.resumeState();

      this.touchStage(
        task,
        'message',
        {
          status: task.qzonePosts === false ? 'skipped' : 'running',
          note: formats.length > 1 ? `拉取说说 × ${formats.length} 种格式…` : '拉取说说…',
        },
        { persist: true },
      );
      // 说说 / 互动 / 配图只拉一次，多格式产物共用 —— 若按格式各拉一次，只有第一份
      // 带互动与本地配图，排在后面的 HTML 会退化成「无评论无赞 + 远端图」的空壳。
      const data: QzoneExportData =
        task.qzonePosts === false
          ? { rows: [], mediaOk: 0, mediaFailed: 0 }
          : await checkpoint.run(
              'qzone-collected',
              () =>
                collectQzone(
                  {
                    checkpoint,
                    targetUin: task.conv,
                    tids: task.qzoneTids,
                    range: task.qzoneTids === undefined ? task.range : undefined,
                    mediaRoot,
                    mediaStore,
                    includeInteraction: wantInteraction,
                    onProgress: (current, total, note) => {
                      if (aborted()) return;
                      this.touchStage(task, 'message', {
                        status: 'running',
                        current,
                        total: total || current,
                        note,
                      });
                      this.log(id, 'message', note);
                    },
                    onMedia: (done, total) => {
                      if (aborted()) return;
                      this.touchStage(task, 'media', {
                        status: 'running',
                        current: done,
                        total,
                        note: `下载 ${done}/${total}`,
                      });
                      this.log(id, 'media', `下载媒体 ${done}/${total}`);
                    },
                    onInteraction: (done, total, note) => {
                      if (aborted()) return;
                      this.touchStage(task, 'message', {
                        status: 'running',
                        current: done,
                        total: total || done,
                        note,
                      });
                      this.log(id, 'message', note);
                    },
                    ...(resume
                      ? {
                          startPos: resume.startPos,
                          initialRows: resume.rows,
                          expectedAnchorTids: resume.anchorTids,
                          expectedAnchors: resume.anchors,
                        }
                      : {}),
                    relocateCursor: true,
                    ...(history
                      ? {
                          onPage: async (page: QzonePageCapture) => history.savePage(page),
                          onRawInteraction: async (capture: {
                            kind: QzoneRawKind;
                            tid?: string;
                            response: string;
                          }) => history.saveInteractionRaw(capture),
                        }
                      : {}),
                    signal: abort.signal,
                  },
                  qzone,
                ),
              (value) =>
                (value.mediaOutcomes ?? []).flatMap((item) =>
                  item.status === 'saved' && mediaRoot ? [join(mediaRoot, item.path)] : [],
                ),
            );
      if (aborted()) {
        if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
        return;
      }
      const count = data.rows.length;
      const { mediaOk, mediaFailed } = data;
      data.history = history?.summary();
      const interactionSummary = data.interaction
        ? data.interaction.failed
          ? '互动拉取失败（正文已导出）'
          : data.interaction.posts > 0
            ? `互动 ${data.interaction.posts} 条 · 评论 ${data.interaction.comments} / 赞 ${data.interaction.likes}`
            : '未发现评论 / 点赞'
        : undefined;
      if (interactionSummary) this.log(id, 'message', interactionSummary);

      let firstFilePath = '';
      task.formatCounts = {};
      for (let i = 0; task.qzonePosts !== false && i < formats.length; i += 1) {
        abort.signal.throwIfAborted();
        const format = formats[i]!;
        const outPath = join(
          outDir,
          `${sanitizeSegment(task.name, task.conv || task.id)}.${format}`,
        );
        if (i === 0) firstFilePath = outPath;
        const qzoneFormat =
          format === 'txt'
            ? 'txt'
            : format === 'html'
              ? 'html'
              : format === 'jsonl' || format === 'jsonl.gz'
                ? format
                : 'json';
        await checkpoint.file(['qzone-format', format], outPath, async () =>
          writeQzone(qzoneFormat, data, {
            name: task.name,
            targetUin: task.conv,
            outputPath: outPath,
            localMedia: Boolean(mediaRoot),
            archive: await this.archiveOptions(task),
          }),
        );
        task.formatCounts[format] = count;
        if (formats.length > 1) {
          this.log(id, 'message', `格式 ${format.toUpperCase()} 完成：${count} 条说说`);
        }
      }

      let albumCount = 0;
      let albumMediaOk = 0;
      let albumMediaFailed = 0;
      if (task.qzoneAlbums) {
        if (
          !qzone.fetchAlbumPage ||
          !qzone.fetchAlbumPhotos ||
          !qzone.fetchAlbumVideo ||
          !mediaStore
        )
          throw new Error('空间相册导出能力不可用。');
        this.touchStage(task, 'file', { status: 'running', note: '读取相册与媒体…' });
        const albums = await checkpoint.file(
          'qzone-albums-output',
          join(outDir, 'albums'),
          async () =>
            exportQzoneAlbums(
              {
                archive: await this.archiveOptions(task),
                targetUin: task.conv,
                directory: outDir,
                range: task.range,
                formats,
                media: mediaStore,
                downloadMedia: wantMedia,
                signal: abort.signal,
                progress: (current, total) => this.touchStage(task, 'file', { current, total }),
              },
              {
                fetchAlbumPage: qzone.fetchAlbumPage!,
                fetchAlbumPhotos: qzone.fetchAlbumPhotos!,
                fetchAlbumVideo: qzone.fetchAlbumVideo!,
              },
            ),
        );
        albumCount = albums.total;
        albumMediaOk = albums.ok;
        albumMediaFailed = albums.failed.length;
        this.touchStage(task, 'file', {
          status: 'completed',
          current: albums.total,
          total: albums.total,
          failed: albums.failed.length,
          failures: albums.failed.slice(0, 100).map((failure) => ({ stage: 'file', ...failure })),
          note: `${albums.albums} 本相册 · ${albums.ok} 项${albums.failed.length ? ` · 失败 ${albums.failed.length}` : ''}`,
        });
        if (!firstFilePath) firstFilePath = join(outDir, 'albums', `index.${formats[0] ?? 'json'}`);
      }

      abort.signal.throwIfAborted();
      history?.writeSnapshot(join(outDir, 'qzone-history.json'));
      this.finalizing.add(id);
      const updated = await this.publishDomainUpdate(task, outDir, abort.signal);
      if (updated) bundle.discard();
      else {
        bundle.publish();
        task.filePath = join(bundle.finalDir, firstFilePath.slice(outDir.length + 1));
        task.bundleDir = bundle.finalDir;
      }
      task.current = count + albumCount;
      task.total = count + albumCount;
      task.status = 'completed';
      task.progress = 100;
      this.touchStage(
        task,
        'message',
        {
          status: task.qzonePosts === false ? 'skipped' : 'completed',
          current: count,
          total: count,
          note: [
            formats.length > 1 ? `${count} 条 · ${formats.length} 种格式` : `${count} 条说说`,
            ...(interactionSummary ? [interactionSummary] : []),
          ].join(' · '),
        },
        { persist: true },
      );
      if (wantMedia) {
        this.touchStage(
          task,
          'media',
          {
            status: 'completed',
            current: mediaOk + mediaFailed + albumCount,
            total: mediaOk + mediaFailed + albumCount,
            failed: mediaFailed + albumMediaFailed,
            note: `已处理媒体引用 ${mediaOk + albumMediaOk}${mediaFailed + albumMediaFailed ? ` · 失败 ${mediaFailed + albumMediaFailed}` : ''}`,
          },
          { persist: true },
        );
      }
      task.status = 'completed';
      task.progress = 100;
    } catch (e) {
      if (aborted()) {
        if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
        return;
      }
      task.status = 'failed';
      task.error = String((e as Error)?.message ?? e);
      const running = task.stages.find((s) => s.status === 'running');
      if (running) {
        running.status = 'failed';
        running.note = task.error;
      }
      this.log(id, 'task', `导出失败：${task.error}`, 'error');
    } finally {
      if (task.status === 'cancelled') bundle?.discard();
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message:
          task.status === 'completed'
            ? '导出完成'
            : this.tasks.get(id)?.status === 'paused'
              ? '已暂停'
              : (task.error ?? '已取消'),
      });
    }
  }

  /**
   * 联系人导出：拉好友/群成员写表 →（可选）下载头像。独立于消息流水线；
   * `contacts.scope==='group'` 时 `conv` 为群号，拉取能力走注入的 `deps.contacts`。
   */
  private async runContactsTask(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task || task.status === 'cancelled') return;

    task.status = 'running';
    task.updatedAt = Date.now();
    this.saveTasks();

    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    const aborted = (): boolean => abort.signal.aborted;
    const paused = (): boolean => task.status === 'paused';

    try {
      if (!this.deps.contacts) throw new Error('联系人数据拉取能力不可用。');
      const checkpoint = this.checkpoint(task, abort.signal);
      const deps = checkpointContacts(this.deps.contacts, checkpoint);
      const avatarCache = this.deps.avatarCache;
      const wantAvatars = Boolean(task.exportAvatar && avatarCache);

      const formats = normaliseContactsFormats(
        task.formats?.length ? task.formats : [task.format],
        task.contacts?.scope !== 'friends',
      );
      task.format = formats[0]!;
      task.formats = formats;
      // 有头像或多格式 → 产物为 bundle 目录（表文件 + avatars/），否则单文件。
      const isBundle = wantAvatars || formats.length > 1;
      const outDir = task.domainUpdate
        ? join(this.cacheDir, `.contacts-${id}-${task.scanId}`)
        : isBundle
          ? join(this.cacheDir, `bundle-${id}`)
          : this.cacheDir;
      if (isBundle || task.domainUpdate) mkdirSync(outDir, { recursive: true });
      if (isBundle && !task.domainUpdate) task.bundleDir = outDir;
      const uins = wantAvatars ? new Set<string>() : undefined;

      if (task.exportAvatar && !avatarCache) {
        const s = this.stage(task, 'avatar');
        if (s) {
          s.status = 'skipped';
          s.note = '头像服务不可用';
        }
      }

      // ---- stage: 导出联系人（多格式时逐格式写表，头像只下一份） ----
      this.touchStage(
        task,
        'message',
        { status: 'running', note: formats.length > 1 ? '开始导出多格式…' : '开始导出' },
        { persist: true },
      );
      const onReadProgress = (_current: number, _total: number, note: string): void => {
        if (aborted()) return;
        this.touchStage(task, 'message', { note });
        this.log(id, 'message', note);
      };
      const common = {
        uids: task.contacts?.uids,
        collectUins: uins,
        onProgress: onReadProgress,
        signal: abort.signal,
      };
      const captured = await checkpoint.run('contact-snapshot', async () => {
        const snapshot =
          task.contacts?.scope === 'groups'
            ? {
                scope: 'groups' as const,
                rows: await collectGroupDirectory(
                  {
                    groupIds: task.contacts.groupIds,
                    signal: abort.signal,
                    onProgress: onReadProgress,
                  },
                  deps,
                ),
              }
            : task.contacts?.scope === 'group'
              ? {
                  scope: 'group' as const,
                  rows: await collectGroupMembers({ ...common, groupCode: task.conv }, deps),
                }
              : {
                  scope: 'friends' as const,
                  rows: await collectFriends(
                    { ...common, categoryIds: task.contacts?.categoryIds },
                    deps,
                  ),
                };
        return { snapshot, uins: [...(uins ?? [])] };
      });
      const snapshot = captured.snapshot;
      for (const uin of captured.uins) uins?.add(uin);
      task.total = snapshot.rows.length;
      const rowUnit = snapshot.scope === 'groups' ? '个群聊' : '位联系人';
      task.current = 0;
      task.formatCounts = {};
      for (let i = 0; i < formats.length; i += 1) {
        abort.signal.throwIfAborted();
        const format = formats[i]!;
        const ext = format === 'vcard' ? 'vcf' : format;
        const outPath = join(
          outDir,
          task.domainUpdate
            ? `${basename(task.domainUpdate.primaryRelative, fileExtension(task.domainUpdate.primaryRelative))}.${ext}`
            : `${isBundle ? sanitizeSegment(task.name, task.conv || task.id) : task.id}.${ext}`,
        );
        if (i === 0) {
          task.filePath = outPath;
        }
        this.touchStage(
          task,
          'message',
          {
            current: i,
            total: formats.length,
            note: `正在写入 ${format.toUpperCase()} · ${snapshot.rows.length} ${rowUnit}`,
          },
          { persist: true },
        );
        abort.signal.throwIfAborted();
        const sourcePath = join(checkpoint.directory, `contact-${format}.source`);
        await checkpoint.file(['contact-format', format], sourcePath, async () => {
          if (snapshot.scope === 'groups')
            await writeGroupDirectory(
              snapshot.rows,
              format === 'vcard' ? 'csv' : format,
              sourcePath,
              await this.archiveOptions(task),
            );
          else if (snapshot.scope === 'group')
            await writeGroupMembers(
              snapshot.rows,
              format === 'vcard' ? 'csv' : format,
              sourcePath,
              await this.archiveOptions(task),
              task.conv,
            );
          else
            await writeFriends(snapshot.rows, format, sourcePath, await this.archiveOptions(task));
        });
        const { copyFile } = await import('node:fs/promises');
        await copyFile(sourcePath, outPath);
        if (aborted()) {
          if (!paused()) task.status = 'cancelled';
          return;
        }
        task.current = snapshot.rows.length;
        task.formatCounts[format] = snapshot.rows.length;
        this.touchStage(task, 'message', {
          current: i + 1,
          total: formats.length,
          note: `已写入 ${format.toUpperCase()} · ${snapshot.rows.length} ${rowUnit}`,
        });
        this.log(
          id,
          'message',
          `格式 ${format.toUpperCase()} 完成：${snapshot.rows.length} ${rowUnit}`,
        );
      }

      this.touchStage(
        task,
        'message',
        {
          status: 'completed',
          current: formats.length,
          total: formats.length,
          note:
            formats.length > 1
              ? `${snapshot.rows.length} ${rowUnit} × ${formats.length} 种格式`
              : `${snapshot.rows.length} ${rowUnit}`,
        },
        { persist: true },
      );

      // ---- stage: 下载头像（可选） ----
      if (wantAvatars && uins && avatarCache) {
        this.touchStage(
          task,
          'avatar',
          { status: 'running', total: uins.size, current: 0, note: `下载 0/${uins.size}` },
          { persist: true },
        );
        const r = await exportAvatars(avatarCache, uins, outDir, {
          localOnly: task.completeAvatar === false,
          localFile: this.deps.avatarLocal
            ? async (uin) =>
                (await this.deps.avatarLocal!(uin, 'big'))?.path ??
                (await this.deps.avatarLocal!(uin, 'small'))?.path ??
                null
            : undefined,
          signal: abort.signal,
          checkpoint,
          onProgress: (done, total) => {
            if (aborted()) return;
            this.touchStage(task, 'avatar', {
              current: done,
              total,
              note: `下载 ${done}/${total}`,
            });
            // 头像量可能上千，按 50 个一批打日志，避免刷屏。
            if (done % 50 === 0 || done === total) {
              this.log(id, 'avatar', `下载头像 ${done}/${total}`);
            }
          },
        });
        task.avatarCount = r.ok;
        this.touchStage(
          task,
          'avatar',
          {
            status: 'completed',
            current: r.total,
            total: r.total,
            failed: r.failed,
            note: `已下载 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
          },
          { persist: true },
        );
        const metadata: ResourceDirectoryEntry[] = [...uins].map((uin) => {
          const file = ['png', 'jpg', 'gif', 'webp']
            .map((ext) => `avatars/${uin}.${ext}`)
            .find((path) => existsSync(join(outDir, path)));
          return {
            sourceId: `contact-avatar:${uin}`,
            name: uin,
            type: 'photo',
            path: file,
            status: file ? undefined : 'missing',
          };
        });
        const entries = await selectedResourceEntries(
          outDir,
          metadata,
          await this.archiveOptions(task),
        );
        for (const format of formats)
          if (format === 'json' || format === 'jsonl' || format === 'jsonl.gz') {
            const path = join(
              outDir,
              task.domainUpdate
                ? `${basename(task.domainUpdate.primaryRelative, fileExtension(task.domainUpdate.primaryRelative))}.${format}`
                : `${isBundle ? sanitizeSegment(task.name, task.conv || task.id) : task.id}.${format}`,
            );
            await finalizeArchiveMessages(path, format, {
              media: false,
              signal: abort.signal,
              additionalEntries: entries,
            });
          }
      }
      if (aborted()) {
        if (!paused()) task.status = 'cancelled';
        return;
      }
      this.finalizing.add(id);
      if (await this.publishDomainUpdate(task, outDir, abort.signal))
        rmSync(outDir, { recursive: true });
      task.status = 'completed';
      task.progress = 100;
    } catch (e) {
      if (aborted()) return;
      task.status = 'failed';
      task.error = String((e as Error)?.message ?? e);
      const running = task.stages.find((s) => s.status === 'running');
      if (running) {
        running.status = 'failed';
        running.note = task.error;
      }
      this.log(id, 'task', `导出失败：${task.error}`, 'error');
    } finally {
      if (aborted() && !paused()) task.status = 'cancelled';
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message:
          task.status === 'completed'
            ? '导出完成'
            : (task.error ?? (paused() ? '已暂停' : '已取消')),
      });
    }
  }

  /** 只写任务创建时的生成记录快照，不回读模型或真实 QQ 消息源。 */
  private async runGeneratedTask(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task?.generated || task.status === 'cancelled') return;
    task.status = 'running';
    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    this.saveTasks();
    let bundle: AtomicExportBundle | null = null;
    try {
      const checkpoint = this.checkpoint(task, abort.signal);
      bundle = this.resumableBundle(task);
      if (!task.generatedResourceCache)
        task.generatedResourceCache = discoverGeneratedResources(task.generated).map(
          (reference) => ({ reference }),
        );
      const resourceCache = task.generatedResourceCache;
      if (resourceCache.length && !this.stage(task, 'media'))
        task.stages.unshift({
          key: 'media',
          label: '保存生成资源',
          status: 'pending',
          current: 0,
          total: resourceCache.length,
        });
      const privateDirectory = join(
        this.cacheDir,
        `generated-resources-${sanitizeSegment(id, 'generated')}`,
      );
      if (resourceCache.length)
        this.touchStage(
          task,
          'media',
          { status: 'running', current: 0, total: resourceCache.length, note: '复制本地生成资源' },
          { persist: true },
        );
      const resources = await bundleGeneratedResources({
        cache: resourceCache,
        privateDirectory,
        outputDirectory: bundle.stageDir,
        resolve: this.deps.generatedResource,
        signal: abort.signal,
        checkpoint: (current) => {
          this.touchStage(
            task,
            'media',
            { status: 'running', current, total: resourceCache.length },
            { persist: true },
          );
        },
        outputCheckpoint: checkpoint,
      });
      task.generatedResourceReport = resources.manifest;
      writeFileAtomicSync(
        join(bundle.stageDir, 'generated-resources.json'),
        JSON.stringify(resources.manifest, null, 2),
      );
      const missingResources = resources.manifest.entries.filter(
        (entry) => entry.status === 'missing' || entry.offline?.complete === false,
      ).length;
      if (resourceCache.length)
        this.touchStage(
          task,
          'media',
          {
            status: 'completed',
            current: resourceCache.length,
            total: resourceCache.length,
            failed: missingResources,
            failures: resources.manifest.entries
              .flatMap((entry) =>
                entry.status === 'missing'
                  ? [
                      {
                        stage: 'media' as const,
                        fileName: entry.name,
                        error: entry.error ?? '本地资源缺失',
                      },
                    ]
                  : (entry.offline?.resources ?? [])
                      .filter((resource) => resource.error)
                      .map((resource) => ({
                        stage: 'media' as const,
                        fileName: `${entry.name} / ${resource.source}`,
                        error: resource.error!,
                      })),
              )
              .slice(0, 200),
            note: `${resourceCache.length - missingResources} 项已保存，${missingResources} 项缺失`,
          },
          { persist: true },
        );
      this.touchStage(
        task,
        'message',
        { status: 'running', current: 0, note: '写入本地生成记录快照' },
        { persist: true },
      );
      const formats = (task.formats ?? [task.format]) as GeneratedExportFormat[];
      const stem = sanitizeSegment(task.name, 'generated');
      task.formatCounts = {};
      for (const format of formats) {
        abort.signal.throwIfAborted();
        await checkpoint.file(
          ['generated-format', format],
          join(bundle.stageDir, `${stem}.${format}`),
          async () =>
            writeGeneratedContent(
              task.generated!,
              format,
              join(bundle!.stageDir, `${stem}.${format}`),
              resources.manifest,
              await this.archiveOptions(task),
            ),
        );
        abort.signal.throwIfAborted();
        task.formatCounts[format] = task.generated.messages.length;
      }
      abort.signal.throwIfAborted();
      this.finalizing.add(id);
      const updated = await this.publishDomainUpdate(task, bundle.stageDir, abort.signal);
      if (updated) bundle.discard();
      else {
        bundle.publish();
        task.bundleDir = bundle.finalDir;
        task.filePath = join(bundle.finalDir, `${stem}.${formats[0]}`);
      }
      task.current = task.generated.messages.length;
      for (const item of resourceCache) {
        const relative = resources.published.get(item.reference.key);
        if (!updated && resources.manifest.complete && item.snapshot && relative) {
          item.snapshot.directory = join(bundle.finalDir, relative);
          item.snapshot.inventory = [
            ...(await inventoryExportOutput(item.snapshot.directory, abort.signal)),
          ];
          if (
            item.snapshot.entry &&
            resources.manifest.entries.find((entry) => entry.key === item.reference.key)?.offline
          )
            item.snapshot.sourcePath = join(item.snapshot.directory, item.snapshot.entry);
        }
      }
      task.status = 'completed';
      task.progress = 100;
      this.touchStage(task, 'message', {
        status: 'completed',
        current: task.current,
        total: task.current,
        note: `${task.current} 条本地生成记录`,
      });
      if (
        this.saveTasks() &&
        resources.manifest.complete &&
        !updated &&
        resourceCache.every((item) => !item.snapshot || resources.published.has(item.reference.key))
      ) {
        try {
          rmSync(privateDirectory, { recursive: true, force: true });
        } catch {
          this.log(id, 'task', '导出结果已保存，临时资源将在删除任务时清理。', 'warn');
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        task.status = 'failed';
        task.error = error instanceof Error ? error.message : String(error);
        this.touchStage(task, 'message', { status: 'failed', note: task.error });
      }
    } finally {
      if (abort.signal.aborted && this.tasks.get(id)?.status !== 'paused')
        task.status = 'cancelled';
      if (task.status === 'cancelled') bundle?.discard();
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message:
          task.status === 'completed'
            ? task.generatedResourceReport?.complete === false
              ? '导出完成，部分生成资源缺失，请查看资源清单'
              : '导出完成'
            : (task.error ?? '导出已停止'),
      });
    }
  }

  /** 收藏独立读取、写表，不复用聊天消息源。 */
  private async runCollectionTask(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task || task.status === 'cancelled') return;

    task.status = 'running';
    task.updatedAt = Date.now();
    this.saveTasks();

    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    const aborted = (): boolean => abort.signal.aborted;
    const paused = (): boolean => this.tasks.get(id)?.status === 'paused';
    let bundle: AtomicExportBundle | null = null;

    try {
      if (!this.deps.collection) throw new Error('收藏数据拉取能力不可用。');
      const checkpoint = this.checkpoint(task, abort.signal);
      const deps = checkpointCollection(this.deps.collection, checkpoint);

      bundle = this.resumableBundle(task);
      const fileName = `${sanitizeSegment(task.name, task.conv || task.id)}.${task.format}`;
      const outPath = join(bundle.stageDir, fileName);

      this.touchStage(task, 'message', { status: 'running', note: '开始导出' }, { persist: true });
      let historyError: string | null = null;
      let history = deps.historySummary?.() ?? null;
      if (deps.syncHistory && !task.collection?.cids) {
        try {
          history = await deps.syncHistory(abort.signal);
          if (history && !history.complete) {
            historyError = '云收藏历史仅取得部分结果，已保留数据，可重新核对。';
            this.log(id, 'message', historyError, 'warn');
          }
        } catch (error) {
          if (aborted()) throw error;
          history = deps.historySummary?.() ?? history;
          historyError = error instanceof Error ? error.message : String(error);
          this.log(id, 'message', `云收藏历史同步未完成：${historyError}`, 'warn');
        }
      }
      const result = await checkpoint.file('collection-output', outPath, async () =>
        exportCollections(
          {
            archive: await this.archiveOptions(task),
            format: task.format as CollectionFormat,
            outputPath: outPath,
            kinds: task.collection?.kinds,
            cids: task.collection?.cids,
            onProgress: (current, total, note) => {
              if (aborted()) return;
              this.touchStage(task, 'message', { current, total, note });
              this.log(id, 'message', note);
            },
            signal: abort.signal,
          },
          deps,
        ),
      );
      if (aborted()) {
        if (!paused()) task.status = 'cancelled';
        return;
      }

      // Original responses may include other CIDs from the same batch. Do not
      // add whole-account raw history to a deliberately kind-filtered export.
      const includeRawHistory = !task.collection?.kinds?.length && !task.collection?.cids;
      if (includeRawHistory) {
        if (history && deps.writeHistorySnapshot)
          deps.writeHistorySnapshot(join(bundle.stageDir, 'collection-history.json'));
        deps.writeDetailSnapshot?.(join(bundle.stageDir, 'collection-details.json'));
      }
      writeFileAtomicSync(
        join(bundle.stageDir, 'coverage.json'),
        JSON.stringify(
          {
            version: 2,
            ...result.coverage,
            rawHistoryState: !includeRawHistory
              ? 'omitted-for-filtered-export'
              : deps.writeHistorySnapshot || deps.writeDetailSnapshot
                ? 'included'
                : 'unavailable',
            history,
            historyError,
          },
          null,
          2,
        ),
      );
      abort.signal.throwIfAborted();
      this.finalizing.add(id);
      const updated = await this.publishDomainUpdate(task, bundle.stageDir, abort.signal);
      if (updated) bundle.discard();
      else {
        bundle.publish();
        task.filePath = join(bundle.finalDir, fileName);
        task.bundleDir = bundle.finalDir;
      }
      task.current = result.count;
      this.touchStage(
        task,
        'message',
        {
          status: 'completed',
          current: result.count,
          total: result.count,
          note: `${result.count} 条收藏`,
        },
        { persist: true },
      );

      task.status = 'completed';
      task.progress = 100;
    } catch (e) {
      if (!aborted()) {
        task.status = 'failed';
        task.error = String((e as Error)?.message ?? e);
        const running = task.stages.find((s) => s.status === 'running');
        if (running) {
          running.status = 'failed';
          running.note = task.error;
        }
        this.log(id, 'task', `导出失败：${task.error}`, 'error');
      }
    } finally {
      if (aborted() && !paused()) task.status = 'cancelled';
      if (task.status === 'cancelled') bundle?.discard();
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message:
          task.status === 'completed'
            ? '导出完成'
            : (task.error ?? (paused() ? '已暂停' : '已取消')),
      });
    }
  }

  /**
   * 商城表情批量下载：对每套包 → 拉表情列表 + 恢复一次密钥 → 并发解密下载每张 GIF
   * 到 `bundle/<包名>/<表情名>.gif`。独立于消息流水线；解密能力走注入的
   * `deps.marketpack`（桥接 EmojiService）。单 `sticker` 阶段跨所有包累计进度。
   */
  private async runMarketPackTask(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task || task.status === 'cancelled') return;

    task.status = 'running';
    task.updatedAt = Date.now();
    this.saveTasks();

    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    const aborted = (): boolean => abort.signal.aborted;
    const checkpoint = this.checkpoint(task, abort.signal);

    try {
      const deps = this.deps.marketpack;
      if (!deps) throw new Error('商城表情解密下载能力不可用。');
      const packs = task.marketpack?.packs ?? [];

      const { mkdir, copyFile } = await import('node:fs/promises');
      const outDir = join(this.cacheDir, `bundle-${id}`);
      await mkdir(outDir, { recursive: true });
      task.bundleDir = outDir;

      // 先把每套包的表情列表拉齐，算出总张数（进度分母）。密钥每包恢复一次并缓存。
      this.touchStage(
        task,
        'sticker',
        { status: 'running', note: '获取表情列表…' },
        { persist: true },
      );
      const usedDirs = new Set<string>();
      const jobs: Array<{
        packId: string;
        packDir: string;
        hash: string;
        name: string;
        key?: string;
        fileName: string;
      }> = [];
      for (const pack of packs) {
        if (aborted()) {
          if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
          return;
        }
        const detail = await checkpoint.run(['market-detail', pack.id], () =>
          deps.getPackDetail(pack.id),
        );
        if (!detail || detail.items.length === 0) {
          this.log(id, 'sticker', `表情包「${pack.name}」无可用表情列表，已跳过`, 'warn');
          continue;
        }
        this.log(id, 'sticker', `表情包「${pack.name}」：共 ${detail.items.length} 张`);
        const key = (await checkpoint.run(['market-key', pack.id], () => deps.getPackKey(pack.id)))
          ?.key;
        const packDirName = uniqueName(sanitizeSegment(pack.name, pack.id), usedDirs);
        const packDir = join(outDir, packDirName);
        await mkdir(packDir, { recursive: true });
        const usedFiles = new Set<string>();
        for (const it of detail.items) {
          jobs.push({
            packId: pack.id,
            packDir,
            hash: it.hash,
            name: it.name,
            key,
            fileName: `${uniqueName(sanitizeSegment(it.name, it.hash), usedFiles)}.gif`,
          });
        }
      }

      const total = jobs.length;
      let done = 0;
      let ok = 0;
      const failures: MediaFailure[] = [];
      // task.total 起初是包套数（packs.length），下载开始后改成总张数，与 task.current 单位一致。
      task.total = total;
      this.touchStage(
        task,
        'sticker',
        { total, current: 0, note: `下载 0/${total}` },
        { persist: true },
      );

      // 并发解密下载（每张：CDN 加密流 → QQTEA 解密 → 缓存路径 → 复制进 bundle）。
      const CONCURRENCY = 6;
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          if (aborted()) return;
          const idx = next++;
          if (idx >= jobs.length) return;
          const job = jobs[idx]!;
          try {
            const target = join(job.packDir, job.fileName);
            await checkpoint.file(
              ['market-image', job.packId, job.hash, job.packDir, job.fileName],
              target,
              async () => {
                const src = await deps.getPackImagePath(job.packId, job.hash, job.key);
                if (!src) throw new Error('解密或下载失败');
                await copyFile(src, target);
              },
            );
            ok += 1;
          } catch (e) {
            if (failures.length < 100) {
              failures.push({
                stage: 'sticker',
                fileName: job.name || job.hash,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          } finally {
            done += 1;
            if (!aborted()) {
              task.current = done;
              this.touchStage(task, 'sticker', {
                current: done,
                total,
                note: `下载 ${done}/${total}`,
              });
              if (done % 50 === 0 || done === total) {
                this.log(id, 'sticker', `下载表情 ${done}/${total}`);
              }
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
      if (aborted()) {
        if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
        return;
      }

      const failed = total - ok;
      task.current = ok;
      task.total = total;
      this.touchStage(
        task,
        'sticker',
        {
          status: 'completed',
          current: total,
          total,
          failed,
          note: `已下载 ${ok}${failed ? ` · 失败 ${failed}` : ''}`,
          ...(failures.length ? { failures } : {}),
        },
        { persist: true },
      );

      task.status = 'completed';
      task.progress = 100;
    } catch (e) {
      if (aborted()) return;
      task.status = 'failed';
      task.error = String((e as Error)?.message ?? e);
      const running = task.stages.find((s) => s.status === 'running');
      if (running) {
        running.status = 'failed';
        running.note = task.error;
      }
      this.log(id, 'task', `导出失败：${task.error}`, 'error');
    } finally {
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message: task.status === 'completed' ? '下载完成' : (task.error ?? '已取消'),
      });
    }
  }

  /**
   * 导出表情包：按来源分别跑三段流水线（扫描 → 补全原图 → 写盘）。
   *   - own      = 读 emoji.db 收藏 + 本地 personal_emoji；缺原图用 CDN 下载，
   *                下载失败退到缩略图；
   *   - received = 扫描本地 emoji-recv；只有缩略图的用缩略图补一份。
   * 所有来源共用一个 bundle 目录，各自一个子文件夹。
   */
  private async runEmojiPackTask(id: string): Promise<void> {
    if (this.deferForNetwork(id)) return;
    const task = this.tasks.get(id);
    if (!task || task.status === 'cancelled') return;

    task.status = 'running';
    task.updatedAt = Date.now();
    this.saveTasks();

    const abort = new AbortController();
    this.abortControllers.set(id, abort);
    const aborted = (): boolean => abort.signal.aborted;
    const checkpoint = this.checkpoint(task, abort.signal);

    try {
      const deps = this.deps.emojipack;
      if (!deps) throw new Error('导出表情包能力不可用。');
      const scopes = task.emojipack?.scopes ?? (['own', 'received'] as EmojiPackScope[]);

      const { mkdir } = await import('node:fs/promises');
      const outDir = join(this.cacheDir, `bundle-${id}`);
      await mkdir(outDir, { recursive: true });
      task.bundleDir = outDir;

      // ── 阶段 1：扫描本地表情资源 ────────────────────────────────
      this.touchStage(
        task,
        'emojiscan',
        { status: 'running', note: '扫描本地表情…' },
        { persist: true },
      );
      const perScope = new Map<EmojiExportScope, EmojiExportItem[]>();
      let total = 0;
      for (const scope of scopes) {
        if (aborted()) {
          if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
          return;
        }
        const items = await checkpoint.run(['emoji-scan', scope], () =>
          scope === 'own' ? deps.listOwnItems() : deps.listReceivedItems(),
        );
        perScope.set(scope, items);
        total += items.length;
        this.log(id, 'emojiscan', `${scopeLabel(scope)}：本地命中 ${items.length} 张`);
      }
      task.total = total;
      this.touchStage(
        task,
        'emojiscan',
        { status: 'completed', current: total, total, note: `共 ${total} 张` },
        { persist: true },
      );
      if (total === 0 && task.emojipack?.format !== 'zip') {
        this.log(id, 'task', '没有找到任何表情，任务结束', 'warn');
        task.status = 'completed';
        task.progress = 100;
        return;
      }

      // ── 阶段 2：补全我自己的表情缺的原图（CDN 下载）────────────
      const downloadDir = join(outDir, '.cache');
      let downloadOk = 0;
      let downloadFailed = 0;
      const ownItems = perScope.get('own');
      if (ownItems && ownItems.length > 0) {
        const s = this.stage(task, 'emojidownload');
        if (s) {
          const candidates = ownItems.filter((it) => !it.oriPath && it.remoteUrl).length;
          if (candidates === 0) {
            s.status = 'completed';
            s.current = 0;
            s.total = 0;
            s.note = '无需补全';
            this.log(id, 'emojidownload', '我自己的表情原图都在本地，无需下载');
            this.saveTasks();
          } else {
            this.touchStage(
              task,
              'emojidownload',
              { status: 'running', current: 0, total: candidates, note: `下载 0/${candidates}` },
              { persist: true },
            );
            this.log(id, 'emojidownload', `开始补全原图：${candidates} 张`);
            const r = await resolveOwnOriginals(
              ownItems,
              downloadDir,
              (url, dest, signal) => deps.downloadImage(url, dest, signal),
              {
                onDownload: (done, t) => {
                  if (aborted()) return;
                  this.touchStage(task, 'emojidownload', {
                    current: done,
                    total: t,
                    note: `下载 ${done}/${t}`,
                  });
                },
                onLog: (text, level) => this.log(id, 'emojidownload', text, level),
              },
              abort.signal,
              6,
              checkpoint,
            );
            perScope.set('own', r.items);
            downloadOk = r.downloaded;
            downloadFailed = r.failed;
            this.touchStage(
              task,
              'emojidownload',
              {
                status: 'completed',
                current: candidates,
                total: candidates,
                failed: downloadFailed,
                note: `成功 ${downloadOk}${downloadFailed ? ` · 失败 ${downloadFailed}` : ''}`,
              },
              { persist: true },
            );
          }
        }
      }
      if (aborted()) {
        if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
        return;
      }

      // ── 阶段 3：写盘（原图优先 / 缩略图补全）────────────────────
      this.touchStage(
        task,
        'emojiwrite',
        { status: 'running', current: 0, total, note: `导出 0/${total}` },
        { persist: true },
      );
      let written = 0;
      let skipped = 0;
      const failures: MediaFailure[] = [];
      let writeDone = 0;
      for (const scope of scopes) {
        if (aborted()) {
          if (this.tasks.get(id)?.status !== 'paused') task.status = 'cancelled';
          return;
        }
        const items = perScope.get(scope) ?? [];
        if (items.length === 0) continue;
        const base = writeDone;
        const r = await writeEmojiBundle(
          scope,
          items,
          outDir,
          {
            onWrite: (done) => {
              if (aborted()) return;
              this.touchStage(task, 'emojiwrite', {
                current: base + done,
                total,
                note: `导出 ${base + done}/${total}`,
              });
            },
            onLog: (text, level) => this.log(id, 'emojiwrite', text, level),
          },
          abort.signal,
          8,
          checkpoint,
        );
        writeDone += items.length;
        written += r.written;
        skipped += r.skipped;
        failures.push(...r.failures);
        this.log(
          id,
          'emojiwrite',
          `${scopeLabel(scope)}：导出 ${r.written} 张（原图 ${r.copiedOri} · 缩略图补全 ${r.fromThumb}）` +
            (r.skipped ? ` · 放弃 ${r.skipped}` : ''),
          r.skipped > 0 ? 'warn' : 'info',
        );
      }
      abort.signal.throwIfAborted();

      this.touchStage(
        task,
        'emojiwrite',
        {
          status: 'completed',
          current: total,
          total,
          failed: skipped,
          note: `已导出 ${written} 张${skipped ? ` · 放弃 ${skipped}` : ''}`,
          ...(failures.length ? { failures: failures.slice(0, 200) } : {}),
        },
        { persist: true },
      );

      task.current = written;
      if (task.emojipack?.format === 'zip') {
        const entries = scopes.flatMap((scope) => {
          const folder = scopeDirName(scope);
          const directory = join(outDir, folder);
          if (!existsSync(directory)) return [];
          return readdirSync(directory, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .sort((a, b) => a.name.localeCompare(b.name, 'en'))
            .map((entry) => ({
              name: `${folder}/${entry.name}`,
              path: join(directory, entry.name),
            }));
        });
        this.touchStage(
          task,
          'emojizip',
          {
            status: 'running',
            current: 0,
            total: entries.length,
            note: '正在打包图片…',
          },
          { persist: true },
        );
        const archive = join(this.cacheDir, `${id}.zip`);
        await checkpoint.file('emoji-zip', archive, () =>
          writeZipFile(archive, entries, {
            signal: abort.signal,
            progress: (done, count) =>
              this.touchStage(task, 'emojizip', {
                current: done,
                total: count,
                note: `打包 ${done}/${count}`,
              }),
          }),
        );
        task.filePath = archive;
        task.bundleDir = undefined;
        this.touchStage(task, 'emojizip', {
          status: 'completed',
          current: entries.length,
          total: entries.length,
          note: 'ZIP 已生成',
        });
        const { rm } = await import('node:fs/promises');
        await rm(outDir, { recursive: true, force: true });
      }
      abort.signal.throwIfAborted();
      rmSync(downloadDir, { recursive: true, force: true });
      task.status = 'completed';
      task.progress = 100;
    } catch (e) {
      if (aborted()) return;
      task.status = 'failed';
      task.error = String((e as Error)?.message ?? e);
      const running = task.stages.find((s) => s.status === 'running');
      if (running) {
        running.status = 'failed';
        running.note = task.error;
      }
      this.log(id, 'task', `导出表情包失败：${task.error}`, 'error');
    } finally {
      task.updatedAt = Date.now();
      this.releaseTask(task);
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message: task.status === 'completed' ? '导出完成' : (task.error ?? '已取消'),
      });
    }
  }

  /** Run a video/file/ptt download stage: gated by its toggle and a usable mediaUrl. */
  private async runUrlDownloadStage(
    task: ExportTask,
    key: 'video' | 'file' | 'ptt',
    scan: import('./media_scan').MediaScanResult,
    mediaRoot: string,
    enabled: boolean,
    aborted: () => boolean,
    onLog: (text: string, level?: TaskLogLevel) => void,
  ): Promise<void> {
    const s = this.stage(task, key);
    if (!s) return;
    if (!enabled) {
      s.status = 'skipped';
      s.note = '未勾选下载';
      this.saveTasks();
      return;
    }
    if (!this.deps.mediaUrl) {
      s.status = 'skipped';
      s.note = '无法获取下载地址';
      this.saveTasks();
      return;
    }
    if (key === 'ptt' && !this.deps.decodeSilk) {
      s.status = 'skipped';
      s.note = '解码不可用';
      this.saveTasks();
      return;
    }

    const label = key === 'video' ? '视频' : key === 'ptt' ? '语音' : '文件';
    onLog(`开始补全${label}…`);
    const ctx = {
      mediaUrl: this.deps.mediaUrl,
      msgs: this.msgsFor(task),
      kind: task.kind,
      conv: task.conv,
      gapHistory: this.deps.gapHistory,
    };
    this.touchStage(task, key, { status: 'running', note: `下载${label} 0` }, { persist: true });
    const onP = (done: number, total: number): void => {
      if (aborted()) return;
      this.touchStage(task, key, { current: done, total, note: `下载${label} ${done}/${total}` });
    };
    const r =
      key === 'video'
        ? await downloadMissingVideos(scan, mediaRoot, ctx, onP, 4, onLog)
        : key === 'ptt'
          ? await downloadMissingVoices(scan, mediaRoot, ctx, this.deps.decodeSilk!, onP, 4, onLog)
          : await downloadMissingFiles(scan, mediaRoot, ctx, onP, 4, onLog);
    onLog(`补全${label}完成：成功 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`);
    this.touchStage(
      task,
      key,
      {
        status: 'completed',
        current: r.total,
        total: r.total,
        failed: r.failed,
        note: `已下载 ${r.ok}${r.failed ? ` · 失败 ${r.failed}` : ''}`,
        ...(r.failures ? { failures: r.failures } : {}),
      },
      { persist: true },
    );
  }

  /** 本次导出会产出的消息文件路径（与 {@link exportMessages} 的命名规则一致）。 */
  private exportFilePaths(task: ExportTask, outDir: string): string[] {
    if (task.resourceOnly) return [];
    const formats = task.formats?.length ? task.formats : [task.format];
    return formats.map(
      (format) =>
        task.publishedOutputs?.[format] ??
        task.directOutput?.filePath ??
        (format === 'html'
          ? join(outDir, 'index.html')
          : join(outDir, `${sanitizeSegment(task.name, task.conv || task.id)}.${format}`)),
    );
  }

  private chatlabOutputPaths(task: ExportTask, outDir: string): Set<string> {
    const formats = task.formats ?? [task.format];
    return new Set(
      this.exportFilePaths(task, outDir).filter(
        (_, index) => formats[index] === 'chatlab.json' || formats[index] === 'chatlab.jsonl',
      ),
    );
  }

  private async hashMessageOutputs(task: ExportTask): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    for (const path of this.exportFilePaths(task, task.outputDirectory!)) {
      hashes[path] = await fileSha256(path, this.abortControllers.get(task.id)?.signal);
      const checkpoint = Object.values(task.formatCheckpoints ?? {}).find(
        (item) => item.result.filePath === path,
      );
      if (checkpoint) checkpoint.sha256 = hashes[path]!;
    }
    return hashes;
  }

  private baselineFor(task: ExportTask): string {
    const directory = realpathSync(task.baselineDirectory!);
    const canonical = (path: string | undefined) => {
      try {
        return path ? realpathSync(path) : undefined;
      } catch {
        return undefined;
      }
    };
    const known = [...this.tasks.values()]
      .filter(
        (candidate) =>
          candidate.id !== task.id &&
          candidate.journalPath &&
          existsSync(candidate.journalPath) &&
          candidate.kind === task.kind &&
          candidate.conv === task.conv &&
          [
            candidate.bundleDir,
            candidate.outputDirectory,
            candidate.journalPath ? dirname(candidate.journalPath) : undefined,
            candidate.save?.path
              ? candidate.bundleDir
                ? candidate.save.path
                : dirname(candidate.save.path)
              : undefined,
          ].some((path) => canonical(path) === directory),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (known.length > 1)
      throw new Error(`找到 ${known.length} 个相同会话的基线，请选择具体导出文件夹。`);
    const baseline = known[0];
    if (baseline) {
      if (this.abortControllers.has(baseline.id) || this.finalizing.has(baseline.id))
        throw new Error('基线任务仍在写入，请暂停或完成后再选择。');
      if (baseline.status === 'completed' || baseline.status === 'paused')
        return baseline.journalPath!;
    }
    return findExportBaseline(directory, task);
  }

  listBaselines(directory: string) {
    const resolved = this.deps.resolveSaveDirectory?.(directory) ?? directory;
    const result = listExportBaselines(resolved);
    const root = realpathSync(resolved);
    for (const task of this.tasks.values()) {
      if (
        !task.journalPath ||
        !existsSync(task.journalPath) ||
        !['group', 'c2c'].includes(task.kind)
      )
        continue;
      const locations = [
        task.outputDirectory,
        task.bundleDir,
        dirname(task.journalPath),
        task.save?.path ? (task.bundleDir ? task.save.path : dirname(task.save.path)) : undefined,
      ];
      const inside = locations.some((path) => {
        try {
          if (!path) return false;
          const actual = realpathSync(path);
          return actual === root || dirname(actual) === root;
        } catch {
          return false;
        }
      });
      const journalPath = realpathSync(task.journalPath);
      if (!inside || result.items.some((item) => item.journalPath === journalPath)) continue;
      result.items.push({
        directory: dirname(journalPath),
        journalPath,
        name: task.name,
        kind: task.kind,
        conv: task.conv,
        messageCount: task.current,
        formats: task.formats ?? [task.format],
        range: task.range ?? null,
        updatedAt: task.updatedAt,
        bytes: lstatSync(task.journalPath).size,
      });
    }
    result.items.sort((a, b) => b.updatedAt - a.updatedAt);
    return result;
  }

  async listArchiveBaselines(directory: string) {
    const resolved = this.deps.resolveSaveDirectory?.(directory) ?? directory;
    const formal = await listFormalArchives(resolved);
    const legacy = lstatSync(resolved).isDirectory()
      ? this.listBaselines(resolved)
      : { items: [], truncated: false };
    return { ...legacy, items: [...formal, ...legacy.items] };
  }

  /**
   * 消息阶段：多格式同任务时每种格式各写一个文件（小并发池并行，进度跨格式累计），
   * 单格式保持原行为。所有格式复用同一套 senders / faces 收集，媒体只由任务级
   * media 阶段导出一份。返回主格式路径 + 跨格式汇总条数。
   */
  private async exportMessages(
    task: ExportTask,
    outDir: string,
    senders: Set<string> | undefined,
    withMediaPaths: boolean,
    onProgress: (current: number, note: string) => void,
    faces?: Set<string>,
    roam?: RoamMessageSource,
    dressByMsg?: Map<string, MsgDecoration>,
    dressManifest?: DressExportManifest | null,
    dressKinds?: DressExportKinds,
  ): Promise<ExportResult> {
    if (task.resourceOnly && task.content) {
      const content = { ...withoutStructuredContent(task.content), messages: 'none' as const };
      const result = await exportArchiveConversation(
        this.msgsFor(task),
        {
          kind: task.kind,
          conv: task.conv,
          outputPath: outDir,
          format: 'json',
          archive: { ...(await this.archiveOptions(task)), content },
          range: task.range,
          roam,
          collectSenders: senders,
          collectFaces: faces,
          guild: task.guild,
          write: false,
        },
        this.senderDeps(task) ?? {},
      );
      return result;
    }
    const formats = task.formats?.length ? task.formats : [task.format];
    const filePathFor = (format: ExportFormat): string =>
      task.directOutput?.filePath ??
      (format === 'html'
        ? join(outDir, 'index.html')
        : join(outDir, `${sanitizeSegment(task.name, task.conv || task.id)}.${format}`));
    const startedAt = Date.now();
    let fileSize = 0;
    let coverage: MessageCoverage | undefined;
    const formatCounts: Record<string, number> = {};
    task.formatCounts = formatCounts;
    const signalFor = () => this.abortControllers.get(task.id)?.signal;
    // 多格式并行导出（小并发池，DB 读已有并发调度）：每种格式独立扫描/写出，一个
    // 格式失败不影响其他格式完成与断点保存；全部结束后按格式顺序抛出第一个错误，
    // 保持原有错误语义。输出路径冲突的退化场景退化为串行且失败即停。
    const paths = formats.map(filePathFor);
    const parallel = new Set(paths).size === paths.length;
    const progressed = formats.map(() => 0);
    const results: Array<ExportResult | undefined> = formats.map(() => undefined);
    const errors: Array<unknown> = formats.map(() => undefined);
    let failed = false;
    const runFormat = async (i: number): Promise<void> => {
      const format = formats[i]!;
      const tick = (p: { current: number; message: string }): void => {
        progressed[i] = p.current;
        const prefix =
          formats.length > 1 ? `[${i + 1}/${formats.length} ${format.toUpperCase()}] ` : '';
        onProgress(
          progressed.reduce((sum, current) => sum + current, 0),
          `${prefix}${p.message}`,
        );
        this.log(task.id, 'message', `${prefix}${p.message}`);
      };
      const checkpoint = task.formatCheckpoints?.[format];
      let result: ExportResult;
      if (checkpoint) {
        if (
          checkpoint.result.filePath !== paths[i]! ||
          (await fileSha256(paths[i]!, signalFor())) !== checkpoint.sha256
        )
          throw new Error('已完成的导出文件发生变化，拒绝续作。');
        for (const sender of checkpoint.senders) senders?.add(sender);
        for (const face of checkpoint.faces) faces?.add(face);
        result = checkpoint.result;
        this.log(task.id, 'message', `复用已校验的 ${format.toUpperCase()} 格式断点`);
      } else {
        result = await this.exportMessagesOne(
          task,
          format,
          paths[i]!,
          senders,
          withMediaPaths,
          tick,
          faces,
          roam,
          dressByMsg,
          dressManifest,
          dressKinds,
        );
        if (task.archiveId && (format === 'json' || format === 'jsonl' || format === 'jsonl.gz'))
          task.current = Math.max(task.current, result.messageCount);
        signalFor()?.throwIfAborted();
        if (task.resumeBinding && !this.finalizing.has(task.id)) {
          task.formatCheckpoints ??= {};
          task.formatCheckpoints[format] = {
            result,
            sha256: await fileSha256(result.filePath, signalFor()),
            senders: [...(senders ?? [])],
            faces: [...(faces ?? [])],
          };
          this.saveTasks();
        }
      }
      results[i] = result;
      progressed[i] = result.messageCount;
      formatCounts[format] = result.messageCount;
      if (formats.length > 1) {
        this.log(
          task.id,
          'message',
          `格式 ${format.toUpperCase()} 完成：${result.messageCount} 条`,
        );
      }
      this.emit('progress', {
        taskId: task.id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message: `格式 ${format.toUpperCase()} 已完成`,
      });
    };
    const runIsolated = async (i: number): Promise<void> => {
      // 格式失败隔离到本格式；中止是全局语义，直接抛出由下方统一复核。
      try {
        await runFormat(i);
      } catch (error) {
        if (signalFor()?.aborted) throw error;
        failed = true;
        errors[i] = error;
        this.log(
          task.id,
          'message',
          `格式 ${formats[i]!.toUpperCase()} 导出失败：${error instanceof Error ? error.message : String(error)}`,
          'error',
        );
      }
    };
    // 消息日志同一时刻只允许一个未密封写入者：首个扫库格式边导出边落日志并密封，
    // 其余格式从已密封日志回放（只读，可并行）。日志未密封时先单独跑完一个待扫
    // 格式完成封口；无日志（纯归档 JSON 格式组）或已密封时直接进入并行池。
    const journal = this.journals.get(task.id);
    const pending = formats.map((_, i) => i);
    while (journal && !journal.sealed) {
      const position = pending.findIndex((i) => !task.formatCheckpoints?.[formats[i]!]);
      if (position < 0) break; // 剩余格式都有可复用断点，不再触库
      if (!parallel && failed) break;
      const i = pending.splice(position, 1)[0]!;
      await runIsolated(i);
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        signalFor()?.throwIfAborted();
        if (!parallel && failed) return;
        const i = pending[next];
        next += 1;
        if (i === undefined) return;
        await runIsolated(i);
      }
    };
    await Promise.allSettled(
      Array.from(
        { length: Math.min(parallel ? MESSAGE_FORMAT_CONCURRENCY : 1, formats.length) },
        worker,
      ),
    );
    signalFor()?.throwIfAborted();
    const firstError = errors.find((error) => error !== undefined);
    if (firstError !== undefined) throw firstError;
    for (const result of results) {
      if (!result) continue;
      coverage ??= result.coverage;
      fileSize += result.fileSize;
    }
    return {
      filePath: paths[0]!,
      format: task.format,
      messageCount: formatCounts[formats[0]!] ?? 0,
      coverage,
      fileSize,
      durationMs: Date.now() - startedAt,
    };
  }

  /** Dispatch one format pass to the right exporter by format / conversation kind. */
  private rememberResource(id: string, resource: ResourceDirectoryEntry): void {
    const map = this.resourceMetadata.get(id) ?? new Map<string, ResourceDirectoryEntry>();
    map.set(resource.sourceId, resource);
    this.resourceMetadata.set(id, map);
  }

  private async archiveOptions(task: ExportTask): Promise<ArchiveOptions> {
    const self = await this.senderDeps(task)?.self?.();
    return {
      content: task.content,
      extra: task.extra,
      accountUin: this.deps.exportAccountUin || self?.uin,
      scanId: task.scanId ?? task.id,
      observedAt: task.scanStartedAt ?? task.createdAt,
      profile: task.profile ?? 'basic',
      incrementalSupport: task.incrementalSupport ?? false,
      archiveId: task.archiveId,
      partition: sha256(this.cacheDir),
      formats: (task.formats?.length ? task.formats : [task.format]).filter(
        (format): format is 'json' | 'jsonl' | 'jsonl.gz' =>
          format === 'json' || format === 'jsonl' || format === 'jsonl.gz',
      ),
      selection: sourceValue(
        task.generated
          ? {
              origin: 'local-generated',
              target: task.generated.target,
              messageIds: task.generated.selectedIds,
            }
          : task.contacts
            ? {
                contacts: task.contacts,
                groupCode: task.contacts.scope === 'group' ? task.conv : undefined,
              }
            : task.collection
              ? { collection: task.collection }
              : task.qzone
                ? {
                    targetUin: task.conv,
                    tids: task.qzoneTids,
                    posts: task.qzonePosts !== false,
                    albums: Boolean(task.qzoneAlbums),
                    range: task.range,
                  }
                : {
                    kind: task.guild ? 'guild-direct' : task.kind,
                    conv: task.guild?.nodeId ?? task.conv,
                    filter: task.filter,
                    range: task.range,
                  },
      ),
    };
  }

  private async publishDomainUpdate(
    task: ExportTask,
    stage: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!task.domainUpdate || !task.archiveId) return false;
    const target = task.domainUpdate;
    const paths = await updateArchiveBundle(stage, target, task.archiveId, signal);
    task.filePath = paths.get(target.primaryRelative)!;
    task.bundleDir = target.bundle ? target.directory : undefined;
    task.outputDirectory = target.directory;
    task.publishedOutputs = Object.fromEntries(
      [...paths]
        .filter(([path]) => dirname(path) === dirname(target.primaryRelative))
        .map(([path, published]) => [fileExtension(path).slice(1).toLowerCase(), published]),
    );
    task.archivePublished = true;
    if (task.save) {
      task.save.status = 'saved';
      task.save.path = target.bundle ? target.directory : task.filePath;
    }
    return true;
  }

  private async exportMessagesOne(
    task: ExportTask,
    format: ExportFormat,
    outputPath: string,
    senders: Set<string> | undefined,
    withMediaPaths: boolean,
    onProgress: (p: { current: number; message: string }) => void,
    faces?: Set<string>,
    roam?: RoamMessageSource,
    dressByMsg?: Map<string, MsgDecoration>,
    dressManifest?: DressExportManifest | null,
    dressKinds?: DressExportKinds,
  ): Promise<ExportResult> {
    const progressEvery = 1000;
    const tick = (p: { current: number; message: string }): void => onProgress(p);
    const dressLookup = dressByMsg
      ? (msgId: string): MsgDecoration | undefined => dressByMsg.get(msgId)
      : undefined;
    if (
      format === 'chatlab.json' ||
      format === 'chatlab.jsonl' ||
      (task.chatlab && (format === 'json' || format === 'jsonl'))
    ) {
      return exportToChatlab(
        this.msgsFor(task),
        {
          kind: task.kind,
          useRecordedSenderName: task.useRecordedSenderName,
          conv: task.conv,
          name: task.name,
          format: format === 'jsonl' || format === 'chatlab.jsonl' ? 'jsonl' : 'json',
          outputPath,
          range: task.range,
          roam,
          progressEvery,
          onProgress: tick,
          collectSenders: senders,
          collectFaces: faces,
        },
        this.senderDeps(task) ?? {},
      );
    }
    if (task.archiveId && (format === 'json' || format === 'jsonl' || format === 'jsonl.gz')) {
      return exportArchiveConversation(
        this.msgsFor(task),
        {
          kind: task.kind,
          useRecordedSenderName: task.useRecordedSenderName,
          conv: task.conv,
          name: task.name,
          outputPath,
          format,
          range: task.range,
          roam,
          progressEvery,
          onProgress: tick,
          collectSenders: senders,
          collectFaces: faces,
          dressLookup,
          withMediaPaths,
          archive: await this.archiveOptions(task),
          profiles: this.deps.contacts,
          onResource: (resource) => this.rememberResource(task.id, resource),
          guild: task.guild,
          legacyJournal:
            task.baselineDirectory && !task.archiveTargets ? this.baselineFor(task) : undefined,
        },
        this.senderDeps(task) ?? {},
      );
    }
    if (task.content?.messages === 'none' && format !== 'vcard') {
      const awaitableArchive = await this.archiveOptions(task);
      return writeArchiveView(outputPath, format as 'txt' | 'csv' | 'xlsx' | 'html', (emit) =>
        exportArchiveConversation(
          this.msgsFor(task),
          {
            kind: task.kind,
            useRecordedSenderName: task.useRecordedSenderName,
            conv: task.conv,
            name: task.name,
            outputPath,
            format: 'json',
            archive: awaitableArchive,
            range: task.range,
            roam,
            collectSenders: senders,
            collectFaces: faces,
            write: false,
            onEntry: emit,
            profiles: this.deps.contacts,
          },
          this.senderDeps(task) ?? {},
        ),
      );
    }
    if (format === 'txt') {
      return exportConversationToTxt(
        this.msgsFor(task),
        {
          kind: task.kind,
          useRecordedSenderName: task.useRecordedSenderName,
          conv: task.conv,
          outputPath,
          range: task.range,
          roam,
          progressEvery,
          onProgress: tick,
          collectSenders: senders,
          collectFaces: faces,
          withMediaPaths,
        },
        this.senderDeps(task),
      );
    }
    // HTML resolves names / roles / self-alignment itself (like ChatLab) and
    // wraps the records in a document — its own exporter, both kinds.
    if (format === 'html') {
      return exportToHtml(
        this.msgsFor(task),
        {
          kind: task.kind,
          useRecordedSenderName: task.useRecordedSenderName,
          conv: task.conv,
          name: task.name,
          outputPath,
          range: task.range,
          roam,
          progressEvery,
          onProgress: tick,
          collectSenders: senders,
          collectFaces: faces,
          withMediaPaths,
          // 勾了图片识字才给图片加文件名小字锚点：识别跑完后靠它回写成文字。
          ocrAnchors: Boolean(task.media?.ocrImages),
          dress: dressKinds,
          dressLookup,
          dressManifest: dressManifest ?? undefined,
        },
        this.senderDeps(task) ?? {},
      );
    }
    // XLSX is a binary workbook, not a character stream — its own loop, both kinds.
    if (format === 'xlsx') {
      return exportToXlsx(
        this.msgsFor(task),
        {
          kind: task.kind,
          useRecordedSenderName: task.useRecordedSenderName,
          conv: task.conv,
          outputPath,
          progressEvery,
          onProgress: tick,
          collectSenders: senders,
          collectFaces: faces,
          range: task.range,
          withMediaPaths,
          roam,
        },
        this.senderDeps(task),
      );
    }
    if (task.kind === 'group') {
      const opts: GroupExportOptions = {
        legacyFormat: !task.archiveId,
        groupCode: task.conv,
        useRecordedSenderName: task.useRecordedSenderName,
        name: task.name,
        outputPath,
        progressEvery,
        onProgress: tick,
        collectSenders: senders,
        collectFaces: faces,
        range: task.range,
        withMediaPaths,
        roam,
        dressLookup,
      };
      switch (format) {
        case 'json':
          return exportGroupToJson(this.msgsFor(task), opts, this.senderDeps(task));
        case 'jsonl':
          return exportGroupToJsonl(this.msgsFor(task), opts, this.senderDeps(task));
        case 'csv':
          return exportGroupToCsv(this.msgsFor(task), opts, this.senderDeps(task));
        default:
          return exportGroupToTxt(this.msgsFor(task), opts);
      }
    }
    return this.exportC2c(
      this.msgsFor(task),
      task.kind,
      task.name,
      task.conv,
      outputPath,
      format,
      progressEvery,
      tick,
      senders,
      faces,
      task.range,
      withMediaPaths,
      roam,
      dressLookup,
      this.senderDeps(task),
    );
  }

  private async exportC2c(
    msgs: MsgService,
    kind: ConvKind,
    convName: string,
    peerUid: string,
    outPath: string,
    format: ExportFormat,
    progressEvery: number,
    onProgress: (p: { current: number; message: string }) => void,
    senders?: Set<string>,
    faces?: Set<string>,
    range?: ExportTimeRange,
    withMediaPaths?: boolean,
    roam?: RoamMessageSource,
    dressLookup?: (msgId: string) => MsgDecoration | undefined,
    deps?: SenderResolveDeps,
  ): Promise<ExportResult> {
    // 私聊/官方号/服务号的 JSON 同样带上成员昵称（meta + members + senderName）。
    if ((format === 'json' || format === 'jsonl') && deps) {
      return exportJsonConversation(
        msgs,
        {
          legacyFormat: true,
          kind,
          conv: peerUid,
          name: convName,
          outputPath: outPath,
          format,
          range,
          roam,
          progressEvery,
          onProgress,
          collectSenders: senders,
          collectFaces: faces,
          withMediaPaths,
          dressLookup,
        },
        deps,
      );
    }
    const framing: Framing =
      format === 'json'
        ? { head: '[\n', between: ',\n', tail: '\n]\n' }
        : format === 'csv'
          ? csvFraming
          : { head: '', between: '', tail: '' };
    const renderRecord: (m: ExportedMessage) => string =
      format === 'txt'
        ? (m) => `${messageToText(m)}\n`
        : format === 'csv'
          ? renderCsvRow
          : format === 'jsonl'
            ? (m) => `${JSON.stringify(m, bigintReplacer)}\n`
            : (m) => JSON.stringify(m, bigintReplacer);

    const start = Date.now();
    const { statSync } = await import('node:fs');
    const writer = createExportWriter(outPath);

    let count = 0;
    const audit = new MessageAudit();
    try {
      if (framing.head) await writer.write(framing.head);
      for await (const m of iterateConv(msgs, kind, peerUid, range, roam)) {
        const exported = toExportedMessage(m);
        const dec = exported.forwardSource ? undefined : dressLookup?.(exported.msgId);
        if (dec) exported.decoration = dec;
        senders?.add(exported.senderUin);
        if (faces) collectFaceIds(exported.elements, faces);
        await expandForwards(msgs, kind, exported);
        audit.observe(exported.elements);
        if (withMediaPaths) annotateExportPaths(exported.elements);
        const record = renderRecord(exported);
        await writer.write(count === 0 ? record : framing.between + record);
        count += 1;
        if (count % progressEvery === 0)
          onProgress({ current: count, message: `已导出 ${count} 条` });
      }
      if (framing.tail) await writer.write(framing.tail);
    } finally {
      await writer.end();
    }

    return {
      coverage: audit.coverage,
      filePath: outPath,
      format,
      messageCount: count,
      fileSize: statSync(outPath).size,
      durationMs: Date.now() - start,
    };
  }

  pauseTask(id: string, policy = false): boolean {
    const task = this.tasks.get(id);
    if (this.finalizing.has(id)) return false;
    if (task?.resource && !task.resource.resume && !policy) return false;
    if (task?.status === 'paused' && task.networkPaused) {
      task.networkPaused = false;
      this.saveTasks();
      return true;
    }
    if (task?.status !== 'running') return false;
    task.networkPaused = false;
    task.networkOverride = false;
    this.abortControllers.get(id)?.abort();
    task.status = 'paused';
    task.updatedAt = Date.now();
    this.log(id, 'task', '任务已暂停', 'warn');
    this.saveTasks();
    this.emit('progress', {
      taskId: id,
      status: 'paused',
      progress: task.progress,
      current: task.current,
      message: '已暂停',
    });
    return true;
  }

  private canRetrySkippedStage(task: ExportTask, stage: TaskStage): boolean {
    if (stage.status !== 'skipped') return false;
    if (stage.key === 'backfill' && task.filter?.messageIds !== undefined) return false;
    if (task.skippedStages?.includes(stage.key)) return Boolean(task.skippedStageOptions);
    if (stage.key === 'record') return task.media?.mediaKinds?.voice !== false;
    if (stage.key === 'ocrfilter') return Boolean(task.media?.ocrPrefilter);
    return true;
  }

  private canResume(task: ExportTask): boolean {
    if (this.finalizing.has(task.id) || this.outputSaves.has(task.id)) return false;
    if (task.networkPaused && this.networkRunners.has(task.id))
      return task.status === 'paused' && !this.abortControllers.has(task.id);
    if (task.resource)
      return (
        (this.resumableResource(task) || this.networkRunners.has(task.id)) &&
        ['paused', 'failed', 'cancelled'].includes(task.status) &&
        !this.abortControllers.has(task.id)
      );
    if (task.marketpack || task.emojipack)
      return (
        ['paused', 'failed', 'cancelled'].includes(task.status) &&
        !this.abortControllers.has(task.id)
      );
    if (
      task.generated &&
      task.status === 'completed' &&
      task.generatedResourceReport?.complete === false
    )
      return !this.abortControllers.has(task.id);
    if (task.contacts || task.generated || task.qzone || task.collection)
      return (
        ['paused', 'failed', 'cancelled'].includes(task.status) &&
        !this.abortControllers.has(task.id)
      );
    return (
      (['paused', 'failed', 'cancelled'].includes(task.status) ||
        (task.status === 'completed' &&
          task.stages.some((stage) => this.canRetrySkippedStage(task, stage)))) &&
      !task.qzone &&
      !task.contacts &&
      !task.collection &&
      !task.marketpack &&
      !task.emojipack &&
      !task.resource &&
      !this.abortControllers.has(task.id)
    );
  }

  getReportPath(id: string): string | undefined {
    const task = this.tasks.get(id);
    if (!task || !supportsExportReport(task)) return undefined;
    if (!task.reportHtmlPath || !existsSync(task.reportHtmlPath)) {
      task.reportVersion = 1;
      this.saveTasks();
    }
    return task.reportHtmlPath && existsSync(task.reportHtmlPath)
      ? task.reportHtmlPath
      : task.reportPath;
  }

  async finalizeTask(id: string): Promise<boolean> {
    const task = this.tasks.get(id);
    if (
      task?.status !== 'paused' ||
      task.contacts ||
      task.generated ||
      task.qzone ||
      task.collection ||
      !this.canResume(task) ||
      (!(task.archiveId && task.incrementalSupport) &&
        (!task.journalPath || !existsSync(task.journalPath)))
    )
      return false;
    if (task.partialReady) return true;
    this.finalizing.add(id);
    this.emit('progress', {
      taskId: id,
      status: task.status,
      progress: task.progress,
      current: task.current,
      message: '收尾中',
    });
    try {
      if (task.archiveId && task.incrementalSupport && !task.journalPath) {
        const formats = task.formats ?? [task.format];
        const paths = this.exportFilePaths(task, task.outputDirectory ?? dirname(task.filePath!));
        const hashes: Record<string, string> = {};
        for (const [index, format] of formats.entries())
          if (
            (format === 'json' || format === 'jsonl' || format === 'jsonl.gz') &&
            existsSync(paths[index]!)
          ) {
            const scan = await scanArchiveFile(paths[index]!, format);
            task.current = Math.max(task.current, scan.messageCount);
            hashes[paths[index]!] = await fileSha256(paths[index]!);
          }
        if (!Object.keys(hashes).length) throw new Error('尚无已提交的正式数据可供收尾。');
        task.outputHashes = hashes;
        task.partialReady = true;
        task.error = undefined;
        return true;
      }
      this.filteredSources.delete(id);
      const journal = new MessageJournal(task.journalPath!, undefined, !!task.filter?.messageIds);
      journal.sealed = true;
      this.journals.set(id, journal);
      const result = await this.exportMessages(
        task,
        task.outputDirectory ?? dirname(task.filePath!),
        undefined,
        !!task.media?.exportMedia,
        () => {},
      );
      task.filePath = result.filePath;
      task.current = result.messageCount;
      task.messageCoverage = result.coverage;
      task.outputHashes = await this.hashMessageOutputs(task);
      task.partialReady = true;
      if (task.kind === 'group' || task.kind === 'c2c') {
        const previous = task.mergeWarnings;
        task.mergeWarnings = await journal.inspectWarnings(task.kind, task.conv);
        if (previous) {
          task.mergeWarnings.conflictingMessages = previous.conflictingMessages;
          task.mergeWarnings.conflictMessageIds = previous.conflictMessageIds;
        }
      }
      task.error = undefined;
      this.log(id, 'task', `收尾完成：${result.messageCount} 条消息，可另存或继续`);
      return true;
    } catch (error) {
      task.error = `收尾失败：${String(error)}`;
      task.partialReady = false;
      this.log(id, 'task', task.error, 'error');
      return false;
    } finally {
      this.finalizing.delete(id);
      this.journals.delete(id);
      this.filteredSources.delete(id);
      task.updatedAt = Date.now();
      this.saveTasks();
      this.emit('progress', {
        taskId: id,
        status: task.status,
        progress: task.progress,
        current: task.current,
        message: task.error ?? '收尾完成',
      });
    }
  }

  private canIncremental(task: ExportTask): boolean {
    return (
      task.status === 'completed' &&
      !task.chatlab &&
      !task.resource &&
      !task.marketpack &&
      !task.emojipack &&
      Boolean(
        task.journalPath ||
          (task.archiveId &&
            task.incrementalSupport &&
            (task.formats ?? [task.format]).some(
              (format) => format === 'json' || format === 'jsonl' || format === 'jsonl.gz',
            )),
      )
    );
  }

  resumeTask(id: string, incremental = false, automatic = false): boolean {
    const task = this.tasks.get(id);
    if (
      !task ||
      this.outputSaves.has(id) ||
      (!(incremental && this.canIncremental(task) && !this.abortControllers.has(id)) &&
        !this.canResume(task))
    )
      return false;
    if (task.status === 'cancelled') {
      // 取消已清除续作缓存；保留原始输入与正式文件，重新生成本轮输出。
      task.formatCheckpoints = {};
      task.partialReady = false;
      task.current = 0;
      task.progress = 0;
      if (task.save && task.save.status !== 'saved') task.save.status = 'pending';
      for (const stage of task.stages) {
        if (stage.status === 'skipped') continue;
        stage.status = 'pending';
        stage.current = 0;
        stage.failed = 0;
        delete stage.note;
        delete stage.failures;
      }
      this.log(id, 'task', '重新执行已取消的任务');
    }
    task.networkPaused = false;
    if (!automatic) task.networkOverride = true;
    const networkRunner = this.networkRunners.get(id);
    if (networkRunner) {
      task.status = 'pending';
      task.error = undefined;
      this.saveTasks();
      this.enqueue(networkRunner, id);
      return true;
    }
    if (task.resource?.resume) {
      const request = task.resource.resume;
      task.status = 'pending';
      task.error = undefined;
      this.saveTasks();
      this.enqueue(
        () =>
          this.runResourceTask(
            task,
            (context) => this.deps.resumeResource!(request, context),
            undefined,
            task.resource?.fileNameFromResult,
          ),
        id,
      );
      return true;
    }
    if (task.marketpack || task.emojipack) {
      task.status = 'pending';
      task.error = undefined;
      this.saveTasks();
      this.enqueue(
        () => (task.marketpack ? this.runMarketPackTask(id) : this.runEmojiPackTask(id)),
        id,
      );
      return true;
    }
    if (
      task.generated &&
      task.status === 'completed' &&
      task.generatedResourceReport?.complete === false &&
      task.save
    ) {
      task.save.status = 'pending';
      task.scanId = randomUUID();
      delete task.workBundleId;
    }
    const retrySkipped =
      task.status === 'completed' &&
      task.stages.some((stage) => this.canRetrySkippedStage(task, stage));
    const resumeFormal =
      !incremental &&
      !task.journalPath &&
      !task.contacts &&
      !task.generated &&
      !task.qzone &&
      !task.collection &&
      !(task.archiveTargets && !task.archivePublished) &&
      task.archiveId &&
      task.incrementalSupport &&
      Boolean(task.filePath && existsSync(task.filePath) && lstatSync(task.filePath).size > 0);
    if (
      incremental &&
      task.archiveId &&
      (task.qzone || task.collection || task.contacts || task.generated)
    ) {
      const formats = (task.formats ?? [task.format]).filter(
        (format) => format === 'json' || format === 'jsonl' || format === 'jsonl.gz',
      );
      if (!formats.length || !task.filePath) return false;
      const oldRoot = task.bundleDir ?? dirname(task.filePath);
      const suffix = fileExtension(task.filePath);
      const primary = `${task.filePath.slice(0, -suffix.length)}.${formats[0]}`;
      const saved = task.save?.status === 'saved' ? task.save.path : undefined;
      const directory = task.bundleDir ? (saved ?? oldRoot) : saved ? dirname(saved) : oldRoot;
      const primaryRelative = relative(oldRoot, primary);
      const primaryPath = !task.bundleDir && saved ? saved : join(directory, primaryRelative);
      if (!existsSync(primaryPath)) return false;
      task.domainUpdate = {
        directory,
        primaryRelative,
        primaryPath,
        bundle: Boolean(task.bundleDir),
      };
      task.formats = formats;
      task.format = formats[0]!;
      task.scanId = randomUUID();
      task.scanStartedAt = Date.now();
      task.publishedOutputs = undefined;
      task.archivePublished = false;
      task.outputHashes = undefined;
      task.formatCheckpoints = {};
      if (task.save) task.save.status = 'pending';
    } else if ((incremental || resumeFormal) && task.archiveId) {
      const formats = task.formats ?? [task.format],
        paths = this.exportFilePaths(task, task.outputDirectory ?? dirname(task.filePath!));
      const targets: Partial<Record<'json' | 'jsonl' | 'jsonl.gz', string>> = {
        ...task.archiveTargets,
      };
      for (const [index, format] of formats.entries())
        if (format === 'json' || format === 'jsonl' || format === 'jsonl.gz') {
          const path = targets[format] ?? paths[index]!;
          if (!existsSync(path)) return false;
          targets[format] = path;
        }
      task.archiveTargets = targets;
      task.scanId = randomUUID();
      task.scanStartedAt = Date.now();
      task.outputDirectory = undefined;
      task.directOutput = undefined;
      task.bundleDir = undefined;
      task.publishedOutputs = undefined;
      task.archivePublished = false;
      task.outputHashes = undefined;
      task.current = 0;
      task.progress = 0;
      task.formatCounts = {};
      task.formatCheckpoints = {};
      if (task.save) task.save.status = 'pending';
    }
    if (retrySkipped) {
      if (task.skippedStageOptions) {
        const options = structuredClone(task.skippedStageOptions);
        // JSON 不保存 undefined；显式恢复原本未设置的选项。
        task.media = options.media;
        task.dress = options.dress;
        task.exportAvatar = options.exportAvatar;
        task.skippedStageOptions = undefined;
        task.skippedStages = [];
      }
      for (const stage of task.stages) {
        if (!this.canRetrySkippedStage(task, stage)) continue;
        stage.status = 'pending';
        stage.current = 0;
        stage.failed = 0;
        delete stage.note;
        delete stage.failures;
      }
      // 即使没有来源指纹也重新收集发言者、表情和媒体引用。
      task.formatCheckpoints = {};
      this.log(id, 'task', '继续补传已跳过的项目，保留已有文件和消息进度');
    }
    if (incremental) {
      task.formatCheckpoints = {};
      delete task.workBundleId;
    }
    if (incremental) {
      for (const stage of task.stages) {
        if (task.skippedStages?.includes(stage.key)) continue;
        stage.status = 'pending';
        stage.current = 0;
        stage.failed = 0;
        delete stage.note;
        delete stage.failures;
      }
    }
    task.status = 'pending';
    if (task.directOutput && task.save) task.save.status = 'pending';
    task.error = undefined;
    task.updatedAt = Date.now();
    if (supportsExportReport(task)) task.reportVersion = 1;
    if (incremental && (task.contacts || task.generated || task.qzone || task.collection)) {
      task.current = 0;
      task.progress = 0;
      task.formatCounts = {};
      for (const stage of task.stages) {
        stage.status = 'pending';
        stage.current = 0;
        stage.total = 0;
        stage.failed = 0;
        delete stage.note;
        delete stage.failures;
      }
    }
    this.saveTasks();
    this.enqueue(
      () =>
        task.generated
          ? this.runGeneratedTask(id)
          : task.qzone
            ? this.runQzoneTask(id)
            : task.contacts
              ? this.runContactsTask(id)
              : task.collection
                ? this.runCollectionTask(id)
                : this.runTask(id),
      id,
    );
    return true;
  }

  async skipTaskStage(id: string, key: StageKey): Promise<boolean> {
    const task = this.tasks.get(id);
    const stage = task?.stages.find((item) => item.key === key);
    const allowed = [
      'backfill',
      'dress',
      'avatar',
      'media',
      'image',
      'video',
      'file',
      'ptt',
      'transcribe',
      'ocrfilter',
      'ocr',
      'sysface',
    ];
    if (
      !task ||
      !stage ||
      this.finalizing.has(id) ||
      !allowed.includes(key) ||
      task.guild ||
      task.resource ||
      task.contacts ||
      task.qzone ||
      task.generated ||
      task.collection ||
      task.marketpack ||
      task.emojipack ||
      !['running', 'paused', 'failed'].includes(task.status) ||
      stage.status === 'completed' ||
      stage.status === 'skipped'
    )
      return false;
    const running = task.status === 'running';
    if (running) this.pauseTask(id);
    while (this.abortControllers.has(id) || this.finalizing.has(id))
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    if (task.status !== 'paused' && task.status !== 'failed') return false;
    task.skippedStageOptions ??= structuredClone({
      media: task.media,
      dress: task.dress,
      exportAvatar: task.exportAvatar,
    });
    task.skippedStages = [...new Set([...(task.skippedStages ?? []), key])];
    task.media ??= {
      exportMedia: false,
      completeMessages: false,
      completeMedia: false,
      downloadVideo: false,
      downloadFile: false,
      downloadPtt: false,
      transcribeVoice: false,
    };
    switch (key) {
      case 'backfill':
        task.media.completeMessages = false;
        break;
      case 'dress':
        task.dress = undefined;
        break;
      case 'avatar':
        task.exportAvatar = false;
        break;
      case 'media':
        task.media.exportMedia = false;
        break;
      case 'image':
        task.media.completeMedia = false;
        break;
      case 'video':
        task.media.downloadVideo = false;
        break;
      case 'file':
        task.media.downloadFile = false;
        break;
      case 'ptt':
        task.media.downloadPtt = false;
        break;
      case 'transcribe':
        task.media.transcribeVoice = false;
        break;
      case 'ocrfilter':
        task.media.ocrPrefilter = false;
        break;
      case 'ocr':
        task.media.ocrImages = false;
        break;
      case 'sysface':
        task.media.mediaKinds = {
          image: true,
          voice: true,
          video: true,
          file: true,
          ...task.media.mediaKinds,
          sysface: false,
        };
        break;
    }
    stage.status = 'skipped';
    stage.note = '用户跳过';
    this.log(id, key, '用户跳过此项，已完成的文件和其他阶段进度保留', 'warn');
    this.saveTasks();
    return running ? this.resumeTask(id) : true;
  }

  /** Remove a task's on-disk output (the whole bundle folder, or the lone file). */
  private cleanupOutput(task: ExportTask): void {
    rmSync(this.checkpoint(task).directory, { recursive: true, force: true });
    for (const id of [task.id, `${task.id}-${task.scanId}`])
      rmSync(join(this.cacheDir, `.bundle-${id}.partial`), { recursive: true, force: true });
    if (task.workBundleId)
      rmSync(join(this.cacheDir, `.bundle-${task.workBundleId}.partial`), {
        recursive: true,
        force: true,
      });
    if (task.resource?.directDownload) {
      try {
        this.clearDirectDownloadStage(task);
      } catch {}
      return;
    }
    if (task.directOutput) return;
    if (task.archiveTargets || task.domainUpdate) {
      for (const path of [
        join(this.cacheDir, `bundle-${task.id}`),
        join(this.cacheDir, `task-${task.id}`),
        join(this.cacheDir, `.contacts-${task.id}-${task.scanId}`),
        join(this.cacheDir, `generated-resources-${sanitizeSegment(task.id, 'generated')}`),
      ])
        rmSync(path, { recursive: true, force: true });
      return;
    }
    try {
      const cachedHtml = join(this.cacheDir, `report-${task.id}.html`);
      if (task.reportHtmlPath === cachedHtml && existsSync(cachedHtml)) unlinkSync(cachedHtml);
      if (
        !task.bundleDir &&
        task.filePath &&
        task.reportHtmlPath === `${task.filePath}.report.html` &&
        existsSync(task.reportHtmlPath)
      )
        unlinkSync(task.reportHtmlPath);
      if (
        task.outputDirectory === join(this.cacheDir, `task-${task.id}`) ||
        task.outputDirectory === join(this.cacheDir, `bundle-${task.id}`)
      ) {
        rmSync(task.outputDirectory, { recursive: true, force: true });
        return;
      }
      if (task.resource?.cacheDirectory === join(this.cacheDir, `bundle-${task.id}`)) {
        rmSync(task.resource.cacheDirectory, { recursive: true, force: true });
        return;
      }
      if (task.generated)
        rmSync(
          join(this.cacheDir, `generated-resources-${sanitizeSegment(task.id, 'generated')}`),
          { recursive: true, force: true },
        );
      if (task.bundleDir && existsSync(task.bundleDir)) {
        rmSync(task.bundleDir, { recursive: true, force: true });
      } else if (task.filePath && existsSync(task.filePath)) {
        unlinkSync(task.filePath);
      }
      const contactReportPath = task.filePath
        ? `${task.filePath}.report.json`
        : join(this.cacheDir, `report-${task.id}.json`);
      if (task.contacts && task.reportPath === contactReportPath && existsSync(contactReportPath))
        unlinkSync(contactReportPath);
      if (task.generated) {
        const cachedReport = join(this.cacheDir, `report-${task.id}.json`);
        if (existsSync(cachedReport)) unlinkSync(cachedReport);
      }
      const resourceReport = join(this.cacheDir, `report-${task.id}.json`);
      if (task.resource && task.reportPath === resourceReport && existsSync(resourceReport))
        unlinkSync(resourceReport);
    } catch {}
  }

  cancelTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status === 'completed' || this.finalizing.has(id)) return false;
    this.abortControllers.get(id)?.abort();
    task.status = 'cancelled';
    if (!this.abortControllers.has(id)) this.clearResumeState(task);
    if (task.resource) {
      task.error = undefined;
      task.networkPaused = false;
    }
    task.updatedAt = Date.now();
    this.log(id, 'task', '任务已取消', 'warn');
    this.saveTasks();
    this.emit('progress', {
      taskId: id,
      status: 'cancelled',
      progress: task.progress,
      current: task.current,
      message: '已取消',
    });
    return true;
  }

  deleteTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (
      task.status === 'running' ||
      this.abortControllers.has(id) ||
      this.finalizing.has(id) ||
      this.outputSaves.has(id)
    )
      return false;
    this.cleanupOutput(task);
    if (task.resource?.stagedInput) rmSync(this.resourceInputPath(id), { force: true });
    this.tasks.delete(id);
    this.networkRunners.delete(id);
    this.taskLogs.delete(id);
    this.saveTasks();
    return true;
  }

  /** 供外部（定时调度器等）向任务追加一行日志。 */
  appendLog(
    id: string,
    stage: StageKey | 'task',
    text: string,
    level: TaskLogLevel = 'info',
  ): void {
    this.log(id, stage, text, level);
  }
}

// 路径清洗 / 文件名去重统一走 packages/service/src/common/path_sanitize.ts（以前这里
// 与 flashtransfer/manager.ts 各有一份，行为逐步漂移）。商城表情下载用它生成安全
// 文件夹 / 文件名；导出主任务的文件名截断默认 80 字符。
