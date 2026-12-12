/**
 * Account-scoped router — only usable once `bootstrap.openAccount`
 * resolved. Every procedure asserts an account session is open and
 * throws otherwise.
 *
 * `bigint` fields (uin / msgId / msgSeq / sendTime) are stringified at the IPC
 * boundary (see `../serde.ts`). The renderer `BigInt(s)`-es seq values back for
 * cursor arithmetic; most other fields are displayed as text.
 *
 * Messages load as a *seq window* (see MsgService): `listLatest` for the newest
 * page, `listBefore` to page up, `listFrom` to re-read the loaded window live.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { serialize } from 'node:v8';
import { CONVERSATION_RECORD_TYPES, MESSAGE_CATEGORIES, OperationError } from '@weq/service';
import { qqActionUnavailable } from '../../../shared/qq_action_availability';
import { MsgType } from '@weq/codec/proto/msg/40900';

import { z } from 'zod/v3';
import { plainContentText } from '@weq/service/message-plain-text';
import { setReactionWithRecent } from '../../recent_reactions';
import { ChatFileForward } from '../../chat_file_forward';
import { chatFileForwardInput } from '../../../shared/chat_file_forward';
import { FLASH_TRANSFER_MAX_FILES } from '../../../shared/flash_transfer';
import { forwardCacheKindInput } from '../../../shared/forward_cache';
import {
  albumAccessState,
  albumSelectionInput,
  collectAlbumMedia,
  exportGroupAlbums,
  exportGroupAlbumsInput,
  exportGroupFiles,
  exportGroupFilesInput,
  exportQzoneAlbumMedia,
  exportQzoneAlbumMediaInput,
  groupAlbumInput,
  requireFreshClientKeyForAlbum,
  requireOnlineQqForWeb,
  requireQqOnlineForAlbum as assertQqOnlineForAlbum,
  resolveQzoneAlbumDownload,
  runResumableAlbumResource,
  runResumableQzoneAlbumMedia,
  sanitizePathSegment,
  uniqueFilename,
} from '../../account_resource_exports';
import { recordAccountTask } from '../../account_task_receipts';
import { autoOcrController } from '../../ocr/auto_ocr';
import { runResumableExport } from '../../resumable_exports';
import { backgroundTasks, taskError } from '../../background_tasks';
import type { BackgroundTaskScope } from '../../../shared/background_task';
import {
  resourceSourceInput,
  requireResourceSource,
  assertResourceSource,
} from './resource_source';
import { saveQqCapabilityPreference } from '../../qq_output_path';
import { messageExportFormatInput } from '../../../shared/message_export_format';
import { exportContentPolicyInput, exportExtraInput } from '../../../shared/export_content';
import {
  withDatabaseRequest,
  withQqFileWrite,
  assertDatabaseWritable,
  assertQqDatabaseWriteAllowed,
  qqDatabaseReadOnly,
  measureDatabaseStartup,
} from '@weq/db';
import { cardDisplayNames } from './card_display_names';
import { readContactSpecialCare } from './contact_special_care';
import {
  openFlashDownloadOutput,
  registerFlashDownloadOutput,
  startFlashDownloads,
} from './flash_save';
import { FileUploadStaging, StagedUploadUnavailable } from './album_video_staging';
import { accountUploadPersistence, pickedBrowserFiles } from '../../browser_files';
import { saveAnalyticsFromWeb } from '../../analytics_save';
import { webNotices, type WebNoticeEvent } from '../../web/notices';
import {
  BROWSER_FILE_CHUNK_BYTES,
  BROWSER_FILE_MAX_BYTES,
  PICKED_BROWSER_FILE_MAX_BYTES,
} from '../../../shared/browser_file_upload';
import {
  assertEmbeddingModelIdentity,
  AGENTLAB_PERSONA_ID_PATTERN,
  resolveEndpoint as resolveProviderEndpoint,
} from '@weq/agentlab';
import { agentLabModelSelectionSchema } from '../../../shared/agentlab_model_selection';
import { SEARCH_SOURCES } from '@weq/service/search-policy';
import {
  SEARCH_CATEGORIES,
  saveExportOutput,
  exportOutputFileName,
  describeExportOutput,
  resolveVipBadge,
  isCompleteSessionMaterial,
} from '@weq/service';
import {
  exportDownloadName,
  exportAccountBindingInput,
  exportSavePolicyInput,
  saveCompletedExportTask,
  prepareExportDestination,
} from './export_save';
import {
  mergeRoamingTimeline,
  timelineRowKey,
  voiceFileHash,
} from '../../../shared/roaming_timeline';
import { SPECIAL_MESSAGE_KINDS } from '@weqbot/protocol/message-fallbacks';
import { PROJECT_GROUP_CODE } from '../../../shared/project_groups';
import { observable } from '@trpc/server/observable';
import {
  boundClientState,
  trustSharedDraftMedia,
  reportOfficialDirectoryReads,
  setDirectoryReadState,
} from './client_state';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { requireChatApi } from './ai_api_status';
import {
  getAppContext,
  requireBootstrap,
  dbEventBus,
  matchLiveGroupKeyword,
  type LiveMessageNoticeBatch,
  accountEventBus,
  type AccountServices,
  type RoamingCacheChange,
  requirePlatform,
} from '../../context/app_context';
import { assertFullModeSource, fullModeAllowed } from '../../context/full_mode';
import {
  listOrderedGroupMembers,
  startGroupMemberOrderTask,
} from '../../context/group_member_order';
import {
  GROUP_MEMBER_ONLINE_SORTS,
  GROUP_MEMBER_PRIORITIZE_ADMINS_DEFAULT,
  GROUP_MEMBER_SORTS,
  groupMemberDefaultDescending,
  type GroupMemberSort,
} from '../../../shared/group_member_order';

import { onlineTranscriber } from '../../online_transcribe';
import { probeCaptureBackend } from '../../capture_session';
import { findChatVoiceRef, toOnlineVoiceRequest } from '@weq/service';
import {
  databasePerformance,
  withDatabasePriority,
  withDatabaseWorkload,
  type DatabasePriority,
} from '@weq/db';
import { MessageReadWindows } from '../message_reads';
import type {
  MessageDbNotice,
  MessagePageStage,
  MessageReadWindow,
} from '../../../shared/message_read';
import { classifyChatType, isDatalineUid, ProtoMsg } from '@weq/codec';
import { WalletFlag48417Wire } from '@weq/codec/proto/msg/element';
import { buildShareLocationElements, detectThumbType, type OcrBlock } from '@weqbot/protocol';

/** 48417 的嵌套块解码器（红包定位：orderId + packetId）。 */
const walletFlag48417Wire = new ProtoMsg(WalletFlag48417Wire);
const agentLabPersonaId = z.string().regex(AGENTLAB_PERSONA_ID_PATTERN, '克隆 ID 无效');
import { sampleHitokoto } from '../../hitokoto';
import type { TranscribeResult } from '../../transcribe/engine';
import { transferRestricted } from '@weq/service/transfer-policy';
import { resolveLocalOcrModel, runLocalOcr, type LocalOcrModel } from '../../ocr/local';
import { resolveResource } from '../../resource';
import { procedure, router } from '../trpc';
import { outgoingProcedure, outgoingRouter } from '../outgoing_receipts';
import {
  observeUpload,
  transferIdInput,
  transferProgressRouter,
  updateFlashUpload,
} from './transfer_progress';
import {
  groupBatchTransferTarget,
  qzoneBatchTransferTarget,
} from '../../../shared/transfer_progress';
import { createQQWriteRouter } from './qq_write';
import { createProfileExtrasRouter } from './profile_extras';
import { createAnalysisReportsRouter } from './analysis_reports';
import { createSearchTargetsRouter } from './search_targets';
import { createMessageNotificationsRouter } from './message_notifications';
import { groupAlbumReferences } from '../../../shared/content_selection';
import { createContactMetricsRouter } from './contact_metrics';
import { createNoticeReadSync } from './notice_read';
import { readMessageHistoryPage } from './message_history_page';
import type {
  ConversationInteraction,
  ConversationInteractionSnapshot,
} from '../../../shared/conversation_interaction';
import {
  directoryUnreadKey,
  isDirectoryReadKey,
  isQqDirectoryReadKey,
  messageReadPosition,
  newerReadPosition,
  validReadPosition,
  type DirectoryReadChange,
} from '@weq/service/client-preferences';
import { createQQActionsRouter } from './qq_actions';
import { dbExplorerRouter } from './db_explorer';
import { annualReportRouter } from './annual_report';
import { antiRecallRouter } from './anti_recall';
import { intentSenseRouter } from './intent_sense';
import { avatarResourceRouter } from './avatar_resource';
import { sysEmojiRouter } from './sys_emoji';
import { marketEmojiRouter } from './market_emoji';
import { customEmojiRouter } from './custom_emoji';
import { relatedEmojiRouter } from './related_emoji';
import { memeSuggestRouter } from './meme_suggest';
import { emojiPanelRouter } from './emoji_panel';
import { emojiPackRouter } from './emoji_export';
import { fileResourceRouter } from './file_resource';
import { mediaResourceRouter } from './media_resource';
import { mediaSaveRouter } from './media_save';
import { resourceCleanupRouter } from './resource_cleanup';
import { conversationCalendarRouter } from './conversation_calendar';
import { roamingMsgToWire } from '../roaming_message_wire';
import { proxyNoticeIdentity } from '../../../shared/message_notifications';
import { withMessageBubbles } from '../message_bubbles';
import { dressupRouter } from './dressup';
import { redpackRouter } from './redpack';
import { giftMallRouter } from './gift_mall';
import { groupGiftRouter } from './group_gift';
import { qzoneRouter } from './qzone';
import { guildRouter } from './guild';
import { qzonePublicRouter } from './qzone_public';
import { mutualMarkRouter } from './mutual_mark';
import {
  assistantBus,
  activeAssistantRuns,
  type AssistantStreamEvent,
} from '../../mcp/assistant_bus';
import { assistantSettingsProcedures } from './shared_settings';
import { groupChatBus, type GroupChatStreamEvent } from '../../mcp/agentlab_group_bus';
import {
  generatedReplyBus,
  publishGeneratedReply,
  publishGeneratedConversationRename,
} from '../../mcp/generated_reply_bus';
import {
  generatedDraftSummary,
  generatedMessageSummary,
  latestGeneratedActivity,
  type GeneratedReplyEvent,
} from '../../../shared/generated_reply';
import {
  captureGeneratedContent,
  listGeneratedConversations,
  GENERATED_EXPORT_FORMATS,
  toRenderElements,
  toObservedRenderElements,
  COMPOSE_IMAGE_EXTENSIONS,
  getHost,
  getVoiceModel,
  probeBotWebUi,
  prepareFavoriteEmojiElements,
  checkAccountDatabaseHealth,
  collectDbDamageFeedback,
  flushFileLogger,
  findLatestDbHealthReport,
  writeDbHealthReport,
  ocrCacheFor,
  localOcrBlocker,
  type NewMessages,
  type OcrResultCache,
  type RenderC2cMsg,
  type RenderGroupMsg,
  type MessagePageOptions,
} from '@weq/service';
import type { GroupInfoChange } from '../../group_info_watch';
import type { QqLiveBusinessBatch, QqLivePeer } from '../../../shared/qq_live_business';
import type { GroupReactionStates } from '../../qq_sync/group_reaction_watch';
import {
  buddyRequestToWire,
  botProfileToWire,
  buddyToWire,
  categoryToWire,
  c2cMsgToWire,
  collectionDetailToWire,
  collectionItemToWire,
  forwardRecordToWire,
  replyMediaToWire,
  groupBulletinToWire,
  groupTodoToWire,
  groupMsgToWire,
  groupNotifyToWire,
  recentContactToWire,
  recentContactTopToWire,
  hiddenSessionToWire,
  deletedSessionToWire,
  officialAccountSummaryToWire,
  serviceAccountSummaryToWire,
  aiAssistantSessionToWire,
  aiAssistantMessageToWire,
  userProfileToWire,
  groupDetailToWire,
  groupEssenceToWire,
  groupNoticeToBulletinWire,
  groupMemberToWire,
  groupMemberLevelInfoToWire,
  groupExtToWire,
  onlineStatusToWire,
  elementsToEditable,
  messageElementsToWire,
  elementsFromEditable,
  guildDirectSessionToWire,
  guildDirectMsgToWire,
  type ChatMsgWire,
} from '../serde';
import { exportArchivePolicy, flashArchivePolicy, flashResult } from '../../../shared/task_archive';
import { archiveViewedTask, taskArchiveStore } from '../../task_archive';
import { exportTaskResult } from '../../../shared/export_task_result';
import { resolveFileTransferTip } from '../file_transfer_tip';

/**
 * 闪传封面图大小上限（1 MB）。
 *
 * 与前端提示一致；协议侧本身没有硬限制，但缩略图过大会把整条 fileset 的首包拖长
 * （封面是**发送前**同步上传的），所以在这里设一道闸。
 */
const FLASH_COVER_MAX_BYTES = 1024 * 1024;

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

function requireQqOnlineForAlbum(services = requireServices()): void {
  assertQqOnlineForAlbum(services);
}
function currentDraftState() {
  const context = getAppContext();
  const uin = context.account?.context.uin;
  const configId = context.services?.accountConfig.getRecord()?.configId;
  if (!uin || !configId) throw new Error('账号尚未就绪');
  return boundClientState({ expectedAccountUin: uin, expectedAccountConfigId: configId });
}

function requireExpectedAccount(expected?: string, expectedConfigId?: string): AccountServices {
  const ctx = getAppContext();
  if (expected && String(ctx.account?.context.uin ?? '') !== expected)
    throw new DOMException('账号已切换，已停止操作', 'AbortError');
  if (expectedConfigId && ctx.services?.accountConfig.getRecord()?.configId !== expectedConfigId)
    throw new DOMException('账号数据源已切换，已停止操作', 'AbortError');
  return requireServices();
}
function assertCurrentAccountWritable(input: {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
}): void {
  requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const account = getAppContext().account;
  if (account) assertDatabaseWritable(account.msgDbPath);
}

async function recordedSenderNames(
  input: { expectedAccountUin: string; expectedAccountConfigId: string; msgIds: string[] },
  kind: 'group' | 'c2c',
  conv: string,
) {
  const { expectedAccountUin, expectedAccountConfigId, msgIds } = input;
  const services = requireExpectedAccount(expectedAccountUin, expectedAccountConfigId);
  const rows = await withDatabasePriority('background', () =>
    kind === 'group'
      ? services.msgs.recordedGroupSenderNames(conv, msgIds)
      : services.msgs.recordedC2cSenderNames(conv, msgIds),
  );
  if (requireExpectedAccount(expectedAccountUin, expectedAccountConfigId) !== services)
    throw new Error('账号或数据源已切换');
  return rows;
}

async function scopedGroupRead<T>(
  input: { expectedAccountUin?: string; expectedAccountConfigId?: string },
  read: (services: AccountServices) => Promise<T>,
): Promise<T> {
  const services = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const configId = services.accountConfig?.getRecord()?.configId;
  const result = await read(services);
  if (
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services ||
    services.accountConfig?.getRecord()?.configId !== configId
  )
    throw new Error('账号或数据源已切换，请重新读取群资料');
  return result;
}

async function isProjectGroupJoined({ groupInfo }: AccountServices): Promise<boolean> {
  const [entry] = await groupInfo.listGroupDirectory(BigInt(PROJECT_GROUP_CODE));
  return entry?.groupCode === PROJECT_GROUP_CODE;
}

function groupAlbumReadScope(input: {
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}) {
  const services = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const configId = services.accountConfig?.getRecord()?.configId;
  const check = () => {
    if (
      requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
        services ||
      services.accountConfig?.getRecord()?.configId !== configId
    )
      throw new Error('账号或数据源已切换，已丢弃旧相册请求');
  };
  return { services, check };
}

const messageWindows = new WeakMap<AccountServices, MessageReadWindows>();
function messageWindowsFor(services: AccountServices): MessageReadWindows {
  let windows = messageWindows.get(services);
  if (!windows) {
    windows = new MessageReadWindows();
    messageWindows.set(services, windows);
  }
  return windows;
}
const directoryProcedure = procedure.use(({ next }) =>
  withDatabasePriority('background', () => next()),
);

async function readMessageScope<T>(
  input: {
    expectedAccountUin?: string;
    expectedAccountConfigId?: string;
    readWindow?: MessageReadWindow;
  },
  read: () => Promise<T>,
  priority: DatabasePriority = 'interactive',
): Promise<T> {
  const services = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const configId = services.accountConfig?.getRecord()?.configId;
  const result = await withDatabaseRequest('message.window', () =>
    input.readWindow
      ? messageWindowsFor(services).run(input.readWindow, read, priority)
      : withDatabasePriority(priority, read),
  );
  if (
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services ||
    services.accountConfig?.getRecord()?.configId !== configId
  )
    throw new Error('账号数据源已切换，已丢弃旧消息窗口');
  return result;
}

function requireScheduler(): import('@weq/service').ExportScheduler {
  const ctx = getAppContext();
  if (!ctx.scheduler) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.scheduler;
}

/**
 * 会话类型判定（首页门面用；兼容字符串枚举与数字）。
 *
 * 走 codec 的严格分类而不是 `includes('C2C'/'GROUP')`：临时会话枚举名与群聊
 * 枚举名互相包含（如 KCHATTYPETEMPC2CFROMGROUP 同时含 C2C 与 GROUP），子串
 * 判会按判断顺序出错。这里只认真正落在 c2c_msg_table 的 direct 类（含 1 / 99 /
 * 100 / 101）；dataline / service / official 各有独立数据源，返回 null 排除。
 */
function chatKindOf(chatType: unknown): 'c2c' | 'group' | null {
  const kind = classifyChatType(chatType as string | number);
  if (kind === 'direct') return 'c2c';
  if (kind === 'group') return 'group';
  return null;
}

/**
 * 一条消息 → 纯文本，仅接受 text/at/face；出现任何媒体/卡片/引用等即返回 null
 * （整条丢弃）。首页「虚拟聊天流」只滚动展示轻量文字气泡，媒体一律排除。
 */
function plainTextLine(
  elements: readonly { type?: string; data?: { textContent?: unknown; faceText?: unknown } }[],
): string | null {
  const parts: string[] = [];
  for (const el of elements ?? []) {
    if (el.type === 'text' || el.type === 'at') {
      parts.push(String(el.data?.textContent ?? ''));
    } else if (el.type === 'face') {
      const t = String(el.data?.faceText ?? '').trim();
      parts.push(t ? `[${t}]` : '');
    } else {
      return null; // 图片/语音/视频/文件/卡片/引用… → 丢弃整条
    }
  }
  const text = parts.join('').replace(/\s+/g, ' ').trim();
  return text || null;
}

/** Fisher–Yates 就地洗牌（主进程内允许 Math.random）。 */
function shuffleInPlace<T>(arr: T[]): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
}

/**
 * 首页短句采样的短 TTL 缓存（按账号）。前端每次进首页都重新请求，而一次采样要对
 * 24 个会话各解码 120 条历史（decodeBody + 渲染 + 撤回查询），代价远高于「换一批」
 * 的收益。缓存整个候选池（截取前重洗），TTL 内重复请求依然每次给出不同的一批。
 */
const HOME_CHAT_LINES_TTL_MS = 5 * 60_000;
/** 缓存池上限：候选句是纯文本短句，几百条足够支撑 TTL 内的随机性。 */
const HOME_CHAT_LINES_POOL_CAP = 400;
/** 缓存账号数上限（正常只有一两个；防止反复换号累积）。 */
const HOME_CHAT_LINES_CACHE_ACCOUNTS = 8;

type HomeChatLine = { text: string; uin: string; name: string };

const homeChatLinesCache = new Map<string, { at: number; pool: HomeChatLine[] }>();

/**
 * 首页门面：从**私聊**会话里抽一批「别人发来的」纯文本短句，带对方昵称/QQ 号
 * （前端据 QQ 号取头像），去重后洗牌返回。刻意加随机：
 *   - 会话先洗牌再取子集（不局限于最近几个）；
 *   - 每个会话多读一些历史再随机挑（不总是最新那几条）；
 * 配合前端「每次进首页都重新请求」，做到每次打开都换一批。
 * 只留 text/face、按可读长度筛选、剔除链接、剔除自己发的。
 *
 * 重采样结果按账号缓存 {@link HOME_CHAT_LINES_TTL_MS}；命中时重新洗牌缓存池再截取，
 * 保持「每次进首页换一批」的观感。账号无法确认（无 uin）时不缓存，避免串号。
 */
async function sampleHomeChatLines(limit: number): Promise<HomeChatLine[]> {
  const svc = requireServices();
  const selfUin = (await svc.profile.getSelfProfile())?.uin ?? -1n;
  const cacheKey = selfUin >= 0n ? String(selfUin) : null;
  const cached = cacheKey === null ? undefined : homeChatLinesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < HOME_CHAT_LINES_TTL_MS) {
    shuffleInPlace(cached.pool);
    return cached.pool.slice(0, limit);
  }

  const contacts = await svc.recentContacts.getRecentContact(200);
  const c2c = contacts.filter((c) => chatKindOf(c.chatType) === 'c2c');
  shuffleInPlace(c2c);
  const picked = c2c.slice(0, 24);

  const perConv = await Promise.all(
    picked.map(async (c) => {
      try {
        // 多读一点历史，给随机挑选更大的样本空间（一次查询开销不大）。
        const rows = await svc.msgs.getC2cLatest(c.targetUid, 120);
        return { c, rows };
      } catch {
        return { c, rows: [] as Awaited<ReturnType<typeof svc.msgs.getC2cLatest>> };
      }
    }),
  );

  const seen = new Set<string>();
  const pool: HomeChatLine[] = [];
  for (const { c, rows } of perConv) {
    const name = c.targetRemark || c.targetDisplayName || c.senderNick || String(c.targetUin);
    const uin = c.targetUin ? String(c.targetUin) : '';
    for (const r of rows) {
      if (r.senderUin === selfUin) continue; // 只保留别人发的
      const text = plainTextLine(r.elements as never);
      if (!text) continue;
      const len = [...text].length;
      if (len < 3 || len > 28) continue;
      if (/https?:\/\//i.test(text)) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      pool.push({ text, uin, name });
    }
  }

  if (cacheKey !== null) {
    homeChatLinesCache.delete(cacheKey); // 重插到末尾，配合下面的最旧优先淘汰
    homeChatLinesCache.set(cacheKey, {
      at: Date.now(),
      pool: pool.slice(0, HOME_CHAT_LINES_POOL_CAP),
    });
    while (homeChatLinesCache.size > HOME_CHAT_LINES_CACHE_ACCOUNTS) {
      const oldest = homeChatLinesCache.keys().next().value;
      if (oldest === undefined) break;
      homeChatLinesCache.delete(oldest);
    }
  }

  shuffleInPlace(pool);
  return pool.slice(0, limit);
}

const agentLabModelRef = agentLabModelSelectionSchema;
const agentLabModels = z.object({
  chat: agentLabModelRef,
  embedding: agentLabModelRef.optional(),
  vision: agentLabModelRef.optional(),
  voiceClone: agentLabModelRef.optional(),
});

/** In-flight collection detail syncs, cancelled by their explicit stop endpoint. */
const activeCollectionDetailSyncs = new Map<string, AbortController>();

/** Wire payload pushed to the renderer when nt_msg.db gains new rows. */
export interface NewMessagesWire {
  messages: Array<
    ChatMsgWire & {
      groupKeyword?: true;
      live?: true;
      keywordChecked?: true;
      noticeIdentity?: string;
    }
  >;
  observedAt?: number;
  accountUin?: string;
  configId?: string;
}

type ChatKind = 'c2c' | 'group';

const exactMessageIdsInput = z
  .array(z.string().regex(/^(?:roaming:(?:(?:native|protocol):)?\d+:)?-?\d+$/))
  .optional();

const generatedTargetInput = z.object({
  kind: z.enum(['persona', 'group', 'assistant']),
  ownerId: z.string().min(1),
  sessionId: z.string().min(1).nullable(),
});
const generatedAccountInput = z.object({
  expectedAccountUin: z.string().min(1),
  expectedAccountConfigId: z.string().min(1),
});
const assistantSessionGenerationInput = z.object({
  model: agentLabModelSelectionSchema.nullish(),
  reasoningEffort: z.string().min(1).max(64).nullish(),
});
const assistantSessionInput = generatedAccountInput.extend({ sessionId: z.string().min(1) });
const liveCloneTarget = z.object({ kind: z.enum(['persona', 'group']), id: z.string().min(1) });

function assistantRuntime(binding: {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
}) {
  const assistant = requireExpectedAccount(
    binding.expectedAccountUin,
    binding.expectedAccountConfigId,
  ).assistant;
  const accountConfigId = binding.expectedAccountConfigId;
  assistant.bindRuntime(
    (event) => assistantBus.emit('step', { ...event, accountConfigId }),
    (id, controller) => {
      if (controller) activeAssistantRuns().set(id, controller);
      else activeAssistantRuns().delete(id);
    },
  );
  return assistant;
}

const globalRecordFilterInput = z
  .object({
    sender: z.string().trim().min(1).max(128).optional(),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
    category: z.enum(MESSAGE_CATEGORIES).optional(),
  })
  .optional();

const convInput = z.object({
  kind: z.enum(['c2c', 'group']),
  /** Conversation key: peer uid (c2c) or group code (group). */
  conv: z.string().min(1),
});
/** 群临时会话的来源群号（会话行 60001）；与 `MessageSendService` 的 `GroupTempSource` 一致。 */
const tempGroupCodeInput = z.union([z.string().min(1), z.number()]).optional();
const recordedSenderNamesInput = exportAccountBindingInput.required().extend({
  msgIds: z
    .array(z.string().regex(/^-?\d{1,20}$/))
    .min(1)
    .max(200),
});
const messageReadWindowInput = z.object({
  owner: z.string().uuid(),
  generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
const sidebarSearchWindowInput = messageReadWindowInput.extend({
  owner: z.string().regex(/^[a-f0-9]{32}$/),
});
const sidebarSearchBinding = exportAccountBindingInput.extend({
  searchWindow: sidebarSearchWindowInput.optional(),
});
const sidebarSearchWindows = new MessageReadWindows();

async function readSidebarSearch<T>(
  input: z.infer<typeof sidebarSearchBinding>,
  read: (search: AccountServices['unifiedSearch']) => Promise<T>,
  priority: DatabasePriority,
): Promise<T> {
  const services = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const run = () => read(services.unifiedSearch);
  const result = await (input.searchWindow
    ? sidebarSearchWindows.run(input.searchWindow, run, priority)
    : run());
  if (requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services)
    throw new Error('账号或数据源已切换，请重新搜索');
  return result;
}

const messageRecordIdentityInput = exportAccountBindingInput.required().extend({
  conv: z.string().min(1).max(128),
  msgId: z.string().regex(/^-?\d{1,20}$/),
});
const messageRecordInput = messageRecordIdentityInput
  .extend({ kind: z.enum(['group', 'c2c', 'official', 'service']) })
  .refine((value) => value.kind !== 'service' || /^\d{1,20}$/.test(value.conv));

const messagePageInput = convInput.merge(exportAccountBindingInput).extend({
  readWindow: messageReadWindowInput.optional(),
  deferReplyMedia: z.boolean().optional(),
});

const pageInput = z.object({
  limit: z.number().int().min(1).max(2000).default(100),
  offset: z.number().int().min(0).default(0),
});

const groupPageInput = pageInput.merge(exportAccountBindingInput).extend({
  groupCode: z.string().min(1),
});

const essenceContentInput = exportAccountBindingInput.extend({
  groupCode: z.string().min(1),
  pageStart: z.number().int().min(0).optional(),
  pageLimit: z.number().int().min(1).max(50).optional(),
});

function essenceContentToWire(
  groupCode: string,
  msg: Awaited<ReturnType<AccountServices['groupInfo']['getEssenceMessagesWithContent']>>[number],
) {
  return {
    groupCode,
    msgSeq: msg.msgSeq,
    msgRandom: msg.msgRandom,
    senderUin: msg.senderUin,
    senderNick: msg.senderNick,
    senderTime: msg.senderTime,
    operatorUin: msg.operatorUin,
    operatorNick: msg.operatorNick,
    timestamp: msg.operatorTime,
    content: msg.content,
    canRemove: msg.canRemove,
    setStatus: 1,
  };
}

const analyticsRangeInput = z
  .object({
    messageIds: z
      .array(z.string().regex(/^(?:roaming:(?:(?:native|protocol):)?[1-9]\d*:)?-?\d+$/))
      .optional(),
    startTime: z.number().int().safe().nonnegative().optional(),
    endTime: z.number().int().safe().nonnegative().optional(),
    expectedAccountUin: z.string().min(1).optional(),
    expectedAccountConfigId: z.string().min(1).optional(),
  })
  .refine(
    (range) =>
      range.startTime === undefined ||
      range.endTime === undefined ||
      range.startTime <= range.endTime,
    { message: '分析开始时间不能晚于结束时间。' },
  );

const decryptDbInput = z.object({
  items: z
    .array(
      z.object({
        dbPath: z.string().min(1),
        name: z.string().trim().min(1, '克隆体名称不能为空').optional(),
      }),
    )
    .min(1),
  outputDir: z.string().min(1),
  mode: z.enum(['fast', 'safe']),
  concurrency: z.number().int().min(1).max(6).optional(),
  expectedAccountUin: z.string().min(1).optional(),
});

/** 个人空间相册列表入参：hostUin = 该空间的 QQ 号（自己或好友）。 */
const qzoneAlbumListInput = z.object({
  hostUin: z.string().min(1),
});

/** 相册内媒体分页入参：topicId = 相册列表里的 album.id。 */
const qzoneAlbumMediaInput = z.object({
  hostUin: z.string().min(1),
  topicId: z.string().min(1),
  pageStart: z.number().int().min(0).optional().default(0),
  pageNum: z.number().int().min(1).max(100).optional().default(30),
});

/** 相册视频本体入参：picKey = 媒体列表里的 lloc/sloc。 */
const qzoneAlbumVideoUrlInput = z.object({
  hostUin: z.string().min(1),
  topicId: z.string().min(1),
  picKey: z.string().min(1),
});

/** 导出装扮资源（气泡 / 字体 / 挂件），缺省不导出。 */
const structuredExportInput = {
  extra: exportExtraInput.optional(),
  content: exportContentPolicyInput.optional(),
  completeAvatar: z.boolean().optional(),
  profile: z.enum(['basic', 'full']).optional(),
  incrementalSupport: z.boolean().optional(),
};
const resourceArchiveInput = {
  ...structuredExportInput,
  metadataFormat: z.enum(['json', 'jsonl', 'jsonl.gz', 'none']).optional(),
};

const dressInput = z
  .object({
    bubble: z.boolean(),
    font: z.boolean(),
    widget: z.boolean(),
  })
  .optional();

const groupAlbumMediaInput = groupAlbumInput.extend({
  albumId: z.string().min(1),
});
const groupAlbumFeedInput = z.object({
  groupCode: z.string().regex(/^[1-9]\d{4,19}$/),
  albumId: z.string().regex(/^[A-Za-z0-9_.-]{1,256}$/),
  batchId: z.string().regex(/^[1-9]\d{0,19}$/),
  legacyFocus: z
    .string()
    .regex(/^[\x21-\x7e]{1,512}$/)
    .optional(),
  cursor: z.string().max(16384).optional(),
  expectedAccountUin: z.string().min(1),
  expectedAccountConfigId: z.string().min(1),
});

const albumReferenceInput = z
  .union([
    z.object({
      kind: z.enum(['group-album', 'group-photo']),
      groupCode: z.string().regex(/^[1-9]\d*$/),
      albumId: z.string().min(1),
      mediaKey: z.string().min(1).optional(),
      name: z.string().optional(),
    }),
    z.object({
      kind: z.enum(['qzone-album', 'qzone-photo']),
      uin: z.string().regex(/^[1-9]\d*$/),
      albumId: z.string().min(1),
      mediaKey: z.string().min(1).optional(),
      name: z.string().optional(),
    }),
  ])
  .refine((item) => item.kind.endsWith('-album') || Boolean(item.mediaKey), '照片身份不能为空');

// ---- 群文件 (OIDB 0x6D8_1 列表 / 0x6D6_2 下载直链) ----

const groupFileInput = z
  .object({
    groupCode: z.string().min(1),
    /** 目录:根目录 '/',子目录传 folderId。 */
    folderId: z.string().optional(),
  })
  .merge(exportAccountBindingInput);

const groupFileDownloadInput = z.object({
  groupCode: z.string().min(1),
  fileId: z.string().min(1),
  fileName: z.string().optional(),
  busId: z.number().int().optional(),
});

const flashListFilesInput = z.object({
  filesetId: z.string().min(1),
  parentId: z.string().optional().default(''),
  zipFileId: z.string().optional().default(''),
});

const flashSelectionSchema = z.object({
  filesetId: z.string().min(1),
  fileId: z.string().min(1),
  physicalId: z.string().optional().default(''),
  name: z.string().min(1),
  fileSize: z.number().optional().default(0),
  path: z.string().min(1),
  isDir: z.boolean().optional().default(false),
  isZipContent: z.boolean().optional().default(false),
  zipFileId: z.string().optional().default(''),
});

/** Merge an offline cache page using the same cursor and ordering as the local page. */
async function withRoamingHistory(
  services: AccountServices,
  kind: ChatKind,
  conv: string,
  rows: ChatMsgWire[] | Promise<ChatMsgWire[]>,
  limit: number,
  min = 1n,
  max = 0xffffffffn,
  descending = true,
): Promise<ChatMsgWire[]> {
  const allowZeroSeq = kind === 'c2c' && isDatalineUid(conv) && min === 0n;
  const minSeq = allowZeroSeq ? 0n : min < 1n ? 1n : min;
  try {
    const [local, cached] = await Promise.all([
      rows,
      services.gapHistory
        .cachedTimeline(
          kind,
          conv,
          Number(minSeq),
          Number(max > 0xffffffffn ? 0xffffffffn : max),
          limit,
          descending,
        )
        .catch(() => []),
    ]);
    return withMessageBubbles(
      mergeRoamingTimeline<ChatMsgWire>(
        kind,
        local,
        [...cached, ...(services.qqClientSync?.liveRows(kind, conv) ?? [])].map(roamingMsgToWire),
        {
          min: minSeq,
          max,
          limit,
          descending,
          allowZeroSeq,
        },
      ),
      services.dressInstall,
    );
  } catch {
    // A projection error must never prevent reading the original QQ history.
    return withMessageBubbles(await rows, services.dressInstall);
  }
}

async function fetchLatest(
  kind: ChatKind,
  conv: string,
  limit: number,
  options: MessagePageOptions = {},
): Promise<ChatMsgWire[]> {
  const services = requireServices();
  const msgs = services.msgs;
  const rows =
    kind === 'group'
      ? msgs.getGroupLatest(conv, limit, options).then((rows) => rows.map(groupMsgToWire))
      : msgs.getC2cLatest(conv, limit, options).then((rows) => rows.map(c2cMsgToWire));
  return withRoamingHistory(
    services,
    kind,
    conv,
    rows,
    limit,
    kind === 'c2c' && isDatalineUid(conv) ? 0n : 1n,
  );
}

async function fetchBefore(
  kind: ChatKind,
  conv: string,
  beforeSeq: bigint,
  limit: number,
  options: MessagePageOptions = {},
): Promise<ChatMsgWire[]> {
  const services = requireServices();
  const msgs = services.msgs;
  const rows =
    kind === 'group'
      ? msgs
          .getGroupBefore(conv, beforeSeq, limit, options)
          .then((rows) => rows.map(groupMsgToWire))
      : msgs.getC2cBefore(conv, beforeSeq, limit, options).then((rows) => rows.map(c2cMsgToWire));
  return withRoamingHistory(services, kind, conv, rows, limit, 1n, beforeSeq - 1n);
}

async function fetchAfter(
  kind: ChatKind,
  conv: string,
  afterSeq: bigint,
  limit: number,
  options: MessagePageOptions = {},
): Promise<ChatMsgWire[]> {
  const services = requireServices();
  const msgs = services.msgs;
  const rows =
    kind === 'group'
      ? msgs.getGroupAfter(conv, afterSeq, limit, options).then((rows) => rows.map(groupMsgToWire))
      : msgs.getC2cAfter(conv, afterSeq, limit, options).then((rows) => rows.map(c2cMsgToWire));
  return withRoamingHistory(services, kind, conv, rows, limit, afterSeq + 1n, 0xffffffffn, false);
}

async function fetchFrom(
  kind: ChatKind,
  conv: string,
  sinceSeq: bigint,
  limit: number,
  options: MessagePageOptions = {},
): Promise<ChatMsgWire[]> {
  const services = requireServices();
  const msgs = services.msgs;
  const rows =
    kind === 'group'
      ? msgs.getGroupFrom(conv, sinceSeq, limit, options).then((rows) => rows.map(groupMsgToWire))
      : msgs.getC2cFrom(conv, sinceSeq, limit, options).then((rows) => rows.map(c2cMsgToWire));
  return withRoamingHistory(services, kind, conv, rows, limit, sinceSeq);
}

/**
 * 聊天图片文字识别的**在线那条腿**（OIDB 0xe07_0）能不能走，口径与渲染层的「发送键」
 * 完全一致：QQ 在线 + 未开完全离线模式 + 发包凭据（a2 / d2 / d2key / guid）齐全 ——
 * 这条链路既要借在线 QQ 的进程发包，又要现签一条媒体下载 rkey，缺任一项都跑不动。
 *
 * 能走返回 null；不能走返回**给人看的原因**（渲染层拿它当置灰提示，router 拿它当报错）。
 */
function ocrOnlineBlocker(services = requireServices()): string | null {
  const state = albumAccessState(services);
  if (!state.qqOnline) return '需要先登录该账号的 QQ 客户端才能识别文字。';
  if (!state.attachEnabled) {
    return '已开启完全离线模式（自动读取 QQ 内存 已关闭），该功能需要在线 QQ 实例。';
  }
  if (!state.hasA2 || !state.hasD2 || !state.hasD2Key || !state.hasGuid) {
    return '本机账号物料不全（a2 / d2 / d2key / guid），暂时发不了包。';
  }
  return null;
}

/** 在线那条腿现在能不能走。 */
function canOcrOnline(services = requireServices()): boolean {
  return ocrOnlineBlocker(services) === null;
}

/**
 * 识别结果缓存：与导出批量识别、MCP 工具共用同一份（内容寻址，`<缓存根>/ocr/`）。
 * 灯箱里识别过的图，导出直接命中；反过来也一样。
 */
function ocrResultCache(): OcrResultCache {
  return ocrCacheFor(getAppContext().bootstrap!.userConfig.cacheDir('ocr'));
}

/**
 * 一次识别结果 → 缓存条目。缓存写失败**绝不能**影响这次调用，所以整条链吞错。
 *
 * `variant` 记的是「我们识别的是哪一份像素」：在线那条腿用的是元素里记的宽高（原图），
 * 本地那条腿读的是媒体协议给的那张（可能是缩略图，尺寸按回包的自报值）。
 */
async function cacheOcrText(
  md5: string | undefined,
  producer: string,
  result: {
    text?: string;
    blocks: OcrBlock[];
    imageWidth: number;
    imageHeight: number;
    elapsedMs?: number;
    modelId?: string;
    lang?: string;
    variant?: 'original' | 'thumb' | 'downloaded' | 'unknown';
  },
): Promise<void> {
  if (!md5) return;
  const cache = ocrResultCache();
  const key = cache.keyFor(md5);
  if (!key) return;
  const text = (result.text ?? result.blocks.map((b) => b.text).join('\n')).trim();
  await cache
    .putText(key, producer, {
      text,
      ...(result.blocks.length > 0 ? { blocks: result.blocks } : {}),
      frame: {
        width: result.imageWidth,
        height: result.imageHeight,
        variant: result.variant ?? 'unknown',
      },
      ...(result.modelId ? { modelId: result.modelId } : {}),
      ...(result.lang ? { lang: result.lang } : {}),
      ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
      ids: { elementMd5: md5 },
    })
    .catch(() => undefined);
}

/**
 * 灯箱「识别文字」的返回形状（在线 / 本地 / 缓存三条路共用一套字段）。
 *
 * `blocks` 的坐标与 `imageWidth × imageHeight` 同系 —— 那是**被识别那张图**的像素尺寸
 * （本地那条腿可能读到缩略图），渲染层必须按它换算，别用元素里记的宽高。
 */
export interface ChatOcrLightboxResult {
  status: string;
  srcLang: string;
  blocks: OcrBlock[];
  imageWidth: number;
  imageHeight: number;
  sessionId: string;
  source: 'oidb' | 'local';
  /** 本地那条腿用的模型 id。 */
  modelId?: string;
  /** 本地那条腿的推理耗时（缓存命中时是当初那次的时间）。 */
  elapsedMs?: number;
  /** 结果直接来自本机缓存：这次没有重新识别（在线 / 本地都不用跑）。 */
  cached?: boolean;
}

/**
 * 走本地模型识别灯箱里那张图。只解决「像素 → 文字」，取图复用媒体协议那条链
 * （见 `main/ocr/local.ts`）；结果整成与在线版同构的 blocks，前端不用区分来源。
 */
async function recognizeOcrLocally(
  input: { src?: string; originalSrc?: string; fileToken: string; refresh?: boolean },
  model: LocalOcrModel,
  services: ReturnType<typeof requireServices>,
): Promise<ChatOcrLightboxResult & { source: 'local'; modelId: string }> {
  const { bootstrap } = getAppContext();
  let src = input.src;
  if (input.originalSrc && bootstrap?.userConfig.getSettings().ocr.autoDownloadOriginal) {
    const { toProtocolAssetUrl } = await import('../../protocol_asset_url');
    const raw = toProtocolAssetUrl(input.originalSrc);
    const url = raw ? URL.parse(raw) : null;
    if (
      url?.protocol === 'weq-media:' &&
      url.hostname === 'pic' &&
      url.searchParams.get('token') === input.fileToken
    ) {
      const { resolveOcrChatImageFile } = await import('../../media_protocol');
      const original = await resolveOcrChatImageFile(url.searchParams, true, () => {
        if (getAppContext().services !== services) throw new Error('账号或数据源已切换');
      });
      src = original.path ?? src;
    }
  }
  if (!src) throw new Error('本地识别需要图片地址，这张图取不到本体。');
  const result = await runLocalOcr(src, model, undefined, input.refresh);
  return {
    status: 'succ',
    srcLang: 'local',
    blocks: result.blocks,
    imageWidth: result.imageWidth,
    imageHeight: result.imageHeight,
    sessionId: '',
    source: 'local',
    modelId: result.modelId,
    elapsedMs: result.elapsedMs,
  };
}

/** detail / grab 共用的定位入参。 */
const redbagLocateInput = z.object({
  msgId: z.string().min(1).describe('红包消息的 msgId（查 40001 得到）'),
  kind: z.enum(['c2c', 'group']).describe('会话类型'),
  conv: z.string().min(1).describe('私聊为对方 uid，群聊为群号'),
});

/**
 * 从一条红包消息本体里凑出定位参数 —— detail / grab 共用。
 *
 * 字段全在消息里，不依赖数据库外的任何缓存：
 *   - 48417 = `{2: packetId, 3: orderId}`（嵌套块，按 BYTES 收，这里自己解）；
 *   - 48418 = 领取 token（grab 才用得到）；
 *   - 私聊的 peerUin 要拿 conv（对方 uid）查 uid→uin 映射，群聊直接用群号。
 */
async function resolveRedBagTarget(
  services: ReturnType<typeof requireServices>,
  input: { msgId: string; kind: 'c2c' | 'group'; conv: string },
): Promise<{ orderId: string; packetId: string; token: string; peerUin: string }> {
  const id = /^\d+$/.test(input.msgId) ? BigInt(input.msgId) : null;
  if (id === null) throw new Error(`msgId 无效：${input.msgId}`);

  const raw = await services.msgs.getRawElements(id);
  if (!raw) throw new Error('找不到这条消息（可能已被清理）。');
  const wallet = raw.elements.find((el) => el.kind === 'wallet') as
    | { walletFlag48417?: Uint8Array; walletFlag48418?: string }
    | undefined;
  if (!wallet?.walletFlag48417) throw new Error('这条消息不是红包（缺少 48417）。');

  let orderId = '';
  let packetId = '';
  try {
    const decoded = walletFlag48417Wire.decode(wallet.walletFlag48417);
    orderId = decoded.orderId ?? '';
    packetId = decoded.packetId ? Buffer.from(decoded.packetId).toString('hex') : '';
  } catch {
    throw new Error('这个红包的 48417 结构无法解析。');
  }
  if (!orderId || !packetId) throw new Error('这个红包缺少订单号或 packetId。');

  // peerUin = 这个红包的**领取方**（recvUin）：群红包是群号；私聊红包是「谁被发了
  // 这个红包」—— 自己收到的 = 自己 uin，自己发出去的 = 对方 uin。
  //
  // ⚠️ 私聊不能直接传会话对端：服务端会把它当成另一个红包定位参数，回
  // `109020052 红包已失效`（真机复现过）。方向由该消息的发送者判断。
  let peerUin: string;
  if (input.kind === 'group') {
    peerUin = input.conv;
  } else {
    const peerUinFromConv = String(getAppContext().account?.uidMap.uinByUid(input.conv) ?? '');
    const selfUin = String((await services.profile.getSelfProfile())?.uin ?? '');
    const msg = await services.msgs.getC2cMessageById(input.conv, id);
    const sentBySelf = selfUin !== '' && msg !== null && String(msg.senderUin) === selfUin;
    peerUin = sentBySelf ? peerUinFromConv : selfUin || peerUinFromConv;
  }
  if (!peerUin) throw new Error('解析不出红包的领取方 QQ 号。');

  return { orderId, packetId, token: wallet.walletFlag48418 ?? '', peerUin };
}

async function listGroupBulletinsWithWebFallback(
  services: AccountServices,
  input: z.infer<typeof groupPageInput>,
): Promise<ReturnType<typeof groupBulletinToWire>[]> {
  const localWindow = (
    await services.groupInfo.getGroupBulletins(
      BigInt(input.groupCode),
      input.limit + input.offset,
      0,
    )
  ).map(groupBulletinToWire);
  const localPage = localWindow.slice(input.offset, input.offset + input.limit);

  const state = albumAccessState(services);
  // 仅要求在线：Web 凭据来源按 QQ 档位和低档位 pt_login 设置选择。
  if (!state.qqOnline) return localPage;

  try {
    const webNotices = await services.webQuery.getGroupNotice(input.groupCode);
    const merged = localWindow.slice();
    const seenFids = new Set(merged.map((item) => item.fid).filter(Boolean));
    for (const notice of webNotices) {
      if (notice.noticeId && seenFids.has(notice.noticeId)) continue;
      if (notice.noticeId) seenFids.add(notice.noticeId);
      merged.push(groupNoticeToBulletinWire(notice, input.groupCode));
    }
    return merged.sort(compareBulletinWireDesc).slice(input.offset, input.offset + input.limit);
  } catch {
    return localPage;
  }
}

function compareBulletinWireDesc(
  a: ReturnType<typeof groupBulletinToWire>,
  b: ReturnType<typeof groupBulletinToWire>,
): number {
  return Number(toSafeBigint(b.ctime || b.msgTime) - toSafeBigint(a.ctime || a.msgTime));
}

function toSafeBigint(value: string | undefined): bigint {
  try {
    return BigInt(value || '0');
  } catch {
    return 0n;
  }
}

/**
 * 合并转发媒体段选本机文件时的文件框配置。
 *
 * 只做「选择」：媒体在发送时真实上传（NTV2 / 文件管线），所以这里列扩展名是为了
 * 让用户少挑错文件，不参与任何落盘 / 转码。`file` 不限扩展名。
 */
const PICK_SEND_FILE_SPEC: Record<
  'image' | 'record' | 'video' | 'file',
  { title: string; extensions: string[] }
> = {
  image: { title: '选择一张图片', extensions: [...COMPOSE_IMAGE_EXTENSIONS] },
  record: {
    title: '选择语音文件',
    extensions: ['silk', 'slk', 'amr', 'wav', 'mp3', 'm4a', 'ogg', 'aac'],
  },
  video: { title: '选择视频文件', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi'] },
  file: { title: '选择文件', extensions: [] },
};

function unreadInfoToWire(
  row: Awaited<ReturnType<AccountServices['unreadInfo']['getUnreadInfos']>>[number],
) {
  return {
    uid: row.uid,
    chatType: row.chatType,
    latestSeq: row.latestSeq,
    deviceLatest: row.deviceLatest,
    unreadCount: row.unreadCount,
    ...(row.groupNotifyLevel !== undefined ? { groupNotifyLevel: row.groupNotifyLevel } : {}),
    readSeq: row.readSeq,
    readError: row.readError ?? false,
    msgSeq: row.msgSeq?.toString(),
    highlights: row.highlights?.map((h) => ({
      kind: h.kind,
      rawKind: h.rawKind,
      msgSeq: h.msgSeq.toString(),
      senderUid: h.senderUid,
      sendTime: h.sendTime.toString(),
      text: h.text,
    })),
  };
}

function applyConversationRead(
  services: AccountServices,
  chatType: number,
  uid: string,
  sequence?: string,
  devicePosition?: string,
): ReturnType<AccountServices['unreadInfo']['markReadAndReport']> {
  const ctx = getAppContext();
  if (qqDatabaseReadOnly())
    return Promise.resolve({ changed: false, report: { state: 'disabled' } });
  if (ctx.accountIsStatic && !ctx.accountIsAndroidBackup)
    return (
      devicePosition === undefined
        ? services.unreadInfo.markLocalRead(chatType, uid, sequence)
        : services.unreadInfo.markLocalRead(chatType, uid, sequence, devicePosition)
    ).then((changed) => ({ changed, report: { state: 'unavailable' as const } }));
  return devicePosition === undefined
    ? services.unreadInfo.markReadAndReport(chatType, uid, sequence)
    : services.unreadInfo.markReadAndReport(chatType, uid, sequence, { devicePosition });
}

const browserFileBinding = z.object({
  expectedAccountUin: z.string().min(1),
  expectedAccountConfigId: z.string().min(1),
});
const browserFiles = new FileUploadStaging(30 * 60000, {
  label: '附件',
  minBytes: 1,
  maxBytes: BROWSER_FILE_MAX_BYTES,
  prefix: 'weq-browser-file-',
  fileName: 'attachment',
  persistence: accountUploadPersistence('outgoing-file-transfer'),
});

const resumeBrowserFileInput = browserFileBinding.extend({ uploadId: z.string().uuid() });

async function resumeBrowserUpload(
  staging: FileUploadStaging,
  input: z.infer<typeof resumeBrowserFileInput>,
) {
  const current = () =>
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const services = current();
  try {
    const resumed = await staging.resume(services, input.uploadId);
    if (current() !== services) throw new Error('账号已切换，请重新选择附件。');
    return resumed;
  } catch (error) {
    if (error instanceof StagedUploadUnavailable) return null;
    throw error;
  }
}

async function importantGroupPreviews(
  account: NonNullable<ReturnType<typeof getAppContext>['account']>,
  groupCode: string,
  seqs: string[],
) {
  let contentUnavailable = false;
  type GroupRow = Awaited<ReturnType<typeof account.groupMsgs.listBySeqsInPartition>>[number];
  const bySeq = new Map<string, GroupRow[]>();
  try {
    if (seqs.length) {
      for (const message of await account.groupMsgs.listBySeqsInPartition(
        groupCode,
        seqs.map(BigInt),
      )) {
        const key = String(message.msgSeq);
        const rows = bySeq.get(key);
        if (rows) rows.push(message);
        else bySeq.set(key, [message]);
      }
    }
  } catch {
    contentUnavailable = true;
  }
  const items = [...bySeq].flatMap(([msgSeq, rows]) => {
    const body = rows.filter(
      (row) =>
        row.msgType !== BigInt(MsgType.GRAY_TIP) && !(row.msgType === 1n && row.subType === 1n),
    );
    const message = body.length === 1 ? body[0] : rows.length === 1 ? rows[0] : undefined;
    if (!message) return [];
    const elements = toRenderElements(message.elements);
    const picture = elements.find((element) => element.type === 'pic' && !element.data.isFlash);
    return [
      {
        msgSeq,
        msgId: String(message.msgId),
        senderUid: message.senderUid,
        sendTime: String(message.sendTime),
        preview: plainContentText(elements).slice(0, 512),
        thumbnail:
          picture?.type === 'pic'
            ? {
                name: picture.data.fileName,
                token: picture.data.fileToken,
                orig: picture.data.originalUrl,
                md5: picture.data.md5,
                recv: picture.data.subType === 1 ? 1 : 0,
              }
            : undefined,
      },
    ];
  });
  return { items, contentUnavailable };
}

const directoryReadUndo = new WeakMap<
  ReturnType<typeof requireServices>,
  {
    token: string;
    qqToken?: string;
    changes: DirectoryReadChange[];
  }
>();

const cloneBuildInput = z.object({
  personaId: agentLabPersonaId,
  name: z.string().optional(),
  models: agentLabModels,
  customPrompt: z.string().optional(),
  targetUid: z.string().min(1),
  title: z.string().optional(),
  limit: z.number().int().min(20).max(20000).optional(),
  mode: z.enum(['private', 'group']).optional(),
  autoName: z.boolean().optional(),
});
const cloneRequest = z.discriminatedUnion('type', [
  z.object({ type: z.literal('create'), params: cloneBuildInput }),
  z.object({ type: z.literal('update'), personaId: agentLabPersonaId }),
]);

async function executeRecordedClone(
  services: AccountServices,
  request: z.infer<typeof cloneRequest>,
  existingId?: string,
) {
  const { agentLab } = services;
  const account = services.accountConfig.getRecord();
  const scope = { uin: account!.uin, configId: account?.configId };
  const personaId = request.type === 'create' ? request.params.personaId : request.personaId;
  const previous = agentLab.getPersona(personaId);
  if (
    backgroundTasks
      .snapshot()
      .some(
        (task) =>
          task.kind === 'clone' &&
          task.clonePersonaId === personaId &&
          task.scope?.configId === scope.configId &&
          task.status === 'running',
      )
  )
    throw new Error('该克隆体正在创建或更新中');
  const action = request.type === 'create' ? '创建好友克隆' : '更新好友克隆';
  const name =
    request.type === 'create'
      ? request.params.name || request.params.title || '好友克隆'
      : previous?.name || '好友克隆';
  const id =
    existingId ??
    backgroundTasks.start({
      kind: 'clone',
      scope,
      name,
      clonePersonaId: personaId,
      display: { action, subject: name },
    });
  const save = recordAccountTask(id, scope, request);
  let stopped = false;
  const onProgress = (progress: import('@weq/service').AgentLabBuildProgress) => {
    if (progress.personaId === personaId && !progress.output && !progress.error)
      backgroundTasks.update(id, { progress: progress.percent, statusLabel: progress.phase });
  };
  const retry = {
    id: 'retry',
    label: '继续构建',
    run: () => {
      if (getAppContext().services !== services) throw new Error('请回到原账号和数据源继续');
      return retryRecordedClone(id, scope, request);
    },
  };
  backgroundTasks.resume(id);
  backgroundTasks.update(id, { progress: 0, note: undefined });
  backgroundTasks.setActions(id, [
    {
      id: 'stop',
      label: '停止构建',
      run: () => {
        if (requireExpectedAccount(scope.uin, scope.configId) !== services)
          throw new Error('账号已切换');
        if (agentLab.stopBuild(personaId)) {
          stopped = true;
          backgroundTasks.update(id, { statusLabel: '停止收尾中' });
          backgroundTasks.setActions(id, []);
        }
      },
    },
  ]);
  agentLab.on('build-progress', onProgress);
  try {
    save();
    const result = await (request.type === 'create'
      ? agentLab.buildFromC2c(request.params, id)
      : agentLab.refreshFromC2c(personaId, id));
    backgroundTasks.finish(id, 'completed', { note: '克隆体已保存' });
    backgroundTasks.setActions(id, [
      { id: 'view-clone', label: '查看克隆体', run: () => undefined },
    ]);
    return result;
  } catch (error) {
    backgroundTasks.finish(id, stopped ? 'cancelled' : 'failed', {
      note: stopped ? '构建已停止，原克隆体保留' : taskError(error),
    });
    backgroundTasks.setActions(id, [retry]);
    throw error;
  } finally {
    agentLab.off('build-progress', onProgress);
    try {
      save();
    } catch (error) {
      console.warn('[克隆] 任务回执保存失败', error);
    }
  }
}

export async function retryRecordedClone(id: string, scope: BackgroundTaskScope, raw: unknown) {
  const services = requireExpectedAccount(scope.uin, scope.configId);
  const request = cloneRequest.parse(raw);
  const task = backgroundTasks
    .snapshot()
    .find((entry) => entry.id === id && entry.kind === 'clone' && entry.status !== 'running');
  if (!task) throw new Error('克隆任务已失效');
  if (request.type === 'create') {
    if (services.agentLab.getPersona(request.params.personaId))
      throw new Error('该克隆体已存在，不能用旧任务覆盖');
    requireChatApi();
  }
  void executeRecordedClone(services, request, id).catch((error: unknown) => {
    if (backgroundTasks.snapshot().find((entry) => entry.id === id)?.status !== 'cancelled')
      console.warn('[克隆] 重新执行未完成', error);
  });
}

const noticeRead = createNoticeReadSync((input) => {
  const config = requireExpectedAccount(
    input.expectedAccountUin,
    input.expectedAccountConfigId,
  ).accountConfig;
  return {
    getNoticeSeen: (kind) => config.getRecord()?.noticeSeen?.[kind] ?? null,
    setNoticeSeen: (kind, state) => config.setNoticeSeen(kind, state),
  };
});

export const accountRouter = router({
  outgoing: outgoingRouter,
  transfers: transferProgressRouter,
  groupJoinEffect: procedure
    .input(
      exportAccountBindingInput.required().extend({ groupId: z.string().regex(/^[1-9]\d{0,19}$/) }),
    )
    .subscription(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return observable<number | null>((emit) => {
        let lastEffectId: number | null | undefined;
        const publish = () => {
          if (getAppContext().services !== services) return;
          const effect = services.accountConfig
            .getRecord()
            ?.groupJoinEffects?.groups.find((row) => row.groupId === input.groupId);
          const effectId = effect?.enabled && effect.effectId > 0 ? effect.effectId : null;
          if (lastEffectId === effectId) return;
          lastEffectId = effectId;
          emit.next(effectId);
        };
        accountEventBus.on('groupJoinEffectsChanged', publish);
        publish();
        return () => accountEventBus.off('groupJoinEffectsChanged', publish);
      });
    }),
  interactionBadges: router({
    changed: procedure.input(exportAccountBindingInput.required()).subscription(({ input }) => {
      const { interactionBadges } = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return observable<ConversationInteraction[]>((emit) =>
        interactionBadges.subscribe((events) => emit.next(events)),
      );
    }),
    state: procedure.input(exportAccountBindingInput.required()).subscription(({ input }) => {
      const { interactionBadges } = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return observable<ConversationInteractionSnapshot>((emit) =>
        interactionBadges.subscribe((pending) =>
          emit.next({
            pending,
            badges: interactionBadges.badgeEvents,
            seen: interactionBadges.seenIds,
          }),
        ),
      );
    }),
    unsequencedRows: procedure
      .input(convInput.merge(exportAccountBindingInput.required()))
      .query(({ input }) =>
        readMessageScope(input, async () => {
          const services = requireExpectedAccount(
            input.expectedAccountUin,
            input.expectedAccountConfigId,
          );
          const { kind, conv } = input;
          const ids = services.interactionBadges.unsequencedIds(kind, conv);
          const rows = await services.msgs.readHistoryRecordBodies(kind, conv, ids);
          return withMessageBubbles(
            rows.flatMap((row) => {
              if (row.msgSeq !== 0n) return [];
              if ('targetGroupCode' in row)
                return kind === 'group' && row.targetGroupCode === conv
                  ? [groupMsgToWire(row)]
                  : [];
              return kind === 'c2c' && row.targetUid === conv ? [c2cMsgToWire(row)] : [];
            }),
            services.dressInstall,
          );
        }),
      ),
    acknowledge: procedure
      .input(
        exportAccountBindingInput.required().extend({
          ids: z.array(z.string().max(512)).max(128),
          bannerOnly: z.boolean().optional(),
        }),
      )
      .mutation(({ input }) => {
        const { interactionBadges } = requireExpectedAccount(
          input.expectedAccountUin,
          input.expectedAccountConfigId,
        );
        if (!qqDatabaseReadOnly()) interactionBadges.acknowledge(input.ids, input.bannerOnly);
      }),
  }),
  noticeRead: noticeRead.router,
  contactMetrics: createContactMetricsRouter((input) => {
    const runtime = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    ).contactDirectory;
    if (!runtime) throw new Error('好友/群信息缓存尚未就绪');
    return runtime;
  }),
  calendarOverview: conversationCalendarRouter,
  onWebNotice: procedure.input(browserFileBinding).subscription(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    return observable<WebNoticeEvent>((emit) => {
      const receive = (notice: WebNoticeEvent) => {
        if (
          getAppContext().services === services &&
          notice.uin === input.expectedAccountUin &&
          notice.configId === input.expectedAccountConfigId
        )
          emit.next(notice);
      };
      webNotices.on('notice', receive);
      return () => webNotices.off('notice', receive);
    });
  }),
  exportAnalyticsCard: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
        savePolicy: exportSavePolicyInput.optional(),
        kind: z.enum(['buddy', 'group', 'member']),
        title: z.string().min(1).max(512),
        label: z.string().min(1).max(512),
        periodLabel: z.string().optional(),
        groupCode: z.string().optional(),
        groupName: z.string().optional(),
        peerUid: z.string().optional(),
        memberCount: z.number().optional(),
        avatarUrl: z.string().nullable().optional(),
        member: z
          .object({
            uid: z.string(),
            name: z.string(),
            uin: z.string().nullable().optional(),
            avatarUrl: z.string().nullable().optional(),
          })
          .optional(),
        data: z.unknown(),
      }),
    )
    .mutation(({ input }) => saveAnalyticsFromWeb(input)),
  retainAiImage: procedure
    .input(z.object({ path: z.string().min(1) }).strict())
    .mutation(({ input }) => retainAiImage(input.path)),

  pickedFileStart: procedure
    .input(
      browserFileBinding.extend({
        size: z.number().int().positive().max(PICKED_BROWSER_FILE_MAX_BYTES),
        name: z.string().min(1).max(255),
      }),
    )
    .mutation(async ({ input }) => ({
      ...(await pickedBrowserFiles.start(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        input.size,
        input.name,
      )),
      binaryChunks: true as const,
    })),
  pickedFileResume: procedure.input(resumeBrowserFileInput).mutation(async ({ input }) => {
    const resumed = await resumeBrowserUpload(pickedBrowserFiles, input);
    return resumed ? { ...resumed, binaryChunks: true as const } : null;
  }),
  pickedFileChunk: procedure
    .input(
      browserFileBinding.extend({
        uploadId: z.string().uuid(),
        offset: z.number().int().nonnegative(),
        base64: z
          .string()
          .min(1)
          .max(Math.ceil(BROWSER_FILE_CHUNK_BYTES / 3) * 4),
      }),
    )
    .mutation(({ input }) => {
      const bytes = Buffer.from(input.base64, 'base64');
      if (bytes.toString('base64') !== input.base64) throw new Error('附件分段编码无效');
      return pickedBrowserFiles.append(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        input.uploadId,
        input.offset,
        bytes,
      );
    }),
  pickedFileFinish: procedure
    .input(
      browserFileBinding.extend({
        uploadId: z.string().uuid(),
        format: z.literal('silk').optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const path = pickedBrowserFiles.complete(services, input.uploadId);
      if (input.format === 'silk')
        await pickedBrowserFiles.withPaths([path], async () => {
          const recording = await stat(path);
          // 与 sendVoice 的一小时语音及输入端 24 kHz 单声道 PCM 一致。
          if (recording.size > 3600 * 24_000 * 2 + 44) throw new Error('语音原稿超过一小时');
          const { encodeFileToSilk } = await import('../../voice');
          const { silk } = await encodeFileToSilk(path);
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services
          )
            throw new Error('账号已切换，请重新选择附件');
          await writeFile(path, silk);
        });
      const info = await stat(path);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号已切换，请重新选择附件');
      services.fileResource.trustPath(path);
      pickedBrowserFiles.whenDiscarded(services, input.uploadId, () =>
        services.fileResource.untrustPath(path),
      );
      return { path, fileName: basename(path), size: info.size };
    }),
  pickedFileDiscard: procedure
    .input(browserFileBinding.extend({ uploadId: z.string().uuid() }))
    .mutation(({ input }) =>
      pickedBrowserFiles.discardWhenIdle(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        input.uploadId,
      ),
    ),
  /** 固定字段的性能快照：不包含消息正文、会话 ID、SQL、路径或凭据。 */
  messagePerformance: procedure.input(exportAccountBindingInput).query(({ input }) => {
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
    const session = getAppContext().account!;
    return {
      runtime: {
        implementation: 'message-scheduler-v1',
        pid: process.pid,
        node: process.versions.node,
        electron: process.versions.electron ?? null,
        nativeBuild: null,
        nativeQueueObservable: false,
      },
      database: databasePerformance(session.msgDbPath),
    };
  }),
  qqActions: createQQActionsRouter(
    (input) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      return services;
    },
    (input) => requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
    assertCurrentAccountWritable,
    () => process.platform === 'darwin',
    noticeRead.confirmGroupRead,
  ),
  qqWrite: createQQWriteRouter(
    (input) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      return services;
    },
    (input) => requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
    assertCurrentAccountWritable,
  ),
  analysisReports: createAnalysisReportsRouter((input) =>
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
  ),
  searchTargets: createSearchTargetsRouter((input) =>
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
  ),
  messageNotifications: createMessageNotificationsRouter((input) =>
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
  ),
  profileExtras: createProfileExtrasRouter((input) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    requireQqOnlineForAlbum(services);
    return services;
  }, assertCurrentAccountWritable),
  // ---- database explorer (SQLiteStudio-style browse / query / edit) ----
  dbExplorer: dbExplorerRouter,
  // ---- 年度报告（manifest-first, account-scoped）----
  annualReport: annualReportRouter,
  // ---- 防撤回（拦截 QQ 撤回的 SQL 触发器 + 按会话选择）----
  antiRecall: antiRecallRouter,
  // ---- 意图感知（消息意图/情绪分析 + 对方画像 + 回复建议）----
  intentSense: intentSenseRouter,
  // ---- local avatar cache browser (nt_data/avatar/*) ----
  avatarResource: avatarResourceRouter,
  // ---- built-in system emoji resource browser ----
  sysEmoji: sysEmojiRouter,
  // ---- market-face (store sticker) cache browser ----
  marketEmoji: marketEmojiRouter,
  // ---- custom-emoji (received + personal) cache browser ----
  customEmoji: customEmojiRouter,
  // ---- related-emoji (keyword → gif) cache browser ----
  relatedEmoji: relatedEmojiRouter,
  // ---- 输入框关键词联想梗图（PicSearchSvr.PullPics）----
  memeSuggest: memeSuggestRouter,
  // ---- 消息输入框表情面板（系统/字符/最近/收藏/商城/GIF）----
  emojiPanel: emojiPanelRouter,
  // ---- 导出中心 · 导出表情包（自己的 / 收到的）----
  emojiPack: emojiPackRouter,
  // ---- File 目录 (nt_data/File/Ori) + 下载文件 (file_assistant.db) browser ----
  fileResource: fileResourceRouter,
  // ---- 图片墙 / QQ空间 / 图片 / 视频 local media cache browser ----
  mediaResource: mediaResourceRouter,
  mediaSave: mediaSaveRouter,
  // ---- nt_data 资源清理释放 (本地资源整理 → 清理释放) ----
  resourceCleanup: resourceCleanupRouter,
  // ---- 个性装扮（气泡九宫格 / 聊天字体）----
  dressup: dressupRouter,
  // ---- 红包封面（纯本地 resources/redpack/skins.json，不联网）----
  redpack: redpackRouter,
  // ---- 私聊礼物商城（首页 / 搜索 / 详情 / 礼物墙 / 赠送）----
  giftMall: giftMallRouter,
  // ---- 群礼物面板（只读）----
  groupGift: groupGiftRouter,
  qzone: qzoneRouter,
  guild: guildRouter,
  /** 空友爱看（推荐域 3）：与旧空间 cgi 分开的一套动态身份与互动接口。 */
  qzonePublic: qzonePublicRouter,
  // ---- 好友/群友互动标识（任务 / 惊喜 / 限定 / 幸运字符）----
  mutualMark: mutualMarkRouter,

  // ---- agent lab ----

  /**
   * 克隆体列表。顺带把 c2c 克隆体的 sourceId(uid) 解析成 sourceUin 一起下发：
   * 渲染端拿 uin 才能拼头像 URL，而「uid → uin」此前只能靠好友资料的批量查询，
   * 那条链路一旦失败（例如好友数超过单次 IPC 上限），所有克隆体头像都会回落成
   * 默认灰头像。这里补一个不依赖好友表的兜底来源。
   */
  listAgentLabPersonas: procedure.query(async () => {
    const services = requireServices();
    const readState = currentDraftState();
    const personas = services.agentLab.listPersonas();
    const uids = [
      ...new Set(
        personas.filter((p) => p.sourceKind === 'c2c' && p.sourceId).map((p) => p.sourceId),
      ),
    ];
    const uinByUid = new Map<string, string>();
    if (uids.length > 0) {
      try {
        for (const profile of await services.profile.profilesByUids(uids)) {
          if (profile.uin > 0n) uinByUid.set(profile.uid, profile.uin.toString());
        }
      } catch (error) {
        console.error('[agentlab] resolve sourceUin failed', error);
      }
    }
    const histories = new Map(
      personas.map((persona) => [persona.id, services.agentLab.getConversation(persona.id)]),
    );
    const drafts = readState.draftTexts(personas.map(({ id }) => `virtual:clone:persona:${id}`));
    const receipt = generatedDirectoryReadState(
      readState,
      'persona',
      histories,
      (turn) => turn.role === 'assistant' && turn.status !== 'running',
    );
    return personas.map((persona) => ({
      ...persona,
      sourceUin: uinByUid.get(persona.sourceId) ?? '',
      // 会话列表要显示「最近一句」并把虚拟会话按时间插回列表：
      // persona.updatedAt 只在编辑画像时变，聊天本身另有会话时间与末条消息。
      ...latestGeneratedActivity(histories.get(persona.id)!),
      draftPreview: generatedDraftSummary(drafts.get(`virtual:clone:persona:${persona.id}`)),
      ...receipt(persona.id),
    }));
  }),

  getAgentLabPersona: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .query(({ input }) => {
      return requireServices().agentLab.getPersona(input.personaId);
    }),

  getAgentLabPersonaDetail: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .query(({ input }) => {
      return requireServices().agentLab.getPersonaDetail(input.personaId);
    }),

  buildAgentLabFromC2c: procedure
    .input(
      z
        .object({
          personaId: agentLabPersonaId,
          name: z.string().optional(),
          models: agentLabModels,
          customPrompt: z.string().optional(),
          targetUid: z.string().min(1),
          title: z.string().optional(),
          // 总消息上限（默认 C2C_CORPUS_CAP）；一般不由前端指定。
          limit: z.number().int().min(20).max(20000).optional(),
          // 语料模式：private 纯私聊不回退；group 私聊不足时群补采。默认 group。
          mode: z.enum(['private', 'group']).optional(),
          // 让克隆体自己起名（仅训练使用，不改前端展示名）。默认关闭。
          autoName: z.boolean().optional(),
        })
        .merge(exportAccountBindingInput),
    )
    .mutation(async ({ input }) => {
      const { expectedAccountUin, expectedAccountConfigId, ...params } = input;
      const services = requireExpectedAccount(expectedAccountUin, expectedAccountConfigId);
      requireChatApi();
      return executeRecordedClone(services, { type: 'create', params });
    }),

  refreshAgentLabFromC2c: procedure
    .input(
      exportAccountBindingInput.extend({
        personaId: agentLabPersonaId,
        expectedAccountUin: z.string().min(1),
      }),
    )
    .mutation(({ input }) =>
      executeRecordedClone(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        { type: 'update', personaId: input.personaId },
      ),
    ),

  /** Subscribe to AgentLab clone-build progress (drives the build progress bar). */
  onAgentLabBuildProgress: procedure.subscription(() => {
    return observable<import('@weq/service').AgentLabBuildProgress>((emit) => {
      const svc = requireServices().agentLab;
      const handler = (p: import('@weq/service').AgentLabBuildProgress): void => emit.next(p);
      svc.on('build-progress', handler);
      return () => {
        svc.off('build-progress', handler);
      };
    });
  }),

  chatWithAgentLabPersona: procedure
    .input(
      z.object({
        personaId: agentLabPersonaId,
        text: z.string(),
        images: z
          .array(
            z
              .object({
                id: z.string().min(1),
                path: z.string().min(1),
                name: z.string().optional(),
              })
              .strict(),
          )
          .max(32)
          .optional(),
        sessionId: z.string().optional(),
        history: z
          .array(
            z.object({
              role: z.enum(['user', 'assistant']),
              text: z.string().min(1),
            }),
          )
          .default([]),
      }),
    )
    .mutation(async ({ input }) => {
      if (!input.text.trim() && !input.images?.length) throw new Error('请输入消息或选择图片');
      const services = requireServices();
      requireChatApi();
      const configId = services.accountConfig.getRecord()?.configId;
      const result = await services.agentLab.chat({
        personaId: input.personaId,
        text: input.text,
        history: input.history,
        sessionId: input.sessionId,
        images: input.images,
      });
      if (!result.silent && getAppContext().services === services) {
        const reply = services.agentLab.getConversation(input.personaId).at(-1);
        if (reply?.role === 'assistant') {
          publishGeneratedReply(configId, {
            kind: 'persona',
            conversationId: input.personaId,
            id: reply.id ?? randomUUID(),
            title: services.agentLab.getPersonaRecord(input.personaId)?.persona.name ?? '克隆会话',
            preview: generatedMessageSummary(reply),
            messageId: reply.id,
            ts: reply.ts,
          });
        }
      }
      return result;
    }),

  submitCloneMessage: procedure
    .input(
      generatedAccountInput.merge(liveCloneTarget).extend({
        requestId: z.string().uuid(),
        text: z.string(),
        images: z
          .array(
            z.object({
              id: z.string().min(1),
              path: z.string().min(1),
              name: z.string().optional(),
            }),
          )
          .max(32)
          .optional(),
        mentions: z.array(z.string().min(1)).optional(),
      }),
    )
    .mutation(({ input }) => {
      if (!input.text.trim() && !input.images?.length) throw new Error('请输入消息或选择图片');
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireChatApi();
      return services.agentLab.submitCloneMessage(input, (reply) => {
        if (getAppContext().services !== services) return;
        const group =
          input.kind === 'group' ? services.agentLab.getGroupDetail(input.id) : undefined;
        const sender = group?.members.find((member) => member.memberId === reply.senderId);
        const preview = generatedMessageSummary(reply);
        publishGeneratedReply(input.expectedAccountConfigId, {
          kind: input.kind,
          conversationId: input.id,
          id: reply.id,
          messageId: reply.id,
          ts: reply.ts,
          preview,
          senderId: sender?.memberId,
          senderName: sender?.displayName,
          title:
            group?.group.name ??
            services.agentLab.getPersonaRecord(input.id)?.persona.name ??
            '克隆会话',
        });
      });
    }),

  onCloneConversation: procedure
    .input(generatedAccountInput.merge(liveCloneTarget))
    .subscription(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return observable<import('@weq/service').CloneConversationEvent>((emit) =>
        services.agentLab.subscribeCloneConversation(input, (event) => {
          if (getAppContext().services === services) emit.next(event);
        }),
      );
    }),

  /** 克隆体会话（好友克隆多会话）列表，最近活跃倒序。 */
  listAgentLabPersonaSessions: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .query(({ input }) => {
      return requireServices().agentLab.listPersonaSessions(input.personaId);
    }),

  /** 新建一个克隆体会话（空对话，标题待首条消息生成）。 */
  createAgentLabPersonaSession: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .mutation(({ input }) => {
      const { agentLab } = requireServices();
      requireChatApi();
      return agentLab.createPersonaSession(input.personaId);
    }),

  /** 删除克隆体会话（含其对话内容）。 */
  deleteAgentLabPersonaSession: procedure
    .input(z.object({ personaId: agentLabPersonaId, sessionId: z.string().min(1) }))
    .mutation(({ input }) => {
      requireServices().agentLab.deletePersonaSession(input.personaId, input.sessionId);
      return true;
    }),

  /** 某克隆体会话的对话历史。 */
  getAgentLabPersonaSessionConversation: procedure
    .input(z.object({ personaId: agentLabPersonaId, sessionId: z.string().min(1) }))
    .query(({ input }) => {
      return requireServices().agentLab.getPersonaSessionConversation(
        input.personaId,
        input.sessionId,
      );
    }),

  /** 群聊会话（多会话）列表，最近活跃倒序。 */
  listAgentLabGroupSessions: procedure
    .input(z.object({ groupId: z.string().min(1) }))
    .query(({ input }) => {
      return requireServices().agentLab.listGroupSessions(input.groupId);
    }),

  /** 新建一个群聊会话（空对话，标题待首条消息生成）。 */
  createAgentLabGroupSession: procedure
    .input(z.object({ groupId: z.string().min(1) }))
    .mutation(({ input }) => {
      const { agentLab } = requireServices();
      requireChatApi();
      return agentLab.createGroupSession(input.groupId);
    }),

  /** 删除群聊会话（含其消息记录）。 */
  deleteAgentLabGroupSession: procedure
    .input(z.object({ groupId: z.string().min(1), sessionId: z.string().min(1) }))
    .mutation(({ input }) => {
      requireServices().agentLab.deleteGroupSession(input.groupId, input.sessionId);
      return true;
    }),

  /** 某群聊会话的消息记录。 */
  getAgentLabGroupSessionConversation: procedure
    .input(z.object({ groupId: z.string().min(1), sessionId: z.string().min(1) }))
    .query(({ input }) => {
      return requireServices().agentLab.getGroupSessionConversation(input.groupId, input.sessionId);
    }),

  deleteAgentLabPersona: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .mutation(({ input }) => {
      return requireServices().agentLab.deletePersona(input.personaId);
    }),

  getAgentLabRunningConversations: procedure.query(() => {
    return requireServices().agentLab.getRunningConversations();
  }),

  /** 导出克隆体为独立 OneBot bot（napcat/snowluma）产物文件夹。 */
  exportAgentLabPersona: procedure
    .input(
      z.object({
        personaId: agentLabPersonaId,
        adapterType: z.enum(['napcat', 'snowluma']),
        wsUrl: z.string().min(1),
        token: z.string().optional(),
        selfId: z.string().min(1),
        voice: z.boolean().optional(),
        groupChat: z.boolean().optional(),
        groupReplyMode: z.enum(['llm', 'heuristic']).optional(),
        webuiPort: z.number().int().min(1).max(65535).optional(),
        // 可选图像模型：写进导出 persona 的 models.vision，供 bot 解析上传的新表情。
        visionModel: agentLabModelRef.optional(),
        ...exportAccountBindingInput.shape,
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const ctx = getAppContext();
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const svc = services.agentLab;
      const cfg = ctx.bootstrap?.agentLabConfig;
      if (!svc || !cfg) throw new Error('账号未就绪');
      const record = svc.getPersonaRecord(input.personaId);
      if (!record) throw new Error('找不到克隆体');
      const { persona } = record;
      assertEmbeddingModelIdentity(
        persona,
        persona.models.embedding
          ? cfg.resolveEndpoint(persona.models.embedding, 'embedding')
          : null,
      );

      // 独立 bot 不读取桌面端全局设置，导出时固定实际模型及其 provider。
      const models = cfg.resolveModels(persona.models);
      const visionModel = input.visionModel
        ? cfg.resolveModelRef(input.visionModel, 'vision')
        : undefined;

      // 抽 persona 用到的 LLM providers（chat/embedding/vision，去重）。
      // 导出弹窗显式指定的图像模型也并进来（即使克隆时没用 vision，也能让 bot 具备解析新表情的能力）。
      const llmModels = new Map<string, Set<string>>();
      for (const m of [
        models.chat,
        models.embedding,
        models.vision,
        models.voiceClone,
        visionModel,
        requireBootstrap().userConfig.getSettings().agentLab.defaultVisionModel,
      ]) {
        if (!m?.providerId) continue;
        const ids = llmModels.get(m.providerId) ?? new Set<string>();
        ids.add(m.model);
        llmModels.set(m.providerId, ids);
      }
      const llmProviders: import('@weq/service').BotExportInput['llmProviders'] = [];
      const tokenDefaults = cfg.getModelTokenDefaults();
      for (const [id, modelIds] of llmModels) {
        const p = cfg.getProvider(id);
        if (!p) throw new Error(`缺少 LLM provider 配置：${id}（请先在设置里配置该厂商）`);
        const modelProperties = [...modelIds].flatMap((model) => {
          const { requestProperties, reasoningEfforts } = resolveProviderEndpoint(
            p,
            {
              providerId: id,
              model,
            },
            tokenDefaults,
          );
          return requestProperties || reasoningEfforts
            ? [{ id: model, requestProperties, reasoningEfforts }]
            : [];
        });
        llmProviders.push({
          id: p.id,
          baseUrl: p.baseUrl,
          apiKey: p.apiKey,
          ...(modelProperties.length ? { modelProperties } : {}),
          ...(p.timeoutMs === undefined ? {} : { timeoutMs: p.timeoutMs }),
        });
      }
      // 抽 TTS provider（若绑了语音克隆）。
      const ttsProviders = persona.voice?.providerId
        ? [cfg.getTtsProvider(persona.voice.providerId)].filter(
            (t): t is NonNullable<typeof t> => t !== null,
          )
        : [];

      // 定位预打包引擎。
      const botMjs = resolveResource('bot-runtime', 'bot.mjs');
      if (!botMjs) throw new Error('找不到 bot 引擎 bot.mjs（开发环境请先运行 pnpm build:bot）');

      const check = () => {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号或数据源已切换，请重新导出机器人。');
      };
      const safeName =
        (persona.name || 'clone').replace(/[^\w一-龥-]+/g, '_').slice(0, 40) || 'clone';
      const buildInput = structuredClone({
        botRuntimeMjs: botMjs,
        persona: { ...persona, models },
        pairs: record.pairs,
        agentlabRoot: svc.assetRoot,
        llmProviders,
        ttsProviders,
        adapter: { type: input.adapterType, wsUrl: input.wsUrl, token: input.token },
        selfId: input.selfId,
        features: {
          voice: input.voice ?? false,
          groupChat: input.groupChat ?? false,
          groupReplyMode: input.groupReplyMode ?? 'llm',
        },
        webuiPort: input.webuiPort,
        visionModel,
        images: {
          mode:
            requireBootstrap().userConfig.getSettings().aiImages.cloneChat === 'ocr'
              ? ('ocr' as const)
              : ('vision' as const),
          visionModel: requireBootstrap().userConfig.getSettings().agentLab.defaultVisionModel,
          prefilterEnabled: requireBootstrap().userConfig.getSettings().ocr.prefilterEnabled,
          ocrModelId: requireBootstrap().userConfig.getSettings().modelResources.ocr,
          filterModelId: requireBootstrap().userConfig.getSettings().modelResources.filter,
        },
      });
      const settings = ctx.bootstrap?.userConfig.getSettings();
      const policy = await prepareExportDestination(
        input.savePolicy ?? { mode: settings?.exportSaveMode ?? 'before' },
        settings?.defaultExportDir,
        getHost(),
        { kind: 'directory' },
        check,
      );
      if (!policy) return { canceled: true as const };
      check();
      const resume = { type: 'persona-bot' as const, personaId: input.personaId };
      const taskId = await services.exportManager.startResourceExport({
        kind: 'persona-bot',
        resume,
        stagedInput: serialize(buildInput),
        name: `${safeName}-bot`,
        display: { action: '导出克隆机器人', subject: safeName },
        savePolicy: policy,
        includeIntegrityReport: input.includeIntegrityReport,
        run: (context) => runResumableExport(services, resume, context, check),
      });
      return { canceled: false as const, taskId };
    }),

  /** 查某克隆体最近一次导出的 WebUI 访问信息（密钥/端口/url；没导出过则 null）。 */
  getAgentLabExportInfo: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .query(({ input }) => {
      const services = requireServices();
      const info = services.agentLab.getExportInfo(input.personaId);
      if (!info) return null;
      const task = info.taskId ? services.exportManager.getTask(info.taskId) : null;
      if (task && task.status !== 'completed') return null;
      return {
        ...info,
        outDir: task?.save?.path
          ? join(task.save.path, 'files')
          : task?.bundleDir
            ? join(task.bundleDir, 'files')
            : info.outDir,
      };
    }),

  /**
   * 打开某克隆体导出 bot 的 WebUI 控制台窗口（用存储的密钥自动登录）。
   * 先探活默认地址（或用户传入的 url）；不可达则返回 { needUrl: true } 让前端提示输入地址。
   */
  openBotWebUi: procedure
    .input(z.object({ personaId: agentLabPersonaId, url: z.string().optional() }))
    .mutation(async ({ input }) => {
      const svc = requireServices().agentLab;
      const info = svc.getExportInfo(input.personaId);
      if (!info) throw new Error('这个克隆体还没有导出过，请先导出机器人。');
      const base = (input.url?.trim() || info.url).replace(/\/+$/, '');
      const reachable = await probeBotWebUi(`${base}/`);
      if (!reachable)
        return { opened: false as const, needUrl: true as const, defaultUrl: info.url };
      const persona = svc.getPersona(input.personaId);
      const opened = await getHost().openBotConsole({
        url: base,
        key: info.key,
        title: persona?.name,
      });
      return {
        opened: true as const,
        needUrl: false as const,
        openUrl: opened?.url ?? null,
      };
    }),

  // ── 克隆体群聊（M2 群骨架）─────────────────────────────────────────────

  createAgentLabGroup: procedure
    .input(z.object({ name: z.string().min(1), personaIds: z.array(agentLabPersonaId).min(1) }))
    .mutation(({ input }) => {
      const { agentLab } = requireServices();
      requireChatApi();
      return agentLab.createGroup({
        name: input.name,
        personaIds: input.personaIds,
      });
    }),

  listAgentLabGroups: procedure.query(async () => {
    const services = requireServices();
    const readState = currentDraftState();
    const personas = services.agentLab.listPersonas();
    const personasById = new Map(personas.map((persona) => [persona.id, persona]));
    const sourceUids = [
      ...new Set(
        personas
          .filter((persona) => persona.sourceKind === 'c2c' && persona.sourceId)
          .map((persona) => persona.sourceId),
      ),
    ];
    // 合成头像用 QQ 号。仍存在的克隆体优先使用当前源好友的头像。
    const uinByUid = new Map<string, string>();
    if (sourceUids.length > 0) {
      try {
        for (const profile of await services.profile.profilesByUids(sourceUids)) {
          if (profile.uin > 0n) uinByUid.set(profile.uid, profile.uin.toString());
        }
      } catch (error) {
        console.error('[agentlab] resolve group member uin failed', error);
      }
    }
    const groups = services.agentLab.listGroups();
    const histories = new Map(
      groups.map((group) => [group.id, services.agentLab.getGroupMessages(group.id)]),
    );
    const drafts = readState.draftTexts(groups.map(({ id }) => `virtual:clone:group:${id}`));
    const receipt = generatedDirectoryReadState(
      readState,
      'clone-group',
      histories,
      (turn) => turn.senderKind !== 'user',
    );
    return groups.map((group) => {
      const members = services.agentLab.getGroupDetail(group.id)?.members ?? [];
      const memberUins = members.flatMap((member) => {
        const persona = personasById.get(member.memberId);
        const uin =
          member.kind === 'user'
            ? member.memberId
            : ((persona?.sourceKind === 'c2c' ? uinByUid.get(persona.sourceId) : undefined) ??
              member.avatarUin);
        return uin && /^[1-9]\d*$/.test(uin) ? [uin] : [];
      });
      return {
        ...group,
        ...latestGeneratedActivity(
          histories.get(group.id)!,
          (senderId) =>
            personasById.get(senderId)?.name ??
            members.find((member) => member.memberId === senderId)?.displayName,
        ),
        draftPreview: generatedDraftSummary(drafts.get(`virtual:clone:group:${group.id}`)),
        memberUins,
        ...receipt(group.id),
      };
    });
  }),

  getAgentLabGroupDetail: procedure
    .input(z.object({ groupId: z.string().min(1) }))
    .query(({ input }) => {
      return requireServices().agentLab.getGroupDetail(input.groupId);
    }),

  renameAgentLabGroup: procedure
    .input(
      z.object({ groupId: z.string().min(1), name: z.string().trim().min(1, '群聊名称不能为空') }),
    )
    .mutation(({ input }) => {
      const services = requireServices();
      const previousName = services.agentLab.getGroupDetail(input.groupId)?.group.name;
      const group = services.agentLab.renameGroup(input.groupId, input.name);
      if (group.name !== previousName)
        publishGeneratedConversationRename(services.accountConfig.getRecord()?.configId, {
          conversationKind: 'group',
          conversationId: input.groupId,
          name: group.name,
        });
      return group;
    }),

  deleteAgentLabGroup: procedure
    .input(z.object({ groupId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      await requireServices().agentLab.deleteGroup(input.groupId);
      return true;
    }),

  addAgentLabGroupMember: procedure
    .input(z.object({ groupId: z.string().min(1), personaId: agentLabPersonaId }))
    .mutation(({ input }) => {
      requireServices().agentLab.addGroupMember(input.groupId, input.personaId);
      return true;
    }),

  removeAgentLabGroupMember: procedure
    .input(z.object({ groupId: z.string().min(1), memberId: z.string().min(1) }))
    .mutation(({ input }) => {
      requireServices().agentLab.removeGroupMember(input.groupId, input.memberId);
      return true;
    }),

  getAgentLabGroupConversation: procedure
    .input(
      exportAccountBindingInput.extend({
        groupId: z.string().min(1),
        sessionId: z.string().optional(),
      }),
    )
    .query(({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).agentLab.getGroupMessages(input.groupId, undefined, input.sessionId);
    }),

  clearAgentLabGroupConversation: procedure
    .input(z.object({ groupId: z.string().min(1), sessionId: z.string().optional() }))
    .mutation(({ input }) => {
      requireServices().agentLab.clearGroupMessages(input.groupId, input.sessionId);
      return true;
    }),

  /**
   * 启动一轮群聊（非阻塞）。立即返回 groupRunId；用户那条 + 每个克隆体的每条回复
   * 通过 `onGroupChatEvent` 逐条流式推送。镜像 chatWithAssistant 的范式。
   */
  sendAgentLabGroupMessage: procedure
    .input(
      z.object({
        groupId: z.string().min(1),
        text: z.string(),
        images: z
          .array(
            z
              .object({
                id: z.string().min(1),
                path: z.string().min(1),
                name: z.string().optional(),
              })
              .strict(),
          )
          .max(32)
          .optional(),
        mentions: z.array(z.string().min(1)).default([]),
        sessionId: z.string().optional(),
      }),
    )
    .mutation(({ input }) => {
      if (!input.text.trim() && !input.images?.length) throw new Error('请输入消息或选择图片');
      const services = requireServices();
      const svc = services.agentLab;
      requireChatApi();
      const configId = services.accountConfig.getRecord()?.configId;
      const groupRunId = randomUUID();
      const groupId = input.groupId;
      let reply: import('@weq/agentlab').AgentLabGroupMessage | undefined;
      void svc
        .sendGroupMessage(
          {
            groupId,
            text: input.text,
            images: input.images,
            mentions: input.mentions,
            sessionId: input.sessionId,
          },
          (message) => {
            if (message.senderKind !== 'user') reply = message;
            groupChatBus.emit('event', {
              groupRunId,
              groupId,
              kind: 'message',
              message,
            } satisfies GroupChatStreamEvent);
          },
        )
        .then(() =>
          groupChatBus.emit('event', {
            groupRunId,
            groupId,
            kind: 'done',
          } satisfies GroupChatStreamEvent),
        )
        .catch((err: unknown) =>
          groupChatBus.emit('event', {
            groupRunId,
            groupId,
            kind: 'error',
            message: err instanceof Error ? err.message : String(err),
          } satisfies GroupChatStreamEvent),
        )
        .finally(() => {
          if (!reply || getAppContext().services !== services) return;
          const detail = svc.getGroupDetail(groupId);
          if (!detail) return;
          const sender = detail.members.find((member) => member.memberId === reply?.senderId);
          const preview = generatedMessageSummary(reply);
          publishGeneratedReply(configId, {
            kind: 'group',
            conversationId: groupId,
            id: groupRunId,
            title: detail.group.name,
            preview,
            senderId: sender?.memberId,
            senderName: sender?.displayName,
            messageId: reply.id,
            ts: reply.ts,
          });
        });
      return { groupRunId };
    }),

  /** 群聊过程流（每条群消息 / 收尾 / 出错）。 */
  onGroupChatEvent: procedure.subscription(() => {
    return observable<GroupChatStreamEvent>((emit) => {
      const handler = (e: GroupChatStreamEvent): void => emit.next(e);
      groupChatBus.on('event', handler);
      return () => {
        groupChatBus.off('event', handler);
      };
    });
  }),

  /** 推送实时回复及名称变更，不用历史未读或界面的运行状态猜测是否完成。 */
  onGeneratedReply: procedure.input(generatedAccountInput).subscription(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    return observable<GeneratedReplyEvent>((emit) => {
      const active = (configId?: string) =>
        configId === input.expectedAccountConfigId && getAppContext().services === services;
      const clone = (configId: string, reply: GeneratedReplyEvent) => {
        if (active(configId)) emit.next(reply);
      };
      const assistant = (event: AssistantStreamEvent) => {
        if (!active(event.accountConfigId) || !event.sessionId || event.step.kind !== 'final')
          return;
        const session = services.assistant
          .listSessions()
          .find((item) => item.id === event.sessionId);
        if (!session) return;
        const history = services.assistant.getConversation(session.id);
        const turn = event.messageId
          ? history.findLast((item) => item.id === event.messageId)
          : history.at(-1);
        emit.next({
          kind: 'assistant',
          conversationId: session.id,
          id: event.runId,
          title: session.title,
          preview: generatedMessageSummary({ text: event.step.text, steps: turn?.steps }),
          messageId: event.messageId ?? (turn?.role === 'assistant' ? turn.id : undefined),
          ts: turn?.role === 'assistant' ? turn.ts : undefined,
        });
      };
      generatedReplyBus.on('reply', clone);
      assistantBus.on('step', assistant);
      return () => {
        generatedReplyBus.off('reply', clone);
        assistantBus.off('step', assistant);
      };
    });
  }),

  updateAgentLabPersona: procedure
    .input(
      z.object({
        personaId: agentLabPersonaId,
        chatModel: agentLabModelRef.optional(),
        generation: z
          .object({
            useTrainingSamples: z.boolean().optional(),
            useLongTermMemory: z.boolean().optional(),
            reasoningEffort: z.string().trim().min(1).max(64).optional(),
          })
          .optional(),
        name: z.string().optional(),
        customPrompt: z.string().optional(),
        voiceCloneEnabled: z.boolean().optional(),
        voice: z
          .object({
            providerId: z.string().min(1),
            mode: z.enum(['clone', 'preset']),
            voice: z.string().optional(),
          })
          .nullable()
          .optional(),
        willing: z
          .object({
            gatePrivate: z.boolean().optional(),
            level: z.number().int().min(0).max(100).optional(),
            mustReplyOnMention: z.boolean().optional(),
          })
          .nullable()
          .optional(),
        typo: z
          .object({
            enabled: z.boolean().optional(),
            intensity: z.number().min(0).max(1).optional(),
          })
          .nullable()
          .optional(),
      }),
    )
    .mutation(({ input }) => {
      const services = requireServices();
      const previousName =
        input.name === undefined ? undefined : services.agentLab.getPersona(input.personaId)?.name;
      const persona = services.agentLab.updatePersona(input.personaId, {
        chatModel: input.chatModel,
        generation: input.generation,
        name: input.name,
        customPrompt: input.customPrompt,
        voiceCloneEnabled: input.voiceCloneEnabled,
        voice: input.voice,
        willing: input.willing,
        typo: input.typo,
      });
      if (persona && input.name !== undefined && persona.name !== previousName)
        publishGeneratedConversationRename(services.accountConfig.getRecord()?.configId, {
          conversationKind: 'persona',
          conversationId: input.personaId,
          name: persona.name,
        });
      return persona;
    }),

  /** 宿主全局 API 用量；保留旧请求路径和范围值。 */
  getAgentLabTokenStats: procedure
    .input(z.object({ period: z.enum(['24h', '7d', '30d', 'retained']) }).optional())
    .query(async ({ input }) => {
      const { apiUsage } = requireBootstrap();
      await apiUsage.migrateLegacy();
      return apiUsage.getStats(input?.period);
    }),

  /** 系统表情清单（faceId + 外显文字），前端把克隆体回复里的 /捂脸 渲染成表情图。 */
  getSystemFaces: procedure.query(() => {
    return requireServices().emoji.listSystemFaces();
  }),

  /** 与某克隆体的持久化对话历史。 */
  getAgentLabConversation: procedure
    .input(exportAccountBindingInput.extend({ personaId: agentLabPersonaId }))
    .query(({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).agentLab.getConversation(input.personaId);
    }),

  clearAgentLabConversation: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .mutation(({ input }) => {
      requireServices().agentLab.clearConversation(input.personaId);
      return true;
    }),

  /** 克隆体对「对方」的记忆（灯箱「记忆 / 画像」用）。 */
  getAgentLabMemories: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .query(({ input }) => {
      return requireServices().agentLab.getMemories(input.personaId);
    }),

  forgetAgentLabMemory: procedure
    .input(z.object({ personaId: agentLabPersonaId, memoryId: z.string().min(1) }))
    .mutation(({ input }) => {
      requireServices().agentLab.forgetMemory(input.personaId, input.memoryId);
      return true;
    }),

  clearAgentLabMemories: procedure
    .input(z.object({ personaId: agentLabPersonaId }))
    .mutation(({ input }) => {
      requireServices().agentLab.clearMemories(input.personaId);
      return true;
    }),

  // ── WeQ 助手 ──────────────────────────────────────────────────────────────
  getAssistantConfig: assistantSettingsProcedures.getConfig,
  setAssistantConfig: assistantSettingsProcedures.setConfig,

  /** WeQ 助手的会话列表（最近活跃倒序）。 */
  listAssistantSessions: procedure.query(() => {
    const assistant = requireServices().assistant;
    const sessions = assistant.listSessions();
    const state = currentDraftState();
    const drafts = state.draftTexts(sessions.map(({ id }) => `assistant:${id}`));
    const histories = new Map(
      sessions.map((session) => [session.id, assistant.getConversation(session.id)]),
    );
    const receipt = generatedDirectoryReadState(
      state,
      'assistant',
      histories,
      (turn) => turn.role === 'assistant' && turn.status !== 'running',
    );
    return sessions.map((session) => ({
      ...session,
      ...latestGeneratedActivity(histories.get(session.id)!),
      draftPreview: generatedDraftSummary(drafts.get(`assistant:${session.id}`)),
      ...receipt(session.id),
    }));
  }),

  /** 新建一个空会话，返回会话元数据。 */
  createAssistantSession: procedure
    .input(
      exportAccountBindingInput
        .extend({ generation: assistantSessionGenerationInput.optional() })
        .optional(),
    )
    .mutation(({ input }) => {
      const { assistant } = requireExpectedAccount(
        input?.expectedAccountUin,
        input?.expectedAccountConfigId,
      );
      requireChatApi();
      const result = assistant.createSession(input?.generation);
      currentDraftState().announceDrafts();
      return result;
    }),

  getAssistantSessionGeneration: procedure
    .input(assistantSessionInput)
    .query(({ input }) =>
      requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.getSessionGeneration(input.sessionId),
    ),

  setAssistantSessionGeneration: procedure
    .input(assistantSessionInput.extend({ generation: assistantSessionGenerationInput }))
    .mutation(({ input }) =>
      requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.setSessionGeneration(input.sessionId, input.generation),
    ),

  /** 删除一个会话（含其对话内容）。 */
  deleteAssistantSession: procedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const assistant = requireServices().assistant;
      const state = currentDraftState();
      await assistant.deleteSession(input.sessionId);
      state.observeDraft(`assistant:${input.sessionId}`, null);
      try {
        state.records('assistant', { [input.sessionId]: null });
      } catch (error) {
        state.announceDrafts();
        throw new Error(
          `会话已删除，但已读状态清理失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      state.announceDrafts();
      return true;
    }),

  /** 所选助手会话停止并写完后永久删除，不改变其他会话的运行。 */
  deleteAssistantSessions: procedure
    .input(z.object({ sessionIds: z.array(z.string().min(1)).min(1) }))
    .mutation(async ({ input }) => {
      const assistant = requireServices().assistant;
      const state = currentDraftState();
      await assistant.deleteSessions(input.sessionIds);
      for (const id of input.sessionIds) state.observeDraft(`assistant:${id}`, null);
      try {
        state.records('assistant', Object.fromEntries(input.sessionIds.map((id) => [id, null])));
      } catch (error) {
        state.announceDrafts();
        throw new Error(
          `会话已删除，但已读状态清理失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      state.announceDrafts();
      return true;
    }),

  /** 重命名会话。 */
  renameAssistantSession: procedure
    .input(z.object({ sessionId: z.string().min(1), title: z.string() }))
    .mutation(({ input }) => {
      requireServices().assistant.renameSession(input.sessionId, input.title);
      currentDraftState().announceDrafts();
      return true;
    }),

  getAssistantConversation: procedure
    .input(z.object({ sessionId: z.string().min(1), ...exportAccountBindingInput.shape }))
    .query(({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.getConversation(input.sessionId);
    }),

  clearAssistantConversation: procedure
    .input(z.object({ sessionId: z.string().min(1), ...exportAccountBindingInput.shape }))
    .mutation(async ({ input }) => {
      await requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.clearConversation(input.sessionId);
      currentDraftState().announceDrafts();
      return true;
    }),

  /**
   * 启动一轮助手任务（非阻塞）。立即返回 runId；每一步思考/工具调用/最终答复
   * 通过 `onAssistantEvent` 流式推送（镜像 update.download / onProgress）。
   * chat() 内部已把异常先 emit 成 `error` step 再抛出，故这里吞掉 rejection。
   */
  submitAssistantMessage: procedure
    .input(
      generatedAccountInput.extend({
        sessionId: z.string().min(1),
        requestId: z.string().uuid(),
        text: z.string(),
        mode: z.enum(['interrupt', 'boundary', 'queue']).optional(),
        images: z
          .array(
            z
              .object({
                id: z.string().min(1),
                path: z.string().min(1),
                name: z.string().optional(),
              })
              .strict(),
          )
          .max(32)
          .optional(),
      }),
    )
    .mutation(({ input }) => {
      const assistant = assistantRuntime(input);
      requireChatApi();
      return assistant.submitMessage(input);
    }),

  assistantQueue: procedure
    .input(generatedAccountInput.extend({ sessionId: z.string().min(1) }))
    .query(({ input }) => assistantRuntime(input).getQueue(input.sessionId)),
  editAssistantQueue: procedure
    .input(
      generatedAccountInput.extend({
        sessionId: z.string().min(1),
        requestId: z.string().min(1),
        text: z.string().optional(),
        beforeId: z.string().optional(),
        cancel: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) =>
      assistantRuntime(input).editQueue(input.sessionId, input.requestId, input),
    ),
  controlAssistantQueue: procedure
    .input(
      generatedAccountInput.extend({
        sessionId: z.string().min(1),
        action: z.enum(['stop', 'continue', 'next']),
      }),
    )
    .mutation(({ input }) => {
      const assistant = assistantRuntime(input);
      if (input.action === 'stop') {
        assistant.stopSession(input.sessionId);
        return { runId: '' };
      }
      if (input.action === 'next') {
        assistant.skipToNext(input.sessionId);
        return { runId: '' };
      }
      return assistant.continueSession(input.sessionId);
    }),

  chatWithAssistant: procedure
    .input(
      z.object({
        sessionId: z.string().min(1),
        text: z.string(),
        images: z
          .array(
            z
              .object({
                id: z.string().min(1),
                path: z.string().min(1),
                name: z.string().optional(),
              })
              .strict(),
          )
          .max(32)
          .optional(),
      }),
    )
    .mutation(({ input }) => {
      if (!input.text.trim() && !input.images?.length) throw new Error('请输入消息或选择图片');
      const services = requireServices();
      requireChatApi();
      const assistant = services.assistant;
      const accountConfigId = services.accountConfig.getRecord()?.configId;
      const state = currentDraftState();
      const runId = randomUUID();
      // 每轮任务挂一个 AbortController，供 abortAssistantRun 按 runId 掐断（用户点「停止」）。
      const ac = new AbortController();
      activeAssistantRuns().set(runId, ac);
      void assistant
        .chat(
          input.sessionId,
          input.text,
          (step) =>
            assistantBus.emit('step', {
              accountConfigId,
              runId,
              sessionId: input.sessionId,
              step,
            } satisfies AssistantStreamEvent),
          ac.signal,
          input.images,
        )
        .catch(() => {})
        .finally(() => {
          activeAssistantRuns().delete(runId);
          state.announceDrafts();
        });
      return { runId };
    }),

  /** 取消一轮进行中的助手任务：掐断在途 LLM 请求 + 让 chat() 在轮次边界尽早收尾（emit `aborted`）。 */
  abortAssistantRun: procedure
    .input(z.object({ runId: z.string().min(1) }))
    .mutation(({ input }) => {
      activeAssistantRuns().get(input.runId)?.abort();
      return true;
    }),

  /**
   * 该会话是否有「可继续的任务」（上次中断留下的断点快照）。前端据此显示「继续回答」入口，
   * 也覆盖进程重启后恢复的场景——快照在磁盘上，重启不丢。
   */
  getAssistantResumeState: procedure
    .input(z.object({ sessionId: z.string().min(1), ...exportAccountBindingInput.shape }))
    .query(({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.getResumeState(input.sessionId);
    }),

  /**
   * 断点续答：从该会话上次中断（停止/异常/进程退出）的位置继续任务，已完成的工具调用
   * 与其结果原样保留，不重查。与 chatWithAssistant 相同的非阻塞 + 事件流范式。
   */
  resumeAssistantRun: procedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .mutation(({ input }) => {
      const services = requireServices();
      const assistant = services.assistant;
      const accountConfigId = services.accountConfig.getRecord()?.configId;
      const runId = randomUUID();
      const ac = new AbortController();
      activeAssistantRuns().set(runId, ac);
      void assistant
        .resumeAssistantRun(
          input.sessionId,
          (step) =>
            assistantBus.emit('step', {
              accountConfigId,
              runId,
              sessionId: input.sessionId,
              step,
            } satisfies AssistantStreamEvent),
          ac.signal,
        )
        .catch(() => {})
        .finally(() => activeAssistantRuns().delete(runId));
      return { runId };
    }),

  /**
   * 查看助手写的报告文件。HTML → 在隔离窗口里用本地 Tailwind 运行时渲染；
   * markdown / text → 交给系统默认程序打开。id 的路径安全由 service.artifactInfo 校验。
   */
  openAssistantArtifact: procedure
    .input(exportAccountBindingInput.extend({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const { path, kind } = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.artifactInfo(input.id);
      const host = getHost();
      const opened = kind === 'html' || host.exportRoot ? await host.openHtmlReport(path) : null;
      if (kind !== 'html' && !host.exportRoot) await host.revealPath(path);
      return { ok: true as const, openUrl: opened?.url ?? null };
    }),

  startAssistantArtifactSave: procedure
    .input(
      generatedAccountInput.extend({
        id: z.string().min(1),
        name: z.string().min(1),
        savePolicy: exportSavePolicyInput.optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const source = services.assistant.artifactInfo(input.id);
      const extension = extname(source.path).slice(1);
      const name = input.name.replace(/\.[^.]+$/, '') || '助手报告';
      const output = { kind: 'file' as const, name, extension };
      const fileName = exportOutputFileName(output);
      const resume = { type: 'assistant-artifact' as const, id: input.id, name, fileName };
      const check = () => {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号或数据源已切换，请重新选择报告。');
      };
      return services.exportManager.startResourceExport({
        kind: 'assistant-artifact',
        resume,
        name,
        output,
        savePolicy: input.savePolicy,
        run: (context) => runResumableExport(services, resume, context, check),
      });
    }),

  assistantArtifactDownload: procedure
    .input(generatedAccountInput.extend({ id: z.string().min(1), name: z.string().min(1) }))
    .mutation(({ input }) => {
      const source = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).assistant.artifactInfo(input.id);
      const name = exportOutputFileName({
        kind: 'file',
        name: input.name.replace(/\.[^.]+$/, ''),
        extension: extname(source.path).slice(1) || 'html',
      });
      return getHost().registerDownload?.(source.path, name, 'file') ?? null;
    }),

  /** 兼容旧报告卡片的显式另存，验证来源并无覆盖发布。 */
  saveAssistantArtifact: procedure
    .input(exportAccountBindingInput.extend({ id: z.string().min(1), name: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const { path } = services.assistant.artifactInfo(input.id);
      const ext = extname(path).slice(1) || 'html';
      const target = await getHost().pickSaveTarget({
        locationKey: 'assistant-artifact',
        defaultName: exportOutputFileName({
          kind: 'file',
          name: input.name.replace(/\.[^.]+$/, ''),
          extension: ext,
        }),
        extension: ext,
      });
      if (!target) return false;
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换，已取消保存。');
      await saveExportOutput({ name: input.name, filePath: path }, { filePath: target.path });
      return true;
    }),

  /** 助手任务的过程流（thinking / tool_call / tool_result / artifact / final / error）。 */
  onAssistantEvent: procedure.subscription(() => {
    return observable<AssistantStreamEvent>((emit) => {
      const handler = (e: AssistantStreamEvent): void => {
        if (e.step.kind !== 'session_title') emit.next(e);
      };
      assistantBus.on('step', handler);
      return () => {
        assistantBus.off('step', handler);
      };
    });
  }),

  /**
   * Recent conversations (recent_contact_v3_table), newest first, paginated.
   * Official (103) / service (118) rows are excluded before the limit 鈥?they
   * surface as separate merged entries, so they must not consume main-list
   * window slots. `cursor` is the row offset; `nextCursor` is null at the end.
   */
  listRecentContacts: procedure
    .input(
      z
        .object({
          limit: z.union([z.literal(-1), z.number().int().min(1).max(500)]).default(200),
          cursor: z.number().int().min(0).default(0),
          summaryOnly: z.boolean().optional(),
        })
        .merge(exportAccountBindingInput)
        .default({}),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const svc = services.recentContacts;
      // 103 = 公众号, 118 = 服务号 (see @weq/codec chat_kind).
      const excludeChatTypes = [103, 118];
      const [items, total] = await measureDatabaseStartup('recentContacts', () =>
        withDatabasePriority(input.cursor > 0 ? 'background' : 'interactive', () =>
          Promise.all([
            svc.getRecentContact(input.limit, input.cursor, {
              excludeChatTypes,
              ...(input.summaryOnly ? { summaryOnly: true } : {}),
            }),
            svc.countRecentContact({ excludeChatTypes }),
          ]),
        ),
      );
      const next = input.cursor + items.length < total ? input.cursor + items.length : undefined;
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return {
        items: items.map((item) => {
          const wire = recentContactToWire(item);
          if (input.summaryOnly) wire.previewDeferred = true;
          return wire;
        }),
        total,
        nextCursor: next,
      };
    }),

  /** 可见旧会话与实时变更的摘要，按目标批量读取，不受最新页大小限制。 */
  listRecentContactTargets: procedure
    .input(
      z
        .object({
          targetUids: z.array(z.string().min(1).max(256)).max(256),
          includeSentPreview: z.boolean().optional(),
        })
        .merge(exportAccountBindingInput),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const rows = await withDatabasePriority('interactive', () =>
        input.includeSentPreview
          ? services.recentContacts.readPreviewTargets(input.targetUids)
          : services.recentContacts.getByTargetUids(input.targetUids),
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return rows.map(recentContactToWire);
    }),

  /** 置顶会话（recent_contact_top_table），最近置顶的在前。 */
  listTopContacts: procedure
    .input(exportAccountBindingInput.optional())
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input?.expectedAccountUin,
        input?.expectedAccountConfigId,
      );
      const tops = await services.recentContacts.getTopContacts();
      if (
        requireExpectedAccount(input?.expectedAccountUin, input?.expectedAccountConfigId) !==
        services
      )
        throw new Error('账号数据源已切换，已丢弃旧置顶结果');
      return tops.map(recentContactTopToWire);
    }),

  /**
   * 隐藏会话（hidden_session_storage_table_v1）—— 已解析出的最后消息时间/预览，
   * 供前端并入会话列表统一渲染、排序。
   */
  listHiddenSessions: directoryProcedure.query(async () => {
    const services = requireServices();
    const hidden = await services.hiddenSessions.listHiddenSessions();
    return Promise.all(
      hidden.map(async (row) => ({
        ...hiddenSessionToWire(row),
        unreadCount: row.resolvable
          ? await services.unreadInfo.directoryUnreadCount(
              classifyChatType(row.chatType) === 'group' ? 2 : 1,
              row.targetUid,
              row.latestSeq,
            )
          : 0,
      })),
    );
  }),

  /**
   * 会话草稿（draft_storage_table_v1）—— 整表读。这张表只有几行，无需分页。
   * `elements` 是按 40800 全量解析的正文（文本 / @ / 表情 / 图片 / 视频 / 文件 /
   * markdown / ark / 引用…… 都在里面），交给前端按模板的 message 结构渲染。
   */
  listDrafts: procedure.input(exportAccountBindingInput.optional()).query(async ({ input }) => {
    const services = requireExpectedAccount(
      input?.expectedAccountUin,
      input?.expectedAccountConfigId,
    );
    const drafts = await services.drafts.listDrafts();
    requireExpectedAccount(input?.expectedAccountUin, input?.expectedAccountConfigId);
    if (!drafts.length) return [];
    const state = currentDraftState();
    return drafts.map((d) => {
      const elements = elementsToEditable(d.elements);
      state.relocateDraftImages(elements);
      trustSharedDraftMedia(elements);
      return {
        storageKey: d.storageKey,
        chatType: d.chatType,
        targetUid: d.targetUid,
        sendTime: d.sendTime.toString(),
        elements,
        version: state.observeDraft(
          `chat:${d.chatType === 2 ? 'group' : 'c2c'}:${d.targetUid}`,
          elements,
        ).version,
      };
    });
  }),

  /**
   * 有草稿的会话 → 草稿时间（`recent_contact_v3_table."41108"`，unix 秒）。
   *
   * 单独开一个轻量 query，是为了让**会话列表排序**在 `onDbChanged` 时能跟手：
   * 输入框里的草稿正文由 `drafts` state 本地承载、不需要每次重读，但排序要在
   * 每次库变化时都刷新。这里只跑一条几行的 SELECT，不去重读 / 重解整张草稿表
   * （`listDrafts` 会解 `43002` 的 protobuf，代价大得多）。
   */
  listConversationDraftTimes: procedure
    .input(exportAccountBindingInput.optional())
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input?.expectedAccountUin,
        input?.expectedAccountConfigId,
      );
      const map = await services.recentContacts.listDraftTimes();
      if (
        requireExpectedAccount(input?.expectedAccountUin, input?.expectedAccountConfigId) !==
        services
      )
        throw new Error('账号或数据源已切换');
      return [...map].map(([targetUid, draftTime]) => ({
        targetUid,
        draftTime: draftTime.toString(),
      }));
    }),

  /**
   * 写/清一份草稿。**只在离开会话、离开消息页、应用退出这类时刻调用** ——
   * 产品决定不做逐字写、也不做本地兜底：写不进 QQ 库就按没草稿处理。
   *
   * `elements` 为空 = 清掉该会话的草稿（QQ 清空输入框后也是这么做的）。
   */
  saveDraft: procedure
    .input(
      z.object({
        kind: z.enum(['c2c', 'group']),
        targetUid: z.string().min(1),
        elements: z.array(z.any()),
        expectedVersion: z.string().nullable().optional(),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      let expectedBody: Uint8Array | null = null;
      let written = false;
      const write = async () => {
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        written = await services.drafts.compareAndSave(
          {
            kind: input.kind,
            targetUid: input.targetUid,
            elements: elementsFromEditable(input.elements),
          },
          expectedBody,
        );
        return written;
      };
      const state = currentDraftState();
      const key = `chat:${input.kind}:${input.targetUid}`;
      const read = async () => {
        const snapshot = await services.drafts.snapshot(input.kind, input.targetUid);
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        expectedBody = snapshot.body;
        const row = snapshot.draft;
        if (snapshot.exists && !row) throw new Error('QQ 草稿原行无法解析，已保留原件');
        const elements = row ? elementsToEditable(row.elements) : null;
        state.relocateDraftImages(elements);
        return elements;
      };
      const saved = await state.saveExternalDraft(
        key,
        input.elements.length ? input.elements : null,
        input.expectedVersion ?? null,
        read,
        write,
      );
      if (written && saved.ok && getAppContext().services === services)
        dbEventBus.emit('changed', {
          at: Date.now(),
          draftChanged: true,
        } satisfies MessageDbNotice);
      return saved;
    }),

  /**
   * 删除的会话（recent_contact_delete_storage）—— 已解析出的最后消息时间/预览，
   * 供前端在删除会话合并入口中显示。
   */
  listDeletedSessions: directoryProcedure.query(async () => {
    const services = requireServices();
    const deleted = await services.deletedSessions.listDeletedSessions();
    return Promise.all(
      deleted.map(async (row) => ({
        ...deletedSessionToWire(row),
        unreadCount: row.resolvable
          ? await services.unreadInfo.directoryUnreadCount(
              row.chatType,
              row.targetUid,
              row.latestSeq,
            )
          : 0,
      })),
    );
  }),

  /**
   * 官方号会话列表（chatType=103），保留全部消息类型的预览。
   */
  listOfficialAccounts: procedure.query(async () => {
    const service = requireServices().officialAccount;
    const readState = currentDraftState();
    const summaries = await service.listAccounts();
    const reads = directoryReadPositions(
      readState,
      'official',
      Object.fromEntries(
        summaries.map((row) => [`official:${row.peerUid}`, row.latestReadPosition]),
      ),
    );
    return Promise.all(
      summaries.map(async (row) => ({
        ...officialAccountSummaryToWire(row),
        ...(await directoryUnread(
          reads,
          `official:${row.peerUid}`,
          row.latestReadPosition,
          (after) => service.countUnread(row.peerUid, after),
        )),
      })),
    );
  }),

  /**
   * 服务号会话列表（chatType=118，service_assistant_contact 表），
   * 按最新消息时间排序。
   */
  listServiceAccounts: procedure.query(async () => {
    const service = requireServices().serviceAccount;
    const readState = currentDraftState();
    const summaries = await service.listAccounts();
    const reads = directoryReadPositions(
      readState,
      'service',
      Object.fromEntries(summaries.map((row) => [`service:${row.appId}`, row.latestReadPosition])),
    );
    return Promise.all(
      summaries.map(async (row) => ({
        ...serviceAccountSummaryToWire(row),
        ...(await directoryUnread(reads, `service:${row.appId}`, row.latestReadPosition, (after) =>
          service.countUnread(row.appId, after),
        )),
      })),
    );
  }),

  readonlyConversationPage: procedure
    .input(
      z.object({
        ...exportAccountBindingInput.shape,
        direction: z.enum(['older', 'newer']).optional(),
        target: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('official'), peerUid: z.string().min(1) }),
          z.object({ kind: z.literal('service'), appId: z.string().regex(/^\d+$/) }),
        ]),
        cursor: z
          .object({
            msgSeq: z.string().regex(/^-?\d+$/),
            sendTime: z.string().regex(/^-?\d+$/),
            msgId: z.string().regex(/^-?\d+$/),
          })
          .optional(),
        anchorId: z
          .string()
          .regex(/^-?\d+$/)
          .optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const page =
        input.target.kind === 'official'
          ? await services.officialAccount.listMessages(input.target.peerUid, input)
          : await services.serviceAccount.listMessages(input.target.appId, input);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换');
      return {
        ...page,
        items: withMessageBubbles(page.items.map(c2cMsgToWire), services.dressInstall),
      };
    }),

  searchReadonlyConversation: procedure
    .input(
      z.object({
        ...exportAccountBindingInput.shape,
        target: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('official'), peerUid: z.string().min(1) }),
          z.object({ kind: z.literal('service'), appId: z.string().regex(/^\d+$/) }),
          z.object({ kind: z.literal('guild'), nodeId: z.string().min(1) }),
        ]),
        keyword: z.string().trim().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(30),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const needle = input.keyword.toLocaleLowerCase();
      const hits: Array<{ msgId: string; msgSeq: string; sendTime: string; elements: unknown[] }> =
        [];
      let cursor: { msgSeq: string; sendTime: string; msgId: string } | undefined;
      let guildCursor: Parameters<typeof services.guildDirect.getStablePage>[1];
      for (;;) {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号数据源已切换');
        if (input.target.kind === 'guild') {
          const page = await services.guildDirect.getStablePage(
            input.target.nodeId,
            guildCursor,
            200,
          );
          for (const row of page.items) {
            const wire = guildDirectMsgToWire(row);
            if (plainContentText(row.elements).toLocaleLowerCase().includes(needle))
              hits.push(wire);
          }
          guildCursor = page.cursor ?? undefined;
          if (!page.cursor) break;
        } else {
          const page =
            input.target.kind === 'official'
              ? await services.officialAccount.listMessages(input.target.peerUid, {
                  cursor,
                  limit: 200,
                })
              : await services.serviceAccount.listMessages(input.target.appId, {
                  cursor,
                  limit: 200,
                });
          for (const row of page.items) {
            const wire = c2cMsgToWire(row);
            if (plainContentText(row.elements).toLocaleLowerCase().includes(needle))
              hits.push(wire);
          }
          cursor = page.nextCursor ?? undefined;
          if (!page.hasMore) break;
        }
        if (hits.length > input.offset + input.limit) break;
      }
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换');
      return {
        items: hits.slice(input.offset, input.offset + input.limit),
        hasMore: hits.length > input.offset + input.limit,
      };
    }),

  /**
   * AI 助手（小Q，chatType 45）会话列表。
   *
   * 小Q 主入口（sessionId 10000）在 `recent_contact_v3_table` 里；其余子会话
   * 只存在于 `ai_session_table`。这里一次性返回全部，最新在前。
   */
  listAiAssistantSessions: procedure.query(async () => {
    const service = requireServices().aiAssistant;
    const sessions = await service.listSessions();
    return sessions.map(aiAssistantSessionToWire);
  }),

  /**
   * 一个 AI 会话的完整消息。AI 会话体量很小，不分页；渲染前已把流式 markdown
   * 片段折叠好，卡片按占位符切进 segments。
   */
  listAiAssistantMessages: procedure
    .input(
      z.object({
        sessionId: z.string().min(1),
        ...exportAccountBindingInput.shape,
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const messages = await services.aiAssistant.listMessages(input.sessionId);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换');
      return messages.map(aiAssistantMessageToWire);
    }),

  /** 首页门面：随机一言若干（打字机轮播用；已按句长筛过）。 */
  sampleHitokoto: procedure
    .input(z.object({ count: z.number().int().min(1).max(80).default(30) }).optional())
    .query(({ input }) =>
      sampleHitokoto(
        input?.count ?? 30,
        getAppContext().bootstrap?.userConfig.getSettings().home.blockedWords,
      ),
    ),

  /** 首页个性装扮快照（从账号 config 读，bootstrap 阶段在线注入后写入）。 */
  getHomeDress: procedure.query(() => {
    return requireServices().accountConfig.getRecord()?.homeDress ?? null;
  }),

  /** 首页门面：私聊纯文本短句池（装饰性「虚拟聊天流」用）。 */
  sampleChatLines: procedure
    .input(z.object({ limit: z.number().int().min(1).max(160).default(80) }).optional())
    .query(({ input }) => sampleHomeChatLines(input?.limit ?? 80)),

  getUnreadInfos: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1).optional(),
        watermarksOnly: z.boolean().optional(),
        targets: z
          .array(
            z.object({
              chatType: z.union([z.literal(1), z.literal(2), z.literal(8), z.literal(134)]),
              uid: z.string().min(1),
            }),
          )
          .max(256),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const rows = await services.unreadInfo.getUnreadInfos(
        input.targets,
        input.watermarksOnly,
        true,
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return rows.map((row) => {
        const viewedReplySeqs =
          row.chatType === 2 ? services.unreadInfo.getViewedReplySeqs(row.uid) : undefined;
        return { ...unreadInfoToWire(row), ...(viewedReplySeqs && { viewedReplySeqs }) };
      });
    }),

  getDeviceReadSnapshot: procedure
    .input(
      exportAccountBindingInput.required().extend({
        chatType: z.union([z.literal(8), z.literal(134)]),
        uid: z.string().min(1),
      }),
    )
    .query(async ({ input }) => {
      const current = () =>
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const services = current();
      const row = await services.unreadInfo.getDeviceReadSnapshot(input);
      if (current() !== services) throw new Error('账号或数据源已切换');
      return unreadInfoToWire(row);
    }),

  clearLocalReadRecords: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      await services.unreadInfo.clearLocalReadRecords();
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return { cleared: true };
    }),

  listImportantGroupMessages: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
        groupCode: z.string().regex(/^[1-9]\d*$/),
        kind: z
          .enum([
            'atMe',
            'atAll',
            'replyMe',
            'specialCare',
            'groupKeyword',
            'newFile',
            'groupAnnouncement',
            'redPacket',
            'unknown',
          ])
          .optional(),
        unreadOnly: z.boolean().default(false),
        kinds: z
          .array(
            z.enum([
              'atMe',
              'atAll',
              'replyMe',
              'specialCare',
              'groupKeyword',
              'newFile',
              'groupAnnouncement',
              'redPacket',
            ]),
          )
          .max(8)
          .optional(),
        before: z
          .string()
          .regex(/^[1-9]\d{0,19}$/)
          .optional(),
        limit: z.number().int().min(1).max(100).default(50),
        deferPreviews: z.boolean().optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const account = getAppContext().account;
      if (!account) throw new Error('账号已关闭');
      const { deferPreviews, ...filter } = input;
      const page = await services.unreadInfo.listImportantMessages({
        ...filter,
        chatType: 2,
        uid: input.groupCode,
      });
      const previews = deferPreviews
        ? { items: [], contentUnavailable: false }
        : await importantGroupPreviews(
            account,
            input.groupCode,
            page.items.map((row) => row.msgSeq),
          );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services ||
        getAppContext().account !== account
      )
        throw new Error('账号数据源已切换');
      const bySeq = new Map(previews.items.map((row) => [row.msgSeq, row]));
      return {
        ...page,
        contentUnavailable: previews.contentUnavailable,
        items: page.items.map((row) => {
          const preview = bySeq.get(row.msgSeq);
          return {
            ...row,
            msgId: preview?.msgId,
            senderUid: preview?.senderUid || row.senderUid,
            sendTime: preview?.sendTime ?? row.sendTime,
            preview: preview?.preview ?? '',
            thumbnail: preview?.thumbnail,
          };
        }),
      };
    }),

  importantGroupPreviews: procedure
    .input(
      exportAccountBindingInput.required().extend({
        groupCode: z.string().regex(/^\d+$/),
        seqs: z
          .array(z.string().regex(/^[1-9]\d{0,19}$/))
          .min(1)
          .max(100),
      }),
    )
    .query(({ input }) =>
      readMessageScope(
        input,
        () => {
          const account = getAppContext().account;
          if (!account) throw new Error('账号已关闭');
          return importantGroupPreviews(account, input.groupCode, input.seqs);
        },
        'background',
      ),
    ),

  setConversationReadState: procedure
    .input(
      z
        .object({
          expectedAccountUin: z.string().min(1),
          expectedAccountConfigId: z.string().min(1).optional(),
          targets: z
            .array(
              z.object({
                chatType: z.union([z.literal(1), z.literal(2), z.literal(8), z.literal(134)]),
                uid: z.string().min(1),
              }),
            )
            .max(4096),
          directoryTargets: z
            .array(
              z.object({
                key: z.string().refine(isDirectoryReadKey),
                position: z.string().refine(validReadPosition),
              }),
            )
            .max(4096)
            .default([]),
          unread: z.boolean(),
        })
        .refine(
          ({ targets, directoryTargets }) =>
            targets.length + directoryTargets.length > 0 &&
            targets.length + directoryTargets.length <= 4096,
        ),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      if (
        input.targets.length ||
        input.directoryTargets.some(({ key }) => isQqDirectoryReadKey(key))
      )
        assertQqDatabaseWriteAllowed();
      if (input.directoryTargets.length) {
        const state = currentDraftState();
        let changes: DirectoryReadChange[] = [];
        let failed = 0;
        try {
          changes = setDirectoryReadState(state, input.directoryTargets, input.unread);
        } catch (error) {
          if (!input.targets.length) throw error;
          failed += input.directoryTargets.length;
        }
        const qq = input.targets.length
          ? await services.unreadInfo
              .setReadState(input.targets, input.unread)
              .catch((error: unknown) => {
                if (failed) throw error;
                failed += input.targets.length;
                return undefined;
              })
          : undefined;
        const token = randomUUID();
        directoryReadUndo.set(services, { token, qqToken: qq?.undoToken, changes });
        return {
          undoToken: token,
          failed: failed + (qq?.failed ?? 0),
          rows: qq?.rows.map(unreadInfoToWire) ?? [],
        };
      }
      const result = await services.unreadInfo.setReadState(input.targets, input.unread);
      directoryReadUndo.delete(services);
      return {
        undoToken: result.undoToken,
        failed: result.failed,
        rows: result.rows.map(unreadInfoToWire),
      };
    }),

  undoConversationReadState: procedure
    .input(z.object({ expectedAccountUin: z.string().min(1), undoToken: z.string().uuid() }))
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(input.expectedAccountUin);
      const local = directoryReadUndo.get(services);
      if (local?.token === input.undoToken) {
        if (local.qqToken || local.changes.some(({ key }) => isQqDirectoryReadKey(key)))
          assertQqDatabaseWriteAllowed();
        const state = currentDraftState();
        const restored = state.undoDirectoryReadState(local.changes);
        reportOfficialDirectoryReads(
          state,
          local.changes.flatMap((change) =>
            change.before.position &&
            !change.before.marker &&
            newerReadPosition(change.before.position, change.after.position)
              ? [{ key: change.key, position: change.before.position }]
              : [],
          ),
          true,
        );
        local.changes = [];
        const qq = local.qqToken
          ? await services.unreadInfo.undoReadState(local.qqToken)
          : undefined;
        if (!qq?.pending) directoryReadUndo.delete(services);
        return {
          restored: restored + (qq?.restored ?? 0),
          pending: qq?.pending ?? 0,
          rows: qq?.rows.map(unreadInfoToWire) ?? [],
        };
      }
      const result = await services.unreadInfo.undoReadState(input.undoToken);
      return {
        restored: result.restored,
        pending: result.pending,
        rows: result.rows.map(unreadInfoToWire),
      };
    }),

  /** Get unread message count for a conversation. */
  getUnreadInfo: procedure
    .input(z.object({ chatType: z.number().int(), uid: z.string().min(1) }))
    .query(async ({ input }) => {
      const result = await requireServices().unreadInfo.getUnreadInfo(input.chatType, input.uid);
      if (!result) return null;
      return {
        msgSeq: result.msgSeq?.toString(),
        // 提醒高亮保留同类别的全部命中，seq 供上层定位。
        highlights: result.highlights?.map((h) => ({
          kind: h.kind,
          rawKind: h.rawKind,
          msgSeq: h.msgSeq.toString(),
          senderUid: h.senderUid,
          sendTime: h.sendTime.toString(),
          // 群提醒词时是命中的关键词；其它类别为 QQ 存的预览文本（常为空）。
          text: h.text,
        })),
      };
    }),

  /**
   * 把一个会话标记为已读（抬高 msg_unread_info_table 的已读 seq，并清掉
   * 提醒高亮组）。会话打开时调用，让红点消失、也避免下次进入重复弹跳转。
   * 静态只读目录只更新 WeQ 本地阅读位置。
   */
  markConversationRead: procedure
    .input(
      z.object({
        chatType: z.number().int(),
        uid: z.string().min(1),
        latestSeq: z.string().optional(),
        devicePosition: z.string().max(33).optional(),
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
      }),
    )
    .mutation(({ input }) =>
      applyConversationRead(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        input.chatType,
        input.uid,
        input.latestSeq,
        input.devicePosition,
      ),
    ),

  markViewportRead: procedure
    .input(
      exportAccountBindingInput.required().extend({
        chatType: z.union([z.literal(1), z.literal(2)]),
        uid: z.string().min(1),
        visibleSeqs: z
          .array(z.string().regex(/^[1-9]\d{0,19}$/))
          .min(1)
          .max(512),
      }),
    )
    .mutation(async ({ input }) => {
      const { chatType, uid, visibleSeqs, expectedAccountUin, expectedAccountConfigId } = input;
      const services = requireExpectedAccount(expectedAccountUin, expectedAccountConfigId);
      if (qqDatabaseReadOnly()) return { changed: false, report: { state: 'disabled' as const } };
      const sequence = await services.unreadInfo.visibleReadSequence(chatType, uid, visibleSeqs);
      if (
        sequence === undefined ||
        requireExpectedAccount(expectedAccountUin, expectedAccountConfigId) !== services
      )
        return { changed: false, report: { state: 'skipped' as const } };
      return applyConversationRead(services, chatType, uid, sequence);
    }),

  recordReplyViews: procedure
    .input(
      exportAccountBindingInput.required().extend({
        uid: z.string().regex(/^[1-9]\d{0,15}$/),
        sequences: z
          .array(z.string().regex(/^[1-9]\d{0,19}$/))
          .min(1)
          .max(64),
      }),
    )
    .mutation(({ input }) => {
      const { expectedAccountUin, expectedAccountConfigId, uid, sequences } = input;
      const services = requireExpectedAccount(expectedAccountUin, expectedAccountConfigId);
      if (qqDatabaseReadOnly()) return { recorded: false };
      services.unreadInfo.recordReplyViews(uid, sequences);
      return { recorded: true };
    }),

  getReadReportStatus: procedure.query(() => requireServices().unreadInfo.getReadReportStatus()),

  /** 搜索浮窗按周读取会话日计数。 */
  conversationCalendar: procedure
    .input(
      convInput.merge(exportAccountBindingInput).extend({
        bounds: z
          .object({
            start: z.number().int().nonnegative(),
            end: z.number().int().nonnegative(),
          })
          .refine(({ start, end }) => end >= start && end - start < 7 * 86400)
          .optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const days = await services.msgs.calendar(input.kind, input.conv, input.bounds);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return days;
    }),

  exportCalendar: procedure
    .input(z.object({ targets: z.array(convInput) }))
    .query(async ({ input }) => {
      const days = new Map<string, number>();
      const seen = new Set<string>();
      const msgs = requireServices().msgs;
      for (const target of input.targets) {
        const key = `${target.kind}:${target.conv}`;
        if (seen.has(key)) continue;
        seen.add(key);
        for (const row of await msgs.calendar(target.kind, target.conv))
          days.set(row.day, (days.get(row.day) ?? 0) + row.count);
      }
      return [...days]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, count]) => ({ day, count }));
    }),

  conversationBoundary: procedure
    .input(
      convInput.merge(exportAccountBindingInput).extend({
        newest: z.boolean().default(false),
        start: z.number().int().nonnegative().optional(),
        end: z.number().int().nonnegative().optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const result = await services.msgs.boundary(input.kind, input.conv, input.newest, {
        start: input.start,
        end: input.end,
      });
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return result;
    }),

  browseConversation: procedure
    .input(
      convInput.merge(exportAccountBindingInput).extend({
        filter: z.object({
          start: z.number().int().nonnegative().optional(),
          end: z.number().int().nonnegative().optional(),
          sender: z.string().max(128).optional(),
          senders: z.array(z.string().max(128)).optional(),
          recordType: z.enum(CONVERSATION_RECORD_TYPES).optional(),
          keyword: z.string().max(512).optional(),
          category: z.enum(MESSAGE_CATEGORIES).optional(),
        }),
        cursor: z.object({ time: z.number().int(), rowId: z.string().regex(/^-?\d+$/) }).optional(),
        limit: z.number().int().min(1).max(100).default(30),
        firstPage: z.boolean().optional(),
      }),
    )
    .query(async ({ input }) => {
      if (
        input.filter.start !== undefined &&
        input.filter.end !== undefined &&
        input.filter.start > input.filter.end
      )
        throw new Error('开始日期不能晚于结束日期。');
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const result = await services.msgs.browse(
        input.kind,
        input.conv,
        input.filter,
        input.cursor,
        input.limit,
        input.firstPage,
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return {
        ...result,
        items: result.items.map((m) => ({
          ...(input.kind === 'group'
            ? groupMsgToWire(m as RenderGroupMsg)
            : c2cMsgToWire(m as RenderC2cMsg)),
          senderName: m.senderName,
          content: m.content,
        })),
      };
    }),

  mediaPreviewPage: procedure
    .input(
      convInput.merge(exportAccountBindingInput).extend({
        filter: z.object({
          start: z.number().int().nonnegative().optional(),
          end: z.number().int().nonnegative().optional(),
          sender: z.string().max(128).optional(),
          senders: z.array(z.string().max(128)).optional(),
          recordType: z.enum(CONVERSATION_RECORD_TYPES).optional(),
          keyword: z.string().max(512).optional(),
          category: z.enum(MESSAGE_CATEGORIES).optional(),
        }),
        direction: z.enum(['older', 'newer']),
        anchorMsgId: z.string().regex(/^-?\d+$/),
        anchorTime: z.number().int().nonnegative().optional(),
        anchorSeq: z.string().regex(/^\d+$/).optional(),
        cursor: z
          .object({
            msgSeq: z.string().regex(/^\d+$/),
            sendTime: z.string().regex(/^\d+$/),
            msgId: z.string().regex(/^-?\d+$/),
          })
          .optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      if (
        input.filter.start !== undefined &&
        input.filter.end !== undefined &&
        input.filter.start > input.filter.end
      )
        throw new Error('开始日期不能晚于结束日期。');
      const result = await services.msgs.mediaPage(
        input.kind,
        input.conv,
        input.filter,
        input.direction,
        input.anchorMsgId,
        input.cursor,
        input.anchorTime,
        input.anchorSeq,
        (cursor, descending) =>
          services.gapHistory.hasCalendarCache()
            ? services.gapHistory.cachedTimeline(
                input.kind,
                input.conv,
                input.kind === 'c2c' && isDatalineUid(input.conv) ? 0 : 1,
                Number.MAX_SAFE_INTEGER,
                300,
                descending,
                cursor,
              )
            : Promise.resolve([]),
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return result;
    }),

  readSelectionRange: procedure
    .input(
      convInput.merge(exportAccountBindingInput).extend({
        startSeq: z.string().regex(/^[1-9]\d{0,19}$/),
        endSeq: z.string().regex(/^[1-9]\d{0,19}$/),
        afterSeq: z
          .string()
          .regex(/^\d{1,20}$/)
          .optional(),
        limit: z.number().int().min(1).max(500).default(200),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const result = await services.msgs.getSelectionRangePage(
        input.kind,
        input.conv,
        BigInt(input.startSeq),
        BigInt(input.endSeq),
        input.afterSeq === undefined ? undefined : BigInt(input.afterSeq),
        input.limit,
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return {
        ...result,
        items: result.items.map((message) =>
          input.kind === 'group'
            ? groupMsgToWire(message as RenderGroupMsg)
            : c2cMsgToWire(message as RenderC2cMsg),
        ),
      };
    }),

  listLatest: procedure
    .input(messagePageInput.extend({ limit: z.number().int().min(1).max(200).default(50) }))
    .query(({ input }) =>
      readMessageScope(input, () => fetchLatest(input.kind, input.conv, input.limit, input)),
    ),

  latestPage: procedure
    .input(
      messagePageInput.extend({
        readWindow: messageReadWindowInput,
        prefetch: z.boolean().default(false),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .subscription(({ input }) =>
      observable<MessagePageStage<ChatMsgWire>>((emit) => {
        const services = requireExpectedAccount(
          input.expectedAccountUin,
          input.expectedAccountConfigId,
        );
        let closed = false;
        let localRows: ChatMsgWire[] | undefined;
        void readMessageScope(
          input,
          async () => {
            const local =
              input.kind === 'group'
                ? services.msgs
                    .getGroupLatest(input.conv, input.limit, {
                      deferReplyMedia: true,
                      skipUnindexed: input.prefetch,
                    })
                    .then((rows) => rows.map(groupMsgToWire))
                : services.msgs
                    .getC2cLatest(input.conv, input.limit, {
                      deferReplyMedia: true,
                      skipUnindexed: input.prefetch,
                    })
                    .then((rows) => rows.map(c2cMsgToWire));
            const allowZeroSeq = input.kind === 'c2c' && isDatalineUid(input.conv);
            const cached = services.gapHistory
              .cachedTimeline(
                input.kind,
                input.conv,
                allowZeroSeq ? 0 : 1,
                0xffffffff,
                input.limit,
                true,
              )
              .catch(() => []);
            const rows = withMessageBubbles(await local, services.dressInstall);
            localRows = rows;
            if (
              requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
              services
            )
              throw new Error('账号数据源已切换');
            if (!closed && rows.length) emit.next({ rows, complete: false });
            return withMessageBubbles(
              mergeRoamingTimeline(input.kind, rows, (await cached).map(roamingMsgToWire), {
                min: allowZeroSeq ? 0n : 1n,
                max: 0xffffffffn,
                limit: input.limit,
                descending: true,
                allowZeroSeq,
              }),
              services.dressInstall,
            );
          },
          input.prefetch ? 'background' : 'interactive',
        )
          .then((rows) => {
            if (closed) return;
            const reuseLocal = Boolean(
              localRows?.length &&
                rows.length === localRows.length &&
                rows.every((row, index) => row === localRows?.[index]),
            );
            emit.next(
              reuseLocal
                ? { rows: [], complete: true, reuseLocal: true }
                : { rows, complete: true },
            );
            emit.complete();
          })
          .catch((error: unknown) => {
            if (!closed) emit.error(error);
          });
        return () => {
          closed = true;
          messageWindowsFor(services).cancel(input.readWindow);
        };
      }),
    ),

  promoteMessageRead: procedure
    .input(exportAccountBindingInput.extend({ readWindow: messageReadWindowInput }))
    .mutation(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      messageWindowsFor(services).promote(input.readWindow);
      return true;
    }),

  cancelMessageRead: procedure
    .input(exportAccountBindingInput.extend({ readWindow: messageReadWindowInput }))
    .mutation(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      messageWindowsFor(services).cancel(input.readWindow);
      return true;
    }),

  replyMedia: procedure
    .input(
      convInput.merge(exportAccountBindingInput).extend({
        includeHistoricalNames: z.boolean().optional(),
        readWindow: messageReadWindowInput.optional(),
        msgIds: z
          .array(z.string().regex(/^-?\d{1,20}$/))
          .min(1)
          .max(200),
      }),
    )
    .query(({ input }) =>
      readMessageScope(
        input,
        async () =>
          (
            await requireServices().msgs.getReplyMedia(
              input.kind,
              input.msgIds.map(BigInt),
              input.includeHistoricalNames,
            )
          ).map(replyMediaToWire),
        'background',
      ),
    ),

  resolveReplySeq: procedure
    .input(
      z.object({
        conv: z.string().min(1),
        clientSeq: z.string().regex(/^[1-9]\d*$/),
        senderUid: z.string().min(1).optional(),
        senderUin: z
          .string()
          .regex(/^[1-9]\d*$/)
          .optional(),
        sendTime: z
          .string()
          .regex(/^[1-9]\d*$/)
          .optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireServices();
      const seq = await services.msgs.resolveC2cReplySeq(
        input.conv,
        BigInt(input.clientSeq),
        input.senderUin ? BigInt(input.senderUin) : undefined,
        input.sendTime ? BigInt(input.sendTime) : undefined,
        input.senderUid,
      );
      return seq === undefined
        ? services.gapHistory.resolveReplySeq(
            input.conv,
            input.clientSeq,
            input.senderUin,
            input.sendTime,
            input.senderUid,
          )
        : (seq?.toString() ?? null);
    }),

  fileTransferTipOriginal: procedure
    .input(
      convInput.merge(exportAccountBindingInput.required()).extend({
        tipId: z.string().regex(/^-?[1-9]\d{0,19}$/),
        tipSeq: z.number().int().min(1).max(0xffffffff),
      }),
    )
    .query(({ input }) =>
      readMessageScope(
        input,
        async () => {
          const record = requireServices().accountConfig.getRecord();
          const rows = await fetchBefore(input.kind, input.conv, BigInt(input.tipSeq) + 1n, 200, {
            deferReplyMedia: true,
          });
          return resolveFileTransferTip(rows, input.tipId, String(input.tipSeq), {
            uid: record?.uid ?? '',
            uin: input.expectedAccountUin,
          });
        },
        'background',
      ),
    ),

  /** The page just older than `beforeSeq` (scroll up), newest-first. */
  listBefore: procedure
    .input(
      messagePageInput.extend({
        beforeSeq: z.string().min(1),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(({ input }) =>
      readMessageScope(input, () =>
        fetchBefore(input.kind, input.conv, BigInt(input.beforeSeq), input.limit, input),
      ),
    ),

  /** The page just newer than `afterSeq` (scroll down / jump context), oldest-first. */
  listAfter: procedure
    .input(
      messagePageInput.extend({
        afterSeq: z.string().min(1),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(({ input }) =>
      readMessageScope(input, () =>
        fetchAfter(input.kind, input.conv, BigInt(input.afterSeq), input.limit, input),
      ),
    ),

  /** Re-read everything with seq >= `sinceSeq` (live refresh of the window). */
  listFrom: procedure
    .input(
      messagePageInput.extend({
        sinceSeq: z.string().min(1),
        limit: z.number().int().min(1).max(1000).default(500),
      }),
    )
    .query(({ input }) =>
      readMessageScope(input, () =>
        fetchFrom(input.kind, input.conv, BigInt(input.sinceSeq), input.limit, input),
      ),
    ),

  /**
   * 目录只来自 direct_node_list_table；按 node 索引读取最新水位和未读，不回扫消息补目录。
   */
  guildDirectListSessions: procedure.query(async () => {
    const service = requireServices().guildDirect;
    const readState = currentDraftState();
    const sessions = await service.listSessions();
    const positions = new Map(
      await Promise.all(
        sessions.map(async (row) => {
          const [latest] = await service.getStableLatest(row.nodeId, 1);
          return [row.nodeId, latest ? messageReadPosition(latest) : '0:0:0'] as const;
        }),
      ),
    );
    const reads = directoryReadPositions(
      readState,
      'guild',
      Object.fromEntries(
        sessions.map((row) => [`guild:${row.nodeId}`, positions.get(row.nodeId)!]),
      ),
    );
    return Promise.all(
      sessions.map(async (row) => ({
        ...guildDirectSessionToWire(row),
        ...(await directoryUnread(
          reads,
          `guild:${row.nodeId}`,
          positions.get(row.nodeId)!,
          (after) => service.countUnread(row.nodeId, after),
        )),
      })),
    );
  }),

  /** 频道私聊最新 N 条消息（seq 大到小）。nodeId = 会话 40027。 */
  guildDirectLatest: procedure
    .input(
      exportAccountBindingInput.extend({
        nodeId: z.string().min(1),
        stablePaging: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(({ input }) =>
      readMessageScope(input, async () => {
        const { guildDirect: guild, dressInstall } = requireServices();
        const msgs = await (input.stablePaging
          ? guild.getStableLatest(input.nodeId, input.limit)
          : guild.getLatest(input.nodeId, input.limit));
        return withMessageBubbles(msgs.map(guildDirectMsgToWire), dressInstall);
      }),
    ),

  guildDirectAround: procedure
    .input(
      z.object({
        nodeId: z.string().regex(/^-?\d+$/),
        msgId: z.string().regex(/^-?\d+$/),
        msgSeq: z.string().regex(/^-?\d+$/),
      }),
    )
    .query(async ({ input }) => {
      const guild = requireServices().guildDirect;
      const result = await guild.aroundMessage(input.nodeId, input.msgId);
      return {
        ...result,
        items: withMessageBubbles(
          result.items.map(guildDirectMsgToWire),
          requireServices().dressInstall,
        ),
      };
    }),

  /** 比 beforeSeq 更旧的一页频道私聊消息（向上滚动），返回仍为 seq 大到小。 */
  guildDirectBefore: procedure
    .input(
      exportAccountBindingInput.extend({
        nodeId: z.string().min(1),
        beforeSeq: z.string().min(1),
        beforeMsgId: z
          .string()
          .regex(/^-?\d+$/)
          .optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(({ input }) =>
      readMessageScope(input, async () => {
        const { guildDirect: guild, dressInstall } = requireServices();
        const msgs = await (input.beforeMsgId !== undefined
          ? guild.getBeforeMessage(input.nodeId, input.beforeMsgId, input.limit)
          : guild.getBefore(input.nodeId, BigInt(input.beforeSeq), input.limit));
        return withMessageBubbles(msgs.map(guildDirectMsgToWire), dressInstall);
      }),
    ),

  guildDirectAfter: procedure
    .input(
      z.object({
        nodeId: z.string().min(1),
        cursor: z.object({
          msgSeq: z.string().regex(/^-?\d+$/),
          sendTime: z.string().regex(/^-?\d+$/),
          msgId: z.string().regex(/^-?\d+$/),
        }),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(async ({ input }) => {
      const page = await requireServices().guildDirect.getStablePage(
        input.nodeId,
        {
          seq: BigInt(input.cursor.msgSeq),
          time: BigInt(input.cursor.sendTime),
          id: BigInt(input.cursor.msgId),
        },
        input.limit,
      );
      return withMessageBubbles(
        page.items.map(guildDirectMsgToWire).reverse(),
        requireServices().dressInstall,
      );
    }),

  /** 生成记录读取与导出均绑定账号及数据源，不将旧草稿用于新账号。 */
  generatedConversations: procedure.input(generatedAccountInput).query(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    return listGeneratedConversations({
      agentLab: services.agentLab,
      assistant: services.assistant,
    });
  }),

  generatedConversation: procedure
    .input(generatedAccountInput.extend({ target: generatedTargetInput }))
    .query(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return captureGeneratedContent(
        { agentLab: services.agentLab, assistant: services.assistant },
        input.target,
      );
    }),

  startGeneratedExport: procedure
    .input(
      generatedAccountInput.extend({
        ...structuredExportInput,
        target: generatedTargetInput,
        messageIds: z.array(z.string().min(1)).optional(),
        formats: z.array(z.enum(GENERATED_EXPORT_FORMATS)).min(1),
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const snapshot = captureGeneratedContent(
        { agentLab: services.agentLab, assistant: services.assistant },
        input.target,
        input.messageIds,
      );
      return services.exportManager.startTask({
        kind: 'c2c',
        conv: 'local-generated',
        name: `${snapshot.title}_${snapshot.sessionTitle}`,
        format: input.formats[0]!,
        formats: input.formats,
        total: snapshot.messages.length,
        generated: snapshot,
        extra: input.extra,
        profile: input.profile,
        incrementalSupport: input.incrementalSupport,
        includeIntegrityReport: input.includeIntegrityReport,
        savePolicy: input.savePolicy,
      });
    }),

  /** 频道私聊走 guild_msg.db 与通用多格式管线，但始终禁止漫游消息补全。 */
  guildDirectStartExport: procedure
    .input(
      z.object({
        ...structuredExportInput,
        ...exportAccountBindingInput.shape,
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
        /** 会话 40027 node id（消息分页键）。 */
        nodeId: z.string().min(1),
        messageIds: z.array(z.string().regex(/^-?\d+$/)).optional(),
        /** 任务显示名（对方昵称）。 */
        name: z.string().min(1),
        format: messageExportFormatInput,
        /** 多格式导出：一次任务产出多个文件进同一 bundle（媒体只带一份）。 */
        formats: z.array(messageExportFormatInput).optional(),
        /** Also export every sender's avatar into an avatars/ subfolder. */
        exportAvatar: z.boolean().optional(),
        /** ChatLab interchange format (json/jsonl carry ChatLab structure). */
        chatlab: z.boolean().optional(),
        /** 导出装扮资源（气泡 / 字体 / 挂件，只导出会话实际用到的款）。 */
        dress: dressInput,
        /** Media export: copy local media into media/ and CDN-complete images. */
        media: z
          .object({
            exportMedia: z.boolean(),
            completeMessages: z.boolean(),
            completeMedia: z.boolean(),
            downloadVideo: z.boolean(),
            downloadFile: z.boolean(),
            downloadPtt: z.boolean(),
            transcribeVoice: z.boolean(),
            /** 在线转写：优先向 QQ 服务端要文本，漏包 / 过期回退本地模型（需 QQ 在线）。 */
            onlineTranscribe: z.boolean().optional(),
            voicePriority: z.enum(['local', 'qq']).optional(),
            /** 在线转写并发请求数（默认 5）。 */
            onlineConcurrency: z.number().int().min(1).max(32).optional(),
            /** 图片文字识别（自动 OCR）：写 ocr.json + 回写消息文件。 */
            ocrImages: z.boolean().optional(),
            /** 在线识别（0xe07_0）；不开启就是纯本地识别。 */
            onlineOcr: z.boolean().optional(),
            ocrPriority: z.enum(['local', 'qq']).optional(),
            /** 在线识别并发（默认 5）。 */
            onlineOcrConcurrency: z.number().int().min(1).max(32).optional(),
            /** 是否已下好筛图模型（渲染层判定；false 时跳过预筛选阶段）。 */
            ocrPrefilter: z.boolean().optional(),
            /** 导出媒体时按类别筛选（图片 / 语音 / 视频 / 文件 / QQ 系统表情）。 */
            mediaKinds: z
              .object({
                image: z.boolean(),
                voice: z.boolean(),
                video: z.boolean(),
                file: z.boolean(),
                sysface: z.boolean(),
              })
              .optional(),
            /** 下载本地未缓存的装扮资源。 */
            completeDress: z.boolean().optional(),
            completeDressKinds: dressInput,
          })
          .optional(),
        /** Inclusive send-time window (unix seconds); null bound = open-ended. */
        range: z.object({ start: z.number().nullable(), end: z.number().nullable() }).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const guild = await services.guildDirect.buildExportMeta(input.nodeId);
      const messageIds =
        input.messageIds === undefined ? undefined : [...new Set(input.messageIds)];
      const total = messageIds?.length ?? (await services.guildDirect.countMessages(input.nodeId));
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换，已停止创建频道导出任务。');
      return services.exportManager.startTask({
        kind: 'c2c',
        conv: guild.peerTinyId,
        content: input.content,
        completeAvatar: input.completeAvatar,
        profile: input.profile,
        incrementalSupport: input.incrementalSupport,
        savePolicy: input.savePolicy,
        includeIntegrityReport: input.includeIntegrityReport,
        name: input.name,
        format: input.format,
        ...(input.formats?.length ? { formats: input.formats } : {}),
        total,
        ...(messageIds !== undefined ? { filter: { messageIds } } : {}),
        ...(input.exportAvatar ? { exportAvatar: true } : {}),
        ...(input.chatlab ? { chatlab: true } : {}),
        ...(input.dress ? { dress: input.dress } : {}),
        // 频道私聊不支持漫游消息：不论前端怎么勾，补全始终关闭。
        ...(input.media ? { media: { ...input.media, completeMessages: false } } : {}),
        ...(input.range && messageIds === undefined ? { range: input.range } : {}),
        guild,
      });
    }),

  /** Get detailed profile for the currently logged-in user. */
  getSelfProfile: procedure.query(async () => {
    const profile = await requireServices().profile.getSelfProfile();
    return profile ? userProfileToWire(profile) : null;
  }),

  /**
   * 本账号的会员身份（顶栏徽标）。优先级：
   *
   *   1. `AccountConfig.vip` —— 在线时从 club.vip 接口拿到的权威快照
   *      （含年费与到期时间），离线照样可读；
   *   2. 本地 `profile_info_v6` 的 21000 特权清单 —— 离线且**从没在线确认过**时
   *      的兜底，只能推断超会/大会员与等级，年费恒 false。
   *
   * 注意 `vipCheckedAt` 的语义：它存在就说明在线接口给过结论。此时 `vip` 为空
   * 表示「确认过不是会员」，不能再退回本地旧资料 —— 否则退会以后徽标会被本地
   * 那份过期数据顶回来。
   *
   * 都不是会员（或还没有任何资料）返回 null —— 顶栏什么都不显示。
   */
  getSelfVip: procedure.query(async () => {
    const services = requireServices();
    const record = services.accountConfig.getRecord();
    const uin = String(record?.uin ?? '');
    // 在线结论优先，其次才是本地库；两者都没有就不查资料表了（省一次 SQL）。
    const source = record?.vip ? 'club-api' : record?.vipCheckedAt ? null : 'local';
    if (!source) return null;
    const privileges =
      source === 'local'
        ? (await services.profile.getSelfProfile())?.extInfo?.privileges
        : undefined;
    const info = resolveVipBadge({ vip: record?.vip, privileges });
    return info ? { ...info, uin, source } : null;
  }),

  /**
   * The persisted config record for the OPEN account — dbKey / algo / data dir
   * plus the live online state and harvested download rkeys. Backs 设置 → 账号
   * 信息. The payload is already IPC-safe (no bigint), so it ships as-is.
   * Returns null if the record hasn't been written yet.
   */
  getAccountConfig: procedure.query(() => {
    const record = requireServices().accountConfig.getRecord();
    if (!record) return null;
    return {
      // 账号身份用 configId（uin + 数据目录哈希），不能用 uin —— 同一个 QQ 号
      // 可能同时有在线账号和静态账号，只看 uin 会把它们认成一个。
      configId: record.configId,
      uin: record.uin,
      qzoneStagedImageUpload: true as true | undefined,
      dbKey: record.dbKey,
      // 会话物料（a2 / d2 / d2key / secToken）+ 设备身份，供 设置 → 账号基础 展示。
      // a1 是 login.db 解出来的 TGTGT payload；guid 与登录无关，单独一档。
      // 渲染层默认打码，眼睛按需展开 —— 与 dbKey 同款交互。
      a1: record.a1Payload ?? null,
      guid: record.guid ?? null,
      session: record.session ?? null,
      algos: record.algos ?? {},
      dataDir: record.dataDir ?? null,
      qqOnline: record.qqOnline ?? false,
      qqPid: record.qqPid ?? null,
      rkeys: record.rkeys ?? [],
      rkeyUpdatedAt: record.rkeyUpdatedAt ?? null,
      clientKey: record.clientKey ?? null,
      // 静态账号：渲染层据此收窄本地资源维护能力。
      static: record.static ?? false,
      mobile: record.mobile ?? false,
    };
  }),

  /** Remote 缩略图只需现有图片下载票据，不读取或刷新 QQ 登录物料。 */
  getImageDownloadRkeys: procedure.query(() =>
    (requireServices().accountConfig.getRecord()?.rkeys ?? []).filter(
      (key) => key.type === 10 || key.type === 20,
    ),
  ),

  /** List QQ buddies from profile_info.db. Omit input to fetch all (used by AgentLab). */
  listBuddies: directoryProcedure.input(pageInput.optional()).query(async ({ input }) => {
    const buddies = await requireServices().profile.listBuddies(input?.limit, input?.offset ?? 0);
    return buddies.map(buddyToWire);
  }),

  /** List QQ buddy categories. */
  listCategories: directoryProcedure.query(async () => {
    const categories = await requireServices().profile.listCategories();
    return categories.map(categoryToWire);
  }),

  specialCare: procedure
    .input(z.object({ selfUin: z.string().regex(/^[1-9]\d{4,19}$/) }))
    .query(async ({ input }) => {
      const services = requireServices();
      if (String(getAppContext().account?.context.uin) !== input.selfUin)
        throw new Error('账号已切换，请重新读取特别关心。');
      requireQqOnlineForAlbum(services);
      // 配置标记在线可能早于 SSO 登记；名册与空间取票都必须等同一次登记完成。
      await getAppContext().ensureOnlineCredentials();
      if (getAppContext().services !== services)
        throw new Error('账号已切换，请重新读取特别关心。');
      requireQqOnlineForAlbum(services);
      const result = await readContactSpecialCare(services);
      if (getAppContext().services !== services)
        throw new Error('账号已切换，请重新读取特别关心。');
      return result;
    }),

  /** List QQ buddy request notifications. */
  listBuddyRequests: directoryProcedure.input(pageInput.optional()).query(async ({ input }) => {
    const page = input ?? { limit: 100, offset: 0 };
    const requests = await requireServices().profile.listBuddyRequests(page.limit, page.offset);
    return requests.map(buddyRequestToWire);
  }),

  /** List group notifications. */
  listGroupNotifies: directoryProcedure.input(pageInput.optional()).query(async ({ input }) => {
    const page = input ?? { limit: 100, offset: 0 };
    const notifies = await requireServices().groupInfo.listGroupNotifies(page.limit, page.offset);
    return notifies.map(groupNotifyToWire);
  }),

  /** 名片专用的云端名称投影；普通资料及会话读取仍只使用本地库。 */
  getCardDisplayNames: procedure
    .input(
      z
        .object({ kind: z.enum(['user', 'group']), target: z.string().regex(/^[1-9]\d{0,9}$/) })
        .merge(exportAccountBindingInput),
    )
    .query(async ({ input }) => {
      const services = requireServices();
      requireQqOnlineForAlbum(services);
      requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const readNick = async () =>
        (await services.accountWrite.exactProfile(input.kind, input.target)).name;
      const local =
        input.kind === 'user' ? await services.profile.getProfileByUin(BigInt(input.target)) : null;
      const names = local
        ? await cardDisplayNames(
            local,
            readNick,
            local.isFriend
              ? async () => (await services.accountWrite.getFriendRemark(local.uid)).remark
              : undefined,
          )
        : { nick: await readNick() };
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号已切换，请重新读取资料');
      return {
        name: names?.nick ?? '',
        remark: names && 'remark' in names ? names.remark : undefined,
      };
    }),

  /** 标签设置者只补全指定人物，不为一个来源读取整群成员。 */
  getGroupLabelSetter: procedure
    .input(
      z
        .object({
          uid: z.string().regex(/^u_[A-Za-z0-9_-]+$/),
          groupCode: z.string().regex(/^[1-9]\d{0,9}$/),
          online: z.boolean(),
        })
        .merge(exportAccountBindingInput.required()),
    )
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      const member = await services.groupInfo.getMemberInfo(BigInt(input.groupCode), input.uid);
      check();
      const access = input.online ? albumAccessState(services) : null;
      const identity = await services.profile.getIdentity(input.uid, {
        online: Boolean(access?.qqOnline && access.attachEnabled),
        member,
      });
      check();
      return identity;
    }),

  /** Get detailed profile by NT uid. */
  getProfile: procedure
    .input(z.object({ uid: z.string().min(1) }).merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      const profile = await services.profile.getProfile(input.uid);
      check();
      return profile ? userProfileToWire(profile) : null;
    }),

  /**
   * The uids of every bot with a cached profile. The renderer fetches this
   * once and uses it to badge bots in member / contact / conversation lists.
   */
  botUids: directoryProcedure
    .input(z.object({ refresh: z.boolean().optional() }).optional())
    .query(async ({ input }) => {
      return [...(await requireServices().profile.botUids(input?.refresh))];
    }),

  /**
   * A bot's own profile (简介 / 指令列表 / 欢迎语). Null when QQ has never
   * cached that bot's card — callers fall back to the regular profile.
   */
  getBotProfile: procedure
    .input(z.object({ uid: z.string().min(1) }).merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      const profile = await services.profile.getBotProfile(input.uid);
      check();
      return profile ? botProfileToWire(profile) : null;
    }),

  /** Get detailed profile by QQ uin. */
  getProfileByUin: procedure
    .input(z.object({ uin: z.string().min(1) }).merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      const profile = await services.profile.getProfileByUin(BigInt(input.uin));
      check();
      return profile ? userProfileToWire(profile) : null;
    }),

  /** Batch-resolve nicknames by uid → { uid: nick } (cached profiles only). */
  getNicksByUids: procedure
    .input(z.object({ uids: z.array(z.string().min(1)).min(1).max(50) }))
    .query(async ({ input }) => {
      return requireServices().profile.nicksByUids(input.uids);
    }),

  /**
   * Batch-resolve full profiles by uid (cached profiles only). Lets the
   * renderer fill many buddy / notify profiles in one round-trip instead of
   * one query per uid.
   */
  getProfilesByUids: procedure
    .input(
      z
        .object({ uids: z.array(z.string().min(1)).min(1).max(200) })
        .merge(exportAccountBindingInput),
    )
    .query(async ({ input }) => {
      const profiles = await scopedGroupRead(input, (services) =>
        services.profile.profilesByUids(input.uids),
      );
      return profiles.map(userProfileToWire);
    }),

  /** List cached user profiles. */
  listProfiles: directoryProcedure.input(pageInput.optional()).query(async ({ input }) => {
    const page = input ?? { limit: 100, offset: 0 };
    const profiles = await requireServices().profile.listProfiles(page.limit, page.offset);
    return profiles.map(userProfileToWire);
  }),

  /**
   * List ALL friends ordered by intimacy (高→低), paginated. Backs the "好友亲密度
   * 排行" lightbox — the payload is already IPC-safe (uin is a string). Includes
   * every friend, not just those sharing groups with me.
   */
  listFriendsByIntimacy: procedure.input(pageInput.optional()).query(async ({ input }) => {
    const page = input ?? { limit: 100, offset: 0 };
    return requireServices().profile.listFriendsByIntimacy(page.limit, page.offset);
  }),

  /** Get group metadata and latest announcement. */
  getGroupDetail: directoryProcedure
    .input(exportAccountBindingInput.extend({ groupCode: z.string().min(1) }))
    .query(async ({ input }) => {
      const detail = await scopedGroupRead(input, (services) =>
        services.groupInfo.getGroupDetail(BigInt(input.groupCode)),
      );
      return detail ? groupDetailToWire(detail) : null;
    }),

  getGroupExtendedProfile: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
        groupId: z.number().int().positive().max(0xffffffff),
        refresh: z.boolean().default(false),
        force: z.boolean().default(false),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const result = await services.groupInfo.getExtendedProfile(
        input.groupId,
        input.refresh,
        input.force,
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换，请重新读取群资料');
      if (result.groupId !== input.groupId) throw new Error('群资料目标不一致');
      return result;
    }),

  /** Get extended group metadata (活跃度 / 幸运字符 / 群主 uin 等). */
  getGroupExt: directoryProcedure
    .input(z.object({ groupCode: z.string().min(1) }))
    .query(async ({ input }) => {
      const ext = await requireServices().groupInfo.getGroupExt(BigInt(input.groupCode));
      return ext ? groupExtToWire(ext) : null;
    }),

  /** List ext metadata for all groups (活跃度排行等场景). */
  listAllGroupsExt: procedure.input(pageInput.optional()).query(async ({ input }) => {
    const page = input ?? { limit: 500, offset: 0 };
    const list = await requireServices().groupInfo.listAllGroupsExt(page.limit, page.offset);
    return list.map(groupExtToWire);
  }),

  getRelationGraphSummary: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
      }),
    )
    .query(({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).groupInfo.getRelationGraphSummary();
    }),

  /** 版本过期时返回空值，调用方重新读取统计后只取当前版本明细。 */
  getRelationGraph: procedure
    .input(
      z
        .object({
          expectedAccountUin: z.string().min(1).optional(),
          expectedAccountConfigId: z.string().min(1).optional(),
          force: z.boolean().optional(),
          revision: z.string().uuid().optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const groups = requireExpectedAccount(
        input?.expectedAccountUin,
        input?.expectedAccountConfigId,
      ).groupInfo;
      return input?.revision
        ? groups.getRelationGraphForRevision(input.revision)
        : groups.getRelationGraph({ force: input?.force });
    }),

  /** List all groups from group_info.db. */
  listAllGroups: directoryProcedure.input(pageInput.optional()).query(async ({ input }) => {
    const page = input ?? { limit: 100, offset: 0 };
    const service = requireServices().groupInfo;
    const [groups, directory] = await Promise.all([
      service.listAllGroups(page.limit, page.offset),
      service.listGroupDirectory(),
    ]);
    const byCode = new Map(directory.map((entry) => [entry.groupCode, entry]));
    return groups.map((group) => ({
      ...groupDetailToWire(group),
      directory: byCode.get(String(group.groupCode)) ?? null,
    }));
  }),

  /** List group announcements. */
  listGroupBulletins: directoryProcedure.input(groupPageInput).query(async ({ input }) => {
    return listGroupBulletinsWithWebFallback(requireServices(), input);
  }),

  /**
   * 群待办（本地 `group_todo_top_banner` + 原消息 element）。
   *
   * 表不存在 / 这个群没有待办 → 空数组，不报错。`groupCode` 省略则取全部群的
   * 当前待办（给「所有群的待办」这类总览用）。
   */
  listGroupTodos: procedure
    .input(z.object({ groupCode: z.string().min(1).optional() }))
    .query(async ({ input }) => {
      const todos = await requireServices().groupInfo.getGroupTodos(
        input.groupCode === undefined ? undefined : BigInt(input.groupCode),
      );
      return todos.map(groupTodoToWire);
    }),

  /** List group essence messages. */
  listGroupEssenceMessages: directoryProcedure.input(groupPageInput).query(async ({ input }) => {
    const essence = await scopedGroupRead(input, (services) =>
      services.groupInfo.getEssenceMessages(BigInt(input.groupCode), input.limit, input.offset),
    );
    return essence.map(groupEssenceToWire);
  }),

  /**
   * 取某个群全部当前为精华的消息 seq（仅查本地数据库，不联网）。
   * 返回 string[] 以便与渲染层 Message.msgSeq 直接匹配。
   */
  listGroupEssenceSeqs: directoryProcedure
    .input(z.object({ groupCode: z.string().min(1) }).merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const seqs = await services.groupInfo.getEssenceSeqs(BigInt(input.groupCode));
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return seqs.map(String);
    }),

  /** Get group essence messages with full content from Web API. */
  getGroupEssenceWithContent: procedure.input(essenceContentInput).query(async ({ input }) => {
    const messages = await requireServices().groupInfo.getEssenceMessagesWithContent(
      input.groupCode,
      input.pageStart ?? 0,
      input.pageLimit ?? 50,
    );
    return messages.map((msg) => essenceContentToWire(input.groupCode, msg));
  }),

  /** 保留成功／失败与服务端完整分页证据，旧数组接口继续兼容。 */
  getGroupEssencePageWithContent: procedure.input(essenceContentInput).query(async ({ input }) => {
    const page = await scopedGroupRead(input, (services) =>
      services.groupInfo.getEssencePageWithContent(
        input.groupCode,
        input.pageStart ?? 0,
        input.pageLimit ?? 50,
      ),
    );
    return {
      complete: page.complete,
      messages: page.messages.map((msg) => essenceContentToWire(input.groupCode, msg)),
    };
  }),

  /** 聊天角标只要在线序号与完整标记，精华面板打开后再读取正文。 */
  getGroupEssencePageSequences: procedure
    .input(essenceContentInput)
    .query(({ input }) =>
      scopedGroupRead(input, (services) =>
        services.groupInfo.getEssencePageSequences(
          input.groupCode,
          input.pageStart ?? 0,
          input.pageLimit ?? 50,
        ),
      ),
    ),

  /** Get group member level definitions. */
  getGroupMemberLevelInfo: directoryProcedure
    .input(exportAccountBindingInput.extend({ groupCode: z.string().min(1) }))
    .query(({ input }) =>
      scopedGroupRead(input, async (services) => {
        const info = await services.groupInfo.getMemberLevelInfo(BigInt(input.groupCode));
        return info ? groupMemberLevelInfoToWire(info) : null;
      }),
    ),

  recordedGroupSenderNames: procedure
    .input(recordedSenderNamesInput.extend({ groupCode: z.string().regex(/^[1-9]\d{0,19}$/) }))
    .query(({ input }) => recordedSenderNames(input, 'group', input.groupCode)),

  recordedC2cSenderNames: procedure
    .input(recordedSenderNamesInput.extend({ peerUid: z.string().min(1) }))
    .query(({ input }) => recordedSenderNames(input, 'c2c', input.peerUid)),

  groupSenderNames: procedure
    .input(
      exportAccountBindingInput
        .required()
        .extend({
          groupCode: z
            .string()
            .regex(/^[1-9]\d{0,19}$/)
            .optional(),
          senderUid: z
            .string()
            .regex(/^u_[\w-]+$/)
            .max(128)
            .optional(),
          keyword: z.string().trim().min(1).max(128).optional(),
          profileHistory: z.boolean().optional(),
          summary: z.boolean().optional(),
          historyName: z.string().min(1).optional(),
          statusOnly: z.boolean().optional(),
          offset: z.number().int().nonnegative().default(0),
        })
        .refine((value) =>
          value.profileHistory
            ? Boolean(value.senderUid && !value.keyword)
            : Boolean(
                !value.summary &&
                  value.historyName === undefined &&
                  !value.statusOnly &&
                  (value.senderUid || (value.groupCode && value.keyword)),
              ),
        ),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const { rows, indexPending, revision } = await services.msgs.groupSenderNames({
        groupCode: input.groupCode,
        senderUid: input.senderUid,
        keyword: input.keyword,
        distinctSenders: Boolean(input.keyword),
        profileHistory: input.profileHistory,
        summary: input.summary,
        historyName: input.historyName,
        statusOnly: input.statusOnly,
        offset: input.offset,
        limit: 51,
      });
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return {
        rows: rows.slice(0, 50),
        indexPending,
        revision,
        nextOffset: rows.length > 50 ? input.offset + 50 : undefined,
      };
    }),

  groupMemberPreview: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
        groupCode: z
          .string()
          .regex(/^[1-9]\d{0,9}$/)
          .refine((value) => BigInt(value) <= 0xffffffffn, '群号超出范围'),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const access = albumAccessState(requireServices());
      const result = await services.groupInfo.getMemberPreview(
        input.groupCode,
        Boolean(access.qqOnline && access.attachEnabled),
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换，请重新读取群成员');
      const uids = [...new Set(result.members.map((member) => member.uid).filter(Boolean))];
      const profiles = new Map(
        (uids.length ? await services.profile.profilesByUids(uids).catch(() => []) : []).map(
          (profile) => [profile.uid, profile],
        ),
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换，请重新读取群成员');
      return {
        ...result,
        members: result.members.map((member) => {
          const profile = profiles.get(member.uid);
          const wire = groupMemberToWire(member);
          return {
            ...wire,
            nick: wire.nick?.trim() || profile?.nick?.trim() || '',
            ...(profile?.remark ? { remark: profile.remark } : {}),
          };
        }),
      };
    }),

  groupMemberRoster: procedure
    .input(
      exportAccountBindingInput.required().extend({
        groupCode: z.string().regex(/^[1-9]\d{0,14}$/),
        keyword: z.string().trim().max(512).default(''),
        sort: z
          .custom<GroupMemberSort>(
            (value) => typeof value === 'string' && Object.hasOwn(GROUP_MEMBER_SORTS, value),
          )
          .default('displayName'),
        descending: z.boolean().optional(),
        prioritizeAdmins: z.boolean().default(GROUP_MEMBER_PRIORITIZE_ADMINS_DEFAULT),
        limit: z.union([z.number().int().min(1).max(200), z.literal('all')]).default(100),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(({ input }) =>
      scopedGroupRead(input, async (services) => {
        const page = await listOrderedGroupMembers(services, {
          ...input,
          descending: input.descending ?? groupMemberDefaultDescending(input.sort),
        });
        if (
          page.members.length &&
          !input.offset &&
          !input.keyword &&
          Number(input.groupCode) <= 0xffffffff
        )
          void services.groupInfo.syncMemberRoles(Number(input.groupCode)).catch(() => undefined);
        return page;
      }),
    ),

  fillGroupMemberSort: procedure
    .input(
      exportAccountBindingInput.required().extend({
        groupCode: z.string().regex(/^[1-9]\d{0,9}$/),
        sort: z.enum(GROUP_MEMBER_ONLINE_SORTS),
        descending: z.boolean().optional(),
        prioritizeAdmins: z.boolean().optional(),
        pageId: z.string().uuid().optional(),
      }),
    )
    .mutation(({ input }) => {
      const current = () =>
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const services = current();
      const checkAccount = () => {
        if (current() !== services) throw new Error('账号或数据源已切换');
        const access = albumAccessState(requireServices());
        if (!access.qqOnline || !access.attachEnabled)
          throw new Error('请先连接 QQ 再补取成员资料');
      };
      checkAccount();
      return startGroupMemberOrderTask(
        services,
        { uin: input.expectedAccountUin, configId: input.expectedAccountConfigId },
        input.groupCode,
        input.sort,
        checkAccount,
        input.pageId,
        undefined,
        { descending: input.descending, prioritizeAdmins: input.prioritizeAdmins },
      );
    }),

  /** List members of a group. */
  listGroupMembers: procedure
    .input(
      exportAccountBindingInput.extend({
        groupCode: z.string().min(1),
        limit: z.number().int().min(1).max(300).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    )
    .query(async ({ input }) => {
      const members = await scopedGroupRead(input, async (services) => {
        const rows = await services.groupInfo.listMembersInGroup(
          BigInt(input.groupCode),
          input.limit ?? 100,
          input.offset ?? 0,
        );
        if (rows.length && !input.offset && /^[1-9]\d{0,9}$/.test(input.groupCode)) {
          const groupId = Number(input.groupCode);
          if (groupId <= 0xffffffff)
            void services.groupInfo.syncMemberRoles(groupId).catch(() => undefined);
        }
        return rows;
      });
      return members.map(groupMemberToWire);
    }),

  /**
   * List a group's **已退群** members (group_member3 64016 = 1). Backs the chat
   * page's 「已退群成员」list — no protocol involved, reads the local table only.
   */
  listGroupLeftMembers: procedure
    .input(
      exportAccountBindingInput.extend({
        groupCode: z.string().min(1),
        limit: z.number().int().min(1).max(300).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    )
    .query(async ({ input }) => {
      const members = await scopedGroupRead(input, (services) =>
        services.groupInfo.listLeftMembersInGroup(
          BigInt(input.groupCode),
          input.limit ?? 100,
          input.offset ?? 0,
        ),
      );
      return members.map(groupMemberToWire);
    }),

  /**
   * List a group's members ordered by member level (高→低), paginated. Backs
   * the "群成员等级排行" lightbox (one query per scrolled page, never per member).
   */
  listGroupMembersByLevel: procedure
    .input(
      z.object({
        groupCode: z.string().min(1),
        limit: z.number().int().min(1).max(300).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    )
    .query(async ({ input }) => {
      const members = await requireServices().groupInfo.listMembersByLevel(
        BigInt(input.groupCode),
        input.limit ?? 100,
        input.offset ?? 0,
      );
      return members.map(groupMemberToWire);
    }),

  /**
   * Batch-resolve group members by uid. Lets the renderer fill in display
   * names for message senders that fall outside the loaded member page,
   * without blocking on a full member fetch.
   */
  getGroupMembersByUids: procedure
    .input(
      exportAccountBindingInput.extend({
        groupCode: z.string().min(1),
        uids: z.array(z.string().min(1)).min(1).max(200),
        historyFallback: z.boolean().optional(),
      }),
    )
    .query(async ({ input }) => {
      const members = await scopedGroupRead(input, async ({ groupInfo }) => {
        const groupCode = BigInt(input.groupCode);
        const local = await groupInfo.getMembersByUids(groupCode, input.uids);
        return input.historyFallback
          ? groupInfo.fillMessageMemberHistory(groupCode, local, input.uids, false)
          : local;
      });
      return members.map(groupMemberToWire);
    }),

  /** Batch-resolve group members by uin (QQ number). Used for group-receipt payer lookup. */
  getGroupMembersByUins: procedure
    .input(
      exportAccountBindingInput.extend({
        groupCode: z.string().min(1),
        uins: z.array(z.string().min(1)).min(1).max(200),
        historyFallback: z.boolean().optional(),
      }),
    )
    .query(async ({ input }) => {
      const members = await scopedGroupRead(input, async ({ groupInfo }) => {
        const groupCode = BigInt(input.groupCode);
        const numbers = input.uins.map((u) => BigInt(u));
        const local = await groupInfo.getMembersByUins(groupCode, numbers);
        return input.historyFallback
          ? groupInfo.fillMessageMemberHistory(groupCode, local, numbers.map(String), true)
          : local;
      });
      return members.map(groupMemberToWire);
    }),

  /**
   * Search ONE group's members by nick / group card / QQ number.
   *
   * The 群资料面板 used to filter only the member pages it had already paged
   * in, so a member on a later page could not be found until every earlier page
   * had been fetched. The match now runs server-side over the whole group, and
   * LIMIT/OFFSET pages the matches for the panel's infinite scroll.
   */
  searchGroupMembers: procedure
    .input(
      exportAccountBindingInput.extend({
        groupCode: z.string().min(1),
        keyword: z.string().trim().min(1),
        limit: z.number().int().min(1).max(200).default(30),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ input }) => {
      const { items, total } = await scopedGroupRead(input, (services) =>
        services.groupInfo.searchMembersInGroup(
          BigInt(input.groupCode),
          input.keyword,
          input.limit,
          input.offset,
        ),
      );
      return { members: items.map(groupMemberToWire), total };
    }),

  /** List groups a specific user belongs to. */
  listUserGroups: procedure
    .input(
      exportAccountBindingInput.extend({
        uid: z.string().min(1),
        limit: z.union([z.number().int().min(1).max(300), z.literal('all')]).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    )
    .query(async ({ input }) => {
      const groups = await scopedGroupRead(input, (services) =>
        services.groupInfo.listUserGroups(input.uid, input.limit ?? 100, input.offset ?? 0),
      );
      return groups.map(groupMemberToWire);
    }),

  getGroupMessageRanking: procedure
    .input(
      z.object({
        groupCode: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
      }),
    )
    .query(async ({ input }) => {
      return requireServices().groupInfo.getGroupMessageRanking(
        BigInt(input.groupCode),
        input.limit ?? 20,
        input.startTime,
        input.endTime,
      );
    }),

  /** 24-hour activity distribution for a group. */
  getGroupActiveHours: procedure
    .input(
      z.object({
        groupCode: z.string().min(1),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
      }),
    )
    .query(async ({ input }) => {
      return requireServices().groupInfo.getGroupActiveHours(
        BigInt(input.groupCode),
        input.startTime,
        input.endTime,
      );
    }),

  /** 分析目录按打开工具时的账号分派，包含名册外的本地记录。 */
  analysisPeerDirectory: procedure
    .input(z.object({ expectedAccountUin: z.string().min(1) }))
    .query(({ input }) =>
      requireExpectedAccount(input.expectedAccountUin).buddyAnalytics.listAnalysisPeers(),
    ),
  analysisGroupDirectory: procedure
    .input(z.object({ expectedAccountUin: z.string().min(1) }))
    .query(({ input }) =>
      requireExpectedAccount(input.expectedAccountUin).groupInfo.listAnalysisGroups(),
    ),
  analysisMemberDirectory: procedure
    .input(
      z.object({
        groupCode: z.string().regex(/^[1-9]\d*$/),
        expectedAccountUin: z.string().min(1),
      }),
    )
    .query(({ input }) =>
      requireExpectedAccount(input.expectedAccountUin).groupInfo.listAnalysisMembers(
        BigInt(input.groupCode),
      ),
    ),

  /** Detailed per-member analytics for a group. */
  getGroupMemberAnalytics: procedure
    .input(
      z
        .object({
          groupCode: z.string().min(1),
          memberUid: z.string(),
          memberUin: z
            .string()
            .regex(/^[1-9]\d*$/)
            .optional(),
        })
        .and(analyticsRangeInput)
        .refine((input) => Boolean(input.memberUid || input.memberUin), '成员身份不能为空。'),
    )
    .query(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).groupInfo.getGroupMemberAnalytics(
        BigInt(input.groupCode),
        input.memberUid,
        input.startTime,
        input.endTime,
        input.memberUin,
        input.messageIds,
      );
    }),

  /** Per-day message counts for a group (drives the contribution heatmap 绿墙). */
  getGroupDailyActivity: procedure
    .input(
      z.object({
        groupCode: z.string().min(1),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
      }),
    )
    .query(async ({ input }) => {
      return requireServices().groupInfo.getGroupDailyActivity(
        BigInt(input.groupCode),
        input.startTime,
        input.endTime,
      );
    }),

  /** Group-wide word cloud (segmented word frequencies, top N). */
  getGroupWordCloud: procedure
    .input(
      z.object({
        groupCode: z.string().min(1),
        limit: z.number().int().min(1).max(400).optional(),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
      }),
    )
    .query(async ({ input }) => {
      return requireServices().groupInfo.getGroupWordCloud(
        BigInt(input.groupCode),
        input.limit ?? 150,
        input.startTime,
        input.endTime,
      );
    }),

  /**
   * 群聊分析的一站式聚合 —— 排行 / 活跃时段 / 每日热力图 / 词云在**一次**表扫描里
   * 全部算完。前端曾经并发拉四个接口，那是同一张表扫四遍；群历史越长这个差距越大。
   */
  getGroupStatsReport: procedure
    .input(
      z
        .object({
          groupCode: z.string().min(1),
          rankingLimit: z.number().int().min(1).max(100).optional(),
          wordLimit: z.number().int().min(1).max(400).optional(),
          recentYear: z.boolean().optional(),
          skipTimeline: z.boolean().optional(),
        })
        .and(analyticsRangeInput),
    )
    .query(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).groupInfo.getGroupStatsReport(BigInt(input.groupCode), {
        rankingLimit: input.rankingLimit,
        wordLimit: input.wordLimit,
        startTime: input.startTime,
        endTime: input.endTime,
        recentYear: input.recentYear,
        skipTimeline: input.skipTimeline,
        messageIds: input.messageIds,
      });
    }),

  /**
   * 入群批次分析：三小时内入群人数达到 max(3, 群总人数 ÷ 20) 就算一个批次。
   * 只读成员表 + 一条按发送者聚合的 SQL，不扫消息正文。
   */
  getGroupJoinBatches: procedure
    .input(z.object({ groupCode: z.string().min(1) }).and(analyticsRangeInput))
    .query(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).groupInfo.getGroupJoinBatches(BigInt(input.groupCode), input);
    }),

  /**
   * 小团体分析：按 5 分钟间隔把群消息切成会话，算两两之间的拉力，返回一张力图。
   * 扫描只读发送者 + 时间（不解码正文）。
   */
  getGroupConversationGraph: procedure
    .input(
      z
        .object({
          groupCode: z.string().min(1),
          windowSeconds: z.number().int().min(30).max(3600).optional(),
          maxEdges: z.number().int().min(20).max(2000).optional(),
        })
        .and(analyticsRangeInput),
    )
    .query(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).groupInfo.getGroupConversationGraph(BigInt(input.groupCode), {
        windowSeconds: input.windowSeconds,
        maxEdges: input.maxEdges,
        messageIds: input.messageIds,
        startTime: input.startTime,
        endTime: input.endTime,
      });
    }),

  /** Full one-on-one (private chat) analytics for a single peer. */
  getBuddyAnalytics: procedure
    .input(
      z
        .object({ peerUid: z.string().min(1), recentYear: z.boolean().optional() })
        .and(analyticsRangeInput),
    )
    .query(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).buddyAnalytics.getBuddyAnalytics(input.peerUid, input);
    }),

  /** Get formatted online status for a user. */
  getOnlineStatus: procedure
    .input(z.object({ uid: z.string().min(1) }))
    .query(async ({ input }) => {
      const status = await requireServices().onlineStatus.getOnlineStatus(input.uid);
      return status ? onlineStatusToWire(status) : null;
    }),

  /** Unified sidebar search — fast categories (conversations / friends / group members). */
  searchQuick: procedure
    .input(
      sidebarSearchBinding.extend({
        keyword: z.string().trim().min(1),
        limit: z.number().int().min(1).max(20).default(3),
        categories: z.array(z.enum(SEARCH_CATEGORIES)).optional(),
        conversationScope: z.enum(['all', 'real', 'virtual', 'guild']).default('all'),
        sources: z.array(z.enum(SEARCH_SOURCES)).optional(),
        includeNamePinyin: z.boolean().optional(),
      }),
    )
    .query(async ({ input }) => {
      return readSidebarSearch(
        input,
        (search) =>
          search.quickSearch(
            input.keyword,
            input.limit,
            input.categories,
            input.conversationScope,
            input.sources,
            input.includeNamePinyin,
          ),
        'interactive',
      );
    }),

  /** Unified sidebar search — slow categories (chat records / files). */
  searchSlow: procedure
    .input(
      sidebarSearchBinding.extend({
        keyword: z.string().trim().min(1),
        limit: z.number().int().min(1).max(20).default(3),
        categories: z.array(z.enum(SEARCH_CATEGORIES)).optional(),
        conversationScope: z.enum(['all', 'real', 'virtual', 'guild']).default('all'),
        sources: z.array(z.enum(SEARCH_SOURCES)).optional(),
        recordFilter: globalRecordFilterInput,
      }),
    )
    .query(async ({ input }) => {
      return readSidebarSearch(
        input,
        (search) =>
          search.slowSearch(
            input.keyword,
            input.limit,
            input.categories,
            input.conversationScope,
            input.sources,
            input.recordFilter,
          ),
        'background',
      );
    }),

  cancelSidebarSearch: procedure.input(sidebarSearchWindowInput).mutation(({ input }) => {
    sidebarSearchWindows.cancel(input);
    return true;
  }),

  /**
   * QQ 自己的「最近搜索」（nt_msg.db 的 search_history 表）——搜索框空着、刚点开
   * 时下拉里显示的那一份，最近搜过的在最前。只读、只有几行。
   */
  searchHistory: procedure
    .input(z.object({ limit: z.number().int().min(1).max(50).default(20) }).default({}))
    .query(async ({ input }) => {
      return requireServices().unifiedSearch.searchHistory(input.limit);
    }),

  /** Full paginated results for a search category (the "more" modal). */
  searchMore: procedure
    .input(
      z.object({
        category: z.enum(SEARCH_CATEGORIES),
        conversationScope: z.enum(['all', 'real', 'virtual', 'guild']).default('all'),
        sources: z.array(z.enum(SEARCH_SOURCES)).optional(),
        keyword: z.string().trim().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(20),
        recordFilter: globalRecordFilterInput,
        ...sidebarSearchBinding.shape,
      }),
    )
    .query(({ input }) =>
      readSidebarSearch(
        input,
        (search) =>
          withDatabaseWorkload('bulk', () =>
            search.moreSearch(
              input.category,
              input.keyword,
              input.offset,
              input.limit,
              input.conversationScope,
              input.sources,
              input.recordFilter,
            ),
          ),
        'interactive',
      ),
    ),

  /** Messages of one conversation matching a keyword (chat-record modal). */
  searchConversationRecords: procedure
    .input(
      z.object({
        source: z.enum(['buddy', 'group']),
        conv: z.string().min(1),
        keyword: z.string().trim().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(20),
        recordFilter: globalRecordFilterInput,
        lookAhead: z.boolean().default(false),
        ...exportAccountBindingInput.shape,
      }),
    )
    .query(async ({ input }) => {
      const { unifiedSearch } = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return unifiedSearch.conversationRecords(
        input.source,
        input.conv,
        input.keyword,
        input.offset,
        input.limit,
        input.recordFilter,
        input.lookAhead,
      );
    }),
  /** Get merged-forward / quote-reply cache for one message. */
  getForwardMessages: procedure
    .input(
      z.object({
        kind: forwardCacheKindInput,
        msgId: z.string().min(1),
        /**
         * Optional server resource id of the merged forward. When the local
         * 40900 cache misses (gap messages are never stored locally), the
         * router falls back to SsoRecvLongMsg over the live QQ connection.
         */
        resId: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      const service = requireServices().forwardMsgs;
      // msgId 未必是真实消息 id —— 乐观渲染的合并转发用的是 `optimistic-<uuid>`
      // 这种本地占位 id（它还没被 QQ 同步回来，库里根本没有这一行）。直接
      // `BigInt()` 会抛「Cannot convert ... to a BigInt」。所以先做安全解析：
      // 不是正整数就当缓存未命中，交给下面的 resId 远程拉取（真发出去的卡片
      // 带服务端签发的 resId，点开就能拉到内容）。
      const msgId = /^\d+$/.test(input.msgId) ? BigInt(input.msgId) : null;
      const records =
        msgId === null || msgId <= 0n ? [] : await service.getLocal(input.kind, msgId);
      if (records.length === 0 && input.resId) {
        // 40900 缓存为空 -> 走协议在线拉取。要求 QQ 在线且未开「完全离线模式」。
        const state = albumAccessState(requireServices());
        if (!state.qqOnline || !state.attachEnabled) {
          throw new Error('QQ 未在线或处于完全离线模式，无法拉取合并转发');
        }
        return withMessageBubbles(
          await service.fetchRemote(input.resId),
          requireServices().dressInstall,
        );
      }
      return withMessageBubbles(records.map(forwardRecordToWire), requireServices().dressInstall);
    }),

  messageRecordDetails: procedure
    .input(
      z
        .union([
          messageRecordIdentityInput.extend({ kind: z.literal('aiAssistant') }),
          messageRecordInput,
        ])
        .and(
          z.object({
            cache: z
              .object({
                format: z.enum(['native', 'protocol']).optional(),
                retained: z.boolean(),
                seq: z
                  .string()
                  .regex(/^-?\d{1,20}$/)
                  .optional(),
              })
              .optional(),
          }),
        ),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      function checkScope() {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号或数据源已切换');
      }
      if (input.cache) {
        if (input.kind === 'aiAssistant') return null;
        const { format, retained, seq } = input.cache;
        const cached = await services.gapHistory.findByMsgId(input.msgId, {
          recalledOnly: retained,
        });
        checkScope();
        if (
          !cached ||
          cached.kind !== input.kind ||
          cached.conv !== input.conv ||
          (format && cached.sourceFormat !== format) ||
          (seq && cached.msgSeq !== seq) ||
          Boolean(cached.recall?.retained) !== retained
        )
          return null;
        return {
          kind: 'cache' as const,
          snapshot: { ...cached, elements: messageElementsToWire(cached.elements) },
          elements: messageElementsToWire(cached.elements),
          cache: [],
          revision: null,
        };
      }
      const result = await services.msgs.messageRecordDetails(input);
      checkScope();
      if (!result) return null;
      const { columns, elements, cache, revision, ...record } = result;
      return {
        kind: 'local' as const,
        ...record,
        columns: Object.fromEntries(
          Object.entries(columns).map(([field, value]) => [
            field,
            value instanceof Uint8Array
              ? {
                  encoding: 'hex' as const,
                  data: Buffer.from(value).toString('hex'),
                  bytes: value.length,
                }
              : typeof value === 'bigint'
                ? value.toString()
                : value,
          ]),
        ),
        elements: elementsToEditable(elements),
        cache: cache.map(forwardRecordToWire),
        revision,
      };
    }),

  editMessageRecord: procedure
    .input(
      messageRecordInput.and(
        z.object({
          revision: z.string().regex(/^[a-f0-9]{64}$/),
          elements: z.array(z.any()),
        }),
      ),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const elements = await services.msgs.editMessageRecord(
        input,
        input.revision,
        elementsFromEditable(input.elements),
        () => {
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services
          )
            throw new Error('账号或数据源已切换');
          assertCurrentAccountWritable(input);
        },
      );
      if (!elements) throw new Error('消息正文已变化或记录已移除，请重新打开详情。');
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return messageElementsToWire(elements);
    }),

  /** Get un-filtered raw elements for one message (for editing). */
  getRawElements: procedure
    .input(z.object({ msgId: z.string().min(1) }))
    .query(async ({ input }) => {
      const result = await requireServices().msgs.getRawElements(BigInt(input.msgId));
      if (!result) return null;
      // Bytes (Node Buffers) → `{ type:'Buffer', data }` so superjson can ship
      // them and the editor can round-trip them; bigints → strings.
      return { kind: result.kind, elements: elementsToEditable(result.elements) };
    }),

  /** Update elements for one message (back-write to 40800). */
  updateElements: procedure
    .input(z.object({ msgId: z.string().min(1), elements: z.array(z.any()) }))
    .mutation(async ({ input }) => {
      // Reverse the editable wire form: `{ type:'Buffer', data }` → Uint8Array.
      const elements = elementsFromEditable(input.elements);
      return requireServices().msgs.updateElements(BigInt(input.msgId), elements);
    }),

  /**
   * Delete one message the way QQ does: rewrite 40011/40012 to (1,1) in place.
   * The row stays in its conversation (rendered under a "deleted" overlay);
   * the original type columns are remembered per account for restore.
   */
  deleteMessage: procedure
    .input(
      z.object({
        msgId: z.string().min(1),
        kind: z.enum(['c2c', 'group']),
        conv: z.string().min(1),
        hideAfterDelete: z.boolean().optional(),
        ...exportAccountBindingInput.shape,
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      if (input.msgId.startsWith('roaming:')) {
        const match = /^roaming:(?:(?:native|protocol):)?([1-9]\d{0,9}):(-?\d{1,20})$/.exec(
          input.msgId,
        );
        if (!match || Number(match[1]) > 0xffffffff) throw new Error('无效的缓存消息身份');
        const rows = await services.gapHistory.cachedForDeletion(
          input.kind,
          input.conv,
          Number(match[1]),
        );
        const message = rows.find(
          (row) =>
            row.kind === input.kind &&
            row.conv === input.conv &&
            // 格式会随缓存补全改变；同会话、序号和消息 ID 才是删除身份。
            row.msgSeq === match[1] &&
            row.msgId === match[2],
        );
        if (!message) throw new Error('这条消息不在当前会话缓存中');
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new DOMException('账号已切换，已停止操作', 'AbortError');
        return services.msgs.deleteCachedSentMessage(message, input.hideAfterDelete ?? false);
      }
      const deleted = await services.msgs.deleteMessage(
        BigInt(input.msgId),
        input.kind,
        input.conv,
        input.hideAfterDelete ?? false,
      );
      if (deleted && input.kind === 'group')
        services.contactDirectory?.prioritizeGroupTimes([input.conv]);
      return deleted;
    }),

  /** Restore a WeQ-deleted message (write the original 40011/40012 back). */
  restoreMessage: procedure
    .input(
      z.object({
        msgId: z.string().min(1),
        kind: z.enum(['c2c', 'group']).optional(),
        conv: z.string().min(1).optional(),
        ...exportAccountBindingInput.shape,
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      if (input.msgId.startsWith('roaming:')) {
        if (!input.kind || !input.conv) throw new Error('恢复缓存消息需要明确的会话目标');
        return services.msgs.restoreCachedSentMessage(input.msgId, input.kind, input.conv);
      }
      const restored = await services.msgs.restoreMessage(BigInt(input.msgId));
      if (restored && input.kind === 'group' && input.conv)
        services.contactDirectory?.prioritizeGroupTimes([input.conv]);
      return restored;
    }),

  /**
   * The msgIds WeQ deleted in one conversation — drives the in-chat translucent
   * overlay without refetching message content.
   */
  deletedMsgIds: procedure
    .input(z.object({ kind: z.enum(['c2c', 'group']), conv: z.string().min(1) }))
    .query(({ input }): string[] => {
      return requireServices().msgs.getDeletedMsgIds(input.kind, input.conv);
    }),

  hiddenDeletedMsgIds: procedure
    .input(z.object({ kind: z.enum(['c2c', 'group']), conv: z.string().min(1) }))
    .query(({ input }): string[] =>
      requireServices().msgs.getHiddenDeletedMsgIds(input.kind, input.conv),
    ),

  messageHistoryPage: procedure
    .input(
      convInput.merge(exportAccountBindingInput.required()).extend({
        record: z.enum(['recalled', 'deleted']),
        limit: z.number().int().min(1).max(80).default(24),
        before: z
          .object({ time: z.number().int(), id: z.string().min(1).max(120), roaming: z.boolean() })
          .optional(),
      }),
    )
    .query(({ input }) =>
      readMessageScope(input, () => readMessageHistoryPage(requireServices(), input)),
    ),

  /**
   * List the WeQ-deleted (restorable) messages of one conversation,
   * newest-first, serialized like any other message page so the renderer can
   * reuse its chat bubbles in the "删除列表" panel.
   */
  deletedMessages: procedure
    .input(z.object({ kind: z.enum(['c2c', 'group']), conv: z.string().min(1) }))
    .query(async ({ input }): Promise<ChatMsgWire[]> => {
      const services = requireServices();
      const msgs = services.msgs;
      const rows = await msgs.getDeletedMessages(input.kind, input.conv);
      const wire: ChatMsgWire[] =
        input.kind === 'group'
          ? (rows as RenderGroupMsg[]).map(groupMsgToWire)
          : (rows as RenderC2cMsg[]).map(c2cMsgToWire);
      const cachedIds = new Set(
        msgs
          .getDeletedMsgIds(input.kind, input.conv)
          .filter((id) => id.startsWith('roaming:'))
          .map((id) => id.replace(/^roaming:(?:native:|protocol:)/, 'roaming:')),
      );
      if (cachedIds.size) {
        const cached = await services.gapHistory.cachedForExport(input.kind, input.conv, true);
        wire.push(
          ...cached
            .filter(
              (row) =>
                row.kind === input.kind &&
                row.conv === input.conv &&
                cachedIds.has(
                  timelineRowKey({ ...row, source: 'roaming' }).replace(
                    /^roaming:(?:native:|protocol:)/,
                    'roaming:',
                  ),
                ),
            )
            .map((row) => ({ ...roamingMsgToWire(row), deletedKind: 'weq' as const })),
        );
      }
      return wire.sort((a, b) => Number(b.sendTime) - Number(a.sendTime));
    }),

  /**
   * List the recalled messages of one conversation (newest-recall-first) — the
   * ones the anti-recall trigger caught and logged. Their original content is
   * intact (the trigger cancelled QQ's recall in place), so they serialize like
   * any other message page, each carrying its `recall` marker (who/when), for
   * the "撤回列表" panel. Empty when anti-recall was never enabled here.
   */
  recalledMessages: procedure
    .input(z.object({ kind: z.enum(['c2c', 'group']), conv: z.string().min(1) }))
    .query(async ({ input }): Promise<ChatMsgWire[]> => {
      const services = requireServices();
      const msgs = services.msgs;
      const rows = await msgs.getRecalledMessages(input.kind, input.conv);
      const wire =
        input.kind === 'group'
          ? (rows as RenderGroupMsg[]).map(groupMsgToWire)
          : (rows as RenderC2cMsg[]).map(c2cMsgToWire);
      const cached = await services.gapHistory.cachedRecalls(input.kind, input.conv);
      return mergeRoamingTimeline(input.kind, wire, cached.map(roamingMsgToWire)).sort(
        (a, b) => (b.recall?.recallTs ?? 0) - (a.recall?.recallTs ?? 0),
      );
    }),

  /**
   * 读本机漫游缓存中 [startSeq, endSeq] 的缺失消息（按 seq 升序，不联网）。
   * 前端打开「缺失消息」弹窗前先探一下缓存：有命中就不强制要求 QQ 在线，
   * 弹窗内直接展示已缓存的部分；其余再由 fetchGapMessages 联网补齐并入库。
   */
  cachedGapMessages: procedure
    .input(
      z
        .object({
          kind: z.enum(['c2c', 'group']),
          conv: z.string().min(1),
          startSeq: z.number().int().min(0),
          endSeq: z.number().int().min(0),
        })
        .merge(exportAccountBindingInput),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const rows = await services.gapHistory.cached(
        input.kind,
        input.conv,
        input.startSeq,
        input.endSeq,
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return rows.map(roamingMsgToWire);
    }),

  roamingBackfill: router({
    list: procedure.query(() => {
      const services = requireServices();
      const access = albumAccessState(services);
      return {
        jobs: services.roamingBackfill.list(),
        activeId: services.roamingBackfill.running(),
        scanning: services.roamingBackfill.scanning(),
        historyVersion: 2,
        supportsImmediateStart: true,
        supportsBackgroundPlanning: true,
        onlineAllowed: access.attachEnabled,
        online: access.qqOnline && access.attachEnabled,
      };
    }),
    plan: procedure
      .input(
        z.object({
          transport: z.literal('sso').default('sso'),
          targets: z
            .array(
              z.object({
                kind: z.enum(['group', 'c2c']),
                conv: z.string().min(1),
                name: z.string().min(1).max(300),
              }),
            )
            .min(1),
          range: z
            .object({
              start: z.number().int().nonnegative().optional(),
              end: z.number().int().nonnegative().optional(),
            })
            .optional(),
          beforeOldest: z.boolean().default(false),
          intervalMs: z.number().int().min(500).max(60000).default(500),
          startImmediately: z.boolean().default(false),
        }),
      )
      .mutation(({ input }) => {
        const services = requireServices();
        const { startImmediately, ...options } = input;
        return startImmediately
          ? services.roamingBackfill.submit(options)
          : services.roamingBackfill.plan(options);
      }),
    start: procedure
      .input(z.object({ id: z.string().uuid(), retryRemaining: z.boolean().default(false) }))
      .mutation(({ input }) =>
        requireServices().roamingBackfill.start(input.id, input.retryRemaining),
      ),
    pause: procedure
      .input(z.object({ id: z.string().uuid() }))
      .mutation(({ input }) => requireServices().roamingBackfill.pause(input.id)),
    cancel: procedure
      .input(z.object({ id: z.string().uuid() }))
      .mutation(({ input }) => requireServices().roamingBackfill.pause(input.id, true)),
  }),

  /**
   * 拉取聊天时间线中缺失的远端消息（按 seq 窗口，含端点）。分页契约：
   * 首次传整个缺口起始（占位条上一条消息的 seq + 1），之后把返回的
   * nextStartSeq 原样作为下一次的 startSeq，每页向更新方向推 30 个 seq，
   * 直到 nextStartSeq 为 null。依赖在线 QQ 发包，离线 / 完全离线模式由服务层
   * 判定并返回 { ok: false, reason: 'offline' }；空窗不停止（QQ 漫游覆盖从
   * 最新向前连续，缺口最旧端可能未覆盖），由调用方决定首屏空窗如何提示。
   * 已拉到的消息会全部写入本机漫游缓存（按账号一个库），下次命中缓存直接返回。
   */
  fetchGapMessages: procedure
    .input(
      z
        .object({
          kind: z.enum(['c2c', 'group']),
          conv: z.string().min(1),
          startSeq: z.number().int().min(0),
          endSeq: z.number().int().min(0),
          cacheOnly: z.boolean().optional(),
          specialMessage: z
            .object({
              type: z.enum(SPECIAL_MESSAGE_KINDS),
              senderUid: z.string(),
              senderUin: z.string(),
              sendTime: z.string().regex(/^[1-9]\d*$/),
            })
            .optional(),
        })
        .merge(exportAccountBindingInput),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const result = await services.gapHistory.fetch(
        input.kind,
        input.conv,
        input.startSeq,
        input.endSeq,
        { specialMessage: input.specialMessage, cacheOnly: input.cacheOnly },
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换');
      return result.ok
        ? {
            ...result,
            messages: withMessageBubbles(
              result.messages.map(roamingMsgToWire),
              requireServices().dressInstall,
            ),
          }
        : result;
    }),

  /**
   * Field descriptors for the compose form — required/optional/type per
   * authorable element kind, derived from the codec Zod schemas.
   */
  composeElementSpecs: procedure.query(() => requireServices().msgs.getComposeSpecs()),

  /**
   * 新增消息用图：打系统文件框选一张**本机图片**，拷进 QQ 的图片缓存，返回可直接插进
   * 消息的 pic 元素。
   *
   * 取代了旧的「从会话已有消息里挑一张图」—— 那条路只能发别人发过的图。图片按 QQ 自己的
   * 规则落成 `nt_data/Pic/<当月>/Ori/<md5>.<ext>`，聊天渲染（`weq-media://pic` 按发送时间
   * + 文件名找图）因此天然认得它。返回的 `sendTime` **必须**原样写进 `insertMessage`，
   * 否则两边月份对不上就找不到图。
   *
   * `sendTime` 用来**锁定月份**：同一条消息里已经选过图时，调用方把上一张的 `sendTime`
   * 传回来，新图就落到同一个月目录里 —— 否则两张图跨了月末月初，消息只有一个时间戳，
   * 必然有一张按月份找不到。
   *
   * 用户在文件框里点取消时返回 null（不是失败）。
   */
  pickComposeImage: procedure
    .input(
      z.object({
        sendTime: z.number().int().positive().optional(),
        path: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireServices();
      const picked =
        (input.path ? pickedBrowserFiles.requirePath(services, input.path) : undefined) ??
        (await getHost().pickFile({
          title: '选择一张图片',
          extensions: [...COMPOSE_IMAGE_EXTENSIONS],
        }));
      if (!picked) return null;
      const staged = await services.composeImage.stage(picked, input.sendTime);
      return {
        sendTime: staged.sendTime,
        element: elementsToEditable(staged.element),
        preview: staged.preview,
      };
    }),

  /**
   * 合并转发（合成聊天记录）发送：打系统文件框选本机媒体给草稿里的媒体段用。
   *
   * 只负责「拿到一个本机绝对路径」—— 媒体在**发送时真实上传**（见 sendForward /
   * send-elements 的 NTV2 上传），所以这里刻意不落任何缓存、不改动文件。用户取消
   * 文件框时返回 null。文件服务器不接受的上传问题在发送时报错。
   */
  pickSendFile: procedure
    .input(z.object({ kind: z.enum(['image', 'record', 'video', 'file']) }))
    .mutation(async ({ input }) => {
      const spec = PICK_SEND_FILE_SPEC[input.kind];
      const picked = await getHost().pickFile({ title: spec.title, extensions: spec.extensions });
      if (!picked) return null;
      // 登记为「可预览」路径：它在上传前不在 nt_data 里，渲染层的本地预览图 /
      // 音频要经 weq-media://localfile 取字节（见 FileResourceService.resolveLocalFile）。
      requireServices().fileResource.trustPath(picked);
      const info = await stat(picked).catch(() => null);
      return { path: picked, fileName: basename(picked), size: info?.size ?? 0 };
    }),

  /**
   * 发「合并转发 / 聊天记录」—— 两步：SsoSendLongMsg 上传拿 resId，再发承载它的卡片。
   *
   * 节点里的媒体（图片 / 语音 / 视频）在**发送时真实上传**：渲染层给的是本机绝对
   * 路径，服务层按目标场景做 NTV2 上传。需要 QQ 在线且未开完全离线模式。
   * `nodes` 的形状见 @weq/service 的 `SendForwardNodeInput`（含嵌套 `innerForward`）。
   */
  sendForward: outgoingProcedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        title: z.string().optional(),
        nodes: z.array(z.any()).min(1),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum();
      return services.messageSend.sendForward({
        peerType: input.peerType,
        targetId: input.targetId,
        ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
        title: input.title,
        nodes: input.nodes as never,
      });
    }),

  /** 转发已经存在的聊天附件；只有明确确认的文件可走下载重传。 */
  forwardChatFiles: outgoingProcedure
    .input(
      browserFileBinding.extend({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        confirmed: z.array(z.string().max(12000)).max(500).default([]),
        content: z.discriminatedUnion('mode', [
          z.object({ mode: z.literal('single'), source: chatFileForwardInput }),
          z.object({
            mode: z.literal('merged'),
            title: z.string().optional(),
            nodes: z.array(z.any()).min(1),
          }),
        ]),
      }),
    )
    .mutation(async ({ input }) => {
      const { expectedAccountUin, expectedAccountConfigId, content } = input;
      const services = requireExpectedAccount(expectedAccountUin, expectedAccountConfigId);
      const pid = services.accountConfig.getRecord()?.qqPid;
      const check = () => {
        if (
          requireExpectedAccount(expectedAccountUin, expectedAccountConfigId) !== services ||
          services.accountConfig.getRecord()?.qqPid !== pid
        )
          throw new Error('账号数据源已切换，已停止转发');
        requireQqOnlineForAlbum(services);
      };
      const task = new ChatFileForward(services, input, new Set(input.confirmed), check);
      try {
        return content.mode === 'single'
          ? await task.sendFile(content.source)
          : await task.sendCard(content.nodes, content.title);
      } finally {
        await task.dispose();
      }
    }),

  /**
   * 戳一戳（OIDB 0xED3_1）：群聊里戳某个成员，或私聊戳对方，会话里留下一条
   * 「戳一戳」灰条。**不是消息**，需要在线且已注入的 QQ 实例发包。
   * `targetId` = 群号 / 私聊对方 QQ 号；`targetUin` 仅群聊里有意义（被戳成员 QQ 号）。
   */
  sendPoke: procedure
    .input(
      resourceSourceInput.extend({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        targetUin: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireResourceSource(input);
      requireQqOnlineForAlbum(services);
      await services.interaction.sendPoke({
        peerType: input.peerType,
        targetId: input.targetId,
        ...(input.targetUin ? { targetUin: input.targetUin } : {}),
      });
      return { ok: true };
    }),

  /**
   * 给某条**群消息**贴 / 撤表情回应（OIDB 0x9082_1/2）。同样需要在线的已读取 QQ 内存。
   * `code` 1–3 位 = QQ 小黄脸 id，更长 = Unicode 码点（协议层按长度自动分 type）。
   */
  setMessageReaction: procedure
    .input(
      resourceSourceInput.extend({
        groupId: z.union([z.string().min(1), z.number().int().positive()]),
        sequence: z.number().int().nonnegative(),
        code: z.string().min(1),
        isSet: z.boolean().default(true),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      const services = requireResourceSource(input);
      await setReactionWithRecent(services, input, () => assertResourceSource(services, input));
      return { ok: true };
    }),

  /**
   * 查某条**群消息**上某个表情的回应人名单（OIDB 0x9083_1，可分页）。
   *
   * 本地 40062 列只有计数（`reactions[]` 的 `setNum`），名单只能实时问服务端，所以
   * 这条需要在线已注入的 QQ；离线 / 风控失败会把错误原样上抛，**不吞成空列表** ——
   * 渲染侧要把它显示成「需要 QQ 在线」而不是「没人贴」。
   *
   * 分页沿用仓库的 cursor 约定：`nextCursor` 是服务端的续传 cookie，为空 / 末页给 null。
   */
  messageReactionUsers: procedure
    .input(
      z.object({
        groupId: z.union([z.string().min(1), z.number().int().positive()]),
        sequence: z.number().int().nonnegative(),
        emojiId: z.string().min(1),
        emojiType: z.number().int().positive().optional(),
        count: z.number().int().positive().max(200).default(30),
        cursor: z.string().default(''),
      }),
    )
    .query(async ({ input }) => {
      requireQqOnlineForAlbum();
      const page = await requireServices().interaction.getMessageReactionUsers({
        groupId: input.groupId,
        sequence: input.sequence,
        emojiId: input.emojiId,
        ...(input.emojiType !== undefined ? { emojiType: input.emojiType } : {}),
        count: input.count,
        ...(input.cursor ? { cookie: input.cursor } : {}),
      });
      return {
        items: page.users,
        nextCursor: page.isLast || !page.cookie ? null : page.cookie,
      };
    }),

  /**
   * 撤回一条消息（SsoGroupRecallMsg / SsoC2CRecallMsg）。
   *
   * 权限（2 分钟窗口 / 群主管理员越级）由服务端判定，这里只要求在线已注入的 QQ。
   * 不修改 QQ 原库；受保护的 WeQ 发送缓存等服务端确认成功后单独保留原文。
   */
  recallMessage: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        kind: z.enum(['c2c', 'group']),
        conv: z.string().min(1),
        sequence: z.number().int().safe().positive(),
        random: z.number().int().nonnegative().optional(),
        timestamp: z.number().int().nonnegative().optional(),
        clientSequence: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const params = {
        kind: input.kind,
        conv: input.conv,
        sequence: input.sequence,
        ...(input.random !== undefined ? { random: input.random } : {}),
        ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
        ...(input.clientSequence !== undefined ? { clientSequence: input.clientSequence } : {}),
      };
      const session = getAppContext().account;
      const send = () => {
        if (getAppContext().services !== services || getAppContext().account !== session) {
          throw new Error('账号或数据源已切换，已停止撤回');
        }
        return services.groupModeration.recallMessage(params);
      };
      if (services.antiRecall.protects(input.kind, input.conv)) {
        const recalled = await services.gapHistory.withSelfRecallProtection(params, send);
        if (
          recalled &&
          session &&
          getAppContext().services === services &&
          getAppContext().account === session
        ) {
          dbEventBus.emit('roaming', {
            session,
            kind: input.kind,
            conv: input.conv,
            messages: [recalled],
          } satisfies RoamingCacheChange);
        }
      } else {
        await send();
      }
      return { ok: true };
    }),

  /** 设置群成员群名片（0x8FC_3）。给自己改 = 改自己的群昵称。 */
  setGroupMemberCard: procedure
    .input(
      z.object({
        groupId: z.union([z.string().min(1), z.number().int().positive()]),
        targetUid: z.string().min(1),
        card: z.string(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      await requireServices().groupModeration.setMemberCard({
        groupId: input.groupId,
        targetUid: input.targetUid,
        card: input.card,
      });
      return { ok: true };
    }),

  /** 踢出群成员（0x8A0_1，群主 / 管理员）。 */
  kickGroupMember: procedure
    .input(
      z.object({
        groupId: z.union([z.string().min(1), z.number().int().positive()]),
        targetUid: z.string().min(1),
        reject: z.boolean().optional(),
        reason: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      await requireServices().groupModeration.kickMember({
        groupId: input.groupId,
        targetUid: input.targetUid,
        ...(input.reject !== undefined ? { reject: input.reject } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      });
      return { ok: true };
    }),

  /** 禁言群成员（0x1253_1，群主 / 管理员）。duration 秒，0 = 解除禁言。 */
  muteGroupMember: procedure
    .input(
      z.object({
        groupId: z.union([z.string().min(1), z.number().int().positive()]),
        targetUid: z.string().min(1),
        duration: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      await requireServices().groupModeration.muteMember({
        groupId: input.groupId,
        targetUid: input.targetUid,
        duration: input.duration,
      });
      return { ok: true };
    }),

  /** 设置 / 取消群管理员（0x1096_1，仅群主）。 */
  setGroupAdmin: procedure
    .input(
      exportAccountBindingInput.extend({
        groupId: z.union([z.string().min(1), z.number().int().positive()]),
        targetUid: z.string().min(1),
        enable: z.boolean(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const groupId = Number(input.groupId);
      try {
        await services.groupModeration.setAdmin({
          groupId: input.groupId,
          targetUid: input.targetUid,
          enable: input.enable,
        });
      } catch (error) {
        if (
          !input.enable ||
          !(error instanceof Error) ||
          !/\bOIDB error 120101004:|\bERR_ADMIN_NUM_LIMIT\b/.test(error.message)
        )
          throw error;
        const members = await scopedGroupRead(input, async (current) =>
          current === services ? current.groupInfo.syncMemberRoles(groupId, true) : undefined,
        ).catch(() => undefined);
        return {
          ok: false as const,
          adminCount: members?.filter((member) => member.permission === 2).length ?? null,
        };
      }
      const readRole = async () => {
        const members = await services.groupInfo.syncMemberRoles(groupId, true);
        const target = members?.find(
          (member) => member.uid === input.targetUid.trim() && member.uin > 0,
        );
        if (!target) return false;
        return input.enable
          ? target.permission === 2
          : target.permission === 0 || target.permission === 4;
      };
      let roleSynced = await readRole().catch(() => null);
      if (roleSynced === false && getAppContext().services === services) {
        // 服务端写入回执可能先于成员名单更新；仅重读一次。
        await delay(800);
        if (getAppContext().services === services) roleSynced = await readRole().catch(() => null);
      }
      return { ok: true as const, roleSynced: roleSynced === true };
    }),

  /**
   * Insert a brand-new message into a conversation (c2c peer uid or group code).
   * `elements` is the authored array in editable wire form (bytes as
   * `{ type:'Buffer', data }`); it is byte-decoded here and validated in the
   * service. Returns the new `{ msgId, msgSeq }` as strings, or null if the
   * conversation had no message to clone as a template.
   */
  insertMessage: procedure
    .input(
      z.object({
        kind: z.enum(['c2c', 'group']),
        conv: z.string().min(1),
        senderUid: z.string().min(1),
        senderUin: z.string().min(1),
        elements: z.array(z.any()).min(1),
        sendTime: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const elements = elementsFromEditable(input.elements);
      const svc = requireServices().msgs;
      const payload = {
        senderUid: input.senderUid,
        senderUin: input.senderUin,
        elements,
        sendTime: input.sendTime,
      };
      const res =
        input.kind === 'group'
          ? await svc.insertGroupMessage(input.conv, payload)
          : await svc.insertC2cMessage(input.conv, payload);
      if (!res) return null;
      return { msgId: res.msgId.toString(), msgSeq: res.msgSeq.toString() };
    }),

  /** Committed cache rows, scoped to this exact account session; no unread writes. */
  onRoamingMessages: procedure
    .input(exportAccountBindingInput.optional())
    .subscription(({ input }) => {
      const services = requireExpectedAccount(
        input?.expectedAccountUin,
        input?.expectedAccountConfigId,
      );
      const session = getAppContext().account;
      return observable<{
        kind: 'group' | 'c2c';
        conv: string;
        messages: ChatMsgWire[];
        live?: true;
        livePeer?: QqLivePeer;
        recallPatch?: true;
      }>((emit) => {
        const handler = (change: RoamingCacheChange) => {
          if (
            change.session !== session ||
            getAppContext().account !== session ||
            getAppContext().services !== services
          )
            return;
          emit.next({
            kind: change.kind,
            conv: change.conv,
            live: change.live,
            livePeer: change.livePeer,
            recallPatch: change.recallPatch,
            messages: withMessageBubbles(
              change.messages.map(roamingMsgToWire),
              services.dressInstall,
            ),
          });
        };
        dbEventBus.on('roaming', handler);
        return () => {
          dbEventBus.off('roaming', handler);
        };
      });
    }),

  onProxyGroupReactions: procedure
    .input(
      exportAccountBindingInput.required().extend({ group: z.string().regex(/^[1-9]\d{0,15}$/) }),
    )
    .subscription(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return observable<GroupReactionStates>((emit) =>
        services.proxyReactions?.subscribe(input.group, (rows) => {
          if (getAppContext().services === services) emit.next(rows);
        }),
      );
    }),

  /** Live DB-change ping; the renderer re-reads its original message window. */
  onDbChanged: procedure.input(exportAccountBindingInput.optional()).subscription(({ input }) => {
    const services = input
      ? requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId)
      : null;
    return observable<MessageDbNotice>((emit) => {
      const handler = (notice: MessageDbNotice): void => {
        if (services && getAppContext().services !== services) return;
        emit.next(notice);
      };
      dbEventBus.on('changed', handler);
      return () => {
        dbEventBus.off('changed', handler);
      };
    });
  }),

  /** 仅通知小表内容变化时推送；每次接入校准一次，覆盖断线期间的变化。 */
  onContactNoticesChanged: procedure.input(exportAccountBindingInput).subscription(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    const session = getAppContext().account;
    return observable<{ kind: 'friend' | 'group' }>((emit) => {
      const handler = (change: { session: typeof session; kind: 'friend' | 'group' }) => {
        if (change.session === session && getAppContext().services === services)
          emit.next({ kind: change.kind });
      };
      dbEventBus.on('contact-notices-changed', handler);
      emit.next({ kind: 'friend' });
      emit.next({ kind: 'group' });
      return () => dbEventBus.off('contact-notices-changed', handler);
    });
  }),

  /** 同账号 QQ 代理解析出的业务推送与断线事件。 */
  onQqLiveBusiness: procedure.input(exportAccountBindingInput).subscription(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    const session = getAppContext().account;
    return observable<QqLiveBusinessBatch>((emit) => {
      const handler = (source: unknown, batch: QqLiveBusinessBatch) => {
        if (source === session && getAppContext().services === services) emit.next(batch);
      };
      dbEventBus.on('qq-live-business', handler);
      return () => dbEventBus.off('qq-live-business', handler);
    });
  }),

  /** 群成员、名片、角色与群资料所在的群资料库发生变化。 */
  onGroupInfoChanged: procedure.input(exportAccountBindingInput).subscription(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    return observable<GroupInfoChange>((emit) => {
      const handler = (change: GroupInfoChange): void => {
        if (getAppContext().services === services) emit.next(change);
      };
      dbEventBus.on('group-info-changed', handler);
      return () => dbEventBus.off('group-info-changed', handler);
    });
  }),

  /** 本地未读差分已落地后立即通知目标，避免红点依赖全会话扫描。 */
  onUnreadChanged: procedure.input(exportAccountBindingInput).subscription(({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    const uin = String(getAppContext().account?.context.uin ?? '');
    const configId = services.accountConfig.getRecord()?.configId;
    return observable<Array<{ chatType: number; uid: string }>>((emit) => {
      const publish = (targets: Array<{ chatType: number; uid: string }>): void => {
        const ctx = getAppContext();
        if (
          ctx.services !== services ||
          String(ctx.account?.context.uin ?? '') !== uin ||
          services.accountConfig.getRecord()?.configId !== configId
        )
          return;
        emit.next([
          ...new Map(
            targets.map((target) => [`${target.chatType}:${target.uid}`, target]),
          ).values(),
        ]);
      };
      const stopCounts = services.unreadInfo.onCountsChanged(publish);
      return () => {
        stopCounts();
      };
    });
  }),

  /** Incoming notices use a shared identity while a proxy message awaits its local row. */
  onNewMessages: procedure.subscription(() => {
    return observable<NewMessagesWire>((emit) => {
      const publish = (messages: NewMessagesWire['messages'], observedAt: number) => {
        if (!messages.length) return;
        const context = getAppContext();
        emit.next({
          messages,
          observedAt,
          accountUin: context.account?.context.uin,
          configId: context.services?.accountConfig.getRecord()?.configId,
        });
      };
      const handler = (change: NewMessages, confirmed?: ReadonlySet<object>): void => {
        const messages: NewMessagesWire['messages'] = [
          ...change.c2c.map((m) => {
            const row = c2cMsgToWire({ ...m, elements: toObservedRenderElements(m.elements) });
            return confirmed?.has(m) ? { ...row, noticeIdentity: proxyNoticeIdentity(row) } : row;
          }),
          ...change.group.map((m) => {
            const row = groupMsgToWire({ ...m, elements: toObservedRenderElements(m.elements) });
            return {
              ...row,
              noticeIdentity: confirmed?.has(m) ? proxyNoticeIdentity(row) : undefined,
              groupKeyword: matchLiveGroupKeyword(m) ? (true as const) : undefined,
            };
          }),
        ];
        publish(messages, change.file.at);
      };
      const live = (batch: LiveMessageNoticeBatch) => {
        const context = getAppContext();
        if (
          context.account !== batch.session ||
          !context.services?.accountConfig.getRecord()?.configId
        )
          return;
        const messages: NewMessagesWire['messages'] = [];
        for (const { row, groupKeyword } of batch.messages) {
          const wire = roamingMsgToWire(row);
          const noticeIdentity = proxyNoticeIdentity(wire);
          if (!noticeIdentity) continue;
          messages.push({
            ...wire,
            source: undefined,
            live: true,
            noticeIdentity,
            keywordChecked: groupKeyword === undefined ? undefined : true,
            groupKeyword: groupKeyword ? true : undefined,
          });
        }
        publish(messages, batch.observedAt);
      };
      dbEventBus.on('new', handler);
      dbEventBus.on('live-message-notice', live);
      return () => {
        dbEventBus.off('new', handler);
        dbEventBus.off('live-message-notice', live);
      };
    });
  }),

  /** Live prerequisites for group album list/media/export. */
  getGroupAlbumAccessState: procedure.query(async () => {
    const services = requireServices();
    const record = services.accountConfig.getRecord();
    const session = record?.session;
    const access = albumAccessState(services);
    const needsMemoryRead = Boolean(
      record?.qqPid && (session?.pid !== record.qqPid || !isCompleteSessionMaterial(session)),
    );
    // 只查询原生登记表，不读内存或发包；配置写盘可能早于原生登记完成。
    const ssoReady = Boolean(
      access.qqOnline &&
        access.attachEnabled &&
        !needsMemoryRead &&
        record?.qqPid &&
        record.uid &&
        record.guid &&
        (await getAppContext().platform?.native.ntHelper.hasSsoSession(record.qqPid)),
    );
    if (getAppContext().services !== services) throw new Error('账号已切换，请重新检查在线状态。');
    const attachEnabled = fullModeAllowed(getAppContext());
    const voiceOnlineBackendReady =
      Boolean(getAppContext().platform) &&
      (probeCaptureBackend().available ||
        Boolean(record?.uin && (await onlineTranscriber.canUseQqSync(record.uin))));
    return {
      ...access,
      attachEnabled,
      hasUid: Boolean(record?.uid),
      needsMemoryRead,
      ssoReady: attachEnabled && ssoReady,
      voiceOnlineAvailable: Boolean(access.qqOnline && attachEnabled && voiceOnlineBackendReady),
      credentialsPending: getAppContext().onlineCredentialsPending(),
      credentialsIssue: getAppContext().onlineCredentialsIssue(),
    };
  }),

  /** 凭据登记完成后立即重查能力；不等待 rkey 等网络请求或前端轮询。 */
  onOnlineCredentialsReady: procedure.subscription(() => {
    const services = requireServices();
    return observable<{ at: number }>((emit) => {
      const handler = (event: { at: number }): void => {
        if (getAppContext().services === services) emit.next(event);
      };
      accountEventBus.on('onlineCredentialsReady', handler);
      // 覆盖凭据在订阅建立前已就绪、或 Web 重连期间错过通知的情况。
      handler({ at: Date.now() });
      return () => accountEventBus.off('onlineCredentialsReady', handler);
    });
  }),

  /**
   * 会员身份快照被后台刷新了（`VipBadgeService` 拉到新数据后推一次）。
   *
   * 与 {@link onOnlineCredentialsReady} 同款：建立订阅时补发一次，覆盖「刷新
   * 早于渲染层挂载」；按 services 身份过滤，不把上一个账号的推送串过来。
   */
  onVipChanged: procedure.subscription(() => {
    const services = requireServices();
    return observable<{ at: number }>((emit) => {
      const handler = (event: { at: number }): void => {
        if (getAppContext().services === services) emit.next(event);
      };
      accountEventBus.on('vipChanged', handler);
      handler({ at: Date.now() });
      return () => accountEventBus.off('vipChanged', handler);
    });
  }),

  /** 聊天图片识别先复用缓存，新识别按全局偏好回退。 */
  ocrChatImage: procedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        fileToken: z.string().min(1),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        md5: z.string().optional(),
        fileSize: z.number().int().nonnegative().optional(),
        /** 灯箱正在显示的图片地址（本地模型那条腿取图用）。 */
        src: z.string().optional(),
        originalSrc: z.string().optional(),
        refresh: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }): Promise<ChatOcrLightboxResult> => {
      const services = requireServices();
      const local = resolveLocalOcrModel();
      const online = canOcrOnline(services);
      // 第一次识别可直接复用导出或 MCP 的结果；「重新识别」明确跳过旧结果。
      const cacheKey = input.md5 ? ocrResultCache().keyFor(input.md5) : null;
      if (cacheKey && !input.refresh) {
        const hit = await ocrResultCache()
          .getText(cacheKey)
          .catch(() => null);
        if (hit) {
          return {
            status: 'succ',
            srcLang: hit.lang ?? (hit.source === 'local' ? 'local' : 'zh'),
            blocks: hit.blocks ?? [],
            imageWidth: hit.frame.width,
            imageHeight: hit.frame.height,
            sessionId: '',
            source: hit.source,
            ...(hit.modelId ? { modelId: hit.modelId } : {}),
            ...(hit.elapsedMs !== undefined ? { elapsedMs: hit.elapsedMs } : {}),
            cached: true as const,
          };
        }
      }
      if (!online && !local) {
        // 平台能力优先：没有引擎的机器（如 macOS Intel）只能走在线，别劝人家去下模型。
        throw new Error(
          localOcrBlocker() ??
            '识别文字需要在线 QQ，或先在「设置 → 模型与识别 → 图片识别」里下好本地识别模型。',
        );
      }

      const recognizeOnline = async () => {
        const result = await services.chatImageOcr.recognize(input);
        await cacheOcrText(input.md5, 'oidb', {
          text: result.blocks.map((block) => block.text).join('\n'),
          blocks: result.blocks,
          imageWidth: result.imageWidth,
          imageHeight: result.imageHeight,
          lang: result.srcLang,
          variant: 'original',
        });
        return { ...result, source: 'oidb' as const };
      };
      const recognizeLocal = async (model: NonNullable<typeof local>) => {
        const result = await recognizeOcrLocally(input, model, services);
        await cacheOcrText(input.md5, `local:${result.modelId}`, {
          text: result.blocks.map((block) => block.text).join('\n'),
          blocks: result.blocks,
          imageWidth: result.imageWidth,
          imageHeight: result.imageHeight,
          modelId: result.modelId,
          elapsedMs: result.elapsedMs,
        });
        return result;
      };
      const priority = requireBootstrap().userConfig.getSetting('ocr').priority;
      const order = priority === 'local' ? (['local', 'qq'] as const) : (['qq', 'local'] as const);
      const errors = [];
      for (const source of order) {
        try {
          if (source === 'qq' && online) return await recognizeOnline();
          if (source === 'local' && local) return await recognizeLocal(local);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push(`${source === 'qq' ? 'QQ 在线' : '本地模型'}：${message}`);
        }
      }
      throw new Error(errors.join('。') || '文字识别失败，请稍后重试。');
    }),

  /**
   * 结果缓存里有没有这张图（灯箱的 OCR 按钮门禁用）。
   *
   * 「QQ 离线 + 没下本地模型 + 服务端副本已过期」的图本来只能置灰，但只要**以前**识别过
   * （灯箱、导出、MCP 哪一条都算），结果就还在本机 —— 这时按钮照样能点，直接给缓存。
   */
  ocrCacheLookup: procedure.input(z.object({ md5: z.string().min(1) })).query(async ({ input }) => {
    const cache = ocrResultCache();
    const key = cache.keyFor(input.md5);
    if (!key)
      return { hit: false, source: null as 'oidb' | 'local' | null, at: null as number | null };
    const hit = await cache.getText(key).catch(() => null);
    return hit
      ? { hit: true, source: hit.source, at: hit.at }
      : { hit: false, source: null as 'oidb' | 'local' | null, at: null as number | null };
  }),

  /** 预览触发的静默自动 OCR：不弹窗、不阻塞，按全局自动 OCR 配置入队并写入共享缓存。 */
  ocrChatImageAuto: procedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        fileToken: z.string().min(1),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        md5: z.string().optional(),
        fileSize: z.number().int().nonnegative().optional(),
        expiresAt: z.number().int().nonnegative().optional(),
        isSticker: z.boolean().optional(),
        src: z.string().optional(),
        originalSrc: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      requireServices();
      let fileName: string | undefined;
      let sendTimeMs: number | undefined;
      const rawSrc = input.originalSrc ?? input.src;
      if (rawSrc) {
        const { toProtocolAssetUrl } = await import('../../protocol_asset_url');
        const raw = toProtocolAssetUrl(rawSrc);
        const url = raw ? URL.parse(raw) : null;
        if (url?.protocol === 'weq-media:' && url.hostname === 'pic') {
          const name = url.searchParams.get('name')?.trim();
          if (name) fileName = name;
          const tMs = Number(url.searchParams.get('t') ?? '0');
          if (Number.isFinite(tMs) && tMs > 0) sendTimeMs = tMs;
        }
      }
      const queued = autoOcrController.enqueuePreview({
        peerType: input.peerType,
        fileToken: input.fileToken,
        width: input.width,
        height: input.height,
        md5: input.md5,
        fileName,
        fileSize: input.fileSize,
        expiresAt: input.expiresAt,
        isSticker: input.isSticker,
        sendTimeMs,
      });
      return { queued };
    }),

  // ---- 加入交流群引导（分享码 → authKey → 入群申请 / 深链接 / 浏览器） ----

  isProjectGroupJoined: procedure
    .input(exportAccountBindingInput.required())
    .query(({ input }) => scopedGroupRead(input, isProjectGroupJoined)),

  /**
   * 在线转写（语音转文字，QQ 服务端 ASR）是否已 arm。
   *
   * 导出灯箱点「开启在线转录」时 arm：起一个网卡抓包会话（Linux 走提权子进程，
   * Windows 检查 Npcap），导出转录阶段据此发 `pttTrans` 请求并归集异步 push。
   */
  onlineTranscribeStatus: procedure.query(() => {
    const uin = onlineTranscriber.armedUin();
    const armed =
      onlineTranscriber.isArmed() && uin === String(getAppContext().account?.context.uin);
    return { armed, uin: armed ? uin : null };
  }),

  /**
   * arm 在线转写抓包会话。前置：QQ 在线 + 未开启完全离线模式（attach 总控）+ 抓包
   * 后端可用（Windows 缺 Npcap 会抛引导文案）。失败原样抛出给前端展示。
   */
  onlineTranscribeArm: procedure
    .input(z.object({ uin: z.string().min(1).optional() }).optional())
    .mutation(async ({ input }) => {
      const services = requireServices();
      const state = albumAccessState(services);
      if (!state.qqOnline) throw new Error('需要先登录该账号的 QQ 客户端。');
      if (!state.attachEnabled) {
        throw new Error('已开启完全离线模式（自动读取 QQ 内存 已关闭），无法开启在线转写。');
      }
      const uin = services.accountConfig.getRecord()?.uin;
      if (!uin || (input?.uin && input.uin !== uin))
        throw new Error('账号已切换，请重新开启在线转写。');
      const checkAccount = () => {
        if (getAppContext().services !== services)
          throw new Error('账号已切换，请重新开启在线转写。');
      };
      return { ok: true, ...(await onlineTranscriber.arm(uin, checkAccount)) };
    }),

  /** 停掉在线转写的抓包会话（导出结束 / 关闭开关时调用，幂等）。 */
  onlineTranscribeDisarm: procedure.mutation(async () => {
    const uin = requireServices().accountConfig.getRecord()?.uin;
    if (uin) await onlineTranscriber.disarm(uin);
    return { ok: true };
  }),

  /**
   * 发消息主链路：一条消息的元素数组。
   *
   * 文本 / @ / 表情 / 超级表情 / 商城表情 / 引用 / 互动表情 / 弹射表情，以及
   * **图片 / 语音 / 视频**（媒体元素在服务层真实上传 NTV2）都走这里。
   * 元素形状见 @weq/service 的 `SendElement`：媒体元素的 `source` 是本机绝对路径
   * （优先）或字节（剪贴板等无路径来源）。字节以 `{ type:'Buffer', data }` 过 IPC，
   * 这里用 `elementsFromEditable` 还原成 Uint8Array。
   *
   * `tempGroupCode` 只在「群里发起的临时会话」里给（会话行的 60001 来源群号）：给了
   * 就走 `routingHead.grpTmp` 而不是 c2c —— 见 `MessageSendService` 的 `GroupTempSource`。
   */
  prepareChatFont: procedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1).optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const font = await services.messageSend.prepareChatFont(input);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换，已停止发送');
      return font;
    }),

  /** 回读前的装扮快照；字体与发送请求共用原值，气泡先使用账号配置。 */
  prepareChatDecoration: procedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1).optional(),
        hasText: z.boolean(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const decoration = await services.messageSend.prepareChatDecoration(input);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换，已停止发送');
      return decoration;
    }),

  sendElements: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        transferId: transferIdInput,
        random: z.number().int().positive().max(0x7fff_ffff).optional(),
        tempGroupCode: tempGroupCodeInput,
        elements: z.array(z.any()).min(1),
        dress: z.any().optional(),
        preparedChatFont: z
          .object({
            fontId: z.number().int().nonnegative().max(0xffff),
            fontId2Raw: z.number().int().positive().max(0xffff_ffff),
            fontSizeRaw: z.literal(2000).optional(),
          })
          .refine(
            (font) =>
              font.fontId ===
                (((font.fontId2Raw & 0xff) << 8) | ((font.fontId2Raw >>> 8) & 0xff)) &&
              (font.fontId > 0 || font.fontSizeRaw === 2000 || font.fontId2Raw >>> 24 === 1) &&
              !(font.fontSizeRaw === 2000 && font.fontId2Raw >>> 24 === 1),
          )
          .nullable()
          .optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const configId = services.accountConfig.getRecord()?.configId;
      const checkCurrent = (): void => {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services ||
          services.accountConfig.getRecord()?.configId !== configId
        )
          throw new Error('账号数据源已切换，已停止发送');
        requireQqOnlineForAlbum(services);
      };
      const elements = await prepareFavoriteEmojiElements(
        elementsFromEditable(input.elements) as unknown[],
        {
          listRows: () => services.emoji.listFavEmojiRows(),
          resolveFile: (...args) => services.customEmoji.resolveFile(...args),
          resolveCachedFavorite: (file) => services.emoji.resolveCachedFavorite(file),
          checkCurrent,
        },
      );
      checkCurrent();
      return observeUpload(services, input.transferId, (update) =>
        services.messageSend.sendElements({
          peerType: input.peerType,
          targetId: input.targetId,
          ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
          elements: elements as never,
          random: input.random,
          isStagedSource: (path) => pickedBrowserFiles.ownsCompletePath(services, path),
          ...(input.preparedChatFont !== undefined
            ? { preparedChatFont: input.preparedChatFont }
            : {}),
          ...(input.dress ? { dress: input.dress as never } : {}),
          ...(input.transferId
            ? {
                beforeSend: checkCurrent,
                onUploadProgress: ({ index, count, received, total }) =>
                  update({
                    phase: 'upload',
                    ...(count === 1 ? { received, total } : { processed: index, items: count }),
                  }),
                onUploaded: () => update({ phase: 'confirming' }),
              }
            : {}),
        }),
      );
    }),

  browserFileStart: procedure
    .input(browserFileBinding.extend({ size: z.number().int().min(1).max(BROWSER_FILE_MAX_BYTES) }))
    .mutation(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      return browserFiles.start(services, input.size);
    }),
  browserFileResume: procedure
    .input(resumeBrowserFileInput)
    .mutation(({ input }) => resumeBrowserUpload(browserFiles, input)),
  browserFileChunk: procedure
    .input(
      browserFileBinding.extend({
        uploadId: z.string().uuid(),
        offset: z.number().int().nonnegative(),
        base64: z
          .string()
          .min(1)
          .max(Math.ceil(BROWSER_FILE_CHUNK_BYTES / 3) * 4),
      }),
    )
    .mutation(({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const bytes = Buffer.from(input.base64, 'base64');
      if (bytes.toString('base64') !== input.base64) throw new Error('附件分段编码无效');
      return browserFiles.append(services, input.uploadId, input.offset, bytes);
    }),
  browserFileDiscard: procedure
    .input(browserFileBinding.extend({ uploadId: z.string().uuid() }))
    .mutation(({ input }) =>
      browserFiles.discard(
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId),
        input.uploadId,
      ),
    ),

  /** 桌面文件走原路径；浏览器附件使用已完整接收、绑定当前账号的暂存句柄。 */
  sendFile: outgoingProcedure
    .input(
      z
        .object({
          peerType: z.enum(['c2c', 'group']),
          targetId: z.string().min(1),
          tempGroupCode: tempGroupCodeInput,
          expectedAccountUin: z.string().min(1).optional(),
          expectedAccountConfigId: z.string().min(1).optional(),
          transferId: transferIdInput,
          path: z.string().min(1).optional(),
          uploadId: z.string().uuid().optional(),
          fileName: z.string().min(1).optional(),
          folderId: z.string().optional(),
        })
        .refine((input) => Boolean(input.path) !== Boolean(input.uploadId), '请选择一个文件来源')
        .refine(
          (input) =>
            !input.uploadId || Boolean(input.expectedAccountUin && input.expectedAccountConfigId),
          '浏览器附件必须绑定账号',
        ),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const sourceConfigId = services.accountConfig.getRecord()?.configId;
      const sourcePid = services.accountConfig.getRecord()?.qqPid;
      const path = input.uploadId
        ? await browserFiles.consume(services, input.uploadId)
        : input.path!;
      const managed =
        Boolean(input.uploadId) || pickedBrowserFiles.ownsCompletePath(services, path);
      const staged = managed
        ? await services.mediaDownload.sentMedia?.stage(path, true).catch((error: unknown) => {
            console.warn('[发送附件] 保留宿主暂存失败', error);
          })
        : undefined;
      let retainedForRetry = false;
      try {
        const host = input.uploadId ? null : getHost();
        const keepSource =
          host?.canReveal && !host.remoteClient && !pickedBrowserFiles.hasPath(path.trim());
        const outcome = await observeUpload(services, input.transferId, (update) =>
          services.messageSend.sendFile({
            peerType: input.peerType,
            targetId: input.targetId,
            ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
            path: staged?.path ?? path,
            rememberLocalPath: Boolean(keepSource),
            ...(input.fileName ? { fileName: input.fileName } : {}),
            ...(input.folderId ? { folderId: input.folderId } : {}),
            ...(input.transferId
              ? {
                  onProgress: (received, total) => update({ phase: 'upload', received, total }),
                  onUploaded: () => update({ phase: 'confirming' }),
                }
              : {}),
            beforeSend: () => {
              if (
                requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
                  services ||
                services.accountConfig.getRecord()?.configId !== sourceConfigId ||
                services.accountConfig.getRecord()?.qqPid !== sourcePid
              )
                throw new Error('账号数据源已切换，已停止发送文件');
              requireQqOnlineForAlbum(services);
            },
          }),
        );
        if (outcome.ok && staged)
          await staged
            .publish('file', outcome.md5Hex, [outcome.fileId], outcome.fileName)
            .catch((error: unknown) => {
              console.warn('[发送附件] 已发缓存写入失败', error);
            });
        if (outcome.ok && keepSource)
          services.fileResource.rememberSentFile(
            outcome.fileId,
            outcome.fileName,
            outcome.fileSize,
            path.trim(),
          );
        if (!outcome.ok && input.uploadId && (outcome.scene === 'group' || outcome.result)) {
          try {
            await browserFiles.releaseRejected(services, input.uploadId);
            retainedForRetry = true;
          } catch (error) {
            console.warn('[发送附件] 保留重试暂存失败', error);
          }
        }
        return outcome;
      } finally {
        await staged?.discard();
        if (input.uploadId && !retainedForRetry)
          await browserFiles.discard(services, input.uploadId, true).catch((error: unknown) => {
            console.warn('[发送附件] 暂存回收失败', error);
          });
      }
    }),

  /**
   * 发语音（录制 / 本机 TTS）。
   *
   * 渲染层录的是 webm/opus，浏览器能解但不是 QQ 要的 SILK；主进程的 `encodeFileToSilk`
   * 只认 WAV / SILK。所以渲染层先用 WebAudio 把录音解成 24 kHz WAV（见 composerSend 的
   * `decodeRecordingToWav`），这里再把这份 WAV 落成临时文件、转 SILK、连同真实波形发送。
   *
   * `wav` 是 IPC 安全的 `{ type:'Buffer', data }` 盒子（`elementsFromEditable` 还原）。
   *
   * `tempGroupCode` 同 `sendElements`：群临时会话里给来源群号，走 grpTmp 路由。
   */
  sendVoice: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        wav: z.any(),
        random: z.number().int().positive().max(0x7fff_ffff).optional(),
        durationSec: z.number().min(0).max(3600).optional(),
        fileName: z.string().min(1).optional(),
        /** 变声标记（协议已实现的 `extBizInfo.ptt.changeVoice`）。 */
        voiceChanged: z.boolean().optional(),
        voiceTranscript: z.string().max(200).optional(),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const wav = elementsFromEditable(input.wav) as Uint8Array;
      if (!(wav instanceof Uint8Array) || wav.byteLength === 0) {
        throw new Error('语音数据为空，无法发送。');
      }
      // 临时文件：`encodeFileToSilk` 按路径读；放系统临时目录，转完即删。
      const tempPath = join(tmpdir(), `weq-voice-${randomUUID()}.wav`);
      await writeFile(tempPath, wav);
      try {
        // 动态 import：voice.ts 依赖 app_context，静态引入会把 wasm 拉进启动路径。
        const { encodeFileToSilk } = await import('../../voice');
        const silk = await encodeFileToSilk(tempPath);
        if (requireServices() !== services) throw new Error('账号已切换，未发送语音。');
        const outcome = await services.messageSend.sendMedia({
          peerType: input.peerType,
          targetId: input.targetId,
          ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
          kind: 'record',
          random: input.random,
          source: silk.silk,
          durationSec: input.durationSec ?? silk.durationSec,
          ...(silk.wav ? { waveform: { wav: silk.wav } } : {}),
          ...(input.fileName ? { fileName: input.fileName } : {}),
          ...(input.voiceChanged ? { voiceChanged: true } : {}),
          ...(input.voiceTranscript ? { voiceTranscript: input.voiceTranscript } : {}),
        });
        const seq = input.peerType === 'group' ? outcome.groupSequence : outcome.privateSequence;
        if (outcome.ok && seq > 0 && input.voiceTranscript) {
          services.sentVoiceTranscripts?.remember({
            kind: input.peerType,
            conv: input.peerType === 'group' ? outcome.targetId : outcome.uid || outcome.targetId,
            seq: String(seq),
            random: String(outcome.random),
            at: Date.now(),
            hash: '',
            text: input.voiceTranscript,
          });
        }
        return outcome;
      } finally {
        await unlink(tempPath).catch(() => undefined);
      }
    }),

  /** 分享已有闪传文件集，由服务端生成新卡片，不走普通 Markdown 消息。 */
  forwardFlashTransfer: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        fileSetId: z.string().trim().min(1),
        tempGroupCode: tempGroupCodeInput,
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const configId = services.accountConfig.getRecord()?.configId;
      return services.flashTransfer.forwardFlashTransfer({
        ...input,
        beforeSend: () => {
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
              services ||
            services.accountConfig.getRecord()?.configId !== configId
          )
            throw new Error('账号数据源已切换，已停止发送');
          requireQqOnlineForAlbum(services);
        },
      });
    }),

  /**
   * 闪传（fileset）：把一组本地文件 + 可选封面发成一条闪传消息。
   *
   * 与语音 / 文件同一条输入框入口，但走的是 fileset 管线（不是普通消息元素）：
   * 申请 → commit/complete → **封面传完** → 0x93d7 发消息 → **立刻返回**。只有主文件
   * 字节在后台继续传，所以这个 mutation 不会被大文件拖住；封面必须排在发消息前，
   * 否则对端卡片只会显示默认封面（实机抓包见 FlashTransferService）。
   * 返回 `{ filesetUuid, shareUrl }`，前端拿 uuid 做乐观条目的对账签名。
   *
   * `coverBase64` 有两种来源：默认封面是渲染层用 canvas 拼的 **PNG**（封面图要从
   * `resources/fileicon` 拼，合成放在渲染层——主进程没有 canvas）；用户自定义封面是
   * **原图直通**（渲染层只校验大小与格式，不重绘不压缩），可能是 PNG 或 JPEG。
   * 这里只做大小与落盘，格式由协议层按 magic 探测。
   */
  sendFlashTransfer: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        files: z
          .array(z.object({ path: z.string().min(1), name: z.string().optional() }))
          .min(1)
          .max(FLASH_TRANSFER_MAX_FILES),
        /** fileset 标题（卡片名）；缺省由服务层按文件名 / 数量拼。 */
        name: z.string().max(120).optional(),
        /** 封面 PNG（可带 `data:image/png;base64,` 前缀），≤ 1 MB。 */
        coverBase64: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      const services = requireServices();
      const record = services.accountConfig.getRecord();

      let coverPath: string | null = null;
      if (input.coverBase64) {
        const bytes = Buffer.from(input.coverBase64.replace(/^data:[^,]*,/, ''), 'base64');
        if (bytes.byteLength === 0) throw new Error('封面图数据为空。');
        if (bytes.byteLength > FLASH_COVER_MAX_BYTES) {
          throw new Error(`封面图不能超过 ${FLASH_COVER_MAX_BYTES / 1024 / 1024} MB。`);
        }
        // 用户封面直通后可能是 PNG 也可能是 JPEG：按 magic 探测，落盘用对应扩展名
        // （协议层的 prepareThumbnail 也只认这两种，扩展名不影响上传，但可读性好些）。
        const type = detectThumbType(new Uint8Array(bytes));
        if (type === null) throw new Error('封面只支持 PNG / JPEG 图片。');
        coverPath = join(tmpdir(), `weq-flash-cover-${randomUUID()}.${type}`);
        await writeFile(coverPath, bytes);
      }

      const uploads = services.flashTransfer.sendFlashTransfer({
        files: input.files,
        peerType: input.peerType,
        targetId: input.targetId,
        ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(coverPath ? { thumbPath: coverPath } : {}),
        onUpload: (fileset, phase, received, total, shareUrl) => {
          const shortCode = shareUrl.match(/^https?:\/\/qfile\.qq\.com\/q\/([\w-]+)/i)?.[1];
          updateFlashUpload(services, fileset, phase, received, total, shortCode);
        },
        uploader: {
          uin: record?.uin ?? '',
          nickname: record?.displayName ?? '',
          uid: record?.uid ?? '',
        },
      });

      try {
        const result = await uploads;
        // 后台上传（封面 + 主文件）还在用这个临时封面文件：等它跑完（成败都算）再删。
        if (coverPath) {
          const path = coverPath;
          void result.uploaded.finally(() => unlink(path).catch(() => undefined));
        }
        return { filesetUuid: result.filesetUuid, shareUrl: result.shareUrl };
      } catch (err) {
        // 发消息就失败了：后台上传根本没启动，直接删临时封面。
        if (coverPath) await unlink(coverPath).catch(() => undefined);
        throw err;
      }
    }),

  /**
   * AI 声聊（TTS）：`0x929b_0` 合成即发送（只支持群聊），**没有第二步** ——
   * 不要再拼一条 ptt 元素手动发。见 `MessageSendService.sendAiVoice`。
   */
  sendAiVoice: outgoingProcedure
    .input(
      z.object({
        groupId: z.string().min(1),
        voiceId: z.string().min(1),
        text: z.string().min(1),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const at = Date.now();
      const latest = services.sentVoiceTranscripts
        ? await services.msgs
            .getGroupLatest(input.groupId, 1, { deferReplyMedia: true })
            .catch(() => [])
        : [];
      if (requireServices() !== services) throw new Error('账号已切换，未发送 AI 声聊。');
      const outcome = await services.messageSend.sendAiVoice(input);
      const hash = voiceFileHash({ md5: outcome.fileHash, fileName: outcome.fileName });
      if (outcome.ok && hash) {
        services.sentVoiceTranscripts?.remember({
          kind: 'group',
          conv: outcome.groupId,
          seq: String(latest[0]?.msgSeq ?? 0n),
          at,
          hash,
          text: input.text,
        });
      }
      return outcome;
    }),

  // ---- Ark 卡片（输入框「Ark 卡片」面板）----

  /**
   * 发一张**任意 ark 卡片**：`arkData` 是一段 ark JSON，服务层原样编成 lightApp
   * 元素（`{kind:'ark'}`）走常规 `MessageSvc.PbSendMsg`。
   *
   * 这条路不依赖任何平台下发规则（没有 appId 白名单），所以 PC / Linux 端也能发 ——
   * 面板里只有「自定义 JSON」那一栏用它。输入框的「图文」**不再**自己拼 ark JSON，
   * 改走 {@link sendTuwenArk}（服务端下发的 0xdc2_34，与群反馈的 GitHub issue/PR
   * 卡片同一条路）。
   *
   * `targetId` = 当前会话：群聊给群号，私聊给对方 QQ 号（或 uid）。
   */
  sendArkCard: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        arkData: z.string().min(1).max(200_000),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      return services.messageSend.sendArkCard(input);
    }),

  /**
   * 发一张**图文 Ark 卡片**（OIDB 0xdc2_34）：服务端按标题 / 描述 / 跳转链接 /
   * 预览图生成卡片直接下发 —— 与群反馈的 GitHub issue/PR 卡片（`submitIssueArk`）
   * 是**同一条路**。
   *
   * 与 {@link sendArkCard} 的区别：那条是把**客户端自己拼的 ark JSON** 当 `lightApp`
   * 元素发出去（「自定义 JSON」那栏用），输入框的「图文」不再走它。返回值里的 `ok`
   * 取自服务端的**业务 result** —— OIDB 外层 errorCode=0 也可能根本没下发出去
   * （见 `docs/develop/ark-send.md`），不要把「调用了」当「发成功」。
   */
  sendTuwenArk: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        /** 私聊 = 对方 QQ 号，群聊 = 群号（都是纯数字）。 */
        targetId: z.string().regex(/^\d+$/),
        title: z.string().min(1).max(80),
        desc: z.string().max(200).optional(),
        jumpUrl: z.string().url().max(512),
        previewUrl: z.string().max(512).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const unavailable = qqActionUnavailable.sendTuwenArk;
      if (unavailable) throw new OperationError(unavailable, 'expected');
      requireQqOnlineForAlbum();
      const targetId = Number(input.targetId);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        throw new Error(`图文卡片的目标不合法：${input.targetId}`);
      }
      const result = await requireServices().flashTransfer.sendTuwenArk({
        targetId,
        peerType: input.peerType === 'group' ? 1 : 0,
        title: input.title.trim(),
        desc: (input.desc ?? '').trim(),
        jumpUrl: input.jumpUrl.trim(),
        previewUrl: (input.previewUrl ?? '').trim(),
      });
      const ok = result.errorCode === 0;
      return {
        ok,
        errorCode: result.errorCode,
        errMsg: result.errorMessage,
        ...(ok
          ? {}
          : {
              hint:
                `服务端拒绝下发（errorCode=${result.errorCode}）：${result.errorMessage}` +
                (result.detail?.message ? `；${result.detail.message}` : ''),
            }),
      };
    }),

  /**
   * 发「推荐好友 / 推荐群」卡片：服务端先按 `contactId` 生成 ark JSON（0x12b6_0 /
   * 0x8b7_5），再作为元素发到 `targetId` 那个会话。
   *
   * `kind` = 卡片推荐**什么**（`qq` 好友 / `group` 群），`contactId` = 被推荐的
   * QQ 号 / 群号；别与 `targetId`（发到哪）填反。
   */
  sendContactArkCard: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
        kind: z.enum(['qq', 'group']),
        contactId: z.number().int().positive(),
        phoneNumber: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      return requireServices().messageSend.sendContactCard(input);
    }),

  /**
   * 发一张**群报名 / 群收集表**卡片（OIDB 0x921b_0）。
   *
   * 与其它 Ark 卡片不同：它**以群号寻址**（不走当前会话那条发消息通路），所以
   * `groupCode` 是字段本身。附带图片只收 `imageUrl` 直链，服务层会请求一次算出
   * md5 / 宽高（见 `InteractionService.sendGroupSignup`）。
   *
   * ⚠️ 已知缺口：PC/Linux 端会被服务端在 OIDB 外层以 `319 [oidb] rule type not
   * match appid` 拒绝（与图文 Ark 的 901501 同源），服务层会把错误翻译成人话再抛。
   */
  sendGroupSignup: outgoingProcedure
    .input(
      z.object({
        groupCode: z.string().regex(/^\d+$/),
        title: z.string().min(1).max(100),
        detail: z.string().min(1).max(4000),
        deadline: z.number().int().positive().optional(),
        method: z.enum(['direct', 'image']).default('direct'),
        maxCount: z.number().int().positive().max(200).default(200),
        imageUrl: z.string().url().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const unavailable = qqActionUnavailable.sendGroupSignup;
      if (unavailable) throw new OperationError(unavailable, 'expected');
      requireQqOnlineForAlbum();
      const result = await requireServices().interaction.sendGroupSignup({
        groupCode: input.groupCode,
        title: input.title.trim(),
        detail: input.detail.trim(),
        ...(input.deadline ? { deadline: input.deadline } : {}),
        method: input.method === 'image' ? 2 : 1,
        maxCount: input.maxCount,
        ...(input.imageUrl ? { imageUrl: input.imageUrl } : {}),
      });
      return { ok: true as const, ...(result.image ? { image: result.image } : {}) };
    }),

  /**
   * 发一张**位置卡片**（trpc `LocationArk.SsoSendMessage`）。
   *
   * 经纬度是十进制度**字符串**；`region`（省市区）与 `address`（详细地址）由调用方
   * 给出 —— 地图组件不做逆地理（没有安全密钥），地址是用户自己填 / 改的。
   * 返回值里的 `hint` 会如实说明「响应无法判定业务结果」，不要当它是成功回执。
   */
  sendLocationArkCard: outgoingProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        address: z.string().min(1),
        region: z.string().min(1),
        latitude: z.string().min(1),
        longitude: z.string().min(1),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      return requireServices().messageSend.sendLocationCard(input);
    }),

  /**
   * 位置卡片面板的**地点搜索**（腾讯位置服务「关键词输入提示」）。
   *
   * 纯公网只读查询，**不需要 QQ 在线**。结果已归一化成面板要的形状：
   * `region` 是拼好的省市区（直辖市去重），`address` 是**去掉省市区前缀**的详细
   * 地址 —— 两者正好对应位置卡片的两个字段，点一条就能把卡片填好。
   */
  lbsSuggestPlaces: procedure
    .input(
      z.object({
        keyword: z.string().min(1),
        /** 当前地图中心，用于按距离排序（latitude 在前，别写反）。 */
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        region: z.string().optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
    )
    .query(({ input }) =>
      requireServices().lbs.suggestPlaces({
        keyword: input.keyword,
        ...(input.latitude !== undefined ? { latitude: input.latitude } : {}),
        ...(input.longitude !== undefined ? { longitude: input.longitude } : {}),
        ...(input.region ? { region: input.region } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
    ),

  /**
   * 位置卡片面板的**逆地址解析**：地图上点一下 → 「地点名称 + 省市区 + 详细地址」。
   *
   * `poi_options=policy=5`（位置共享场景）在服务层写死 —— 这正是发位置卡片干的事。
   * 同样不需要 QQ 在线；结果是**建议值**，面板里用户可以改。
   */
  lbsReverseGeocode: procedure
    .input(z.object({ latitude: z.number(), longitude: z.number() }))
    .query(({ input }) =>
      requireServices().lbs.reverseGeocode({
        latitude: input.latitude,
        longitude: input.longitude,
      }),
    ),

  // ---- 位置共享（QQLBSShareSvc） ----

  /**
   * 发起一次位置共享（私聊 / 群聊同一套命令，只有会话键不同）。
   *
   * 房间**不由服务端分配** —— 私聊的房间就是「这两个人」，群聊的就是「这个群」。
   * 发起后必须按 {@link locationShareReport} 的响应间隔持续上报，否则约 60 秒后
   * 服务端会把房间标记为已结束。没有「退出共享」命令：停上报即可。
   */
  locationShareStart: procedure
    .input(
      z.object({
        scene: z.enum(['c2c', 'group']),
        /** 私聊：对端 QQ 号。群聊：群号。 */
        peer: z.number().int().safe().positive(),
        /** 自己的 QQ 号（私聊会话键要用；上报也需要）。 */
        selfUin: z.number().int().safe().positive(),
        longitude: z.number(),
        latitude: z.number(),
        interval: z.number().int().min(1).max(60).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      return requireServices().locationShare.start({
        scene: input.scene,
        peer: input.peer,
        selfUin: input.selfUin,
        longitude: input.longitude,
        latitude: input.latitude,
        ...(input.interval !== undefined ? { interval: input.interval } : {}),
      });
    }),

  /** 上报一次自己的坐标；响应里的 `interval` 是服务端要求的下次间隔（秒）。 */
  locationShareReport: procedure
    .input(
      z.object({
        scene: z.enum(['c2c', 'group']),
        peer: z.number().int().safe().positive(),
        selfUin: z.number().int().safe().positive(),
        longitude: z.number(),
        latitude: z.number(),
        extra: z.number().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      requireQqOnlineForAlbum();
      return requireServices().locationShare.report({
        scene: input.scene,
        peer: input.peer,
        selfUin: input.selfUin,
        longitude: input.longitude,
        latitude: input.latitude,
        ...(input.extra !== undefined ? { extra: input.extra } : {}),
      });
    }),

  /**
   * 查询房间里所有成员的坐标 —— **唯一**能拿到别人位置的途径（位置不会推送）。
   *
   * `status === 2` 表示房间已结束（停上报超时），此时 `members` 为空。
   */
  locationShareQuery: procedure
    .input(
      z.object({
        scene: z.enum(['c2c', 'group']),
        peer: z.number().int().safe().positive(),
        selfUin: z.number().int().safe().positive(),
        mode: z.union([z.literal(0), z.literal(1)]).optional(),
      }),
    )
    .query(async ({ input }) => {
      requireQqOnlineForAlbum();
      return requireServices().locationShare.query({
        scene: input.scene,
        peer: input.peer,
        selfUin: input.selfUin,
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
      });
    }),

  /**
   * 发「发起了位置共享」消息卡片。
   *
   * 真实客户端由服务端推送这条消息；WeQ 的 SSO 是「发一包就断」，服务端判定发起方
   * 不在线就不投递 —— 所以自己发。
   *
   * **元素必须在主进程构造**：`buildShareLocationElements` 在 `@weqbot/protocol` 里，
   * 而渲染层不能引那个包（远程 Web 端复用渲染层代码，protocol 里有 `node:crypto`
   * 的红包签名，浏览器端打不出来）。所以这里收「场景 + 目标」，元素自己拼。
   */
  sendLocationShareCard: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        scene: z.enum(['c2c', 'group']),
        /** 私聊：对端 QQ 号。群聊：群号。 */
        targetId: z.string().min(1),
        tempGroupCode: tempGroupCodeInput,
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      return services.messageSend.sendElements({
        peerType: input.scene === 'group' ? 'group' : 'c2c',
        targetId: input.targetId,
        ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
        elements: buildShareLocationElements(input.scene) as never,
      });
    }),

  // ---- database decrypt ----

  /** List encrypted `*.db` files under the open account's nt_db directory. */
  listDatabases: procedure.query(() => {
    return requireServices().dbDecrypt.listDatabases();
  }),

  /** True when QQ currently reports this account as logged in. */
  isQqLoggedIn: procedure.input(exportAccountBindingInput.optional()).query(({ input }) => {
    return requireExpectedAccount(
      input?.expectedAccountUin,
      input?.expectedAccountConfigId,
    ).dbDecrypt.isQqLoggedIn();
  }),

  /** Folder dialog for decrypted database output. */
  pickDecryptOutputDir: procedure.mutation(async () => {
    return getHost().pickDirectory({ title: '选择解密保存文件夹' });
  }),

  /** Bulk decrypt selected databases into the chosen folder. */
  decryptDatabases: procedure.input(decryptDbInput).mutation(async ({ input }) => {
    const results = await requireExpectedAccount(
      input.expectedAccountUin,
    ).dbDecrypt.decryptDatabases(input);
    const host = getHost();
    return results.map((result) => {
      const download = result.ok
        ? host.registerDownload?.(result.outPath, result.name, 'file')
        : undefined;
      return { ...result, ...(download ? { downloadUrl: download.url } : {}) };
    });
  }),

  startDatabasePlainExport: procedure
    .input(
      generatedAccountInput.extend({
        dbPaths: z.array(z.string().min(1)).min(1),
        mode: z.enum(['safe', 'fast']),
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const listed = await services.dbDecrypt.listDatabases();
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换，请重新选择数据库。');
      const allowed = new Map(listed.map((db) => [db.path, db]));
      const names = new Set<string>();
      const items = [...new Set(input.dbPaths)].map((path) => {
        const db = allowed.get(path);
        if (!db) throw new Error('数据库不在当前账号目录下，请刷新后重选。');
        return {
          dbPath: db.path,
          name: uniqueFilename(sanitizePathSegment(db.name, 'database.db'), names),
        };
      });
      const check = () => {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号或数据源已切换，请重新选择数据库。');
      };
      const resume = { type: 'database' as const, items, mode: input.mode };
      const single = items.length === 1;
      const name = single ? items[0]!.name.replace(/\.db$/i, '') : '数据库明文';
      return services.exportManager.startResourceExport({
        name,
        kind: 'database',
        resume,
        display: {
          action: '导出明文数据库',
          subject: single ? items[0]!.name : `${items.length} 个库`,
          numericSubject: !single,
          context: input.mode === 'safe' ? '安全保存' : '快速解密',
          fileName: single,
        },
        includeIntegrityReport: input.includeIntegrityReport,
        savePolicy: input.savePolicy,
        ...(single ? { output: { kind: 'file' as const, name, extension: 'db' } } : {}),
        run: (context) => runResumableExport(services, resume, context, check),
      });
    }),

  // ---- 外部站点跳转（QQ 空间 / QQ 频道，网页版用） ----

  /**
   * A one-shot ptlogin2 jump URL that lands on QQ 空间 / QQ 频道 already logged in.
   *
   * 桌面版用 `<webview>` + 手工种 cookie；浏览器里两条路都走不通（对方站点禁 iframe，
   * 且我们无法跨站写 cookie）。所以改把跳转 URL 交给浏览器开新标签：302 链在浏览器
   * 里跑完，cookie 落进浏览器自己的 jar，等价于用户手动登录了一次。
   *
   * URL 里带着 clientKey，属于一次性凭据 —— 只在点击时现取，不缓存不落库。
   */
  getExternalSiteUrl: procedure
    .input(z.object({ site: z.enum(['qzone', 'channel']) }))
    .mutation(async ({ input }) => {
      const ctx = getAppContext();
      const services = requireServices();
      const uin = ctx.account?.context.uin;
      const nt = ctx.platform?.native.ntHelper;
      const record = services.accountConfig.getRecord();
      const landing =
        input.site === 'qzone'
          ? `https://user.qzone.qq.com/${uin}/infocenter?loginfrom=31`
          : 'https://pd.qq.com/';

      // 没有在线 QQ（或处于完全离线模式）就没有 clientKey 可换 —— 退回裸地址，
      // 用户自己在浏览器里登录。
      const offlineMode = !fullModeAllowed(ctx);
      if (!uin || !nt || !record?.qqOnline || !record.qqPid || offlineMode) {
        return { url: landing, autoLogin: false };
      }
      try {
        const result = await nt.ptFetchJumpUrl(record.qqPid, String(uin), landing);
        if (!result.success || !result.url) return { url: landing, autoLogin: false };
        return { url: result.url, autoLogin: true };
      } catch {
        return { url: landing, autoLogin: false };
      }
    }),

  // ---- QQ 闪传分享链接 ----

  /**
   * 用闪传卡片的 filesetId 换一次分享链接（OIDB 0x93d3_1，需在线 QQ 发包）。
   * 失败不 throw —— 返回结构化结果，让前端区分「QQ 未在线」/「换取失败」。
   */
  getFlashShareLink: procedure
    .input(z.object({ fileSetId: z.string().min(1) }))
    .mutation(
      async ({
        input,
      }): Promise<
        | { ok: true; shareUrl: string }
        | { ok: false; reason: 'offline' | 'error'; message?: string }
      > => {
        const ctx = getAppContext();
        const services = requireServices();
        const uin = ctx.account?.context.uin;
        const nt = ctx.platform?.native.ntHelper;
        const record = services.accountConfig.getRecord();
        const offlineMode = !fullModeAllowed(ctx);
        if (!uin || !nt || !record?.qqOnline || !record.qqPid || offlineMode) {
          if (offlineMode) {
            return {
              ok: false,
              reason: 'offline',
              message: '已开启完全离线模式（自动读取 QQ 内存 已关闭），闪传分享需要在线 QQ。',
            };
          }
          return { ok: false, reason: 'offline' };
        }
        try {
          await ctx.bootstrap?.attachHook.ensure(record.qqPid, { uin, uid: record.uid ?? null });
          const shareUrl = await services.flashTransfer.getShareLink(input.fileSetId);
          if (!shareUrl) {
            return { ok: false, reason: 'error', message: '没有拿到分享链接（文件可能已过期）' };
          }
          return { ok: true, shareUrl };
        } catch (error) {
          return {
            ok: false,
            reason: 'error',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
    ),
  // ---- 闪传文件浏览 / 下载（匿名 HTTP2RPC，不需 QQ 在线）----

  /** 拉一个闪传目录（普通 / 压缩包内部）的完整文件列表。 */
  flashListFiles: procedure.input(flashListFilesInput).query(async ({ input }) => {
    const svc = requireServices().flashTransferFiles;
    return svc.listFiles(input.filesetId, input.parentId, input.zipFileId);
  }),

  /** 把勾选条目解析成下载任务并入队（目录解析在调用内完成，下载后台并发跑）。 */
  flashStartDownloads: procedure
    .input(
      z.object({
        filesetName: z.string().optional().default(''),
        selections: z.array(flashSelectionSchema).min(1),
        directory: z.string().min(1).optional(),
        viewFilesetId: z.string().min(1).optional(),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const current = () =>
        input.viewFilesetId
          ? requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId)
          : requireServices();
      if (input.viewFilesetId && (!input.expectedAccountUin || !input.expectedAccountConfigId))
        throw new Error('账号尚未就绪');
      const svc = current().flashTransferFiles;
      return startFlashDownloads(input, svc.downloads, getHost(), () => {
        if (current().flashTransferFiles !== svc) throw new Error('账号已切换，请重新开始下载');
      });
    }),

  /** 全部下载任务（含历史，新在前）。 */
  flashListDownloadTasks: procedure.query(async () => {
    const services = requireServices();
    const downloads = services.flashTransferFiles.downloads;
    await downloads.load();
    if (requireServices() !== services) throw new Error('账号已切换');
    return downloads
      .list()
      .filter((task) => !task.foreground || flashArchivePolicy(task).manual)
      .map(({ logs: _logs, files, ...task }) => ({
        ...task,
        logVersion: files.reduce((total, file) => total + (file.logs?.at(-1)?.seq ?? 0), 0),
        files: files.map(({ logs: _fileLogs, ...file }) => file),
      }));
  }),

  flashViewDownloads: procedure
    .input(generatedAccountInput.extend({ filesetId: z.string().min(1) }))
    .query(async ({ input }) => {
      const current = () =>
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const services = current();
      const downloads = services.flashTransferFiles.downloads;
      await downloads.load();
      if (current() !== services) throw new Error('账号已切换');
      return downloads
        .list((file) => file.viewFilesetId === input.filesetId, false)
        .map((batch) => ({
          id: batch.id,
          foreground: batch.foreground === true,
          status: batch.status,
          paused: batch.interrupted === true,
          ...(batch.pausedByPolicy ? { pausedByPolicy: true } : {}),
          finishedAt: batch.finishedAt,
          canRetry: batch.canRetry === true,
          fileSize: batch.fileSize,
          downloadedBytes: batch.downloadedBytes,
          error: batch.error,
          files: batch.files.map(
            ({ id, relativePath, status, fileSize, downloadedBytes, pausedByPolicy }) => ({
              id,
              relativePath,
              status,
              fileSize,
              downloadedBytes,
              ...(pausedByPolicy ? { pausedByPolicy: true } : {}),
            }),
          ),
        }));
    }),

  flashBackgroundDownload: procedure
    .input(
      generatedAccountInput.extend({ taskId: z.string().uuid(), filesetId: z.string().min(1) }),
    )
    .mutation(({ input }) =>
      requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).flashTransferFiles.downloads.background(input.taskId, input.filesetId),
    ),

  flashDownloadTaskLogs: procedure
    .input(generatedAccountInput.extend({ taskId: z.string().min(1), version: z.number() }))
    .query(({ input }) => {
      const task = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId)
        .flashTransferFiles.downloads.list()
        .find((task) => task.id === input.taskId);
      if (!task) throw new Error('下载记录不存在');
      return task.logs ?? [];
    }),

  /** 取消单个下载任务（进行中的会中断下载）。 */
  flashCancelDownloadTask: procedure
    .input(generatedAccountInput.partial().extend({ taskId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).flashTransferFiles.downloads.cancel(input.taskId);
    }),

  flashPauseDownloadTask: procedure
    .input(
      generatedAccountInput.extend({
        taskId: z.string().min(1),
        foregroundOnly: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) =>
      requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).flashTransferFiles.downloads.pause(input.taskId, input.foregroundOnly),
    ),

  flashRetryDownloadTask: procedure
    .input(exportAccountBindingInput.required().extend({ taskId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const svc = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      return svc.flashTransferFiles.downloads.retry(input.taskId);
    }),

  flashOpenDownloadOutput: procedure
    .input(
      z.object({
        taskId: z.string().min(1),
        mode: z.enum(['file', 'directory', 'reveal']),
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
      }),
    )
    .mutation(async ({ input }) => {
      const current = () =>
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const services = current();
      const opened = await openFlashDownloadOutput(
        input,
        services.flashTransferFiles.downloads,
        getHost(),
        () => {
          if (current() !== services)
            throw new DOMException('账号已切换，已停止操作', 'AbortError');
        },
      );
      const configId = services.accountConfig.getRecord()?.configId;
      if (opened.ok && configId && current() === services) {
        const batch = services.flashTransferFiles.downloads
          .list(undefined, false)
          .find((task) => task.id === input.taskId);
        if (batch && !batch.browserOutput && flashArchivePolicy(batch).auto) {
          archiveViewedTask(
            taskArchiveStore(requirePlatform().appDataRoot(), configId),
            `flash:${batch.id}`,
            flashResult(batch),
          );
        }
      }
      return opened;
    }),

  flashDownloadOutput: procedure
    .input(
      generatedAccountInput.extend({
        taskId: z.string().min(1),
        fileId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const current = () =>
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const services = current();
      return registerFlashDownloadOutput(
        input,
        services.flashTransferFiles.downloads,
        getHost(),
        () => {
          if (current() !== services)
            throw new DOMException('账号已切换，已停止操作', 'AbortError');
        },
      );
    }),

  /** 在系统文件管理器里打开闪传下载根目录。 */
  flashRevealDownloadDir: procedure
    .input(z.object({ taskId: z.string().min(1) }).optional())
    .mutation(async ({ input }) => {
      const manager = requireServices().flashTransferFiles.downloads;
      if (input?.taskId) {
        const task = manager.list().find((task) => task.id === input.taskId);
        if (!task?.files[0]) throw new Error('下载记录不存在');
        await getHost().revealInFolder(task.files[0].targetPath);
      } else {
        const directories = (await requireBootstrap().userConfig.listStorageUsage()).filter(
          (item) => item.management === 'downloads' && item.bytes > 0,
        );
        if (!directories.length) throw new Error('尚无历史闪传下载目录');
        for (const directory of directories) await getHost().revealPath(directory.path);
      }
      return { ok: true };
    }),

  /** 订阅单个下载任务的状态 / 进度变化。 */
  onFlashDownloadProgress: procedure.subscription(() => {
    return observable<import('@weq/service').FlashDownloadTask>((emit) => {
      const manager = requireServices().flashTransferFiles.downloads;
      const handler = (task: import('@weq/service').FlashDownloadTask) => emit.next(task);
      manager.on('task', handler);
      return () => {
        manager.off('task', handler);
      };
    });
  }),
  // ---- group album ----

  /**
   * 查一个红包的领取明细（`hb_pc_detail`）。
   *
   * 与「发消息」同条件：需要**在线且已注入**的 QQ —— 红包包走 hook 上的
   * `sendPacket`（`tenpay.com` 的 p_skey 只是请求体里的一个字段，光有票据发不出去）。
   * p_skey 按域缓存在 `RedBagService` 里，重复点击不会每次都打 OIDB。
   */
  redbagDetail: procedure.input(redbagLocateInput).query(async ({ input }) => {
    const services = requireServices();
    requireQqOnlineForAlbum(services);
    const pid = services.accountConfig.getRecord()?.qqPid;
    if (!pid) throw new Error('需要先登录该账号的 QQ 客户端。');
    const target = await resolveRedBagTarget(services, input);
    return services.redbag.detail({ ...target, peerType: input.kind }, pid);
  }),

  /**
   * 抢一个红包（`hb_pc_grab`）—— **真的会扣钱 / 记一笔领取**。
   *
   * 只有红包卡片上没有自己的领取记录时前端才会走到这里；成功回包里带的就是
   * 自己抢到的那一份（金额 + 时间），所以灯箱直接从「查看领取记录」切到
   * 「你领取到了 ¥x.xx」。
   *
   * 前置条件与 {@link redbagDetail} 完全一致：在线 + 已注入（走 hook 发包）。
   */
  redbagGrab: procedure.input(redbagLocateInput).mutation(async ({ input }) => {
    const services = requireServices();
    requireQqOnlineForAlbum(services);
    const pid = services.accountConfig.getRecord()?.qqPid;
    if (!pid) throw new Error('需要先登录该账号的 QQ 客户端。');
    const target = await resolveRedBagTarget(services, input);
    return services.redbag.grab({ ...target, peerType: input.kind }, pid);
  }),

  /**
   * 发一个红包（`hb_pc_pre_pack`）—— **只下单出码，不扣钱**。
   *
   * 前置条件与 {@link redbagDetail} 完全一致（在线 + 已注入，走 hook 发包）。返回的
   * 是这一单的**二维码 PNG（base64）**，前端在灯箱里展示；真正付款由手机 QQ 完成
   * （QQ 会用当前账号直接拉起支付页），扫码只是回退。
   *
   * `conv`：群聊传群号，私聊传对方 uid（会话 id）或 QQ 号 —— 私聊这里要的是**对方
   * QQ 号**（recvUin），uid 会先查 uid→uin 映射。
   */
  redbagSend: procedure
    .input(
      z.object({
        kind: z.enum(['c2c', 'group']).describe('会话类型'),
        conv: z.string().min(1).describe('私聊为对方 uid / QQ 号，群聊为群号'),
        totalNum: z.number().int().min(1).max(100).describe('红包个数'),
        totalAmount: z.number().int().min(1).describe('总金额，单位分'),
        lucky: z.boolean().describe('是否拼手气（false = 普通等额）'),
        password: z.string().max(60).optional().describe('口令红包的口令'),
        wishing: z.string().max(60).optional().describe('普通红包的祝福语'),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireServices();
      requireQqOnlineForAlbum(services);
      const pid = services.accountConfig.getRecord()?.qqPid;
      if (!pid) throw new Error('需要先登录该账号的 QQ 客户端。');

      let recvUin: string;
      if (input.kind === 'group') {
        recvUin = input.conv;
      } else if (/^\d+$/.test(input.conv)) {
        recvUin = input.conv;
      } else {
        recvUin = String(getAppContext().account?.uidMap.uinByUid(input.conv) ?? '');
      }
      if (!recvUin) throw new Error('解析不出红包的领取方 QQ 号。');

      return services.redbag.send(
        {
          peerType: input.kind,
          recvUin,
          totalNum: input.totalNum,
          totalAmount: input.totalAmount,
          lucky: input.lucky,
          ...(input.password ? { password: input.password } : {}),
          ...(input.wishing ? { wishing: input.wishing } : {}),
        },
        pid,
      );
    }),

  /** 口令红包的候选口令池（`SsoGetToken`）。需要在线且已注入的 QQ。 */
  redbagPasswords: procedure.query(async () => {
    const services = requireServices();
    requireQqOnlineForAlbum(services);
    const pid = services.accountConfig.getRecord()?.qqPid;
    if (!pid) throw new Error('需要先登录该账号的 QQ 客户端。');
    return services.redbag.passwords(pid);
  }),

  /** List group albums via Qzone web CGI. Requires online QQ (pt_login can mint p_skey). */
  listGroupAlbums: procedure
    .input(groupAlbumInput.merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      // qzone.qq.com 的 p_skey 由凭据提供方按 QQ 档位和低档位设置选择来源。
      requireOnlineQqForWeb(services);
      const albums = await services.webQuery.getGroupAlbumList(input.groupCode, check);
      check();
      services.contentSearch?.remember(
        albums.map((album) => ({
          target: { kind: 'groupAlbum', groupCode: input.groupCode, albumId: album.id },
          title: album.title,
          content: album.desc,
          sourceName: `群 ${input.groupCode}`,
          time: 0,
        })),
      );
      return albums;
    }),

  /** Browse confirmed album rows even when the directory is incomplete. */
  listGroupAlbumBrowse: procedure
    .input(groupAlbumInput.merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      requireOnlineQqForWeb(services);
      const listing = await services.webQuery.getGroupAlbumListing(input.groupCode, check);
      check();
      services.contentSearch?.remember(
        listing.albums.map((album) => ({
          target: { kind: 'groupAlbum', groupCode: input.groupCode, albumId: album.id },
          title: album.title,
          content: album.desc,
          sourceName: `群 ${input.groupCode}`,
          time: 0,
        })),
      );
      return listing;
    }),

  /** List all media for one group album. Requires the saved online QQ pid. */
  listGroupAlbumMedia: procedure
    .input(groupAlbumMediaInput.merge(exportAccountBindingInput))
    .query(async ({ input }) => {
      const { services, check } = groupAlbumReadScope(input);
      requireQqOnlineForAlbum(services);
      return collectAlbumMedia(services, input.groupCode, input.albumId, undefined, check);
    }),

  getGroupAlbumFeed: procedure.input(groupAlbumFeedInput).query(async ({ input }) => {
    const { services, check } = groupAlbumReadScope(input);
    requireOnlineQqForWeb(services);
    const { expectedAccountUin: _uin, expectedAccountConfigId: _config, ...request } = input;
    const page = await services.webQuery.getGroupAlbumFeed(request, check);
    check();
    return page;
  }),

  // ---- 个人空间相册（QQ 空间 · 空间相册查看器）----

  /**
   * 某个 QQ 空间（自己或好友）的相册列表。走 qzone web cgi，需要在线 QQ ——
   * p_skey 由凭据提供方按 QQ 档位和低档位设置选择来源。
   */
  qzoneAlbumList: procedure.input(qzoneAlbumListInput).query(async ({ input }) => {
    const services = requireServices();
    requireOnlineQqForWeb(services);
    return services.webQuery.getQzoneAlbums(input.hostUin);
  }),

  /**
   * 某个相册内的媒体（照片 / 视频）列表，分页。`topicId` = 相册列表里的
   * `album.id`；`pageStart` 偏移 + `pageNum` 页大小支持深翻。同样需要在线 QQ。
   */
  qzoneAlbumMedia: procedure.input(qzoneAlbumMediaInput).query(async ({ input }) => {
    const services = requireServices();
    requireOnlineQqForWeb(services);
    return services.webQuery.getQzoneAlbumPhotos(
      input.hostUin,
      input.topicId,
      input.pageStart,
      input.pageNum,
    );
  }),

  /** 相册视频本体 mp4 URL（列表只给封面，播放/下载前按 picKey 现取）。 */
  qzoneAlbumVideoUrl: procedure.input(qzoneAlbumVideoUrlInput).query(async ({ input }) => {
    const services = requireServices();
    requireOnlineQqForWeb(services);
    return services.webQuery.getQzoneAlbumVideoUrl(input.hostUin, input.topicId, input.picKey);
  }),

  /** Folder dialog for qzone album media export output. */
  pickQzoneAlbumExportDir: procedure.mutation(async () => {
    return getHost().pickDirectory({ title: '选择空间相册保存文件夹' });
  }),

  /** 并发下载选中的空间相册媒体（照片原图 / 视频本体）到所选文件夹。 */
  exportQzoneAlbumMedia: procedure.input(exportQzoneAlbumMediaInput).mutation(async ({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    const check = () => {
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号或数据源已切换，请重新选择媒体。');
    };
    const policy = await prepareExportDestination(
      { mode: 'before', directory: input.outputDir },
      undefined,
      getHost(),
      { kind: 'directory' },
      check,
    );
    if (!policy?.directory) throw new Error('保存目录不可用');
    return exportQzoneAlbumMedia(
      services,
      { ...input, outputDir: policy.directory },
      { signal: new AbortController().signal, check, progress: () => {} },
    );
  }),

  startQzoneAlbumMediaExport: procedure
    .input(
      exportQzoneAlbumMediaInput
        .omit({ outputDir: true })
        .merge(exportAccountBindingInput)
        .extend({
          name: z.string().min(1),
          savePolicy: exportSavePolicyInput,
          includeIntegrityReport: z.boolean().optional(),
        }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireOnlineQqForWeb(services);
      const selected = structuredClone(input);
      const check = () => {
        if (
          requireExpectedAccount(selected.expectedAccountUin, selected.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号或数据源已切换，请重新选择媒体。');
      };
      const resolved =
        selected.items.length === 1
          ? await resolveQzoneAlbumDownload(services, selected, selected.items[0]!, 0)
          : undefined;
      check();
      const output = resolved
        ? describeExportOutput(
            { kind: 'file', name: selected.name, fileName: resolved.fileName },
            { avatar: false, transcribe: false, ocr: false, dress: false },
          )
        : { kind: 'directory' as const };
      const policy = await prepareExportDestination(
        selected.savePolicy,
        getAppContext().bootstrap?.userConfig.getSettings().defaultExportDir,
        getHost(),
        output,
        check,
      );
      if (!policy) return null;
      const keys = selected.items.map((item) => item.picKey);
      const resume =
        keys.every(Boolean) && new Set(keys).size === keys.length
          ? {
              type: 'qzone-album-media' as const,
              hostUin: selected.hostUin,
              topicId: selected.topicId,
              items: selected.items.map((item) => ({
                key: item.picKey!,
                name: item.name,
                isVideo: Boolean(item.isVideo),
              })),
              fileName: resolved?.fileName,
            }
          : undefined;
      return services.exportManager.startResourceExport({
        kind: 'qzone-albums',
        saveSelection: true,
        resume,
        source: { kind: 'qzone-album', uin: selected.hostUin, topicId: selected.topicId },
        name: selected.name,
        transferTarget: qzoneBatchTransferTarget(selected.hostUin),
        display: {
          action: '保存相册媒体',
          subject: resolved ? resolved.fileName : `${selected.items.length} 项`,
          numericSubject: !resolved,
          context: 'QQ 空间相册',
          fileName: Boolean(resolved),
        },
        includeIntegrityReport: selected.includeIntegrityReport,
        savePolicy: policy,
        ...(output.kind === 'file' ? { output } : {}),
        run: async (context) => {
          check();
          if (resume)
            return runResumableQzoneAlbumMedia(
              services,
              resume,
              context,
              check,
              selected.items,
              resolved,
            );
          const result = await exportQzoneAlbumMedia(
            services,
            { ...selected, outputDir: context.directory },
            { ...context, check, resolved },
          );
          check();
          return {
            total: result.total,
            ok: result.ok,
            failed: result.failed,
            ...(resolved ? { fileName: resolved.fileName } : {}),
          };
        },
      });
    }),

  startAlbumReferenceExport: procedure
    .input(
      exportAccountBindingInput.extend({
        items: z.array(albumReferenceInput).min(1),
        name: z.string().min(1),
        savePolicy: exportSavePolicyInput,
        includeIntegrityReport: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const frozen = structuredClone(input);
      const selected = groupAlbumReferences(frozen.items);
      const check = () => {
        if (
          requireExpectedAccount(frozen.expectedAccountUin, frozen.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号已切换');
      };
      const policy = await prepareExportDestination(
        frozen.savePolicy,
        getAppContext().bootstrap?.userConfig.getSettings().defaultExportDir,
        getHost(),
        { kind: 'directory' },
        check,
      );
      if (!policy) return null;
      check();
      const resume = { type: 'album-references' as const, items: frozen.items };
      return services.exportManager.startResourceExport({
        kind: selected.every((item) => item.provider === 'qzone') ? 'qzone-albums' : 'group-albums',
        saveSelection: frozen.items.every((item) => 'mediaKey' in item && Boolean(item.mediaKey)),
        resume,
        transferTarget: [
          ...new Set(
            selected
              .filter((item) => item.provider === 'qzone')
              .map((item) => qzoneBatchTransferTarget(item.owner)),
          ),
        ],
        name: frozen.name,
        display: {
          action: selected.every((item) => item.provider === 'qzone')
            ? '导出 QQ 空间相册'
            : selected.every((item) => item.provider === 'group')
              ? '导出群相册'
              : '导出相册',
          subject: `${selected.length} 个相册`,
          numericSubject: true,
          context: [
            ...new Set(
              selected.map((item) => (item.provider === 'qzone' ? 'QQ 空间相册' : '群相册')),
            ),
          ].join('、'),
          category:
            selected.some((item) => item.provider === 'qzone') &&
            selected.some((item) => item.provider === 'group')
              ? '混合来源相册'
              : undefined,
        },
        savePolicy: policy,
        includeIntegrityReport: frozen.includeIntegrityReport,
        run: (context) => runResumableAlbumResource(services, resume, context, check),
      });
    }),

  startQzoneAlbumsExport: procedure
    .input(
      exportAccountBindingInput.extend({
        hostUin: z.string().min(1),
        name: z.string().min(1),
        albums: z.array(albumSelectionInput).min(1),
        savePolicy: exportSavePolicyInput,
        includeIntegrityReport: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireOnlineQqForWeb(services);
      const selected = structuredClone(input);
      const check = () => {
        if (
          requireExpectedAccount(selected.expectedAccountUin, selected.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号或数据源已切换，请重新选择相册。');
      };
      const policy = await prepareExportDestination(
        selected.savePolicy,
        getAppContext().bootstrap?.userConfig.getSettings().defaultExportDir,
        getHost(),
        { kind: 'directory' },
        check,
      );
      if (!policy) return null;
      const resume = {
        type: 'qzone-albums' as const,
        hostUin: selected.hostUin,
        albums: selected.albums,
      };
      return services.exportManager.startResourceExport({
        kind: 'qzone-albums',
        resume,
        transferTarget: qzoneBatchTransferTarget(selected.hostUin),
        name: selected.name,
        display: {
          action: '导出 QQ 空间相册',
          subject:
            selected.albums.length === 1
              ? selected.albums[0]!.title
              : `${selected.albums.length} 个相册`,
          numericSubject: selected.albums.length !== 1,
          context: selected.name,
        },
        includeIntegrityReport: selected.includeIntegrityReport,
        savePolicy: policy,
        run: (context) => runResumableAlbumResource(services, resume, context, check),
      });
    }),

  /** Folder dialog for group album export output. */
  pickGroupAlbumExportDir: procedure.mutation(async () => {
    return getHost().pickDirectory({ title: '选择群相册保存文件夹' });
  }),

  /** Enumerate selected albums first, then concurrently download all media. */
  exportGroupAlbums: procedure.input(exportGroupAlbumsInput).mutation(async ({ input }) => {
    return exportGroupAlbums(requireServices(), input);
  }),

  startGroupAlbumExport: procedure
    .input(
      exportGroupAlbumsInput
        .omit({ outputDir: true })
        .merge(exportAccountBindingInput)
        .extend({
          ...resourceArchiveInput,
          name: z.string().min(1),
          savePolicy: exportSavePolicyInput.optional(),
          includeIntegrityReport: z.boolean().optional(),
        }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireFreshClientKeyForAlbum(services);
      const selected = structuredClone(input);
      const resume = {
        type: 'group-albums' as const,
        groupCode: selected.groupCode,
        albums: selected.albums,
        concurrency: selected.concurrency,
      };
      return services.exportManager.startResourceExport({
        kind: 'group-albums',
        resume,
        archive: {
          extra: selected.extra,
          profile: selected.profile,
          incrementalSupport: selected.incrementalSupport,
          formats: selected.metadataFormat === 'none' ? [] : [selected.metadataFormat ?? 'json'],
          selection: {
            groupCode: selected.groupCode,
            albumIds: selected.albums.map((album) => album.id),
          },
        },
        name: selected.name,
        display: {
          action: '导出群相册',
          subject:
            selected.albums.length === 1
              ? selected.albums[0]!.title
              : `${selected.albums.length} 个相册`,
          numericSubject: selected.albums.length !== 1,
          context: selected.name,
        },
        includeIntegrityReport: selected.includeIntegrityReport,
        savePolicy: selected.savePolicy,
        run: (context) =>
          runResumableAlbumResource(services, resume, context, () => {
            if (
              requireExpectedAccount(
                selected.expectedAccountUin,
                selected.expectedAccountConfigId,
              ) !== services
            )
              throw new Error('账号或数据源已切换，请重新选择资源。');
          }),
      });
    }),

  // ---- 群文件 ----

  /** 仅在用户点击定位时查询本地原消息，不要求 QQ 在线。 */
  findGroupFileMessages: procedure
    .input(
      exportAccountBindingInput.extend({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
        groupCode: z.string().regex(/^[1-9]\d*$/),
        fileId: z.string().min(1).max(2048),
        before: z
          .object({
            msgSeq: z.string().regex(/^[1-9]\d*$/),
            sendTime: z.string().regex(/^\d+$/),
            msgId: z.string().regex(/^-?\d+$/),
          })
          .optional(),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const account = getAppContext().account;
      if (!account) throw new Error('账号已关闭，无法查询原消息');
      const originalFileId = services.groupFile.originalFileId(input.groupCode, input.fileId);
      const page = await account.groupMsgs.findFileMessages(
        input.groupCode,
        input.fileId,
        input.before
          ? {
              msgSeq: BigInt(input.before.msgSeq),
              sendTime: BigInt(input.before.sendTime),
              msgId: BigInt(input.before.msgId),
            }
          : undefined,
        originalFileId,
      );
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services ||
        getAppContext().account !== account
      )
        throw new Error('账号数据源已切换，已丢弃旧定位结果');
      return {
        messages: page.messages.map((message) => ({
          msgId: String(message.msgId),
          msgSeq: String(message.msgSeq),
          sendTime: String(message.sendTime),
          senderUid: message.senderUid,
        })),
        nextBefore: page.nextBefore
          ? {
              msgId: String(page.nextBefore.msgId),
              msgSeq: String(page.nextBefore.msgSeq),
              sendTime: String(page.nextBefore.sendTime),
            }
          : null,
      };
    }),

  /** 列出群文件某个目录下的文件+子文件夹 (OIDB 0x6D8_1)。需要在线的 QQ 进程。 */
  listGroupFiles: procedure.input(groupFileInput).query(async ({ input }) => {
    const services = requireExpectedAccount(
      input.expectedAccountUin,
      input.expectedAccountConfigId,
    );
    requireQqOnlineForAlbum(services);
    const sourceConfigId = services.accountConfig.getRecord()?.configId;
    const sourcePid = services.accountConfig.getRecord()?.qqPid;
    const listing = await services.groupFile.list(Number(input.groupCode), input.folderId ?? '/');
    if (
      requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
        services ||
      services.accountConfig.getRecord()?.configId !== sourceConfigId ||
      services.accountConfig.getRecord()?.qqPid !== sourcePid
    )
      throw new Error('账号数据源已切换，已丢弃旧目录结果');
    if (listing.targetDirectory !== (input.folderId || '/'))
      throw new Error('返回目录与请求目标不一致');
    services.contentSearch?.remember(
      listing.files.map((file) => ({
        target: {
          kind: 'groupFile',
          groupCode: input.groupCode,
          folderId: listing.targetDirectory,
          fileId: file.fileId,
        },
        title: file.fileName,
        content: file.uploaderName,
        sourceName: `群 ${input.groupCode} · ${listing.targetDirectory === '/' ? '根目录' : listing.targetDirectory}`,
        time: file.uploadedTime,
      })),
    );
    return listing;
  }),

  /** 换取单个群文件的下载直链 (OIDB 0x6D6_2)。链接有时效,点一次取一次。 */
  getGroupFileUrl: procedure.input(groupFileDownloadInput).mutation(async ({ input }) => {
    const services = requireServices();
    requireQqOnlineForAlbum(services);
    return services.mediaUrl.getGroupFileUrl(
      Number(input.groupCode),
      input.fileId,
      input.busId ?? 102,
      input.fileName ?? '',
    );
  }),

  /** Folder dialog for group file export output. */
  pickGroupFileExportDir: procedure.mutation(async () => {
    return getHost().pickDirectory({ title: '选择群文件保存文件夹' });
  }),

  /** 并发下载选中的群文件;不传 files 则递归导出全群并保留目录结构。 */
  exportGroupFiles: procedure.input(exportGroupFilesInput).mutation(async ({ input }) => {
    return exportGroupFiles(requireServices(), input);
  }),

  startGroupFileExport: procedure
    .input(
      exportGroupFilesInput
        .omit({ outputDir: true })
        .merge(exportAccountBindingInput)
        .extend({
          ...resourceArchiveInput,
          name: z.string().min(1),
          saveSelection: z.boolean().optional(),
          savePolicy: exportSavePolicyInput.optional(),
          includeIntegrityReport: z.boolean().optional(),
        }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services);
      const selected = structuredClone(input);
      const resume = {
        type: 'group-files' as const,
        groupCode: selected.groupCode,
        files: selected.files,
        concurrency: selected.concurrency,
      };
      return services.exportManager.startResourceExport({
        kind: 'group-files',
        saveSelection: Boolean(selected.saveSelection && selected.files?.length),
        resume,
        transferTarget: groupBatchTransferTarget(selected.groupCode),
        archive: {
          extra: selected.extra,
          profile: selected.profile,
          incrementalSupport: selected.incrementalSupport,
          formats: selected.metadataFormat === 'none' ? [] : [selected.metadataFormat ?? 'json'],
          selection: {
            groupCode: selected.groupCode,
            ...(selected.files
              ? { fileIds: selected.files.map((file) => file.fileId) }
              : { all: true }),
          },
        },
        name: selected.name,
        includeIntegrityReport: selected.includeIntegrityReport,
        savePolicy: selected.savePolicy,
        run: (context) =>
          runResumableAlbumResource(services, resume, context, () => {
            if (
              requireExpectedAccount(
                selected.expectedAccountUin,
                selected.expectedAccountConfigId,
              ) !== services
            )
              throw new Error('账号或数据源已切换，请重新选择资源。');
          }),
      });
    }),

  // ---- 收藏 (QQ favorites / collection.db) ----

  /**
   * One page of collected items, newest-collected first, projected to the
   * IPC wire shape (bigint → string, byte blobs dropped). `hasMore` lets the
   * renderer page through everything.
   *
   * `source` picks the backing path: `db` reads only the local collection.db
   * (instant), `network` only the weiyun collector (fresh but slow, and null
   * when no p_skey), `auto` keeps the original network-first-then-db behaviour.
   * The renderer paints `db` first and swaps in `network` when it arrives.
   */
  listCollections: procedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).optional(),
          source: z.enum(['auto', 'db', 'network']).optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const svc = requireServices().collection;
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;
      // 完全离线模式（自动读取 QQ 内存 关闭）：网络同步需要 weiyun p_skey（在线实例），
      // 一律回退本地 collection.db，避免白打一次网络 + 凭证换取。
      const offlineMode = !fullModeAllowed(getAppContext());
      const source = offlineMode ? 'db' : (input?.source ?? 'auto');
      const page =
        source === 'db'
          ? await svc.listCollectionsFromDb(limit, offset)
          : source === 'network'
            ? await svc.listCollectionsFromNetwork(limit, offset)
            : await svc.listCollections(limit, offset);
      if (!page) return null;
      return {
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
        source: page.source,
        items: page.items.map(collectionItemToWire),
      };
    }),

  /** Total number of collected items (0 when collection.db was never created). */
  countCollections: procedure.query(async () => {
    return requireServices().collection.countCollections();
  }),

  collectionDetail: procedure
    .input(z.object({ cid: z.string().min(1).max(512) }))
    .query(async ({ input }) => {
      const service = requireServices().collection;
      const content = await service.readCachedContent(input.cid);
      if (content) return collectionDetailToWire(input.cid, content);
      const item = await service.readCachedDetail(input.cid);
      return item ? collectionItemToWire(item) : null;
    }),

  localCollectionItem: procedure
    .input(z.object({ cid: z.string().min(1).max(512) }))
    .query(async ({ input }) => {
      const item = await requireServices().collection.readLocalItem(input.cid);
      return item ? collectionItemToWire(item) : null;
    }),

  /** Pull one bounded operation-20001 batch and persist it in the account cache. */
  syncCollectionDetails: procedure
    .input(
      z.object({
        requestId: z.string().min(1).max(128),
        cids: z.array(z.string().min(1).max(256)).min(1).max(20),
        force: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      if (activeCollectionDetailSyncs.has(input.requestId)) {
        throw new Error('收藏详情同步任务已在运行。');
      }
      const controller = new AbortController();
      activeCollectionDetailSyncs.set(input.requestId, controller);
      try {
        const details = await requireServices().collection.fetchDetails(input.cids, {
          force: input.force,
          signal: controller.signal,
        });
        return details.map((detail) => collectionDetailToWire(detail.cid, detail.content));
      } finally {
        if (activeCollectionDetailSyncs.get(input.requestId) === controller) {
          activeCollectionDetailSyncs.delete(input.requestId);
        }
      }
    }),

  cancelCollectionDetailSync: procedure
    .input(z.object({ requestId: z.string().min(1).max(128) }))
    .mutation(({ input }) => {
      const controller = activeCollectionDetailSyncs.get(input.requestId);
      controller?.abort(new Error('收藏详情同步已取消。'));
      return { cancelled: Boolean(controller) };
    }),

  downloadCollectionMedia: procedure
    .input(z.object({ cid: z.string().min(1).max(256), requestId: z.string().min(1).max(128) }))
    .mutation(async ({ input }) => {
      if (activeCollectionDetailSyncs.has(input.requestId))
        throw new Error('收藏附件下载已在运行。');
      const controller = new AbortController();
      activeCollectionDetailSyncs.set(input.requestId, controller);
      const collection = requireServices().collection;
      const host = getHost();
      try {
        const receipts = await collection.downloadMedia(input.cid, {
          signal: controller.signal,
          inspectImage: host.inspectCollectionImage?.bind(host),
        });
        return receipts.map((receipt) => ({
          id: receipt.reference.id,
          name: receipt.reference.name,
          kind: receipt.reference.kind,
          state: receipt.state,
          role: receipt.role,
          bytes: receipt.bytes,
          md5Matches: receipt.md5Matches,
          sizeMatches: receipt.sizeMatches,
          imageDecoded: receipt.imageDecoded,
          error: receipt.error,
        }));
      } finally {
        activeCollectionDetailSyncs.delete(input.requestId);
      }
    }),

  revealCollectionMedia: procedure.mutation(async () => {
    const dir = requireServices().collection.mediaCacheDirectory();
    await mkdir(dir, { recursive: true });
    await getHost().revealInFolder(dir);
    return { ok: true };
  }),

  saveCollectionMedia: procedure
    .input(z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }))
    .mutation(async ({ input }) => {
      const service = requireServices().collection;
      const name = await service.cachedMediaName(input.id);
      const target = await getHost().pickSaveTarget({
        locationKey: 'collection-media',
        defaultName: name,
        extension: extname(name).slice(1),
      });
      if (!target) return null;
      await withQqFileWrite(target.path, () => service.saveMediaAs(input.id, target.path));
      return { downloadId: target.downloadId, name };
    }),

  // ---- export ----

  /** 轻量全量会话清单（供会话选择器与目标列表使用；跳过消息计数与 40051 预览解码）。 */
  listConversations: procedure.query(async () => {
    const services = requireServices();
    const contacts = await withDatabasePriority('interactive', () =>
      services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true }),
    );
    return contacts.filter((c) => c.targetUid).map((c) => recentContactToWire(c));
  }),

  /** 后台批量统计全量会话本地消息数（供导出页与漫游补拉异步回填，不阻塞选择器首屏）。 */
  listConversationCounts: procedure.query(async () => {
    const services = requireServices();
    return withDatabasePriority('background', async () => {
      const contacts = (
        await services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true })
      ).filter((c) => c.targetUid);
      return countConversationMessages(contacts);
    });
  }),

  /** List conversations with message counts (batch query). */
  listConversationsWithCount: procedure.query(async () => {
    const services = requireServices();
    // 空 targetUid 的系统/占位会话既不能当消息分区键，也不是可导出目标 —— 直接剔除。
    // SQLite 的 LIMIT -1 读取全部会话；计数分批，避免超过绑定参数上限。
    const contacts = (
      await services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true })
    ).filter((c) => c.targetUid);
    const counts = await countConversationMessages(contacts);

    return contacts.map((c) => {
      const key = `${conversationCountKind(c.chatType)}:${c.targetUid}`;
      const messageCount = counts[key] ?? 0;
      return { ...recentContactToWire(c), messageCount };
    });
  }),

  /** Start an export task. */
  startExport: procedure
    .input(
      z.object({
        ...structuredExportInput,
        ...exportAccountBindingInput.shape,
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
        baselineDirectory: z.string().min(1).optional(),
        kind: z.enum(['group', 'c2c', 'official', 'service']),
        conv: z.string().min(1),
        name: z.string().min(1),
        format: messageExportFormatInput,
        /** 多格式导出：一次任务产出多个文件进同一 bundle（媒体只带一份）。 */
        formats: z.array(messageExportFormatInput).optional(),
        total: z.number().int().min(0),
        /** Also export every sender's avatar into an avatars/ subfolder. */
        exportAvatar: z.boolean().optional(),
        /** ChatLab interchange format (json/jsonl carry ChatLab structure). */
        chatlab: z.boolean().optional(),
        useRecordedSenderName: z.boolean().optional(),
        /** 导出装扮资源（气泡 / 字体 / 挂件，只导出会话实际用到的款）。 */
        dress: dressInput,
        /** Media export: copy local media into media/ and CDN-complete images. */
        media: z
          .object({
            exportMedia: z.boolean(),
            completeMessages: z.boolean(),
            completeMedia: z.boolean(),
            downloadVideo: z.boolean(),
            downloadFile: z.boolean(),
            downloadPtt: z.boolean(),
            transcribeVoice: z.boolean(),
            /** 在线转写：优先向 QQ 服务端要文本，漏包 / 过期回退本地模型（需 QQ 在线）。 */
            onlineTranscribe: z.boolean().optional(),
            voicePriority: z.enum(['local', 'qq']).optional(),
            /** 在线转写并发请求数（默认 5）。 */
            onlineConcurrency: z.number().int().min(1).max(32).optional(),
            /** 图片文字识别（自动 OCR）：写 ocr.json + 回写消息文件。 */
            ocrImages: z.boolean().optional(),
            /** 在线识别（0xe07_0）；不开启就是纯本地识别。 */
            onlineOcr: z.boolean().optional(),
            ocrPriority: z.enum(['local', 'qq']).optional(),
            /** 在线识别并发（默认 5）。 */
            onlineOcrConcurrency: z.number().int().min(1).max(32).optional(),
            /** 是否已下好筛图模型（渲染层判定；false 时跳过预筛选阶段）。 */
            ocrPrefilter: z.boolean().optional(),
            /** 导出媒体时按类别筛选（图片 / 语音 / 视频 / 文件 / QQ 系统表情）。 */
            mediaKinds: z
              .object({
                image: z.boolean(),
                voice: z.boolean(),
                video: z.boolean(),
                file: z.boolean(),
                sysface: z.boolean(),
              })
              .optional(),
            /** 下载本地未缓存的装扮资源。 */
            completeDress: z.boolean().optional(),
            completeDressKinds: dressInput,
          })
          .optional(),
        /** Inclusive send-time window (unix seconds); null bound = open-ended. */
        range: z.object({ start: z.number().nullable(), end: z.number().nullable() }).optional(),
        filter: z
          .object({
            messageIds: exactMessageIdsInput,
            forwardTarget: z
              .object({
                elementIndex: z.number().int().nonnegative(),
                resId: z.string().max(4096),
                path: z
                  .array(
                    z.object({
                      elementIndex: z.number().int().nonnegative(),
                      resId: z.string().max(4096),
                      record: z.object({
                        index: z.number().int().nonnegative(),
                        msgId: z.string().max(64),
                        recordIdentity: z
                          .string()
                          .regex(/^(cache|remote):[a-f0-9]{64}$/)
                          .optional(),
                      }),
                    }),
                  )
                  .max(16)
                  .optional(),
                records: z
                  .array(
                    z.object({
                      index: z.number().int().nonnegative(),
                      msgId: z.string().max(64),
                      recordIdentity: z
                        .string()
                        .regex(/^(cache|remote):[a-f0-9]{64}$/)
                        .optional(),
                    }),
                  )
                  .min(1)
                  .max(10000)
                  .optional(),
              })
              .optional(),
            sender: z.string().max(128).optional(),
            keyword: z.string().max(512).optional(),
            category: z.enum(MESSAGE_CATEGORIES).optional(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).exportManager.startTask(input);
    }),

  /**
   * Start a QZone (说说) export — 目标可以是好友或自己（`conv` 承载目标 uin）。
   * Requires an online QQ (the web CGI needs this account's skey/pskey).
   * Media = 配图。HTML 格式会强制下载配图（task_manager 内保证）。
   */
  startQzoneExport: procedure
    .input(
      z.object({
        ...structuredExportInput,
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
        targetUin: z.string().min(1),
        includePosts: z.boolean().default(true),
        includeAlbums: z.boolean().default(false),
        tids: z.array(z.string().trim().min(1).max(512)).optional(),
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        name: z.string().min(1),
        format: z.enum(['json', 'jsonl', 'jsonl.gz', 'txt', 'html']),
        /** 多格式导出：json / txt / html 一次任务全出。 */
        formats: z.array(z.enum(['json', 'jsonl', 'jsonl.gz', 'txt', 'html'])).optional(),
        /** 补全互动：按 tid 拉取评论 + 点赞（空间动态页 HTML 解析，best-effort，需在线 QQ）。 */
        includeInteraction: z.boolean().optional(),
        downloadMedia: z.boolean(),
        range: z.object({ start: z.number().nullable(), end: z.number().nullable() }).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      requireQqOnlineForAlbum(services); // 硬性要求：在线 QQ 实例
      const tids =
        !input.includePosts || input.tids === undefined ? undefined : [...new Set(input.tids)];
      if (!input.includePosts && !input.includeAlbums) throw new Error('至少选择说说或相册。');
      return services.exportManager.startTask({
        qzone: true,
        extra: input.extra,
        profile: input.profile,
        incrementalSupport: input.incrementalSupport,
        qzonePosts: input.includePosts,
        qzoneAlbums: input.includeAlbums,
        includeIntegrityReport: input.includeIntegrityReport,
        ...(tids !== undefined ? { qzoneTids: tids } : {}),
        savePolicy: input.savePolicy,
        kind: 'c2c',
        conv: input.targetUin,
        name: input.name,
        format: input.format,
        ...(input.formats?.length ? { formats: input.formats } : {}),
        ...(input.includeInteraction ? { qzoneInteractions: true } : {}),
        total: tids?.length ?? 0,
        media: {
          exportMedia: input.downloadMedia,
          completeMessages: false,
          completeMedia: false,
          downloadVideo: false,
          downloadFile: false,
          downloadPtt: false,
          transcribeVoice: false,
        },
        ...(input.range && tids === undefined ? { range: input.range } : {}),
      });
    }),

  /**
   * 名单导出：好友（friends）、群成员（group，groupCode 必填）、群聊（groups）。
   * 走本地资料库，无需在线 QQ；只有好友名单支持 vcard，群聊目录不下载联系人头像。
   */
  startContactsExport: procedure
    .input(
      z.object({
        ...structuredExportInput,
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
        scope: z.enum(['friends', 'group', 'groups']),
        groupName: z.string().max(512).optional(),
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
        groupIds: z
          .array(z.string().regex(/^[1-9]\d*$/))
          .min(1)
          .optional(),
        groupCode: z.string().optional(),
        name: z.string().min(1),
        format: z.enum(['json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx', 'txt', 'vcard']),
        /** 多格式导出：一次任务产出多个表文件（头像只带一份）。 */
        formats: z
          .array(z.enum(['json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx', 'txt', 'vcard']))
          .optional(),
        exportAvatar: z.boolean().optional(),
        categoryIds: z.array(z.number().int()).optional(),
        uids: z.array(z.string().min(1)).min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      if (input.scope === 'group' && !input.groupCode) {
        throw new Error('导出群成员需要指定群号。');
      }
      if (
        input.scope === 'groups' &&
        (input.exportAvatar || input.uids || input.categoryIds || input.groupCode)
      )
        throw new Error('群聊名单导出不接受联系人范围或头像下载选项。');
      if (input.scope !== 'groups' && input.groupIds)
        throw new Error('群号列表仅用于群聊名单导出。');
      // vcard 仅好友可用；群成员传 vcard 时回退到 csv。
      const format = input.scope !== 'friends' && input.format === 'vcard' ? 'csv' : input.format;
      const formats = (input.formats ?? [input.format]).map((f) =>
        input.scope !== 'friends' && f === 'vcard' ? 'csv' : f,
      ) as Array<'json' | 'jsonl' | 'jsonl.gz' | 'csv' | 'xlsx' | 'txt' | 'vcard'>;
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).exportManager.startTask({
        contacts: {
          scope: input.scope,
          groupName: input.scope === 'group' ? input.groupName : undefined,
          ...(input.categoryIds ? { categoryIds: input.categoryIds } : {}),
          ...(input.uids ? { uids: input.uids } : {}),
          ...(input.groupIds ? { groupIds: input.groupIds } : {}),
        },
        profile: input.profile,
        incrementalSupport: input.incrementalSupport,
        kind: 'c2c',
        savePolicy: input.savePolicy,
        includeIntegrityReport: input.includeIntegrityReport,
        extra: input.extra,
        conv: input.scope === 'group' ? input.groupCode! : '',
        name: input.name,
        format,
        formats,
        total: 0,
        exportAvatar: input.exportAvatar ?? false,
      });
    }),

  contactsExportPreview: procedure
    .input(
      z.discriminatedUnion('scope', [
        z.object({ scope: z.literal('friends') }),
        z.object({ scope: z.literal('group'), groupCode: z.string().min(1) }),
      ]),
    )
    .query(async ({ input }) => {
      const services = requireServices();
      if (input.scope === 'friends') return services.profile.listExportFriends();
      return services.groupInfo.listExportMembers(BigInt(input.groupCode));
    }),

  exportGroupDirectory: procedure.query(() => requireServices().groupInfo.listExportGroups()),

  /**
   * Start a collection (收藏) export — 走本地收藏库，无需在线 QQ。全部或按类型
   * (`kinds`) 过滤，导出为 json/csv/xlsx/txt 表格。
   */
  startCollectionExport: procedure
    .input(
      z.object({
        ...structuredExportInput,
        ...exportAccountBindingInput.shape,
        savePolicy: exportSavePolicyInput.optional(),
        includeIntegrityReport: z.boolean().optional(),
        name: z.string().min(1),
        format: z.enum(['json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx', 'txt']),
        kinds: z.array(z.string()).optional(),
        cids: z.array(z.string().min(1)).min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      return requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).exportManager.startTask({
        includeIntegrityReport: input.includeIntegrityReport,
        collection: {
          ...(input.kinds?.length ? { kinds: input.kinds } : {}),
          ...(input.cids ? { cids: input.cids } : {}),
        },
        extra: input.extra,
        profile: input.profile,
        incrementalSupport: input.incrementalSupport,
        kind: 'c2c',
        savePolicy: input.savePolicy,
        conv: '',
        name: input.name,
        format: input.format,
        total: 0,
      });
    }),

  /** 受限详情的启用入口与设置开关共用持久偏好。 */
  requestFullMode: procedure
    .input(
      z
        .object({
          expectedAccountUin: z.string().min(1),
          expectedAccountConfigId: z.string().min(1),
        })
        .strict(),
    )
    .mutation(({ input }) => {
      requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      const host = getAppContext();
      if (!host.account) throw new Error('当前未打开账号');
      assertFullModeSource(host, host.account);
      const { userConfig } = requireBootstrap();
      if (!userConfig.getSettings().autoAttachQq) saveQqCapabilityPreference('online');
      return { requested: true };
    }),

  refreshRkeys: procedure
    .input(exportAccountBindingInput.strict().optional())
    .mutation(async ({ input }) => {
      const context = getAppContext();
      const services = input
        ? requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId)
        : context.services;
      const session = context.account;
      const result = await context.refreshRkeysNow();
      if (getAppContext().services !== services || getAppContext().account !== session)
        throw new Error('账号来源已切换，已丢弃旧凭据刷新结果');
      return result;
    }),

  /** List all export tasks. */
  exportPreflight: procedure
    .input(
      z.object({
        kind: z.enum(['group', 'c2c']),
        conv: z.string().min(1),
        range: z
          .object({ start: z.number().int().nullable(), end: z.number().int().nullable() })
          .optional(),
        filter: z
          .object({
            messageIds: exactMessageIdsInput,
            sender: z.string().max(128).optional(),
            keyword: z.string().max(512).optional(),
            category: z.enum(MESSAGE_CATEGORIES).optional(),
          })
          .optional(),
        formats: z.array(messageExportFormatInput).optional(),
        exportMedia: z.boolean().optional(),
      }),
    )
    .query(({ input }) => requireServices().exportManager.preflight(input)),

  listExportTasks: procedure.query(() => {
    return requireServices().exportManager.listTasks(true);
  }),

  pickExportBaselineDirectory: procedure.mutation(() =>
    getHost().pickDirectory({ title: '选择增量基线文件夹' }),
  ),

  listExportBaselines: procedure
    .input(z.object({ directory: z.string().min(1) }))
    .query(({ input }) => requireServices().exportManager.listArchiveBaselines(input.directory)),

  saveExportTaskOutput: procedure
    .input(
      z.object({
        taskId: z.string().min(1),
        directory: z.string().min(1).optional(),
        filePath: z.string().min(1).optional(),
        uniqueFileName: z.boolean().optional(),
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return saveCompletedExportTask(
        services.exportManager,
        input.taskId,
        getHost,
        {
          directory: input.directory,
          filePath: input.filePath,
          uniqueFileName: input.uniqueFileName,
        },
        () => {
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services
          )
            throw new Error('账号数据源已切换，已取消保存。');
        },
        getAppContext().bootstrap?.userConfig.getSettings(),
      );
    }),

  getExportOutputReceipt: procedure
    .input(generatedAccountInput.extend({ taskId: z.string().min(1) }))
    .query(({ input }) => {
      const task = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).exportManager.getTask(input.taskId);
      if (!task) return null;
      return {
        id: task.id,
        updatedAt: task.updatedAt,
        name: task.name,
        status: task.status,
        error: task.error,
        save: task.save,
        output: task.bundleDir
          ? { kind: 'directory' as const }
          : task.filePath
            ? {
                kind: 'file' as const,
                name: task.name,
                extension:
                  task.resource?.output?.extension ??
                  (extname(task.filePath).slice(1) || task.format),
              }
            : null,
      };
    }),

  openSavedExportOutput: procedure
    .input(
      z.object({
        taskId: z.string().min(1),
        reveal: z.boolean().default(false),
        expectedAccountUin: z.string().min(1).optional(),
        expectedAccountConfigId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const task = services.exportManager.getTask(input.taskId);
      const host = getHost();
      if (!host.canReveal) throw new Error('服务器保存位置不能在当前浏览器中打开。');
      if (!task?.save?.path) throw new Error('任务尚未保存到指定位置。');
      const viewed = exportTaskResult(task);
      if (input.reveal) await host.revealInFolder(task.save.path);
      else await host.revealPath(task.save.path);
      const configId = services.accountConfig.getRecord()?.configId;
      const latest = services.exportManager.getTask(input.taskId);
      if (
        configId &&
        getAppContext().services === services &&
        latest &&
        exportTaskResult(latest).result === viewed.result &&
        exportArchivePolicy(latest).auto
      )
        archiveViewedTask(
          taskArchiveStore(requirePlatform().appDataRoot(), configId),
          viewed.id,
          viewed.result,
        );
      return true;
    }),

  exportTaskDownload: procedure
    .input(exportAccountBindingInput.extend({ taskId: z.string().min(1) }))
    .mutation(({ input }) => {
      const manager = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).exportManager;
      const task = manager.getTask(input.taskId);
      if (task?.status !== 'completed') throw new Error('导出结果尚未完成。');
      const path = task.bundleDir || task.filePath;
      if (!path) throw new Error('导出结果不存在。');
      const register = getHost().registerDownload;
      if (!register) return null;
      const name = exportDownloadName(task);
      const download = register(path, name, task.bundleDir ? 'directory' : 'file');
      if (download && task.foregroundBrowserOutput) manager.browserOutputTaken(task.id);
      return download;
    }),

  /** Pause a running task. */
  pauseExportTask: procedure
    .input(z.object({ taskId: z.string().min(1) }))
    .mutation(({ input }) => {
      return requireServices().exportManager.pauseTask(input.taskId);
    }),

  /** Cancel a task. */
  revealExportReport: procedure
    .input(z.object({ taskId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const path = requireServices().exportManager.getReportPath(input.taskId);
      if (!path) throw new Error('完整性报告尚未生成。');
      if (getHost().exportRoot) {
        const opened = await getHost().openHtmlReport(path);
        return { ok: true, openUrl: opened?.url ?? null };
      }
      await getHost().revealPath(path);
      return true;
    }),

  resumeExportTask: procedure
    .input(z.object({ taskId: z.string().min(1), incremental: z.boolean().optional() }))
    .mutation(({ input }) =>
      requireServices().exportManager.resumeTask(input.taskId, input.incremental),
    ),

  resolveExportDatabaseRecovery: procedure
    .input(
      exportAccountBindingInput.extend({
        taskId: z.string().min(1),
        requestId: z.string().uuid(),
        decision: z.enum(['skip', 'repair', 'stop']),
        skipRemaining: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const accepted = await services.exportManager.resolveDatabaseRecovery(
        input.taskId,
        input.requestId,
        input.decision,
        input.skipRemaining,
      );
      if (!accepted) throw new Error('任务的等待状态已变化，请刷新后重试。');
      return true;
    }),

  finalizeExportTask: procedure
    .input(z.object({ taskId: z.string().min(1) }))
    .mutation(({ input }) => requireServices().exportManager.finalizeTask(input.taskId)),

  skipExportTaskStage: procedure
    .input(
      z.object({
        taskId: z.string().min(1),
        stage: z.enum([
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
        ]),
      }),
    )
    .mutation(({ input }) =>
      requireServices().exportManager.skipTaskStage(input.taskId, input.stage),
    ),

  cancelExportTask: procedure
    .input(z.object({ taskId: z.string().min(1) }))
    .mutation(({ input }) => {
      return requireServices().exportManager.cancelTask(input.taskId);
    }),

  /** Subscribe to export task progress. */
  onExportProgress: procedure.subscription(() => {
    return observable<import('@weq/service').TaskProgress>((emit) => {
      const manager = requireServices().exportManager;
      const handler = (progress: import('@weq/service').TaskProgress) => {
        if (!manager.getTask(progress.taskId)?.foreground) emit.next(progress);
      };
      manager.on('progress', handler);
      return () => {
        manager.off('progress', handler);
      };
    });
  }),

  // ---- scheduled exports ----
  // All schedule templates are persisted by ExportScheduler in
  // cacheDir/export/<configId>/schedules.json. CRUD below is a thin proxy; the
  // scheduler itself is the source of truth for fire-time / nextRunAt / history.

  listSchedules: procedure.query(() => {
    return requireScheduler().list();
  }),

  createSchedule: procedure
    .input(
      z.object({
        ...exportAccountBindingInput.shape,
        name: z.string().min(1),
        format: messageExportFormatInput,
        /** 灯箱多选的导出格式（媒体只带一份；缺省 = [format]）。 */
        formats: z.array(messageExportFormatInput).optional(),
        conversations: z
          .array(
            z.object({
              id: z.string().min(1),
              name: z.string().min(1),
              kind: z.enum(['group', 'c2c']),
              total: z.number().int().min(0),
            }),
          )
          .min(1),
        chatlab: z.boolean().optional(),
        schedule: z.object({
          mode: z.enum(['daily', 'interval']),
          time: z.string(),
          intervalHours: z.number().int().min(1).max(168),
        }),
        options: z.object({
          ...structuredExportInput,
          includeIntegrityReport: z.boolean().optional(),
          range: z.object({
            preset: z.enum(['all', 'today', '7d', '30d', '1y', 'custom']),
            start: z.number().nullable(),
            end: z.number().nullable(),
          }),
          exportMedia: z.boolean(),
          completeMessages: z.boolean(),
          exportAvatar: z.boolean(),
          useRecordedSenderName: z.boolean().optional(),
          completeMedia: z.boolean(),
          downloadVideo: z.boolean(),
          downloadFile: z.boolean(),
          downloadPtt: z.boolean(),
          transcribeVoice: z.boolean(),
          dress: dressInput,
          mediaKinds: z
            .object({
              image: z.boolean(),
              voice: z.boolean(),
              video: z.boolean(),
              file: z.boolean(),
              sysface: z.boolean(),
            })
            .optional(),
          completeDress: z.boolean().optional(),
          completeDressKinds: dressInput,
          autoSave: z.boolean().optional(),
          savePolicy: exportSavePolicyInput.optional(),
        }),
        enabled: z.boolean().default(true),
      }),
    )
    .mutation(({ input }) => {
      requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
      // Map renderer-facing `name` (template label) to the manager's ScheduleInput.
      // (ScheduleInput reuses `name` as the export filename stem; the renderer
      // sends the user-chosen label here too — keeping it as-is means a fresh
      // export per trigger produces `<label>.<fmt>`.)
      return requireScheduler().create({
        name: input.name,
        format: input.format,
        ...(input.formats ? { formats: input.formats } : {}),
        conversations: input.conversations,
        ...(input.chatlab ? { chatlab: true } : {}),
        schedule: input.schedule,
        options: input.options,
        enabled: input.enabled,
      });
    }),

  updateSchedule: procedure
    .input(
      z.object({
        id: z.string().min(1),
        patch: z.object({
          name: z.string().min(1).optional(),
          format: messageExportFormatInput.optional(),
          formats: z.array(messageExportFormatInput).optional(),
          conversations: z
            .array(
              z.object({
                id: z.string().min(1),
                name: z.string().min(1),
                kind: z.enum(['group', 'c2c']),
                total: z.number().int().min(0),
              }),
            )
            .min(1)
            .optional(),
          chatlab: z.boolean().optional(),
          schedule: z
            .object({
              mode: z.enum(['daily', 'interval']),
              time: z.string(),
              intervalHours: z.number().int().min(1).max(168),
            })
            .optional(),
          options: z
            .object({
              ...structuredExportInput,
              includeIntegrityReport: z.boolean().optional(),
              range: z.object({
                preset: z.enum(['all', 'today', '7d', '30d', '1y', 'custom']),
                start: z.number().nullable(),
                end: z.number().nullable(),
              }),
              exportMedia: z.boolean(),
              completeMessages: z.boolean(),
              exportAvatar: z.boolean(),
              useRecordedSenderName: z.boolean().optional(),
              completeMedia: z.boolean(),
              downloadVideo: z.boolean(),
              downloadFile: z.boolean(),
              downloadPtt: z.boolean(),
              transcribeVoice: z.boolean(),
              dress: dressInput,
              mediaKinds: z
                .object({
                  image: z.boolean(),
                  voice: z.boolean(),
                  video: z.boolean(),
                  file: z.boolean(),
                  sysface: z.boolean(),
                })
                .optional(),
              completeDress: z.boolean().optional(),
              completeDressKinds: dressInput,
              autoSave: z.boolean().optional(),
              savePolicy: exportSavePolicyInput.optional(),
            })
            .optional(),
          enabled: z.boolean().optional(),
        }),
      }),
    )
    .mutation(({ input }) => {
      return requireScheduler().update(input.id, input.patch);
    }),

  setScheduleEnabled: procedure
    .input(z.object({ id: z.string().min(1), enabled: z.boolean() }))
    .mutation(({ input }) => {
      return requireScheduler().setEnabled(input.id, input.enabled);
    }),

  deleteSchedule: procedure.input(z.object({ id: z.string().min(1) })).mutation(({ input }) => {
    return requireScheduler().delete(input.id);
  }),

  /** Fire a schedule immediately, without disturbing its `nextRunAt`. Returns
   *  the task ids generated so the UI can immediately `refetchTasks()`. */
  runScheduleNow: procedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      return requireScheduler().runNow(input.id);
    }),

  /** 兼容旧单文件另存，只接受已知任务的完整单文件结果。 */
  saveExportFile: procedure
    .input(
      exportAccountBindingInput.extend({
        sourcePath: z.string().min(1),
        defaultName: z.string().min(1),
        format: z.enum(['json', 'jsonl', 'jsonl.gz', 'txt', 'csv', 'xlsx', 'html']),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const task = services.exportManager
        .listTasks()
        .find((task) => task.filePath === input.sourcePath);
      if (!task || task.bundleDir) throw new Error('单文件导出结果不存在或需要保存完整资源包。');
      const extension =
        task.resource?.output?.extension || extname(input.sourcePath).slice(1) || task.format;
      const target = await getHost().pickSaveTarget({
        locationKey: 'export-single-file',
        defaultName: exportOutputFileName({
          kind: 'file',
          name: input.defaultName.replace(/\.[^.]+$/, ''),
          extension,
        }),
        extension,
      });
      if (!target) return false;
      await saveCompletedExportTask(
        services.exportManager,
        task.id,
        getHost,
        { filePath: target.path },
        () => {
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services
          )
            throw new Error('账号数据源已切换，已取消保存。');
        },
      );
      return true;
    }),

  /**
   * 兼容旧整包另存：复用任务保存，不合并已有目录；取消或没有资源包时返回 false。
   */
  saveExportBundle: procedure
    .input(exportAccountBindingInput.extend({ taskId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const task = services.exportManager.getTask(input.taskId);
      if (!task?.bundleDir) return false;
      return Boolean(
        await saveCompletedExportTask(services.exportManager, task.id, getHost, {}, () => {
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services
          )
            throw new Error('账号数据源已切换，已取消保存。');
        }),
      );
    }),

  /**
   * 打开助手导出工具产出的结果（卡片「打开」）。单文件→系统默认程序；
   * bundle 目录→文件管理器。taskId 即 AssistantArtifact.id。
   */
  openAssistantExport: procedure
    .input(exportAccountBindingInput.extend({ taskId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const task = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      ).exportManager.getTask(input.taskId);
      const path = task?.bundleDir || task?.filePath;
      if (!path) throw new Error('导出结果不存在（可能已被清理）。');
      const host = getHost();
      if (host.registerDownload) {
        const output = host.registerDownload(
          path,
          basename(path),
          task?.bundleDir ? 'directory' : 'file',
        );
        return { ok: true, downloadUrl: output.url };
      }
      await getHost().revealPath(path);
      return true;
    }),

  /**
   * 兼容旧助手导出卡片的显式另存，文件／目录选择与保存回执共用统一管线。
   */
  saveAssistantExport: procedure
    .input(exportAccountBindingInput.extend({ taskId: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      return Boolean(
        await saveCompletedExportTask(services.exportManager, input.taskId, getHost, {}, () => {
          if (
            requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
            services
          )
            throw new Error('账号数据源已切换，已取消保存。');
        }),
      );
    }),

  // ---- voice transcription (语音转文字) ----

  /**
   * Transcribe a voice (ptt) message to text. Inputs mirror what the renderer
   * already has for the `weq-media://ptt` request (sendTime ms / fileName /
   * fileToken). Resolves the silk on disk (or downloads it via rkey, same as
   * the media protocol), decodes to 16 kHz WAV, and runs the selected model in
   * the forked sherpa-onnx worker.
   *
   * Returns `{ success:false, error }` for every failure mode (no model chosen,
   * model not downloaded, silk missing, decode/engine error) so the bubble can
   * show a friendly message instead of throwing.
   *
   * On success the text is written back onto the element's `pttTranscript`
   * (wire tag 45923) when `msgId` is supplied — the same field QQ's own 转文字
   * fills in, so the result survives a reload and QQ itself shows it.
   */
  transcribeVoice: procedure
    .input(
      z.object({
        t: z.number(),
        name: z.string(),
        token: z.string().default(''),
        msgId: z.string().default(''),
        automatic: z.boolean().default(false),
        forward: z
          .object({
            carrierId: z.string(),
            kind: forwardCacheKindInput,
            conv: z.string(),
            resId: z.string().max(4096).optional(),
          })
          .optional(),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .mutation(
      async ({
        input,
      }): Promise<
        TranscribeResult & {
          deferred?: boolean;
          source?: 'local' | 'qq';
        }
      > => {
        const ctx = getAppContext();
        const boot = ctx.bootstrap;
        const services = ctx.services;
        if (!boot) return { success: false, error: '原生组件未就绪' };
        if (!services) return { success: false, error: '未打开账号' };
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        const msgId = !input.forward && /^\d+$/.test(input.msgId) ? BigInt(input.msgId) : null;
        const readStoredTranscript = async () => {
          if (msgId === null || !input.automatic) return undefined;
          const row = await services.msgs.getRawElements(msgId);
          const voice = row?.elements.find(
            (element) => element.kind === 'ptt' && element.fileName === input.name,
          );
          return voice?.kind === 'ptt' ? voice.pttTranscript : undefined;
        };
        await services.sentVoiceTranscripts?.flush();
        if (ctx.services !== services)
          return { success: false, error: '账号已切换，已停止语音转写。' };
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        const stored = await readStoredTranscript();
        if (stored) return { success: true, text: stored };

        const checkSource = () => {
          if (ctx.services !== services) throw new Error('账号已切换，已停止语音转写。');
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        };
        const recognizeOnline = async (): Promise<TranscribeResult> => {
          checkSource();
          const record = services.accountConfig.getRecord();
          const backendReady =
            probeCaptureBackend().available ||
            Boolean(record?.uin && (await onlineTranscriber.canUseQqSync(record.uin)));
          if (
            !record?.uin ||
            !record.qqOnline ||
            !record.qqPid ||
            !fullModeAllowed(ctx) ||
            !backendReady
          )
            return { success: false, error: 'QQ 在线转写未就绪' };
          if (msgId === null) return { success: false, error: '此语音可用本地模型转写' };
          const message = await services.msgs.getChatMessageForVoice(msgId);
          const ref = message && findChatVoiceRef(message, input.name, input.token);
          const request = ref && toOnlineVoiceRequest(ref);
          if (!request) return { success: false, error: '此语音可用本地模型转写' };
          const text = await onlineTranscriber.transcribeOne(record.uin, request, checkSource);
          return text === undefined
            ? { success: false, error: 'QQ 在线转写未返回结果' }
            : { success: true, text };
        };
        const recognizeLocal = async (): Promise<TranscribeResult & { deferred?: boolean }> => {
          const modelId = boot.userConfig.getLocalModelId('voice');
          if (!modelId) return { success: false, error: '请先下载本地语音模型' };
          const model = getVoiceModel(modelId);
          if (!model) return { success: false, error: '转录模型不存在' };

          const status = boot.voiceTranscribe.getModelStatus(modelId);
          if (!status?.downloaded) return { success: false, error: '转录模型未下载' };

          // Locate the silk on disk; fall back to an rkey-backed CDN download (same
          // path the ptt media protocol uses).
          const { resolveVoiceSilk } = await import('../../media_protocol');
          const localOnly = Boolean(input.automatic && transferRestricted());
          const silk = await resolveVoiceSilk(
            services,
            {
              ...input,
              msgId: input.forward?.carrierId ?? input.msgId,
              conv: input.forward?.conv ?? '',
              ...(input.forward
                ? {
                    fwdMsgId: input.msgId,
                    fwdKind: input.forward.kind,
                    fwdResId: input.forward.resId,
                  }
                : {}),
            },
            checkSource,
            localOnly,
          );
          if (!silk)
            return localOnly
              ? { success: false, deferred: true, error: '省流量模式已暂缓自动转写' }
              : { success: false, error: '未找到语音文件' };

          const { decodeSilkToWav16kBuffer } = await import('../../voice');
          const wav = await decodeSilkToWav16kBuffer(silk);
          if (!wav) return { success: false, error: '语音解码失败' };

          const paths = boot.voiceTranscribe.resolveModelPaths(modelId);
          if (!paths.model || !paths.tokens) return { success: false, error: '模型文件缺失' };

          const { transcribeWav } = await import('../../transcribe/engine');
          return transcribeWav(
            wav,
            { model: paths.model, tokens: paths.tokens },
            { engine: model.engine, languages: model.languages },
          );
        };

        const order =
          input.automatic || msgId === null
            ? (['local'] as const)
            : boot.userConfig.getSetting('voiceTranscribe').priority === 'qq'
              ? (['qq', 'local'] as const)
              : (['local', 'qq'] as const);
        const errors = [];
        let source: 'local' | 'qq' = order[0];
        let result: TranscribeResult & { deferred?: boolean } = { success: false };
        for (const candidate of order) {
          checkSource();
          result = await (candidate === 'qq' ? recognizeOnline() : recognizeLocal()).catch(
            (error: unknown): TranscribeResult => ({
              success: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          if (result.deferred) return result;
          if (result.success) {
            source = candidate;
            break;
          }
          if (result.error) errors.push(result.error);
        }
        if (!result.success) return { success: false, error: errors.join('。') || '识别失败' };
        const text = result.text ?? '';
        if (ctx.services !== services)
          return { success: false, error: '账号已切换，已停止保存转写' };
        checkSource();
        if (msgId !== null) {
          // Best-effort: a failed back-write must not lose the text we just got.
          // Only the TEXT goes back to the DB — `pttTranscript` (45923) is the
          // field QQ itself reads, so it must stay a plain string. Emotion and
          // events ride alongside in the response instead.
          const written = await services.msgs
            .setPttTranscript(msgId, input.name, text, {
              ifEmpty: input.automatic,
              current: () => ctx.services === services,
            })
            .catch(() => false);
          if (input.automatic && !written) {
            const currentText = await readStoredTranscript();
            if (currentText) return { success: true, text: currentText };
          }
        }
        return {
          success: true,
          text,
          source,
          emotion: result.emotion ?? null,
          events: result.events ?? [],
        };
      },
    ),

  /** 数据库损坏反馈：打包日志/settings.db/密钥算法配置/检查报告到缓存目录，并打开文件夹 + GitHub/QQ。 */
  collectDbDamageFeedback: procedure
    .input(z.object({ target: z.enum(['github', 'qqgroup']) }))
    .mutation(
      async ({
        input,
      }): Promise<{
        ok: boolean;
        folder?: string;
        files?: string[];
        errors?: string[];
        openError?: string | null;
      }> => {
        const ctx = getAppContext();
        const session = ctx.account;
        const boot = ctx.bootstrap;
        const platform = ctx.platform;
        if (!boot) return { ok: false, errors: ['原生组件未就绪'] };
        if (!session) return { ok: false, errors: ['未打开账号'] };
        if (!platform) return { ok: false, errors: ['原生组件未就绪'] };

        const uin = session.context.uin;
        const dbDir = platform.ntDbDir(uin) ?? dirname(session.msgDbPath);
        // 复用日志目录里最新一份检查报告；没有的话现场重查并生成一份。
        let reportPath = findLatestDbHealthReport();
        if (!reportPath) {
          try {
            const failures = await checkAccountDatabaseHealth(session, platform);
            reportPath = writeDbHealthReport({ failures, uin, dbDir });
          } catch (e) {
            reportPath = writeDbHealthReport({
              failures: [],
              uin,
              dbDir,
              checkError: e instanceof Error ? e.message : String(e),
            });
          }
        }

        await flushFileLogger();
        const result = collectDbDamageFeedback({
          uin,
          dbKey: session.context.dbKey,
          algos: session.context.algos,
          dbDir,
          cacheDir: boot.userConfig.cacheBaseDir(),
          reportPath,
        });

        // 打开文件夹 + 默认浏览器（GitHub）或 QQ 深链接（交流群）。
        let openError: string | null = null;
        try {
          await getHost().revealPath(result.folder);
        } catch (e) {
          openError = e instanceof Error ? e.message : String(e);
        }
        const openExternal = async (url: string, label: string): Promise<void> => {
          try {
            await getHost().openExternal(url);
          } catch (e) {
            openError =
              (openError ? `${openError}；` : '') +
              `${label}：${e instanceof Error ? e.message : String(e)}`;
          }
        };
        if (input.target === 'github') {
          await openExternal('https://github.com/weq-devs/WeQ/issues', '打开 GitHub 失败');
        } else {
          await openExternal(
            'tencent://ntqq-open/?subCmd=flashTransfer&action=openTransPage&actionParams={"fileSetId":"","allChecked":"","selectedItems":"","sourceType":"share"}',
            '唤起 QQ 失败',
          );
        }

        return {
          ok: true,
          folder: result.folder,
          files: result.files,
          errors: result.errors,
          openError,
        };
      },
    ),
});

/**
 * 克隆体 / 克隆群在会话列表上的「最近活动」：取最新会话的最后一条消息。
 *
 * 这些数据不在 QQ 数据库里，只在 AgentLab 的 JSON 会话库里；不在这里投影出去，
 * 列表就只能显示画像更新时间、预览永远是空的。
 */
function directoryReadPositions(
  state: ReturnType<typeof currentDraftState>,
  kind: string,
  latest: Record<string, string>,
): Record<string, string> {
  const reads = state.snapshot().records.reads ?? {};
  // 首次启用只建立当前历史基线；以后新增的消息按独立阅读水位计数。
  if (!reads[`initialized:${kind}`]) {
    state.records('reads', { ...latest, [`initialized:${kind}`]: '1' }, true);
    return state.snapshot().records.reads as Record<string, string>;
  }
  return reads as Record<string, string>;
}

async function directoryUnread(
  reads: Record<string, string>,
  key: string,
  position: string,
  countAfter: (after: string) => number | Promise<number>,
) {
  const after = reads[key] ?? '0';
  const count = newerReadPosition(position, after) ? await countAfter(after) : 0;
  return {
    directoryRead: { key, position },
    unreadCount: Math.max(count, reads[directoryUnreadKey(key)] ? 1 : 0),
  };
}

function generatedDirectoryReadState<T extends { ts: number }>(
  state: ReturnType<typeof currentDraftState>,
  kind: string,
  histories: ReadonlyMap<string, T[]>,
  isReply: (turn: T) => boolean,
) {
  const latest = Object.fromEntries(
    [...histories].map(([id, turns]) => [
      `${kind}:${id}`,
      String(turns.reduce((max, turn) => (isReply(turn) ? Math.max(max, turn.ts) : max), 0)),
    ]),
  );
  const reads = directoryReadPositions(state, kind, latest);
  return (id: string) => {
    const key = `${kind}:${id}`;
    const after = Number(reads[key] ?? 0);
    const count =
      histories
        .get(id)
        ?.reduce((total, turn) => total + Number(isReply(turn) && turn.ts > after), 0) ?? 0;
    return {
      directoryRead: { key, position: latest[key]! },
      unreadCount: Math.max(count, reads[directoryUnreadKey(key)] ? 1 : 0),
    };
  };
}

// 分类是收集查询集和计数分流的唯一依据，两处必须共用，否则会出现
// 「归到 c2c 计数、却没被 countByUids 查过」的会话恒显示 0 条 —— 公众号
// (KCHATTYPETEMPPUBLICACCOUNT=103) 等枚举名不含 'C2C' 的临时会话就是这样：
// 消息其实在 c2c_msg_table，只是没进查询集。dataline 走独立表单独计数，
// 其余一切都按 c2c 归类（能查到就显示真实条数，查不到才是 0）。
//
// 用 codec 的 classifyChatType 严格分类，不能按子串猜：群聊发起的临时会话
// KCHATTYPETEMPC2CFROMGROUP（100）名字里含 'GROUP'，按子串判会被丢进 group
// 查询集，而它的消息其实在 c2c_msg_table —— 于是恒显示 0 条、类型显示成
// 群聊、导出走群消息表导空。
function conversationCountKind(chatType: string | number): 'group' | 'dataline' | 'c2c' {
  const kind = classifyChatType(chatType);
  if (kind === 'group') return 'group';
  if (kind === 'dataline') return 'dataline';
  return 'c2c';
}

async function countConversationMessages(
  contacts: ReadonlyArray<{ chatType: string | number; targetUid: string }>,
): Promise<Record<string, number>> {
  const groupCodes = contacts
    .filter((c) => conversationCountKind(c.chatType) === 'group')
    .map((c) => c.targetUid);
  const c2cUids = contacts
    .filter((c) => conversationCountKind(c.chatType) === 'c2c')
    .map((c) => c.targetUid);
  const datalineUids = contacts
    .filter((c) => conversationCountKind(c.chatType) === 'dataline')
    .map((c) => c.targetUid);

  const account = getAppContext().account;
  async function countBatches(
    ids: string[],
    fetch: (batch: string[]) => Promise<Record<string, number>>,
  ) {
    const counts: Record<string, number> = {};
    for (let offset = 0; offset < ids.length; offset += 500) {
      Object.assign(counts, await fetch(ids.slice(offset, offset + 500)));
    }
    return counts;
  }
  const [groupCounts, c2cCounts, datalineCounts] = await Promise.all([
    countBatches(
      groupCodes,
      (batch) => account?.groupMsgs.countByGroups(batch) ?? Promise.resolve({}),
    ),
    countBatches(c2cUids, (batch) => account?.c2cMsgs.countByUids(batch) ?? Promise.resolve({})),
    countBatches(
      datalineUids,
      (batch) => account?.datalineMsgs.countByUids(batch) ?? Promise.resolve({}),
    ),
  ]);

  const result: Record<string, number> = {};
  for (const c of contacts) {
    const kind = conversationCountKind(c.chatType);
    const count =
      kind === 'group'
        ? (groupCounts[c.targetUid] ?? 0)
        : kind === 'dataline'
          ? (datalineCounts[c.targetUid] ?? 0)
          : (c2cCounts[c.targetUid] ?? 0);
    result[`${kind}:${c.targetUid}`] = count;
  }
  return result;
}

import { retainAiImage } from '../../ai_images';
