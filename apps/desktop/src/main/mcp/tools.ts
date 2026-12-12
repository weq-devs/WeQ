import { convertNativeFont } from '@weq/native';
import * as timeFormat from '@weq/time';
/**
 * Transport-agnostic tool registry.
 *
 * One source of truth for the capabilities WeQ exposes to AI clients.
 * The MCP HTTP server (`./server.ts`) is its first consumer; a future in-app
 * assistant (Anthropic SDK tool runner) can reuse the very same `run` functions
 * — so the business logic lives here exactly once.
 *
 * Each tool's `run` resolves the *current* account's services via
 * `getAppContext().services`, with assistant calls bound to their originating
 * session so they cannot follow account switches. Results use IPC-safe wire
 * shapes (bigint → string) with the same `serde` helpers the tRPC router uses.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod/v3';
import {
  databasePerformance,
  rankHitsByRelevance,
  type FtsRecordBounds,
  type HistoryCursor,
} from '@weq/db';
import { listSettings } from '@weq/service/settings-catalog';
import { createPinyinMatcher } from '@weq/codec/pinyin-search';
import { dressKind } from '@weqbot/protocol';
import { getAppContext, type AccountServices } from '../context/app_context';
import { fullModeAllowed } from '../context/full_mode';
import { assertAccountToolScope, toolExecutionOptions } from './account_scope';
import { mailAttachmentForTool, mailDetailForTool, mailSummaryForTool } from './mail_tools';
import { chatVideoForTool } from './chat_video_download';
import {
  chatFileForTool,
  chatVoiceForTool,
  groupFileForTool,
  readMcpMessage,
} from './chat_file_download';
import {
  listFeaturesInput,
  getFeatureInput,
  listFeatureDefinitions,
  getFeatureDefinition,
} from './feature_tools';
import {
  callCapability,
  callCapabilityInput,
  getCapability,
  getCapabilityInput,
  listCapabilities,
  listCapabilityInput,
} from './capability_tools';
import { runAssistantTool } from './openai_tools';
import {
  DEFAULT_ANALYTICS_TIMEOUT_MS,
  DEFAULT_ANALYZE_IMAGE_VISION_TIMEOUT_MS,
  DEFAULT_SEARCH_TIMEOUT_MS,
  MAX_HEAVY_QUERY_TIMEOUT_MS,
  MIN_HEAVY_QUERY_TIMEOUT_MS,
  isBudgetTimeout,
  runHeavyMcpQuery,
} from './heavy_query_guard';
import { listUnreadConversationsForTool } from './unread_tools';
import { sampleDbTableForTool } from './db_sample_tool';
import { nextAlbumMediaCursor } from '../account_resource_exports';
import { hasAccountSwitchSubscriber, pushAccountSwitchRequest } from '../account_switch_bus';
import {
  classifyChatType,
  ChatType,
  datalineName,
  isDatalineSelfUid,
  isDatalineUid,
  isGroupTempChatType,
  messageFontSizeEffect,
  ProtoMsg,
} from '@weq/codec';
import { WalletFlag48417Wire } from '@weq/codec/proto/msg/element';
import { parseInput } from '@weq/codec/raw';
import {
  decodeSsoHandlePacket,
  prePackRedBag,
  RedBagPasswordPool,
  RedBagPrePack,
  type OcrBlock,
} from '@weqbot/protocol';
import type {
  AntiRecallStatus,
  DressMallItem,
  OcrResultCache,
  RenderElement,
  SendDress,
  SendElement,
} from '@weq/service';
import {
  antiRecallRestartLabel,
  antiRecallRuntimeState,
  antiRecallStateLabels,
} from '../../shared/anti_recall_status';
import {
  computeBkn,
  DressAppId,
  fetchClientKey,
  fetchDownloadRkeys,
  getDressIndexStore,
  getHost,
  requireDevelopmentDressTools,
  collectionSearchDocument,
  HonorType,
  localOcrBlocker,
  normalizeMallItems,
  ocrCacheFor,
  ocrCacheKey,
  resolveGroupSenderPage,
  logErrorContext,
} from '@weq/service';
import { searchCatalog } from '../market_catalog';
import { resolveResource } from '../resource';
import { resolveLocalOcrModel, runLocalOcr } from '../ocr/local';
import { prefilterAutomaticOcr } from '../ocr/prefilter';
import { decodeBlobBytes, decodeBlobHex, decodeBlobText } from './blob_decoder';
import {
  JS_SANDBOX_DEFAULT_TIMEOUT_MS,
  JS_SANDBOX_MAX_TIMEOUT_MS,
  runJsSandbox,
} from './js_sandbox';
import {
  elementAiDetail,
  elementToAiTextWithOcr,
  elementsToAiText,
  elementsToAiTextWithOcr,
  mediaForElements,
  mentionAllKind,
} from './msg_rich';
import {
  recentContactToWire,
  groupDetailToWire,
  groupMemberToWire,
  buddyToWire,
  userProfileToWire,
  groupEssenceToWire,
  groupBulletinToWire,
  forwardRecordToWire,
  collectionItemToWire,
} from '../ipc/serde';

/**
 * A capability, described once, consumable by any transport (MCP / assistant).
 *
 * Intentionally non-generic so a heterogeneous `AiTool[]` is well-typed — the
 * per-tool arg inference lives in the `tool()` builder below, not in this stored
 * shape (a generic `run` param would make the array invariant and unassignable).
 */
export interface AiTool {
  name: string;
  description: string;
  /** 外部只读 MCP 与受限沙箱使用的描述（省略内部专有工具或本机路径说明）。 */
  externalDescription?: string;
  /** Zod object schema; `.shape` is handed to MCP / converted for the assistant. */
  input: z.ZodObject<z.ZodRawShape>;
  /** 外部 MCP 与内置沙箱使用的收窄 schema（省略本机路径等敏感入参）。 */
  externalInput?: z.ZodObject<z.ZodRawShape>;
  /** Returns plain JSON-serializable data (no bigint / Uint8Array). */
  run: (args: Record<string, unknown>) => Promise<unknown>;
  /**
   * Exclude from the external read-only MCP server (`server.ts`); only the in-app
   * assistant may call it. Use for tools with side effects (e.g. writing an export
   * file) so the public MCP surface stays strictly read-only.
   */
  assistantOnly?: boolean;
  structuredResult?: boolean;
}

function toolContext(): ReturnType<typeof getAppContext> {
  assertAccountToolScope();
  return getAppContext();
}

function services(): AccountServices {
  const svc = toolContext().services;
  if (!svc) {
    throw new Error('当前没有已登录的账号，请先在 WeQ 里进入一个账号。');
  }
  return svc;
}

async function withMail<T>(run: (mail: AccountServices['mail']) => Promise<T>): Promise<T> {
  const account = services();
  const result = await run(account.mail);
  if (toolContext().services !== account) throw new Error('账号或数据源已切换，请重新查询邮件。');
  return result;
}

function accountReadScope(online = false) {
  const account = services();
  const configId = account.accountConfig.getRecord()?.configId;
  const pid = online ? onlinePid() : undefined;
  const { signal } = toolExecutionOptions();
  const check = () => {
    signal?.throwIfAborted();
    if (services() !== account || account.accountConfig.getRecord()?.configId !== configId)
      throw new Error('账号或数据源已切换，请重新查询');
    if (online && onlinePid() !== pid) throw new Error('QQ 运行时已改变，请重新查询');
  };
  check();
  return { account, check };
}

const groupResourceCode = z
  .string()
  .trim()
  .regex(/^[1-9]\d{0,9}$/);

const chatMediaTarget = z.object({
  kind: z.enum(['c2c', 'group']).describe('私聊或群聊'),
  conv: z.string().min(1).max(128).describe('私聊对方 uid 或群号'),
  msgId: z
    .string()
    .regex(/^[1-9]\d{0,19}$/)
    .describe('所在消息的数字 msgId'),
});

// ── 在线能力（凭据 / OIDB 协议 / Web CGI）公共小工具 ─────────────────────────

/** 当前账号的 QQ 进程 pid；离线 / 完全离线模式时抛可读错误。 */
function onlinePid(): number {
  const ctx = toolContext();
  const record = services().accountConfig.getRecord();
  if (!record?.qqOnline || !record.qqPid) {
    throw new Error('需要先登录该账号的 QQ 客户端（本工具要走在线实例）。');
  }
  if (!fullModeAllowed(ctx)) {
    throw new Error('已开启完全离线模式（自动读取 QQ 内存 已关闭），本工具不可用。');
  }
  return record.qqPid;
}

/** QQ PID for Web credentials, respecting the separate low-mode pt_login option. */
function webCredentialPid(): number {
  const ctx = toolContext();
  const record = services().accountConfig.getRecord();
  if (!record?.qqOnline || !record.qqPid) throw new Error('需要先登录该账号的 QQ 客户端。');
  const mode = ctx.bootstrap?.userConfig.getSetting('qqCapabilityMode');
  const lowMode = mode === 'read-only' || mode === 'local';
  if (lowMode) {
    if (!ctx.bootstrap?.userConfig.getSetting('ptLoginCredentialsEnabled'))
      throw new Error('请在 QQ 能力档位中开启低档位 pt_login 凭据获取。');
  } else if (!fullModeAllowed(ctx)) {
    throw new Error('本次运行尚未启用 QQ 在线能力。');
  }
  return record.qqPid;
}

/** 当前账号的 uin（字符串形式）。 */
function currentUin(): string {
  const uin = toolContext().account?.context.uin;
  if (!uin) throw new Error('当前没有已登录的账号。');
  return String(uin);
}

/**
 * 图片文字识别的**在线那条腿**（OIDB 0xe07_0）现在能不能走 —— 口径与 IPC 的
 * `ocrOnlineBlocker`（`main/ipc/routers/account.ts`）完全一致：QQ 在线 + 未开完全离线
 * 模式 + 发包凭据（a2 / d2 / d2key / guid）齐全。这条链路既要借在线 QQ 的进程发包，
 * 又要现签一条媒体下载 rkey，缺任一项都跑不动。
 *
 * 能走返回 null；不能走返回**给人看的原因**（工具会把它放进 `notes`，让调用者知道
 * 这次为什么没走在线）。
 */
function ocrOnlineBlocker(): string | null {
  const record = services().accountConfig.getRecord();
  if (!record?.qqOnline || !record.qqPid) return '该账号的 QQ 未在线，走不了在线识别。';
  if (!fullModeAllowed(toolContext())) {
    return '已开启完全离线模式（自动读取 QQ 内存 已关闭），在线识别不可用。';
  }
  const session = record.session;
  if (!session?.a2 || !session?.d2 || !session?.d2Key || !record.guid) {
    return '本机账号物料不全（a2 / d2 / d2key / guid），在线识别发不了包。';
  }
  return null;
}

/** 识别结果 → 整段文字（一行一段，空行丢掉）。在线 / 本地两条腿共用同一口径。 */
function ocrBlocksToText(blocks: readonly OcrBlock[]): string {
  return blocks
    .map((block) => block.text)
    .filter((text) => text.trim() !== '')
    .join('\n');
}

/** 一条腿的结果 → 回给调用者的文字框（`includeBoxes` 时才带）。 */
function ocrBoxes(blocks: readonly OcrBlock[]): Array<Record<string, unknown>> {
  return blocks.map((block) => ({
    text: block.text,
    x: block.rect.x,
    y: block.rect.y,
    width: block.rect.width,
    height: block.rect.height,
    confidence: block.field2,
  }));
}

/**
 * 识别结果缓存（与灯箱 / 导出共用一份，见 `@weq/service` 的 `common/ocr_cache.ts`）。
 * bootstrap 没就绪时返回 null —— 缓存只是加速，拿不到就照常识别。
 */
function ocrResultCache(): OcrResultCache | null {
  const boot = toolContext().bootstrap;
  if (!boot) return null;
  try {
    return ocrCacheFor(boot.userConfig.cacheDir('ocr'));
  } catch {
    return null;
  }
}

/**
 * 这张图在缓存里的键：元素 md5 优先，其次文件名（QQ 的图片文件名就是 `<md5>.<ext>`）。
 *
 * 归一规则在 `@weq/service` 的 `ocrCacheKey` 里（只认 hex）：聊天图片与
 * `~/…/Pic/<月>/Ori/<md5>.jpg` 这类本机路径因此天然对上同一个键。
 */
function ocrCacheKeyOf(md5: string, fileName: string): string | null {
  return ocrCacheKey(md5) ?? ocrCacheKey(fileName);
}

/** 原生 ntHelper 绑定（未加载时抛错）。 */
function ntHelper() {
  const nt = toolContext().platform?.native.ntHelper;
  if (!nt) throw new Error('原生组件未加载。');
  return nt;
}

/** 商城工具的统一结果信封。 */
function dressMallResult(
  kind: string,
  mode: string,
  items: DressMallItem[],
  total: number,
  note: string,
): unknown {
  return {
    ok: true,
    kind,
    mode,
    total,
    count: items.length,
    items: items.map((i) => ({
      itemId: i.itemId,
      name: i.name,
      kind,
      ...(i.labels.length ? { labels: i.labels } : {}),
      ...(i.price ? { price: i.price } : {}),
      ...(i.previewUrl ? { previewUrl: i.previewUrl } : {}),
      ...(i.mallName ? { mallName: i.mallName } : {}),
    })),
    note,
  };
}

// ── 给 LLM 的紧凑消息投影 ──────────────────────────────────────────────────
// 原始 wire 形（msgId/msgSeq/conv/senderUid/elementId…）字段多、占 token，且大模型
// 分不清「谁发的」。这里统一压成 { time, sender(昵称), mine, text } —— 单一事实源，
// MCP 外部客户端和内置助手都受益；渲染端不走这些工具，不受影响。

/** 紧凑消息行：发送者昵称 + 是否本人(mine) + 纯文本，时间正序由调用方保证。 */
interface AiMsgLine {
  time: string;
  sender: string;
  mine: boolean;
  text: string;
  /** 稳定消息标识（仅 includeIds 时附上，供 get_message_details 回查）。 */
  msgId?: string;
  msgSeq?: string;
  /** 原始 Unix 秒与稳定发送者，供只读消费者使用，不依赖 SQL 工具。 */
  sendTime?: string;
  senderUid?: string;
  elementCount?: number;
  deletedKind?: string;
  recall?: true;
  mentionAll?: ReturnType<typeof mentionAllKind>;
  /**
   * 发送方本地 client sequence（列 40005，仅私聊有值，仅 includeIds 时附上）——
   * 私聊引用回复要把它当 `replyToClientSeq` 传回去，只用 msgSeq 定位不到原消息。
   */
  clientSeq?: string;
  /** 是否为 aroundMsgId 定位的锚点消息。 */
  anchor?: true;
  /** 与上一条（更早那条）的时间间隔，人读形式（如「2小时」）；仅在间隔较大时附上。 */
  gap?: string;
}

/**
 * `includeIds` 的统一输出：稳定 id（msgId / msgSeq），外加私聊才有的 `clientSeq`
 * —— 后者是私聊引用回复的**唯一**正确指针（见 {@link AiMsgLine.clientSeq}）。
 */
function msgIdsOf(row: {
  msgId: bigint;
  msgSeq: bigint;
  clientSeq?: bigint;
}): Pick<AiMsgLine, 'msgId' | 'msgSeq' | 'clientSeq'> {
  const clientSeq = row.clientSeq ?? 0n;
  return {
    msgId: String(row.msgId),
    msgSeq: String(row.msgSeq),
    ...(clientSeq > 0n ? { clientSeq: String(clientSeq) } : {}),
  };
}

const _pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** epoch 秒 → 完整北京日期与时分秒。 */
function fmtTime(sec: bigint | number): string {
  return Number(sec) > 0 ? timeFormat.formatUnixTime(sec) : '';
}

/** 单日消息也返回完整的北京时间，避免复制后失去日期与秒。 */
function hhmm(sec: bigint | number): string {
  return fmtTime(sec);
}

/** epoch 秒 → 北京日期，供日期范围和聚合标签使用。 */
function fmtDate(sec: bigint | number): string {
  return timeFormat.formatDate(timeFormat.unixDate(sec));
}

/** 秒数 → 精简中文时长（如「3天」「5小时」「12分钟」「刚刚」）。给「距今多久/间隔多久」用。 */
function humanDuration(sec: number): string {
  return sec < 60 ? '刚刚' : timeFormat.formatDuration(sec, 'approximate');
}

/** 容错解析翻页游标（模型回传，可能带空格/非法字符）；解析失败视作「无游标」而非抛错。 */
function safeBigint(text: string): bigint | null {
  try {
    return BigInt(text.trim());
  } catch {
    return null;
  }
}

function messageBefore(text: string): bigint | HistoryCursor | undefined {
  const value = text.trim();
  if (!value) return;
  if (!value.startsWith('v1:')) return safeBigint(value) ?? undefined;
  const match = /^v1:(-?\d{1,19}):(-?\d{1,19}):(-?\d{1,19})$/.exec(value);
  if (match) {
    const [msgSeq, sendTime, msgId] = match.slice(1).map(BigInt) as [bigint, bigint, bigint];
    if ([msgSeq, sendTime, msgId].every((part) => BigInt.asIntN(64, part) === part))
      return { msgSeq, sendTime, msgId };
  }
  throw new Error('消息翻页游标无效，请使用上一页返回的 nextBefore');
}

const nextMessageBefore = (row: HistoryCursor | undefined): string =>
  row ? `v1:${row.msgSeq}:${row.sendTime}:${row.msgId}` : '';

function currentMessageSelfUin(): bigint {
  const uin = safeBigint(toolContext().account?.context.uin ?? '') ?? 0n;
  return uin > 0n ? uin : -1n;
}

/**
 * 排行/统计类工具的「范围说明」信封字段。给 LLM 一个恒定可读的窗口描述 + coverage 提醒，
 * 让低质模型每轮都看到「算的是哪段、数据可能不全」，而不是靠 system prompt 一句话约束。
 */
function rangeLabel(days: number, windowStart: number | null): string {
  if (days > 0 && windowStart) return `最近 ${days} 天（${fmtDate(windowStart)} 起至今）`;
  return '全部本地历史';
}

/** 解析检索工具的时间与发送者过滤参数，并支持 `s1:<sendTime>:<msgId>` 翻页游标。 */
function parseSearchCursor(text: string): { sendTime: bigint; msgId: bigint } | undefined {
  const value = text.trim();
  if (!value) return undefined;
  const match = /^s1:(-?\d{1,19}):(-?\d{1,19})$/.exec(value);
  if (match) {
    const sendTime = BigInt(match[1]!);
    const msgId = BigInt(match[2]!);
    if (BigInt.asIntN(64, sendTime) === sendTime && BigInt.asIntN(64, msgId) === msgId) {
      return { sendTime, msgId };
    }
  }
  throw new Error('搜索翻页游标无效，请使用上一页返回的 nextBefore');
}

const nextSearchCursor = (hit: { sendTime: bigint; msgId: bigint } | undefined): string =>
  hit ? `s1:${hit.sendTime}:${BigInt.asIntN(64, hit.msgId)}` : '';

async function resolveSearchBounds(
  svc: AccountServices,
  opts: {
    mineOnly?: boolean;
    sender?: string;
    startDate?: string;
    endDate?: string;
    before?: string;
    extraKeywords?: readonly string[];
    days?: number;
  },
): Promise<{ bounds: FtsRecordBounds; selfUid: string; hasBounds: boolean }> {
  const selfUid = await currentSelfUid(svc);
  const bounds: FtsRecordBounds = {};
  let hasBounds = false;
  if (opts.mineOnly) {
    if (!selfUid) throw new Error('当前账号尚未解析出自身 uid，无法按「仅自己」筛选');
    bounds.senderUid = selfUid;
    hasBounds = true;
  } else if (opts.sender?.trim()) {
    bounds.senderUid = await resolveConv(svc, 'c2c', opts.sender.trim());
    hasBounds = true;
  }
  if (opts.startDate?.trim()) {
    bounds.start = dayWindow(opts.startDate).startSec;
    hasBounds = true;
  } else if (opts.days && opts.days > 0) {
    bounds.start = Math.floor(Date.now() / 1000) - opts.days * 86400;
    hasBounds = true;
  }
  if (opts.endDate?.trim()) {
    bounds.end = dayWindow(opts.endDate).endSec - 1;
    hasBounds = true;
  }
  if (bounds.start !== undefined && bounds.end !== undefined && bounds.start > bounds.end) {
    throw new Error('检索结束日期不能早于开始日期');
  }
  if (opts.before?.trim()) {
    bounds.before = parseSearchCursor(opts.before);
    hasBounds = true;
  }
  const extras = (opts.extraKeywords ?? []).map((item) => item.trim()).filter(Boolean);
  if (extras.length) {
    bounds.extraKeywords = extras;
    hasBounds = true;
  }
  return { bounds, selfUid, hasBounds };
}

async function profilesByUidsChunked(svc: AccountServices, uids: readonly string[]) {
  const unique = [...new Set(uids.filter(Boolean))];
  if (!unique.length || typeof svc.profile?.profilesByUids !== 'function') return [];
  const out = [];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = await svc.profile.profilesByUids(unique.slice(i, i + 500));
    out.push(...chunk);
  }
  return out;
}

async function listAllGroupsUnbounded(svc: AccountServices) {
  const groups = [];
  const seen = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    const page = await svc.groupInfo.listAllGroups(1000, offset);
    let added = 0;
    for (const g of page) {
      const code = g.groupCode.toString();
      if (seen.has(code)) continue;
      seen.add(code);
      groups.push(g);
      added++;
    }
    if (page.length < 1000 || added === 0) break;
  }
  return groups;
}

async function listAllBuddiesUnbounded(svc: AccountServices) {
  // 无参数调用与 ProfileService.listExportFriends 一致，扫全量好友且兼容忽略分页参数的测试替身。
  return svc.profile.listBuddies();
}

function convDisplayTime(raw: bigint | number | string | undefined): string {
  const sec = Number(raw ?? 0);
  return sec > 0 ? fmtTime(sec) : '';
}

/** 排行类工具的统一 coverage 提醒——只统计本地已同步的消息。 */
const RANK_COVERAGE = '仅基于本地已同步的聊天记录统计；未漫游/未拉取的历史不计入。';
const SEARCH_COVERAGE = '仅搜索 QQ 本地消息索引。新消息和未进入索引的消息可能搜不到。';

/**
 * 解析「某天」为北京 [startSec, endSec) 半开窗口（秒），默认今天。
 * date 形如 YYYY-MM-DD；非法时抛出可读错误。给「今日/某天」类工具单一事实源。
 */
function dayWindow(date?: string): { startSec: number; endSec: number; label: string } {
  const result = timeFormat.calendarDayWindow(date);
  if (!result) throw new Error('无效日期：应为有效的 YYYY-MM-DD 北京日期');
  return result;
}

/**
 * 解析一个「日期区间」为本地 [startSec, endSec) 半开窗口（秒）。start/end 均为
 * YYYY-MM-DD，end 含当天（内部 +1 天转半开）。给 compare_periods 的任意两段对比用。
 */
function rangeWindow(
  start: string,
  end: string,
): { startSec: number; endSec: number; label: string } {
  if (!start.trim() || !end.trim()) throw new Error('区间起止日期不能为空');
  const a = dayWindow(start),
    b = dayWindow(end);
  if (b.endSec <= a.startSec) throw new Error('区间结束日期不能早于开始日期');
  return { startSec: a.startSec, endSec: b.endSec, label: `${a.label} ~ ${b.label}` };
}

/**
 * 从 RecentContact.chatType 判定会话类型（兼容字符串枚举与数字）。
 *
 * 走 codec 的严格分类而不是 `includes('C2C'/'GROUP')`：临时会话枚举名与群聊
 * 枚举名互相包含（KCHATTYPETEMPC2CFROMGROUP 同时含 C2C 与 GROUP），子串判既
 * 会看判断顺序出错，也会漏掉名字里不含 'C2C' 的 KCHATTYPETEMPFRIENDVERIFY
 * （101）。direct（1/99/100/101）归 c2c，group（2）归 group，其余排除。
 */
function convKindOf(chatType: unknown): 'c2c' | 'group' | null {
  const kind = classifyChatType(chatType as string | number);
  if (kind === 'direct') return 'c2c';
  if (kind === 'group') return 'group';
  return null;
}

/** 私聊 conv 允许传 QQ 号（纯数字），自动解析为本地对应的 uid；解析不到时保持原值。 */
async function resolveConv(
  svc: AccountServices,
  kind: 'c2c' | 'group',
  conv: string,
): Promise<string> {
  if (kind !== 'c2c' || !/^[1-9]\d{4,19}$/.test(conv)) return conv;
  const uin = BigInt(conv);
  const mapped = toolContext().account?.uidMap?.uidByUin(uin);
  if (mapped) return mapped;
  const profile = await svc.profile?.getProfileByUin?.(uin);
  if (profile?.uid) return profile.uid;
  return conv;
}

async function buddyCategoryNames(svc: AccountServices): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (typeof svc.profile?.listCategories !== 'function') return map;
  const categories = await svc.profile.listCategories();
  for (const cat of categories) {
    if (cat.name) map.set(cat.id, cat.name);
  }
  return map;
}

type SelfGroupRole = 'owner' | 'admin' | 'member';

async function currentSelfUid(svc: AccountServices): Promise<string> {
  const cached =
    typeof svc.profile?.getCachedSelfProfile === 'function'
      ? await svc.profile.getCachedSelfProfile()
      : null;
  if (cached?.uid) return cached.uid;
  const live =
    typeof svc.profile?.getSelfProfile === 'function' ? await svc.profile.getSelfProfile() : null;
  return live?.uid ?? '';
}

async function selfGroupRoles(
  svc: AccountServices,
  groups: ReadonlyArray<{ groupCode: bigint; ownerUid?: string }>,
): Promise<Map<string, SelfGroupRole>> {
  const roles = new Map<string, SelfGroupRole>();
  if (groups.length === 0) return roles;
  const selfUid = await currentSelfUid(svc);
  if (!selfUid) return roles;
  const needMemberLookup = groups.some((g) => g.ownerUid !== selfUid);
  const memberAdmin = new Map<string, number>();
  if (needMemberLookup && typeof svc.groupInfo?.listUserGroups === 'function') {
    const memberships = await svc.groupInfo.listUserGroups(selfUid, 'all', 0);
    for (const m of memberships) {
      memberAdmin.set(m.groupCode.toString(), m.adminFlag);
    }
  }
  for (const g of groups) {
    const code = g.groupCode.toString();
    if (g.ownerUid && g.ownerUid === selfUid) {
      roles.set(code, 'owner');
    } else if (memberAdmin.has(code)) {
      roles.set(code, (memberAdmin.get(code) ?? 0) > 0 ? 'admin' : 'member');
    }
  }
  return roles;
}

function essenceContentSummary(
  content: ReadonlyArray<{
    type: number;
    text?: string;
    imageUrl?: string;
    faceIndex?: number;
    fileName?: string;
  }>,
): string {
  const parts: string[] = [];
  for (const item of content) {
    if (item.text?.trim()) parts.push(item.text.trim());
    else if (item.fileName?.trim()) parts.push(`[文件: ${item.fileName.trim()}]`);
    else if (item.imageUrl) parts.push('[图片]');
    else if (item.faceIndex !== undefined) parts.push(`[表情:${item.faceIndex}]`);
  }
  return parts.join(' ').trim();
}

/** 导出格式 → MIME（结果卡片显示用）。 */
const EXPORT_MIME: Record<string, string> = {
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  'jsonl.gz': 'application/gzip',
  txt: 'text/plain',
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  html: 'text/html',
};

/**
 * 等导出任务到终态。监听 manager 的 `progress` 事件按 taskId 轮询 getTask，
 * 带超时兜底——避免大导出把助手这一轮卡死（媒体类大导出应走导出中心）。
 */
function waitForExport(
  mgr: AccountServices['exportManager'],
  taskId: string,
  timeoutMs = 180_000,
): Promise<NonNullable<ReturnType<AccountServices['exportManager']['getTask']>>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      mgr.off('progress', onProgress);
      clearTimeout(timer);
      fn();
    };
    const check = (): void => {
      const t = mgr.getTask(taskId);
      if (!t) return;
      if (t.status === 'completed') settle(() => resolve(t));
      else if (t.status === 'failed') settle(() => reject(new Error(t.error || '导出失败')));
      else if (t.status === 'cancelled') settle(() => reject(new Error('导出被取消了')));
    };
    const onProgress = (p: { taskId?: string }): void => {
      if (p?.taskId === taskId) check();
    };
    const timer = setTimeout(
      () =>
        settle(() =>
          reject(new Error('导出耗时过长已超时；如需带媒体或大批量，请在「导出中心」里操作。')),
        ),
      timeoutMs,
    );
    mgr.on('progress', onProgress);
    check(); // 可能在挂监听前就已完成
  });
}

/**
 * RenderElement[]（wire 形）→ 给 LLM 看的可读文本。复用导出管线的 element
 * 文案（回复引用、markdown 正文、灰条、卡片等都能读出内容），并补上语音转写。
 */
function flattenElements(elements: readonly unknown[]): string {
  return elementsToAiText(elements);
}

function flattenElementsWithOcr(
  elements: readonly unknown[],
  cache: OcrResultCache | null = ocrResultCache(),
): Promise<string> {
  return elementsToAiTextWithOcr(elements, cache);
}

/**
 * 撤回/删除/数据线等“渲染行”投影成 AI 消息行的最小形状。
 * 结构兼容 {@link RenderC2cMsg} / {@link RenderGroupMsg}（字段更多没关系）。
 */
interface AiMsgRowLike {
  msgId?: bigint | number | string;
  msgSeq?: bigint | number | string;
  msgRandom?: bigint | number | string;
  targetGroupCode?: string | bigint;
  senderUid: string;
  /** 普通会话 senderUin 可用；数据线各设备共用同一个 uin，判 mine 走 senderUid。 */
  senderUin?: bigint | number | string;
  sendTime: bigint | number;
  elements?: readonly unknown[];
  deletedKind?: 'weq' | 'qq' | undefined;
  recall?: { revokeUid?: string; sameSender?: boolean; recallTs?: bigint | number } | undefined;
}

/** 「这条消息是不是我发的」——数据线按 PC=本机的伪 uid 约定，其余按 uin。 */
function rowIsMine(r: AiMsgRowLike, selfUin: bigint): boolean {
  if (isDatalineUid(r.senderUid)) return isDatalineSelfUid(r.senderUid);
  if (!r.senderUin) return false;
  const uin = typeof r.senderUin === 'bigint' ? r.senderUin : BigInt(r.senderUin);
  return selfUin > 0n && uin === selfUin;
}

/**
 * 旧→新一组渲染行 → 精简 AI 消息行。nameOf 只在 uid 不是数据线伪 uid、也不是
 * “我”时兜底（群成员/好友昵称由调用方批量解析好传进来）。
 */
async function projectRows(
  rowsOldestFirst: readonly AiMsgRowLike[],
  selfUin: bigint,
  nameOf: (row: AiMsgRowLike) => string | undefined,
): Promise<AiMsgLine[]> {
  const ocrCache = ocrResultCache();
  const lines: AiMsgLine[] = [];
  let prevSec: number | null = null;
  for (const r of rowsOldestFirst) {
    const sec = Number(r.sendTime);
    const mine = rowIsMine(r, selfUin);
    const fallback = String(r.senderUin ?? '') || r.senderUid || '未知';
    const sender = mine ? '我' : (datalineName(r.senderUid) ?? nameOf(r) ?? fallback);
    const line: AiMsgLine = {
      time: fmtTime(sec),
      sender,
      mine,
      text: await flattenElementsWithOcr(r.elements ?? [], ocrCache),
      ...(r.msgId !== undefined ? { msgId: String(r.msgId) } : {}),
      ...(r.msgSeq !== undefined ? { msgSeq: String(r.msgSeq) } : {}),
    };
    if (prevSec !== null) {
      const gapSec = sec - prevSec;
      if (gapSec >= 1800) line.gap = humanDuration(gapSec);
    }
    prevSec = sec;
    lines.push(line);
  }
  return lines;
}

/** Resolve only the selected messages; group name cards take precedence over global nicknames. */
async function messageSenderLookup(
  svc: AccountServices,
  kind: 'c2c' | 'group',
  conv: string,
  rows: readonly AiMsgRowLike[],
  selfUin: bigint,
) {
  const others = rows.filter((row) => !rowIsMine(row, selfUin));
  if (kind !== 'group') {
    const uids = [...new Set(others.map((row) => row.senderUid))];
    const names = uids.length ? await svc.profile.nicksByUids(uids) : {};
    return { nameOf: (row: AiMsgRowLike) => names[row.senderUid], senderResolution: undefined };
  }
  const result = await resolveGroupSenderPage(
    conv,
    others.map((row) => ({
      targetGroupCode: row.targetGroupCode ?? conv,
      senderUid: row.senderUid,
      senderUin: row.senderUin ?? 0n,
    })),
    {
      getMembersByUids: (code, uids) => svc.groupInfo.getMembersByUids(code, uids),
      getMembersByUins: (code, uins) => svc.groupInfo.getMembersByUins(code, uins),
      profilesByUids: (uids) => svc.profile.profilesByUids(uids),
      nicksByUids: (uids) => svc.profile.nicksByUids(uids),
      authorize: () => {
        if (toolContext().services !== svc) throw new Error('发送者解析期间账号或数据源已切换。');
        return true;
      },
    },
  );
  if (result.status === 'unauthorized') {
    const cause = result.diagnostics?.find((item) => item.stage === 'authorization');
    if (cause) throw cause.cause;
    throw new Error('发送者解析期间账号授权已撤销。');
  }
  const names = new Map(others.map((row, i) => [row, result.senders[i]?.displayName]));
  return {
    nameOf: (row: AiMsgRowLike) => names.get(row),
    senderResolution:
      result.status === 'ok'
        ? undefined
        : {
            status: result.status,
            ...(result.diagnostics?.length
              ? {
                  diagnostics: result.diagnostics.map(({ stage, cause }) => {
                    const { errorStack: _stack, ...details } = logErrorContext(cause);
                    return { stage, ...details };
                  }),
                }
              : {}),
          },
  };
}

/** Resolve an account DB file by name (same lookup execute_sql uses). */
async function accountDbFile(dbName: string): Promise<{
  name: string;
  path: string;
  bytes: number;
  kind: string;
} | null> {
  const svc = services();
  const dbs = await svc.dbExplorer.listDatabases();
  const db = dbs.find((d) => d.name.toLowerCase() === dbName.toLowerCase());
  return db ? { name: db.name, path: db.path, bytes: db.bytes, kind: db.kind } : null;
}

/** epoch 毫秒 → YYYY-MM-DD（收藏时间展示用）。 */
function fmtMsDate(ms: bigint | number): string {
  return Number(ms) > 0 ? timeFormat.formatDateTime(Number(ms), 'millisecond') : '';
}

/**
 * 把模型给的路径规整成绝对路径：支持 `~` / `~/x`，相对路径按**本机当前工作目录**解析。
 * 只做路径拼装，不碰文件系统（存在性由调用方用 `existsSync` 判，好给出人读报错）。
 */
function resolveLocalPath(input: string): string {
  const text = input.trim();
  if (!text) return '';
  if (text === '~') return homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return resolve(homedir(), text.slice(2));
  return isAbsolute(text) ? text : resolve(text);
}

/** 48417 的嵌套块解码器（红包定位：orderId + packetId）。 */
const walletFlag48417Wire = new ProtoMsg(WalletFlag48417Wire);

/**
 * 从一条红包消息本体里凑出定位参数 —— 详情 / 抢红包共用。
 *
 * 字段全在消息里，不依赖消息库外的缓存：48417 = `{2: packetId, 3: orderId}`（按
 * BYTES 收，这里自己解），48418 = 领取 token（仅抢红包用到）；私聊的 peerUin 用
 * conv（对方 uid）查 uid→uin 映射，群聊直接用群号。
 */
async function resolveRedBagTarget(
  svc: AccountServices,
  input: { msgId: string; kind: 'c2c' | 'group'; conv: string },
): Promise<{ orderId: string; packetId: string; token: string; peerUin: string }> {
  const id = safeBigint(input.msgId);
  if (id === null) throw new Error(`msgId 无效：${input.msgId}（应为数字字符串）`);

  const raw = await svc.msgs.getRawElements(id);
  if (!raw) throw new Error('找不到这条消息（可能已被清理）。');
  const wallet = raw.elements.find((el) => el.kind === 'wallet') as
    | { walletFlag48417?: Uint8Array; walletFlag48418?: string }
    | undefined;
  if (!wallet?.walletFlag48417) throw new Error('这条消息不是红包（缺少 48417 定位块）。');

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
    const peerUinFromConv = String(toolContext().account?.uidMap.uinByUid(input.conv) ?? '');
    const selfUin = String((await svc.profile.getSelfProfile())?.uin ?? '');
    const msg = await svc.msgs.getC2cMessageById(input.conv, id);
    const sentBySelf = selfUin !== '' && msg !== null && String(msg.senderUin) === selfUin;
    peerUin = sentBySelf ? peerUinFromConv : selfUin || peerUinFromConv;
  }
  if (!peerUin) {
    throw new Error(
      '解析不出红包的领取方 QQ 号：私聊请传对方 uid（find_contact / search_buddies 可拿到），且该 uid 需在本机 uid 映射表里。',
    );
  }

  return { orderId, packetId, token: wallet.walletFlag48418 ?? '', peerUin };
}

/**
 * Declare a tool with full arg-type inference inside `run`, erased to the
 * non-generic `AiTool` for storage in `AI_TOOLS`.
 */
function tool<I extends z.ZodRawShape>(def: {
  name: string;
  description: string;
  externalDescription?: string;
  input: z.ZodObject<I>;
  externalInput?: z.ZodObject<z.ZodRawShape>;
  run: (args: z.infer<z.ZodObject<I>>) => Promise<unknown>;
  assistantOnly?: boolean;
  structuredResult?: boolean;
}): AiTool {
  return def as unknown as AiTool;
}

/**
 * 三个发送工具共用的「带装扮」入参：气泡 / 字体 / 挂件三个 itemId（都可选）。
 *
 * 只保留为历史实验开关，不是装扮选择器。正常调用无需提供：业务层匹配本人消息中的
 * 当前字体原值并显式携带，不会因指定其他字体 ID 就覆盖当前款。详见 SendDress。
 */
const dressInputShape = {
  dressBubbleId: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('气泡 itemId（⚠️ 服务端不采信，实测无效；保留用于复现实验）'),
  dressFontId: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('历史字体实验参数；无需填写，正常发送自动跟随 QQ 当前字体，不能据此指定其他款'),
  dressWidgetId: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('挂件 itemId（⚠️ 服务端不采信，实测无效；保留用于复现实验）'),
} as const;

const tempGroupCodeField = z
  .union([z.string().min(1), z.number()])
  .optional()
  .describe(
    '群临时会话的来源群号（会话行的 tempSourceGroupCode / 60001）。不传且目标为本地 recent_contact 中 chatType=100 的群临时会话时会自动识别。',
  );

/** 解析群临时会话来源群号：显式传入优先，否则对 c2c 目标自动从 recent_contact 识别 chatType=100。 */
async function resolveMcpTempGroupCode(
  svc: AccountServices,
  peerType: 'c2c' | 'group',
  targetId: string,
  explicit?: string | number,
): Promise<string | number | undefined> {
  if (explicit !== undefined && String(explicit).trim() !== '') return explicit;
  if (peerType !== 'c2c') return undefined;
  const trimmed = targetId.trim();
  if (!trimmed || isDatalineUid(trimmed)) return undefined;
  let uid = trimmed;
  if (/^\d+$/.test(trimmed)) {
    try {
      const mapped = toolContext().account?.uidMap?.uidByUin(BigInt(trimmed));
      if (!mapped) return undefined;
      uid = mapped;
    } catch {
      return undefined;
    }
  }
  try {
    const rows = await svc.recentContacts.getByTargetUids([uid]);
    const row = rows.find(
      (item) => isGroupTempChatType(item.chatType) && item.tempSourceGroupCode > 0n,
    );
    return row ? row.tempSourceGroupCode.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** 三个 dressXxxId 拼成协议层的 SendDress；都没给时返回 undefined（=不带装扮）。 */
function dressFromArgs(args: {
  dressBubbleId?: number;
  dressFontId?: number;
  dressWidgetId?: number;
}): SendDress | undefined {
  const dress: SendDress = {};
  if (args.dressBubbleId !== undefined) dress.bubbleId = args.dressBubbleId;
  if (args.dressFontId !== undefined) dress.fontId = args.dressFontId;
  if (args.dressWidgetId !== undefined) dress.widgetId = args.dressWidgetId;
  return Object.keys(dress).length > 0 ? dress : undefined;
}

function antiRecallHint(status: AntiRecallStatus): string {
  const state = antiRecallRuntimeState(status);
  return [
    state === 'error' ? status.error : antiRecallStateLabels[state],
    status.databaseRules?.state === 'residual' &&
      state !== 'residual' &&
      antiRecallStateLabels.residual,
    status.restartSuggested && antiRecallRestartLabel,
  ]
    .filter(Boolean)
    .join('；');
}

export const AI_TOOLS: AiTool[] = [
  tool({
    name: 'list_features',
    structuredResult: true,
    description:
      '按名称、别名、拼音、稳定 ID、领域、类别及目标端查询 WeQ 功能目录。用 nextOffset 翻页，用 get_feature 查入口、对象和本轮工具。',
    input: listFeaturesInput,
    run: listFeatureDefinitions,
  }),
  tool({
    name: 'get_feature',
    structuredResult: true,
    description:
      '按稳定 ID 查看 WeQ 功能的导航描述、业务条件及本轮是否提供相关工具。返回的是查询结果。',
    input: getFeatureInput,
    run: getFeatureDefinition,
  }),
  tool({
    name: 'list_capabilities',
    description: '分页发现 WeQ 或当前 OneBot 会话提供的能力。用 group 或 query 缩小范围。',
    input: listCapabilityInput,
    structuredResult: true,
    run: listCapabilities,
  }),
  tool({
    name: 'get_capability',
    description: '查询单项 WeQ 或 OneBot 能力的参数、说明和操作级别。',
    input: getCapabilityInput,
    structuredResult: true,
    run: getCapability,
  }),
  tool({
    name: 'call_capability',
    description:
      '调用当前会话提供的 WeQ 或 OneBot 能力。先按需查询 get_capability 后填写参数；写操作受当前会话权限限制，仅按用户明确要求执行。',
    input: callCapabilityInput,
    structuredResult: true,
    run: callCapability,
  }),
  tool({
    name: 'list_mail_folders',
    description:
      '列出当前账号的 QQ 邮箱文件夹、各文件夹 ID 和邮件数。使用已有 WeQ 邮箱连接；需要在线邮箱。',
    input: z.object({}),
    run: async () =>
      withMail(async (mail) => ({ folders: await mail.folders(toolExecutionOptions().signal) })),
  }),
  tool({
    name: 'list_mail_messages',
    description:
      '列出当前账号的 QQ 邮箱邮件摘要。提供 keyword 时从邮箱在线搜索（不限 folderId）；不提供时按文件夹翻页。返回邮件 id 供 get_mail_message，不读取正文或标记已读。',
    input: z.object({
      keyword: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('邮箱搜索关键词；未传则列文件夹'),
      folderId: z.number().int().min(0).max(100_000).default(1).describe('文件夹 ID；默认收件箱'),
      page: z.number().int().min(0).max(100_000).default(0).describe('从 0 开始的页码'),
      limit: z.number().int().min(1).max(50).default(20).describe('每页上限，最多 50'),
    }),
    run: async ({ keyword, folderId, page, limit }) =>
      withMail(async (mail) => {
        const result = await mail.list(
          { keyword, folderId, page, pageSize: limit },
          toolExecutionOptions().signal,
        );
        return { ...result, items: result.items.map(mailSummaryForTool) };
      }),
  }),
  tool({
    name: 'get_mail_message',
    description:
      '读取 QQ 邮件详情。默认 allowMarkRead=false 仅做只读简要预览并保留未读状态；若返回 bodyAvailable=false 且需要完整正文或正文内链接，可显式传 allowMarkRead=true 走完整正文接口（QQ 邮箱服务端可能将该邮件标为已读）。会话邮件返回子邮件列表。提供正文时，可选提取指定主机的 HTTPS 链接。',
    input: z.object({
      id: z.string().min(1).max(2048).describe('list_mail_messages 返回的邮件 ID'),
      linkHosts: z
        .array(
          z
            .string()
            .max(253)
            .regex(/^[a-z0-9.-]+$/i),
        )
        .max(10)
        .default([])
        .describe('允许返回的 HTTPS 链接主机名，精确匹配；省略时不提取链接'),
      allowMarkRead: z
        .boolean()
        .default(false)
        .describe('是否允许调用完整正文接口（可能将未读邮件标为已读）；默认 false 仅做只读预览'),
    }),
    run: async ({ id, linkHosts, allowMarkRead }) =>
      withMail(async (mail) => {
        const signal = toolExecutionOptions().signal;
        if (allowMarkRead) {
          const detail = await mail.read(id, signal, true);
          return mailDetailForTool({ ...detail, bodyAvailable: !detail.thread }, linkHosts);
        }
        return mailDetailForTool(await mail.preview(id, signal), linkHosts);
      }),
  }),
  tool({
    name: 'download_mail_attachment',
    description:
      '获取 QQ 邮箱附件的本机 MCP 下载路径（上限 64 MiB）。附件 ID 来自 get_mail_message；一段时间后失效可重新读取邮件。用同一个 MCP 服务地址与 Bearer 令牌发起 GET 下载；工具本身不保存文件。',
    input: z.object({ id: z.string().uuid().describe('get_mail_message 返回的附件 ID') }),
    run: async ({ id }) => mailAttachmentForTool(services().mail, id),
  }),
  tool({
    name: 'list_settings',
    description:
      '列出 WeQ 设置项、稳定 ID、所属页面、搜索别名与恢复默认范围。与设置前端、全局搜索和文档共用同一注册表，可按 page 或 query 筛选。只返回公开定义，不读取当前设置值、账号资料或凭据，也不修改设置。',
    input: z.object({
      page: z.string().optional().describe('设置页面 ID；省略时列出全部页面'),
      query: z.string().optional().describe('按设置名称、稳定 ID、别名或分类路径筛选'),
    }),
    run: async (input) => listSettings(input),
  }),
  tool({
    name: 'search_local_resources',
    structuredResult: true,
    description:
      '按关键词搜索当前账号已保存在本机的资源，一次查一种来源：chatAttachment 聊天附件、groupFile 已浏览群文件、collection 本地收藏。' +
      '不联网补历史。status=unavailable 表示来源未覆盖，coverage.limited 表示候选有上限；nextOffset 可继续翻页。' +
      '附件的 target 可交给 get_message_details，群文件的 target 可用于 list_group_files，收藏 cid 可交给 get_local_collection。',
    input: z.object({
      source: z.enum(['chatAttachment', 'groupFile', 'collection']),
      keyword: z.string().trim().min(1).max(200),
      offset: z.number().int().min(0).max(100_000).default(0),
      limit: z.number().int().min(1).max(50).default(20).describe('返回条数上限（最多 50）'),
    }),
    run: async ({ source, keyword, offset, limit }) => {
      const { account, check } = accountReadScope();
      const result = await account.unifiedSearch.localResourceSearch(
        source,
        keyword,
        offset,
        limit,
      );
      check();
      return result;
    },
  }),

  tool({
    name: 'get_local_collection',
    structuredResult: true,
    description:
      '按收藏 cid 读取本地收藏摘要和已有的正文，绝不联网补详情。cid 可从 search_local_resources 或 list_collections 取得。',
    input: z.object({ cid: z.string().min(1).max(4096) }),
    run: async ({ cid }) => {
      const { account, check } = accountReadScope();
      const item = await account.collection.readLocalItem(cid);
      check();
      if (!item) return { found: false, cid };
      const { text, ...summary } = collectionSearchDocument(item);
      return {
        found: true,
        ...summary,
        text: text.slice(0, 8000),
        truncated: text.length > 8000,
        hasCachedDetail: Boolean(item.cachedContent),
      };
    },
  }),

  tool({
    name: 'search_messages',
    description:
      '在 QQ 本地消息索引中做字面关键词搜索（scope: buddy/group/all），命中附 kind、conv、msgId 可交给 get_message_details 或 get_messages(aroundMsgId) 回查。' +
      '支持 mineOnly（仅自己发言）、sender（指定发送者 uid/QQ号）、startDate/endDate（北京日期范围）、extraKeywords（同条消息内多词 AND）、convs（限定会话列表）与 before 游标翻页。' +
      '限定单个会话用 search_in_conversation，按人统计用 find_people_who_mentioned。',
    input: z.object({
      keyword: z.string().min(1).describe('主搜索关键词'),
      extraKeywords: z
        .array(z.string().min(1))
        .max(8)
        .optional()
        .describe('附加必含关键词（与主 keyword 在同一条消息内取 AND）'),
      scope: z.enum(['all', 'buddy', 'group']).default('all').describe('搜索范围'),
      convs: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe('可选：仅在这些会话中搜索（群聊传群号，私聊传 uid 或 QQ 号）'),
      mineOnly: z.boolean().default(false).describe('是否只搜索当前账号自己发送的消息'),
      sender: z.string().min(1).optional().describe('可选：限定发送者（uid 或 QQ 号）'),
      startDate: z.string().optional().describe('可选起始北京日期 YYYY-MM-DD（含）'),
      endDate: z.string().optional().describe('可选结束北京日期 YYYY-MM-DD（含）'),
      sort: z
        .enum(['recent', 'relevance'])
        .default('recent')
        .describe(
          '排序：recent=最新优先并支持 before 游标无漏翻页（默认）；relevance=短词密度优先',
        ),
      before: z
        .string()
        .default('')
        .describe('翻页游标：上一次返回的 nextBefore（仅 sort=recent 有效）'),
      limit: z.number().int().min(1).max(50).default(20).describe('返回条数上限（最多 50）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 25000）；超时后返回已命中的部分结果而不阻塞'),
    }),
    run: async ({
      keyword,
      extraKeywords,
      scope = 'all',
      convs,
      mineOnly = false,
      sender,
      startDate,
      endDate,
      sort = 'recent',
      before = '',
      limit = 20,
      timeoutMs,
    }) => {
      const svc = services();
      const search = svc.msgSearch;
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
      const { bounds, selfUid, hasBounds } = await resolveSearchBounds(svc, {
        mineOnly,
        sender,
        startDate,
        endDate,
        before,
        extraKeywords,
      });

      const resolvedBuddyConvs: string[] = [];
      const resolvedGroupConvs: string[] = [];
      if (convs?.length) {
        const buddyConvSet = new Set<string>();
        const groupConvSet = new Set<string>();
        const addBuddy = (uid: string) => {
          if (!buddyConvSet.has(uid)) {
            buddyConvSet.add(uid);
            resolvedBuddyConvs.push(uid);
          }
        };
        const addGroup = (code: string) => {
          if (!groupConvSet.has(code)) {
            groupConvSet.add(code);
            resolvedGroupConvs.push(code);
          }
        };
        for (const rawConv of convs) {
          const item = rawConv.trim();
          if (!item) continue;
          if (scope === 'group') {
            addGroup(item);
          } else if (scope === 'buddy') {
            addBuddy(await resolveConv(svc, 'c2c', item));
          } else if (item.startsWith('u_')) {
            addBuddy(item);
          } else {
            // scope='all' 下裸数字可能是群号也可能是私聊 QQ 号；解析出好友 uid 时纳入私聊，仅在确有该群时也纳入群聊。
            const resolvedUid = await resolveConv(svc, 'c2c', item);
            if (resolvedUid !== item) {
              addBuddy(resolvedUid);
              const isGroup = /^[1-9]\d{4,19}$/.test(item)
                ? await svc.groupInfo
                    ?.getGroupDetail?.(BigInt(item))
                    .then(Boolean)
                    .catch(() => false)
                : false;
              if (isGroup) addGroup(item);
            } else {
              addGroup(item);
            }
          }
        }
      }

      // 多探一条判断是否还有更多命中（诚实的 hasMore）；合并 all 时两路顺序在预算内执行，超时返回已扫部分。
      const probe = limit + 1;
      const { raw, timedOutScopes } = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          const scopes: Array<'buddy' | 'group'> = convs?.length
            ? [
                ...(resolvedBuddyConvs.length ? (['buddy'] as const) : []),
                ...(resolvedGroupConvs.length ? (['group'] as const) : []),
              ]
            : scope === 'all'
              ? ['buddy', 'group']
              : [scope];
          const collected: Awaited<ReturnType<typeof search.searchBuddy>> = [];
          const expired: Array<'buddy' | 'group'> = [];
          const budget = { budgetSignal: ctx.budgetSignal, callerSignal };
          for (const part of scopes) {
            if (ctx.timedOut()) {
              expired.push(part);
              continue;
            }
            try {
              if (part === 'buddy') {
                if (resolvedBuddyConvs.length > 0) {
                  const uidMap = toolContext().account?.uidMap;
                  const sortNos = uidMap
                    ? resolvedBuddyConvs.map((uid) => uidMap.sortNoByUid(uid))
                    : [];
                  if (
                    sortNos.length === resolvedBuddyConvs.length &&
                    sortNos.every((v): v is bigint => v !== undefined)
                  ) {
                    const { hits: partHits, timedOut: partTimedOut } =
                      await search.searchBuddyWithBudget(keyword, probe, budget, {
                        bounds: { ...bounds, partitions: sortNos },
                        sort,
                      });
                    collected.push(...partHits);
                    if (partTimedOut) expired.push(part);
                  } else {
                    for (const uid of resolvedBuddyConvs) {
                      if (ctx.timedOut()) {
                        expired.push(part);
                        break;
                      }
                      const { hits: convHits, timedOut: convTimedOut } =
                        await search.searchInBuddyConversationWithBudget(
                          uid,
                          keyword,
                          probe,
                          budget,
                          {
                            ...(hasBounds ? { bounds } : {}),
                            sort,
                          },
                        );
                      collected.push(...convHits);
                      if (convTimedOut) {
                        expired.push(part);
                        break;
                      }
                    }
                  }
                } else {
                  const { hits: partHits, timedOut: partTimedOut } =
                    await search.searchBuddyWithBudget(
                      keyword,
                      probe,
                      budget,
                      hasBounds || sort !== 'relevance'
                        ? { ...(hasBounds ? { bounds } : {}), sort }
                        : {},
                    );
                  collected.push(...partHits);
                  if (partTimedOut) expired.push(part);
                }
              } else {
                const groupBounds: FtsRecordBounds =
                  resolvedGroupConvs.length > 0
                    ? { ...bounds, partitions: resolvedGroupConvs }
                    : bounds;
                const useGroupBounds = hasBounds || resolvedGroupConvs.length > 0;
                const { hits: partHits, timedOut: partTimedOut } =
                  await search.searchGroupWithBudget(
                    keyword,
                    probe,
                    budget,
                    useGroupBounds || sort !== 'relevance'
                      ? { ...(useGroupBounds ? { bounds: groupBounds } : {}), sort }
                      : {},
                  );
                collected.push(...partHits);
                if (partTimedOut) expired.push(part);
              }
            } catch (error) {
              if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
                expired.push(part);
                continue;
              }
              throw error;
            }
          }
          if (sort === 'recent') {
            collected.sort((a, b) => {
              if (a.sendTime !== b.sendTime) return a.sendTime > b.sendTime ? -1 : 1;
              return a.msgId > b.msgId ? -1 : a.msgId < b.msgId ? 1 : 0;
            });
          } else if (
            scope === 'all' ||
            resolvedBuddyConvs.length > 1 ||
            resolvedGroupConvs.length > 1
          ) {
            const reranked = rankHitsByRelevance(collected, keyword);
            collected.splice(0, collected.length, ...reranked);
          }
          return { raw: collected, timedOutScopes: expired };
        },
      );
      const timedOut = timedOutScopes.length > 0;
      const hasMore = raw.length > limit;
      const hits = raw.slice(0, limit);
      const nextBefore = sort === 'recent' && hasMore ? nextSearchCursor(hits.at(-1)) : '';

      const effectiveSelfUid = selfUid || (await currentSelfUid(svc));
      const otherUids = [
        ...new Set(hits.filter((h) => h.senderUid !== effectiveSelfUid).map((h) => h.senderUid)),
      ];
      const nameByUid = otherUids.length ? await svc.profile.nicksByUids(otherUids) : {};

      const items = hits.map((h) => ({
        time: fmtTime(h.sendTime),
        scope: Number(h.chatType) === 2 ? 'group' : 'c2c',
        kind: Number(h.chatType) === 2 ? 'group' : 'c2c',
        conv: h.targetUid,
        msgId: String(h.msgId),
        sender: h.senderUid === effectiveSelfUid ? '我' : nameByUid[h.senderUid] || h.senderUid,
        mine: h.senderUid === effectiveSelfUid,
        text: h.content,
        ...(h.fileName ? { file: h.fileName } : {}),
      }));

      return {
        keyword,
        ...(bounds.extraKeywords?.length ? { extraKeywords: bounds.extraKeywords } : {}),
        scope,
        ...(mineOnly ? { mineOnly: true } : {}),
        ...(bounds.senderUid && !mineOnly ? { sender: bounds.senderUid } : {}),
        sort,
        count: items.length,
        hasMore: hasMore || timedOut,
        ...(nextBefore ? { nextBefore } : {}),
        ...(timedOut
          ? { timedOut: true, partial: true, timedOutScopes, timeoutMs: effectiveTimeoutMs }
          : {}),
        coverage: SEARCH_COVERAGE,
        hits: items,
        ...(timedOut
          ? {
              hint:
                items.length > 0
                  ? `搜索在 ${effectiveTimeoutMs} ms 预算内未扫完（未完成：${timedOutScopes.join('、')}），已返回先命中的部分结果；建议改用 search_in_conversation 限定会话或调大 timeoutMs。`
                  : `全局搜索超出 ${effectiveTimeoutMs} ms 时间预算；建议先用 find_contact 定位会话后改用 search_in_conversation，或换更具体的关键词 / 调大 timeoutMs。`,
            }
          : items.length === 0
            ? {
                hint: `没搜到含「${keyword}」的消息；换更短/近义的关键词再试，或改用 get_messages 直接读会话判断。零命中不代表内容不存在。`,
              }
            : hasMore
              ? {
                  hint: nextBefore
                    ? `还有更早命中（当前返回 ${items.length} 条）；把 nextBefore 传回 before 可继续往更早翻页，或补充 extraKeywords / startDate / endDate 收窄。`
                    : `命中较多，只返回 ${limit} 条；调大 limit、改用 sort="recent" 翻页或补充过滤条件收窄。`,
                }
              : {}),
      };
    },
  }),

  tool({
    name: 'search_in_conversation',
    description:
      '在指定会话的 QQ 本地消息索引里搜索关键词。' +
      'kind: c2c=私聊（conv 传对方 uid），group=群聊（conv 传群号）。会话标识来自 find_contact / list_conversations / list_groups。' +
      '支持 mineOnly（仅自己发言）、sender、startDate/endDate、extraKeywords（多词 AND）及 before 游标翻页。' +
      '返回 hits：时间、发送者、文本和 msgId；可配合 get_messages(aroundMsgId) 直接读取命中前后的对话上下文。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      keyword: z.string().min(1).describe('主搜索关键词'),
      extraKeywords: z
        .array(z.string().min(1))
        .max(8)
        .optional()
        .describe('附加必含关键词（与主 keyword 在同一条消息内取 AND）'),
      mineOnly: z.boolean().default(false).describe('是否只搜索当前账号自己发送的消息'),
      sender: z.string().min(1).optional().describe('可选：限定发送者（uid 或 QQ 号）'),
      startDate: z.string().optional().describe('可选起始北京日期 YYYY-MM-DD（含）'),
      endDate: z.string().optional().describe('可选结束北京日期 YYYY-MM-DD（含）'),
      sort: z
        .enum(['recent', 'relevance'])
        .default('recent')
        .describe(
          '排序：recent=最新优先并支持 before 游标无漏翻页（默认）；relevance=短词密度优先',
        ),
      before: z
        .string()
        .default('')
        .describe('翻页游标：上一次返回的 nextBefore（仅 sort=recent 有效）'),
      limit: z.number().int().min(1).max(50).default(20).describe('返回条数上限（最多 50）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 25000）'),
    }),
    run: async ({
      kind,
      conv,
      keyword,
      extraKeywords,
      mineOnly = false,
      sender,
      startDate,
      endDate,
      sort = 'recent',
      before = '',
      limit = 20,
      timeoutMs,
    }) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
      const { bounds, selfUid, hasBounds } = await resolveSearchBounds(svc, {
        mineOnly,
        sender,
        startDate,
        endDate,
        before,
        extraKeywords,
      });
      const probe = limit + 1;
      const searchOptions =
        hasBounds || sort !== 'relevance' ? { ...(hasBounds ? { bounds } : {}), sort } : {};
      const outcome = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          const budget = { budgetSignal: ctx.budgetSignal, callerSignal };
          try {
            const { hits: raw, timedOut } =
              kind === 'group'
                ? await svc.msgSearch.searchInGroupConversationWithBudget(
                    resolvedConv,
                    keyword,
                    probe,
                    budget,
                    searchOptions,
                  )
                : await svc.msgSearch.searchInBuddyConversationWithBudget(
                    resolvedConv,
                    keyword,
                    probe,
                    budget,
                    searchOptions,
                  );
            return { raw, timedOut };
          } catch (error) {
            if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
              return { raw: [], timedOut: true };
            }
            throw error;
          }
        },
      );
      const raw = outcome.raw;
      const hasMore = raw.length > limit;
      const hits = raw.slice(0, limit);
      const nextBefore = sort === 'recent' && hasMore ? nextSearchCursor(hits.at(-1)) : '';

      const effectiveSelfUid = selfUid || (await currentSelfUid(svc));
      const otherUids = [
        ...new Set(hits.filter((h) => h.senderUid !== effectiveSelfUid).map((h) => h.senderUid)),
      ];
      const nameByUid = otherUids.length ? await svc.profile.nicksByUids(otherUids) : {};

      const items = hits.map((h) => ({
        time: fmtTime(h.sendTime),
        msgId: String(h.msgId),
        sender: h.senderUid === effectiveSelfUid ? '我' : nameByUid[h.senderUid] || h.senderUid,
        mine: h.senderUid === effectiveSelfUid,
        text: h.content,
        ...(h.fileName ? { file: h.fileName } : {}),
      }));

      return {
        kind,
        conv: resolvedConv,
        keyword,
        ...(bounds.extraKeywords?.length ? { extraKeywords: bounds.extraKeywords } : {}),
        ...(mineOnly ? { mineOnly: true } : {}),
        sort,
        count: items.length,
        hasMore: hasMore || outcome.timedOut,
        ...(nextBefore ? { nextBefore } : {}),
        ...(outcome.timedOut
          ? { timedOut: true, partial: true, timeoutMs: effectiveTimeoutMs }
          : {}),
        coverage: SEARCH_COVERAGE,
        hits: items,
        ...(outcome.timedOut
          ? {
              hint:
                items.length > 0
                  ? `会话内搜索超出 ${effectiveTimeoutMs} ms 时间预算，已返回先命中的部分结果；可改用 get_messages_by_date 按日期查看或调大 timeoutMs。`
                  : `会话内搜索超出 ${effectiveTimeoutMs} ms 时间预算；可改用 get_messages_by_date 按日期查看或调大 timeoutMs。`,
            }
          : items.length === 0
            ? {
                hint: `该会话里没搜到含「${keyword}」的消息；换更短/近义关键词，或用 get_messages 顺读判断。零命中不代表没说过。`,
              }
            : hasMore
              ? {
                  hint: nextBefore
                    ? `还有更早命中；把 nextBefore 传回 before 可继续往更早翻页。`
                    : `命中较多，只返回 ${limit} 条；调大 limit 或换更具体的关键词。`,
                }
              : {}),
      };
    },
  }),

  tool({
    name: 'find_people_who_mentioned',
    description:
      '【按人聚合的关键词检索】搜某个关键词（如「吃饭」「借钱」「出去玩」），把命中**按发言人归类**，' +
      '数出「谁提得最多、最近一次什么时候提的」——直接回答「还有谁说过 X」「最近谁跟我约过 XX」。' +
      'scope: buddy=私聊里、group=群聊里、all=两者。days 限定最近 N 天，或用 startDate/endDate 精确限定；' +
      'mineOnly=true 时在 SQL 层只筛当前账号自己的发言（不被热词 500 池截断），includeMe=true 连自己一起看。' +
      '每条返回附 sampleConv/sampleKind/sampleMsgId 供直接跳转上下文；查自己全部原文建议配合 search_messages(mineOnly=true)。',
    input: z.object({
      keyword: z.string().min(1).describe('要检索的关键词/短语'),
      extraKeywords: z
        .array(z.string().min(1))
        .max(8)
        .optional()
        .describe('附加必含关键词（同条消息内取 AND）'),
      scope: z.enum(['all', 'buddy', 'group']).default('all').describe('检索范围：私聊/群聊/两者'),
      days: z.number().int().min(0).max(3650).default(0).describe('只看最近 N 天；0=全部历史'),
      startDate: z.string().optional().describe('可选起始北京日期 YYYY-MM-DD（含；优先于 days）'),
      endDate: z.string().optional().describe('可选结束北京日期 YYYY-MM-DD（含）'),
      includeMe: z.boolean().default(false).describe('是否把我自己的发言也算进去（默认否）'),
      mineOnly: z
        .boolean()
        .default(false)
        .describe('是否只统计当前账号自己的发言（在索引查询前先按自己过滤，避免被 500 条池截断）'),
      samplesPerPerson: z
        .number()
        .int()
        .min(1)
        .max(5)
        .default(1)
        .describe('每人最多返回几条最近样例（1~5，默认 1）'),
      limit: z.number().int().min(1).max(50).default(15).describe('返回前几名发言人（最多 50）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 25000）；超时后按已命中的部分结果聚合返回'),
    }),
    run: async ({
      keyword,
      extraKeywords,
      scope = 'all',
      days = 0,
      startDate,
      endDate,
      includeMe = false,
      mineOnly = false,
      samplesPerPerson = 1,
      limit = 15,
      timeoutMs,
    }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
      const { bounds, selfUid, hasBounds } = await resolveSearchBounds(svc, {
        mineOnly,
        startDate,
        endDate,
        days: startDate ? 0 : days,
        extraKeywords,
      });
      const allowMe = includeMe || mineOnly;
      // FTS 末尾会 slice(0, POOL)，聚合要尽量多的命中垫底 → 顶到池上限 500；并把时间与 mineOnly 推入 SQL 先过滤。
      const POOL = 500;
      const searchOpts = hasBounds
        ? { bounds, sort: 'recent' as const }
        : { sort: 'recent' as const };
      const { raw, timedOutScopes } = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          const scopes: Array<'buddy' | 'group'> = scope === 'all' ? ['buddy', 'group'] : [scope];
          const collected: Awaited<ReturnType<typeof svc.msgSearch.searchBuddy>> = [];
          const expired: Array<'buddy' | 'group'> = [];
          const budget = { budgetSignal: ctx.budgetSignal, callerSignal };
          for (const part of scopes) {
            if (ctx.timedOut()) {
              expired.push(part);
              continue;
            }
            try {
              const { hits: partHits, timedOut: partTimedOut } =
                part === 'buddy'
                  ? await svc.msgSearch.searchBuddyWithBudget(keyword, POOL, budget, searchOpts)
                  : await svc.msgSearch.searchGroupWithBudget(keyword, POOL, budget, searchOpts);
              collected.push(...partHits);
              if (partTimedOut) expired.push(part);
            } catch (error) {
              if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
                expired.push(part);
                continue;
              }
              throw error;
            }
          }
          return { raw: collected, timedOutScopes: expired };
        },
      );
      const timedOut = timedOutScopes.length > 0;

      const effectiveSelfUid = selfUid || (await currentSelfUid(svc));
      const hits = raw.filter((h) => {
        if (bounds.start !== undefined && Number(h.sendTime) < bounds.start) return false;
        if (bounds.end !== undefined && Number(h.sendTime) > bounds.end) return false;
        if (mineOnly && h.senderUid !== effectiveSelfUid) return false;
        if (!allowMe && h.senderUid === effectiveSelfUid) return false;
        return !!h.senderUid;
      });

      interface SampleEntry {
        sec: number;
        time: string;
        kind: 'c2c' | 'group';
        conv: string;
        msgId: string;
        text: string;
      }
      interface Agg {
        uid: string;
        hits: number;
        lastSec: number;
        samples: SampleEntry[];
        scopes: Set<'c2c' | 'group'>;
      }
      const byUid = new Map<string, Agg>();
      for (const h of hits) {
        const sec = Number(h.sendTime);
        const kindScope: 'c2c' | 'group' = Number(h.chatType) === 2 ? 'group' : 'c2c';
        const sample: SampleEntry = {
          sec,
          time: fmtTime(sec),
          kind: kindScope,
          conv: h.targetUid,
          msgId: String(h.msgId),
          text: h.content.slice(0, 120),
        };
        const cur = byUid.get(h.senderUid);
        if (!cur) {
          byUid.set(h.senderUid, {
            uid: h.senderUid,
            hits: 1,
            lastSec: sec,
            samples: [sample],
            scopes: new Set([kindScope]),
          });
        } else {
          cur.hits += 1;
          cur.scopes.add(kindScope);
          if (sec > cur.lastSec) cur.lastSec = sec;
          cur.samples.push(sample);
        }
      }

      const ranked = [...byUid.values()]
        .sort((a, b) => b.hits - a.hits || b.lastSec - a.lastSec)
        .slice(0, limit);
      const nameByUid = ranked.length
        ? await svc.profile.nicksByUids(
            ranked.map((r) => r.uid).filter((u) => u !== effectiveSelfUid),
          )
        : {};

      const rangeText =
        startDate || endDate
          ? `${startDate || '最早'} ~ ${endDate || '至今'}`
          : days > 0
            ? `最近 ${days} 天`
            : '全部本地历史';

      return {
        keyword,
        ...(bounds.extraKeywords?.length ? { extraKeywords: bounds.extraKeywords } : {}),
        range: rangeText,
        ...(mineOnly ? { mineOnly: true } : {}),
        coverage: RANK_COVERAGE,
        totalHits: hits.length,
        peopleCount: byUid.size,
        ...(timedOut
          ? { timedOut: true, partial: true, timedOutScopes, timeoutMs: effectiveTimeoutMs }
          : {}),
        items: ranked.map((r) => {
          const orderedSamples = [...r.samples]
            .sort((a, b) => b.sec - a.sec)
            .slice(0, samplesPerPerson);
          const latest = orderedSamples[0]!;
          return {
            name: r.uid === effectiveSelfUid ? '我' : nameByUid[r.uid] || r.uid,
            uid: r.uid,
            hits: r.hits,
            lastTime: fmtTime(r.lastSec),
            scope: [...r.scopes].join('+'),
            sample: latest.text.slice(0, 80),
            sampleKind: latest.kind,
            sampleConv: latest.conv,
            sampleMsgId: latest.msgId,
            ...(samplesPerPerson > 1
              ? {
                  samples: orderedSamples.map(({ sec: _sec, ...rest }) => rest),
                }
              : {}),
          };
        }),
        hint: timedOut
          ? byUid.size > 0
            ? `按人检索超出 ${effectiveTimeoutMs} ms 时间预算（未完成：${timedOutScopes.join('、')}），已返回先命中记录的聚合结果；可限定 scope、缩短 days 或调大 timeoutMs。`
            : `按人检索超出 ${effectiveTimeoutMs} ms 时间预算；可限定 scope、换更具体的关键词或调大 timeoutMs。`
          : byUid.size === 0
            ? `没搜到含「${keyword}」的发言（这段时间内）；可换同义词、放宽日期、或设 includeMe=true / mineOnly=true。`
            : raw.length >= POOL
              ? `命中较多、已取最新 ${POOL} 条聚合；要查看某人完整逐条记录请用 search_messages（支持 mineOnly/sender/before 翻页）。`
              : '这是「谁提得多」的线索；可直接用 sampleKind + sampleConv + sampleMsgId 调 get_messages(aroundMsgId) 看前后上下文。',
      };
    },
  }),

  tool({
    name: 'list_conversations',
    description:
      '列出最近会话，最新在前。可由 get_messages / get_messages_by_date 读取的会话会附 conv/kind；' +
      '支持 kind="c2c"|"group" 过滤（避免高频群消息淹没最近私聊）和 offset 翻页。想按活跃量排行用 rank_friends_by_activity / get_period_overview。',
    input: z.object({
      kind: z
        .enum(['all', 'c2c', 'group'])
        .default('all')
        .describe('会话类型过滤：all=全部，c2c=仅私聊，group=仅群聊'),
      limit: z.number().int().min(1).max(200).default(50).describe('返回条数上限（最多 200）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移（按过滤后条目计算）'),
    }),
    run: async ({ kind = 'all', limit = 50, offset = 0 }) => {
      const formatContact = (
        contact: Awaited<ReturnType<AccountServices['recentContacts']['getRecentContact']>>[number],
      ) => {
        const row = recentContactToWire(contact);
        const k = convKindOf(row.chatType);
        return k && row.targetUid ? { ...row, conv: row.targetUid, kind: k } : row;
      };
      if (kind === 'all') {
        const contacts =
          offset > 0
            ? await services().recentContacts.getRecentContact(limit, offset)
            : await services().recentContacts.getRecentContact(limit);
        return contacts.map(formatContact);
      }
      const all = await services().recentContacts.getRecentContact(-1);
      return all
        .filter((contact) => convKindOf(contact.chatType) === kind)
        .slice(offset, offset + limit)
        .map(formatContact);
    },
  }),

  tool({
    name: 'list_unread_conversations',
    description:
      '只读列出当前账号有未读消息的会话、总未读数与重要提醒（@我/回复等），与桌面端共用同一未读计算来源。' +
      '默认同时包含免打扰群，可设 includeMuted=false 仅看会提醒的会话，或用 scope 限定 c2c/group/dataline。' +
      '拿到 kind 与 conv 后可接 get_messages 或 get_dataline_messages 查看未读正文。',
    input: z.object({
      scope: z
        .enum(['all', 'c2c', 'group', 'dataline'])
        .default('all')
        .describe('筛选会话类型：all=全部，c2c=私聊，group=群聊，dataline=我的设备'),
      includeMuted: z
        .boolean()
        .default(true)
        .describe('是否包含免打扰/群助手群聊（默认 true；false 仅返回会提醒的未读会话）'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(30)
        .describe('返回未读会话条数上限（最多 100）'),
      scanLimit: z
        .number()
        .int()
        .min(1)
        .max(256)
        .default(120)
        .describe('从最近会话中扫描的上限（最多 256，默认 120）'),
    }),
    run: async ({ scope, includeMuted, limit, scanLimit }) => {
      const { account, check } = accountReadScope();
      const result = await listUnreadConversationsForTool(account, {
        scope,
        includeMuted,
        limit,
        scanLimit,
        formatTime: fmtTime,
      });
      check();
      return result;
    },
  }),

  tool({
    name: 'get_messages',
    description:
      '读取某个会话的消息，按时间正序（旧→新）返回，方便顺读。默认取最新一页。' +
      'kind: c2c=私聊（conv 传对方 uid），group=群聊（conv 传群号）。会话标识可来自 list_conversations / list_groups / find_contact。' +
      '每条为精简形：time 时间、sender 发送者（群名片优先，缺失时回退昵称或身份号）、mine 是否本人发送、text 文本；间隔较大时附 gap（距上一条多久）。' +
      '命中本地 OCR 缓存的图片会在占位里附带识别摘要。' +
      'includeIds=true 附带消息 ID、原始发送时间、发送者 UID、元素数量、删除标记（若有），以及群消息的原生 @全体类型（若有）。' +
      '\n【翻页】返回带 hasMore / nextBefore：还想往更早读，就把 nextBefore 原样传回 before 参数取上一页。' +
      '\n【上下文跳转】已知命中消息 msgId 时，可传 aroundMsgId + context（前后各 N 条）直接读取命中前后的完整对话。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
      before: z
        .string()
        .default('')
        .describe('翻页游标：上一次返回的 nextBefore（读更早的一页）；不传=最新一页'),
      aroundMsgId: z
        .string()
        .min(1)
        .optional()
        .describe('可选：以某条消息 msgId 为中心取前后上下文（与 before 互斥）'),
      context: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(15)
        .describe('配合 aroundMsgId 使用：目标消息前后各取几条（默认 15，最多 50）'),
      includeIds: z
        .boolean()
        .default(false)
        .describe(
          '是否在每条消息上附带 msgId/msgSeq/clientSeq（供 get_message_details 回查或私聊引用核对；默认 false 更省 token）',
        ),
    }),
    run: async ({
      kind,
      conv,
      limit = 30,
      before = '',
      aroundMsgId,
      context = 15,
      includeIds = false,
    }) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const selfUin = currentMessageSelfUin();
      if (aroundMsgId?.trim()) {
        if (before.trim()) throw new Error('aroundMsgId 与 before 不能同时传入');
        const targetId = safeBigint(aroundMsgId);
        if (targetId === null)
          throw new Error(`aroundMsgId 无效：${aroundMsgId}（应为数字字符串）`);
        const around = await svc.msgs.getMessagesAround(
          kind,
          resolvedConv,
          targetId,
          context,
          context,
        );
        if (!around.found) {
          return {
            kind,
            conv: resolvedConv,
            aroundMsgId: String(targetId),
            found: false,
            count: 0,
            hasMore: false,
            coverage: RANK_COVERAGE,
            messages: [],
            hint: '未在本地库找到该消息（确认 kind / conv / msgId 是否一致，或消息尚未同步）。',
          };
        }
        const ordered = around.messages;
        const { nameOf, senderResolution } = await messageSenderLookup(
          svc,
          kind,
          resolvedConv,
          ordered,
          selfUin,
        );
        const ocrCache = ocrResultCache();
        const messages: AiMsgLine[] = await Promise.all(
          ordered.map(async (r, i) => {
            const line: AiMsgLine = {
              time: fmtTime(r.sendTime),
              sender: rowIsMine(r, selfUin) ? '我' : nameOf(r) || String(r.senderUin),
              mine: rowIsMine(r, selfUin),
              text: await flattenElementsWithOcr(r.elements, ocrCache),
              ...(r.msgId === targetId ? { anchor: true as const } : {}),
              ...(includeIds
                ? {
                    ...msgIdsOf(r),
                    sendTime: String(r.sendTime),
                    senderUid: r.senderUid,
                    elementCount: r.elements.length,
                    ...(r.deletedKind ? { deletedKind: r.deletedKind } : {}),
                    ...(r.recall ? { recall: true as const } : {}),
                    mentionAll: kind === 'group' ? mentionAllKind(r.elements) : undefined,
                  }
                : {}),
            };
            if (i > 0) {
              const gapSec = Number(r.sendTime) - Number(ordered[i - 1]!.sendTime);
              if (gapSec >= 1800) line.gap = humanDuration(gapSec);
            }
            return line;
          }),
        );
        const firstRow = ordered[0];
        const nextBefore =
          around.hasMoreBefore && firstRow
            ? nextMessageBefore({
                msgSeq: firstRow.msgSeq,
                sendTime: firstRow.sendTime,
                msgId: firstRow.msgId,
              })
            : '';
        return {
          kind,
          conv: resolvedConv,
          aroundMsgId: String(targetId),
          found: true,
          count: messages.length,
          hasMore: around.hasMoreBefore,
          hasMoreAfter: around.hasMoreAfter,
          ...(nextBefore ? { nextBefore } : {}),
          coverage: RANK_COVERAGE,
          messages,
          ...(senderResolution ? { senderResolution } : {}),
          ...(around.hasMoreBefore
            ? { hint: '目标消息前还有更早记录；把 nextBefore 传回 before 可继续往前读。' }
            : {}),
        };
      }

      const cursor = messageBefore(before);
      // 探测法：多取一条判断是否还有更早的消息，既得到诚实的 hasMore、又不返回会翻出空页的游标。
      const probe = limit + 1;
      const rows =
        typeof cursor !== 'bigint'
          ? await svc.msgs.getLocalMessagePage(kind, resolvedConv, probe, cursor)
          : kind === 'group'
            ? await svc.msgs.getGroupBefore(resolvedConv, cursor, probe)
            : await svc.msgs.getC2cBefore(resolvedConv, cursor, probe);

      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit); // DB 最新在前，取最新的 limit 条
      const nextBefore = hasMore ? nextMessageBefore(page.at(-1)) : '';

      // 名字解析：自己=「我」，其余批量取昵称（私聊就对方一个人，群聊各发言人）。
      const { nameOf, senderResolution } = await messageSenderLookup(
        svc,
        kind,
        resolvedConv,
        page,
        selfUin,
      );

      const ordered = [...page].reverse(); // 翻成旧→新方便顺读
      const ocrCache = ocrResultCache();
      const messages: AiMsgLine[] = await Promise.all(
        ordered.map(async (r, i) => {
          const line: AiMsgLine = {
            time: fmtTime(r.sendTime),
            sender: rowIsMine(r, selfUin) ? '我' : nameOf(r) || String(r.senderUin),
            mine: rowIsMine(r, selfUin),
            text: await flattenElementsWithOcr(r.elements, ocrCache),
            ...(includeIds
              ? {
                  ...msgIdsOf(r),
                  sendTime: String(r.sendTime),
                  senderUid: r.senderUid,
                  elementCount: r.elements.length,
                  ...(r.deletedKind ? { deletedKind: r.deletedKind } : {}),
                  ...(r.recall ? { recall: true as const } : {}),
                  mentionAll: kind === 'group' ? mentionAllKind(r.elements) : undefined,
                }
              : {}),
          };
          // 与上一条（更早那条）的间隔：只在 ≥30 分钟时标注，给「聊天有没有断档」的时间感又不刷屏。
          if (i > 0) {
            const gapSec = Number(r.sendTime) - Number(ordered[i - 1]!.sendTime);
            if (gapSec >= 1800) line.gap = humanDuration(gapSec);
          }
          return line;
        }),
      );

      return {
        kind,
        conv: resolvedConv,
        count: messages.length,
        hasMore,
        ...(nextBefore ? { nextBefore } : {}),
        coverage: RANK_COVERAGE,
        messages,
        ...(senderResolution ? { senderResolution } : {}),
        ...(messages.length === 0
          ? {
              hint:
                cursor !== undefined
                  ? '没有更早的消息了。'
                  : '该会话本地没有消息记录（确认 conv 是否正确、或消息尚未同步）。',
            }
          : hasMore
            ? { hint: `还有更早的消息；把 nextBefore 传回 before 可继续往前读。` }
            : {}),
      };
    },
  }),

  tool({
    name: 'list_groups',
    description:
      '列出当前账号加入的群聊（群号、群名、当前账号群内角色 selfRole 等）。用来枚举/挑群，或把群名对上群号（只找某一个群更快的是 find_contact / search_groups）。拿到群号后接 get_messages / get_group_activity / list_group_members 等。',
    input: z.object({
      limit: z.number().int().min(1).max(500).default(100).describe('返回条数上限（最多 500）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移'),
    }),
    run: async ({ limit, offset }) => {
      const svc = services();
      const groups = await svc.groupInfo.listAllGroups(limit, offset);
      const roles = await selfGroupRoles(svc, groups);
      return groups.map((g) => {
        const w = groupDetailToWire(g);
        const selfRole = roles.get(w.groupCode);
        return selfRole ? { ...w, selfRole } : w;
      });
    },
  }),

  tool({
    name: 'list_buddies',
    description:
      '列出当前账号的 QQ 好友（uid、uin、昵称 nick、备注 remark、分组 categoryId / categoryName 等）。用来枚举好友或把昵称对上 uid（只找某一个人更快的是 find_contact / search_buddies）。拿到 uid 后接 get_messages / inspect_timeline / get_user_profile 等。想要「和谁聊得最多」的排行用 rank_friends_by_activity，别自己遍历。',
    input: z.object({
      limit: z.number().int().min(1).max(500).default(100).describe('返回条数上限（最多 500）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移'),
    }),
    run: async ({ limit, offset }) => {
      const svc = services();
      const [buddies, categoryNames] = await Promise.all([
        svc.profile.listBuddies(limit, offset),
        buddyCategoryNames(svc),
      ]);
      const profiles = await profilesByUidsChunked(
        svc,
        buddies.map((b) => b.uid),
      );
      const profileByUid = new Map(profiles.map((p) => [p.uid, p]));
      return buddies.map((b) => {
        const w = buddyToWire(b);
        const prof = profileByUid.get(b.uid);
        const categoryName = categoryNames.get(b.categoryId);
        return {
          ...w,
          ...(prof?.nick ? { nick: prof.nick } : {}),
          ...(prof?.remark ? { remark: prof.remark } : {}),
          ...(categoryName ? { categoryName } : {}),
        };
      });
    },
  }),

  tool({
    name: 'search_buddies',
    description:
      '按昵称、备注、QID 或 QQ 号模糊搜索全部好友（不限于前 500 名；用于「找一下叫XX的好友」「我和谁的好友名字里有YY」等场景）。' +
      '支持部分匹配、全拼与首字母，返回 uid、uin、昵称、备注与分组信息。不传 query 时返回全部好友（受 limit 截断）。',
    input: z.object({
      query: z
        .string()
        .default('')
        .describe('搜索关键词（昵称/备注/QID/QQ号，不区分大小写，空字符串=全部）'),
      limit: z.number().int().min(1).max(200).default(50).describe('返回条数上限（最多 200）'),
    }),
    run: async ({ query = '', limit = 50 }) => {
      const svc = services();
      const [buddies, categoryNames] = await Promise.all([
        listAllBuddiesUnbounded(svc),
        buddyCategoryNames(svc),
      ]);
      const profiles = await profilesByUidsChunked(
        svc,
        buddies.map((b) => b.uid),
      );
      const profileByUid = new Map(profiles.map((p) => [p.uid, p]));
      const q = query.trim().toLowerCase();
      const pinyin = createPinyinMatcher(query);
      const rows = buddies.map((b) => {
        const p = profileByUid.get(b.uid);
        const uinVal = p?.uin && p.uin > 0n ? p.uin : b.uin;
        const uin = uinVal > 0n ? uinVal.toString() : '';
        const nick = p?.nick ?? '';
        const remark = p?.remark ?? '';
        const qid = p?.qid || b.qid || '';
        const categoryName = categoryNames.get(b.categoryId);
        return {
          uid: b.uid,
          uin,
          nick,
          remark,
          qid,
          ...(b.categoryId !== undefined ? { categoryId: b.categoryId } : {}),
          ...(categoryName ? { categoryName } : {}),
        };
      });
      const matched = rows.filter(
        (r) =>
          !q ||
          r.nick.toLowerCase().includes(q) ||
          r.remark.toLowerCase().includes(q) ||
          r.qid.toLowerCase().includes(q) ||
          r.uin.includes(q) ||
          r.uid.toLowerCase().includes(q) ||
          pinyin?.test(r.nick, r.remark),
      );
      return matched.slice(0, limit);
    },
  }),

  tool({
    name: 'search_groups',
    description:
      '按群名、群备注或群号模糊搜索全部群聊（用于「找一下XX群」「我加入的群里哪些名字包含YY」等场景）。' +
      '支持部分匹配、全拼与首字母，返回 groupCode、groupName 与当前账号群内角色 selfRole 等。不传 query 时返回所有群（受 limit 截断）。',
    input: z.object({
      query: z
        .string()
        .default('')
        .describe('搜索关键词（群名/备注/群号，不区分大小写，空字符串=全部）'),
      limit: z.number().int().min(1).max(200).default(50).describe('返回条数上限（最多 200）'),
    }),
    run: async ({ query = '', limit = 50 }) => {
      const svc = services();
      const all = await listAllGroupsUnbounded(svc);
      const q = query.trim().toLowerCase();
      const pinyin = createPinyinMatcher(query);
      const matched = all.filter(
        (g) =>
          !q ||
          g.groupName?.toLowerCase().includes(q) ||
          g.remark?.toLowerCase().includes(q) ||
          g.groupCode.toString().includes(q) ||
          pinyin?.test(g.groupName, g.remark),
      );
      const slice = matched.slice(0, limit);
      const roles = await selfGroupRoles(svc, slice);
      return slice.map((g) => {
        const w = groupDetailToWire(g);
        const selfRole = roles.get(w.groupCode);
        return selfRole ? { ...w, selfRole } : w;
      });
    },
  }),

  tool({
    name: 'get_self_profile',
    description: '获取当前登录账号自己的资料（昵称、uin 等）。',
    input: z.object({}),
    run: async () => {
      const account = services();
      const profile = await account.profile.getCachedSelfProfile();
      if (toolContext().services !== account)
        throw new Error('账号或数据源已切换，请重新查询资料。');
      return profile ? userProfileToWire(profile) : null;
    },
  }),

  tool({
    name: 'get_message_performance',
    description:
      '读取当前账号消息数据库的性能快照和联系人群成员对账的耗时，不执行聊天查询。返回排队/原生等待、在途任务及固定阶段统计；' +
      '以 WEQ_DATABASE_DIAGNOSTICS=1 启动时额外返回匿名请求编号、查询指纹及源码调用点。' +
      '不含正文、账号/会话标识、SQL、参数或数据库路径；native 等待不等于纯 SQL 执行耗时。',
    input: z.object({}),
    run: async () => {
      services();
      const session = getAppContext().account;
      if (!session) throw new Error('账号尚未打开');
      const membershipDb = session.groupMembers?.dbPath;
      return {
        runtime: { pid: process.pid, electron: process.versions.electron ?? null },
        database: databasePerformance(session.msgDbPath),
        contactMembership: membershipDb
          ? (databasePerformance(membershipDb).phases.contactMembership ?? null)
          : null,
      };
    },
  }),

  // ── 账号切换 ─────────────────────────────────────────────────────────────
  // 这两个工具让外部 AI 客户端在多账号环境里换一个账号来查。**切换不由主进程执行**：
  // 切号在渲染层是一整套有序动作（关会话 → 清缓存 → 重开 → 预热 → 重挂载），主进程
  // 直接调 `setAccount` 会绕开它们，界面会挂在旧账号上。所以 `switch_account` 只投递
  // 请求，由界面领走后走与「点左上角头像切号」完全相同的代码路径。
  tool({
    name: 'list_accounts',
    description:
      '列出本机已保存的所有账号记录（可用来给 switch_account 选目标）。' +
      '\n返回 configId、uin、昵称、是否静态账号、是否当前打开、上次登录时间。' +
      '同一个 QQ 号可能同时有「在线账号」和「导入的备份账号」两条记录，所以**用 configId 认账号，不要用 uin**。',
    input: z.object({}),
    run: async () => {
      const boot = toolContext().bootstrap;
      if (!boot) throw new Error('账号配置尚未就绪，请稍后重试。');
      const current = toolContext().services?.accountConfig.getRecord() ?? null;
      return boot.userConfig.listAccountConfigs().map((config) => ({
        configId: config.configId,
        uin: config.uin,
        displayName: config.displayName ?? null,
        static: config.static ?? false,
        mobile: config.mobile ?? false,
        current: current ? current.configId === config.configId : false,
        lastLoginAt: config.lastLoginAt,
      }));
    },
  }),

  tool({
    name: 'switch_account',
    description:
      '把 WeQ 切换到本机另一个已保存的账号。**异步语义**：调用成功只表示请求已交给界面，' +
      '切换要几秒（关旧账号 → 重开 → 预热），完成后工具调用本身不会再来通知。' +
      '如需确认，切换结束后用 list_accounts 检查标为 current 的 configId。' +
      '\n【限制】必须有一个打开的 WeQ 界面来接请求（窗口被收进托盘时会自动唤起）。' +
      '工具报错说明请求根本没提交（目标不存在 / 没有界面），别自动重试同一个目标。' +
      '\n【需要用户确认】切换会关掉当前账号，若界面里有未保存的邮件草稿会弹确认框；' +
      '用户取消则切换不会发生，工具无法得知这个结果，请以 get_self_profile 的实际 uin 为准。' +
      '\n先用 list_accounts 拿 configId。',
    input: z.object({
      configId: z
        .string()
        .min(1)
        .describe('目标账号记录的 configId（从 list_accounts 拿，不要填 uin）'),
    }),
    run: async ({ configId }) => {
      const boot = toolContext().bootstrap;
      if (!boot) throw new Error('账号配置尚未就绪，请稍后重试。');
      const target = boot.userConfig.listAccountConfigs().find((c) => c.configId === configId);
      if (!target) {
        throw new Error(
          `没有 configId=${configId} 的账号记录。先用 list_accounts 查看本机已保存的账号。`,
        );
      }
      const current = toolContext().services?.accountConfig.getRecord() ?? null;
      if (current?.configId === target.configId) {
        return {
          ok: true,
          alreadyCurrent: true,
          configId: target.configId,
          uin: target.uin,
          note: '目标账号就是当前打开的账号，无需切换。',
        };
      }
      // 没有界面就没人领这个请求 —— 别假装成功，让调用方当场知道。
      if (!hasAccountSwitchSubscriber()) {
        throw new Error(
          '当前没有可用的 WeQ 界面来执行切换（界面未运行或已关闭）。请先在 WeQ 窗口中打开一个账号后再试。',
        );
      }
      pushAccountSwitchRequest({
        configId: target.configId,
        uin: target.uin,
        source: 'mcp',
        at: Date.now(),
      });
      // 窗口可能在托盘里；叫它出来，用户才看得见切号进度、也能及时看到确认框。
      getHost().showMainWindow?.();
      return {
        ok: true,
        configId: target.configId,
        uin: target.uin,
        displayName: target.displayName ?? null,
        note:
          '请求已提交，界面正在执行切换。切换结束后用 list_accounts 确认标为 current 的 configId；' +
          '若用户取消了未保存内容的确认框，账号不会切换。',
      };
    },
  }),

  tool({
    name: 'find_contact',
    description:
      '按名字/备注/群名/QQ号模糊查找全量好友、本地联系人与全部群聊，返回可直接用于 get_messages / search_in_conversation 的会话标识。' +
      '同时扫描最近会话、全量好友录与本地资料缓存（不会因好友超过 500 人或被活跃群挤出最近 200 会话而漏人），模糊查找支持全拼与首字母。' +
      '当用户提到某个人名或群名（如「张三」）时，先用这个把名字解析成会话（私聊对方 uid 或群号），再去读/搜该会话——' +
      '不要把人名本身当作搜索关键词丢给 search_messages。',
    input: z.object({
      query: z
        .string()
        .min(1)
        .describe('要查找的名字、备注、群名或 QQ 号（部分匹配，大小写不敏感）'),
      limit: z.number().int().min(1).max(30).default(10).describe('每类返回上限（最多 30）'),
      exactGroups: z
        .boolean()
        .optional()
        .describe('仅查精确群名、备注或群号，同时报告是否还有同名群；不查人'),
    }),
    run: async ({ query, limit, exactGroups }) => {
      if (exactGroups) {
        const { account, check } = accountReadScope();
        const normalize = (name: string) => name.trim().replace(/群$/, '').toLocaleLowerCase();
        const key = normalize(query);
        if (!key) throw new Error('请提供准确群名或群号');
        const matches = (await account.groupInfo.searchGroupIdentities(key)).filter(
          ({ groupCode, name, remark }) =>
            groupCode === key || normalize(name) === key || normalize(remark) === key,
        );
        check();
        return {
          query,
          people: [],
          groups: matches
            .slice(0, limit)
            .map(({ groupCode, name, remark }) => ({ groupCode, groupName: name, remark })),
          groupsHaveMore: matches.length > limit,
        };
      }
      const svc = services();
      const q = query.trim().toLowerCase();
      const pinyin = createPinyinMatcher(query);
      const hit = (...names: (string | undefined)[]) =>
        names.some((name) => name?.toLowerCase().includes(q) && name !== '') ||
        Boolean(pinyin?.test(...names));

      const peopleMap = new Map<
        string,
        {
          uid: string;
          uin: string;
          name: string;
          nick: string;
          remark: string;
          isFriend: boolean;
          lastTime: string;
        }
      >();
      const buddyUidSet = new Set<string>();
      const recentLastTime = new Map<string, string>();

      const [contacts, buddies] = await Promise.all([
        svc.recentContacts.getRecentContact(200, 0, { summaryOnly: true }),
        listAllBuddiesUnbounded(svc),
      ]);
      for (const b of buddies) buddyUidSet.add(b.uid);

      // 1) 最近会话（覆盖临时会话、未加好友私聊与最近互动时间）。
      for (const c of contacts) {
        if (classifyChatType(c.chatType) !== 'direct') continue;
        const wire = recentContactToWire(c);
        if (!wire.targetUid) continue;
        recentLastTime.set(wire.targetUid, convDisplayTime(wire.sendTime));
        if (!hit(c.targetRemark, c.targetDisplayName, c.senderNick, wire.targetUin, wire.targetUid))
          continue;
        if (peopleMap.has(wire.targetUid)) continue;
        peopleMap.set(wire.targetUid, {
          uid: wire.targetUid,
          uin: wire.targetUin,
          name: wire.targetRemark || wire.targetDisplayName || wire.senderNick || wire.targetUid,
          nick: wire.senderNick || wire.targetDisplayName || '',
          remark: wire.targetRemark,
          isFriend: buddyUidSet.has(wire.targetUid),
          lastTime: convDisplayTime(wire.sendTime),
        });
      }

      // 2) 全量好友表 + 批量资料（解决好友超 500 或掉出最近 200 会话的问题，且不漏掉暂无 profile_info 缓存行但有 QQ/QID 的好友）。
      const buddyProfiles = await profilesByUidsChunked(
        svc,
        buddies.map((b) => b.uid),
      );
      const buddyProfileByUid = new Map(buddyProfiles.map((p) => [p.uid, p]));
      for (const b of buddies) {
        const p = buddyProfileByUid.get(b.uid);
        const uinVal = p?.uin && p.uin > 0n ? p.uin : b.uin;
        const uinStr = uinVal > 0n ? uinVal.toString() : '';
        const nick = p?.nick ?? '';
        const remark = p?.remark ?? '';
        const qid = p?.qid || b.qid || '';
        if (!hit(remark, nick, qid, uinStr, b.uid)) continue;
        const existing = peopleMap.get(b.uid);
        if (existing) {
          existing.isFriend = true;
          if (!existing.remark && remark) existing.remark = remark;
          if (!existing.nick && nick) existing.nick = nick;
          if (!existing.uin && uinStr) existing.uin = uinStr;
          if (remark || nick) existing.name = remark || nick || existing.name;
          continue;
        }
        peopleMap.set(b.uid, {
          uid: b.uid,
          uin: uinStr,
          name: remark || nick || uinStr || b.uid,
          nick,
          remark,
          isFriend: true,
          lastTime: recentLastTime.get(b.uid) ?? '',
        });
      }

      // 3) 若尚未凑满，补充全库资料缓存（如已删好友/群内遇到过的非好友）。
      if (peopleMap.size < limit && typeof svc.profile?.searchContacts === 'function') {
        const cachedHits = await svc.profile.searchContacts(query, Boolean(pinyin));
        for (const c of cachedHits) {
          if (!c.uid || peopleMap.has(c.uid)) continue;
          if (!hit(c.remark, c.nick, c.uin, c.uid)) continue;
          peopleMap.set(c.uid, {
            uid: c.uid,
            uin: c.uin,
            name: c.remark || c.nick || c.uin || c.uid,
            nick: c.nick ?? '',
            remark: c.remark ?? '',
            isFriend: c.isFriend || buddyUidSet.has(c.uid),
            lastTime: recentLastTime.get(c.uid) ?? '',
          });
        }
      }

      const people = [...peopleMap.values()]
        .sort((a, b) => {
          if (a.isFriend !== b.isFriend) return a.isFriend ? -1 : 1;
          if (Boolean(a.lastTime) !== Boolean(b.lastTime)) return a.lastTime ? -1 : 1;
          return 0;
        })
        .slice(0, limit);

      // 群：扫全部群（不截断 500），匹配群名/备注/群号。
      const groups = (await listAllGroupsUnbounded(svc))
        .filter((g) => hit(g.groupName, g.remark, g.groupCode.toString()))
        .slice(0, limit)
        .map((g) => {
          const w = groupDetailToWire(g);
          return {
            groupCode: w.groupCode,
            groupName: w.groupName,
            remark: w.remark,
            memberCount: w.memberCount,
          };
        });

      return {
        query,
        people, // get_messages/search_in_conversation: kind=c2c, conv=uid
        groups, // get_messages: kind=group, conv=groupCode；或 list_group_members
        hint:
          people.length === 0 && groups.length === 0
            ? '没有匹配的联系人或群。若对方只在群里发言而无私聊或好友关系，可先定位群号再用 list_group_members 查群名片，或换更短的关键词。'
            : '用 people[].uid 作为 c2c 会话标识，用 groups[].groupCode 作为群会话标识，继续 get_messages / get_messages_by_date / search_in_conversation。',
      };
    },
  }),

  tool({
    name: 'list_group_members',
    description:
      '列出某个群的成员名单（群号、群名片 card、昵称 nick、uid、uin、群等级 memberLevel、管理标记 adminFlag 等）。' +
      '既能把群内的某个昵称解析成 uid（再定位 TA 的发言），也能出「群成员名单/等级排行」。' +
      'orderBy: default=默认顺序，level=按群等级从高到低（看群里的元老/等级排行）。支持 limit/offset 翻页。',
    input: z.object({
      group: z.string().min(1).describe('群号（可先用 find_contact 把群名解析成群号）'),
      orderBy: z
        .enum(['default', 'level'])
        .default('default')
        .describe('排序方式：default=默认顺序；level=按群等级从高到低'),
      limit: z.number().int().min(1).max(200).default(60).describe('返回条数上限（最多 200）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移'),
    }),
    run: async ({ group, orderBy, limit, offset }) => {
      let code: bigint;
      try {
        code = BigInt(group.trim());
      } catch {
        throw new Error(`群号无效：${group}（应为纯数字群号，可先用 find_contact 解析）`);
      }
      const members =
        orderBy === 'level'
          ? await services().groupInfo.listMembersByLevel(code, limit, offset)
          : await services().groupInfo.listMembersInGroup(code, limit, offset);
      return members.map(groupMemberToWire);
    },
  }),

  tool({
    name: 'list_friends_by_intimacy',
    description:
      '按【亲密度】从高到低列出我的 QQ 好友排行榜。亲密度来自 QQ 本地资料（profile_info），0 表示未知/无数据，会排到最后。' +
      '用来回答「我和谁最亲密」「亲密度最高的好友」「好友亲密度排行」。' +
      '返回每位：rank 名次、nick 昵称、remark 备注、uin QQ号、uid、intimacy 亲密度分值。',
    input: z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(30)
        .describe('返回条数上限（取亲密度最高的若干位）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移（翻看排行后段）'),
    }),
    run: async ({ limit, offset }) => {
      const friends = await services().profile.listFriendsByIntimacy(limit, offset);
      return friends.map((f, i) => ({
        rank: offset + i + 1,
        nick: f.nick,
        remark: f.remark,
        uin: f.uin,
        uid: f.uid,
        intimacy: f.intimacy,
      }));
    },
  }),

  tool({
    name: 'get_user_profile',
    description:
      '查看某个用户的详细资料卡（昵称、备注、QQ号、性别、年龄、生日、个性签名、亲密度、是否我的好友）。' +
      '传入对方 uid（可用 find_contact 解析人名、或 list_group_members 从群里拿到 uid）。' +
      '用来回答「XX 的生日/签名/性别是什么」「TA 是不是我好友」等。资料取自本地缓存，未缓存的字段可能为空。',
    input: z.object({
      uid: z.string().min(1).describe('目标用户的 uid（可用 find_contact 把人名解析成 uid）'),
    }),
    run: async ({ uid }) => {
      const p = await services().profile.getProfile(uid);
      if (!p) {
        return {
          uid,
          found: false,
          hint: '没有该用户的缓存资料；确认 uid 是否正确（可用 find_contact 解析人名为 uid）。',
        };
      }
      const w = userProfileToWire(p);
      return {
        found: true,
        uid: w.uid,
        uin: w.uin,
        nick: w.nick,
        remark: w.remark,
        gender: w.gender === 1 ? '男' : w.gender === 2 ? '女' : '未知',
        ...(w.age ? { age: w.age } : {}),
        ...(w.birthYear || w.birthMonth || w.birthDay
          ? {
              birthday: timeFormat.formatPartialDate({
                year: w.birthYear,
                month: w.birthMonth,
                day: w.birthDay,
              }),
            }
          : {}),
        ...(w.signature ? { signature: w.signature } : {}),
        intimacy: w.intimacy,
        isFriend: w.isFriend,
      };
    },
  }),

  tool({
    name: 'get_group_info',
    description:
      '查看某个群的资料详情（群名、群号、群主 uid、当前人数/人数上限、创建时间、群介绍、置顶公告、群标签）。' +
      '传入群号（可用 find_contact 解析群名得到）。用来回答「这个群多少人」「群主是谁」「群什么时候建的」「群介绍/置顶」等。',
    input: z.object({
      groupCode: z.string().min(1).describe('群号（纯数字，可用 find_contact 把群名解析成群号）'),
    }),
    run: async ({ groupCode }) => {
      let gc: bigint;
      try {
        gc = BigInt(String(groupCode).trim());
      } catch {
        throw new Error(`群号必须是纯数字：${groupCode}（先用 find_contact 把群名解析成群号）`);
      }
      const d = await services().groupInfo.getGroupDetail(gc);
      if (!d) {
        return {
          groupCode,
          found: false,
          hint: '找不到该群资料；确认群号是否正确（可用 find_contact 解析群名）。',
        };
      }
      const w = groupDetailToWire(d);
      const roles = await selfGroupRoles(services(), [d]);
      const selfRole = roles.get(w.groupCode);
      return {
        found: true,
        groupCode: w.groupCode,
        groupName: w.groupName,
        ownerUid: w.ownerUid,
        ...(selfRole ? { selfRole } : {}),
        memberCount: w.memberCount,
        maxMemberCount: w.maxMemberCount,
        ...(w.createTime ? { created: fmtTime(w.createTime) } : {}),
        ...(w.description ? { description: w.description } : {}),
        ...(w.pinnedAnnounce ? { pinnedAnnounce: w.pinnedAnnounce } : {}),
        ...(w.remark ? { remark: w.remark } : {}),
        ...(w.labels ? { labels: w.labels } : {}),
      };
    },
  }),

  tool({
    name: 'get_group_essence',
    description:
      '列出某个群的精华消息（被群管理设为「精华」的发言），较新在前。传入群号（可用 find_contact 解析群名得到）。' +
      '默认 online=false 仅读取本地精华缓存（返回每条 sender / senderUin / operator / time / msgSeq）；' +
      '传 online=true 时调用 QQ 在线接口拉取实时精华分页与正文摘要（需要在线 QQ，返回 source="online"、complete 与 items）。',
    input: z.object({
      groupCode: z.string().min(1).describe('群号'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
      online: z
        .boolean()
        .default(false)
        .describe('是否走在线接口拉取实时精华列表与正文摘要（需要在线 QQ）；false 只读本地缓存'),
      pageStart: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe('在线分页偏移（仅 online=true 时生效，从 0 起）'),
    }),
    run: async ({ groupCode, limit, online, pageStart }) => {
      let gc: bigint;
      try {
        gc = BigInt(String(groupCode).trim());
      } catch {
        throw new Error(`群号必须是纯数字：${groupCode}（先用 find_contact 把群名解析成群号）`);
      }
      if (online) {
        onlinePid();
        const page = await services().groupInfo.getEssencePageWithContent(
          gc.toString(),
          pageStart,
          limit,
        );
        const items = page.messages.map((m) => ({
          sender: m.senderNick || m.senderUin,
          senderUin: m.senderUin,
          operator: m.operatorNick || m.operatorUin,
          operatorUin: m.operatorUin,
          senderTime: m.senderTime ? fmtTime(m.senderTime) : '',
          time: m.operatorTime ? fmtTime(m.operatorTime) : '',
          msgSeq: String(m.msgSeq),
          text: essenceContentSummary(m.content),
          canRemove: m.canRemove,
        }));
        return {
          source: 'online' as const,
          groupCode: gc.toString(),
          pageStart,
          complete: page.complete,
          count: items.length,
          items,
        };
      }
      const list = await services().groupInfo.getEssenceMessages(gc, limit, 0);
      return list.map((e) => {
        const w = groupEssenceToWire(e);
        return {
          sender: w.senderNick || w.senderUin,
          senderUin: w.senderUin,
          operator: w.operatorNick || w.operatorUin,
          time: w.timestamp ? fmtTime(w.timestamp) : '',
          msgSeq: w.msgSeq,
        };
      });
    },
  }),

  tool({
    name: 'get_group_bulletins',
    description:
      '列出某个群的群公告（较新在前）。传入群号（可用 find_contact 解析群名得到）。' +
      '用来回答「群公告说了什么」「最新群公告」「进群须知」等。返回每条：text 公告正文、time 发布时间、publisherUid 发布者。',
    input: z.object({
      groupCode: z.string().min(1).describe('群号'),
      limit: z.number().int().min(1).max(50).default(10).describe('返回条数上限（最多 50）'),
    }),
    run: async ({ groupCode, limit }) => {
      let gc: bigint;
      try {
        gc = BigInt(String(groupCode).trim());
      } catch {
        throw new Error(`群号必须是纯数字：${groupCode}（先用 find_contact 把群名解析成群号）`);
      }
      const list = await services().groupInfo.getGroupBulletins(gc, limit, 0);
      return list.map((b) => {
        const w = groupBulletinToWire(b);
        const t = Number(w.msgTime);
        return {
          text: w.textContent,
          time: t ? fmtTime(t) : '',
          publisherUid: w.publisherUid,
        };
      });
    },
  }),

  tool({
    name: 'list_user_groups',
    description:
      '列出某个用户「在我加入的群里」所属的群聊（即我和 TA 的共同群）。传入对方 uid（可由 find_contact 解析人名得到）。' +
      '用来回答「我和某人有哪些共同群」「TA 在哪些群里」。' +
      '返回每个群：groupCode 群号、groupName 群名、card 该用户在群里的名片、level 等级。',
    input: z.object({
      uid: z.string().min(1).describe('目标用户的 uid（可用 find_contact 把人名解析成 uid）'),
      limit: z.number().int().min(1).max(200).default(100).describe('返回条数上限（最多 200）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移'),
    }),
    run: async ({ uid, limit, offset }) => {
      const svc = services();
      const memberships = await svc.groupInfo.listUserGroups(uid, limit, offset);
      if (memberships.length === 0) {
        return {
          uid,
          count: 0,
          groups: [],
          hint: '该用户不在你加入的任何群里，或 uid 不正确（可先用 find_contact 解析人名为 uid）。',
        };
      }
      // 群名不在成员记录里，批量取一次群列表建 code→名 映射，避免逐群查询。
      const allGroups = await svc.groupInfo.listAllGroups(500, 0);
      const nameByCode = new Map(allGroups.map((g) => [g.groupCode.toString(), g.groupName]));
      return {
        uid,
        count: memberships.length,
        groups: memberships.map((m) => {
          const code = m.groupCode.toString();
          return {
            groupCode: code,
            groupName: nameByCode.get(code) || code,
            card: m.card || m.nick || '',
            level: m.memberLevel,
          };
        }),
      };
    },
  }),

  tool({
    name: 'get_buddy_analytics',
    description:
      '获取与某个好友的私聊统计分析（消息总数、每日活跃度、时段分布、回复延迟、火花天数、常用词/表情等）。' +
      '传入对方 uid（可由 find_contact 解析得到），返回完整 JSON 统计数据。',
    input: z.object({
      uid: z.string().min(1).describe('目标好友的 uid（可用 find_contact 把人名解析成 uid）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）'),
    }),
    run: async ({ uid, timeoutMs }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      const outcome = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          try {
            return {
              analytics: await svc.buddyAnalytics.getBuddyAnalytics(uid),
              timedOut: false,
            };
          } catch (error) {
            if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
              return { analytics: null, timedOut: true };
            }
            throw error;
          }
        },
      );
      if (outcome.timedOut || !outcome.analytics) {
        return {
          ok: false,
          uid,
          timedOut: true,
          partial: false,
          timeoutMs: effectiveTimeoutMs,
          hint: `私聊统计分析超出 ${effectiveTimeoutMs} ms 时间预算；可调大 timeoutMs，或改用 get_messages_by_date / search_in_conversation 查具体日期段。`,
        };
      }
      const analytics = outcome.analytics;
      // 转换 bigint → string，其余保留
      return {
        peer: { uid: analytics.peer.uid, uin: analytics.peer.uin.toString() },
        self: { uin: analytics.self.uin.toString() },
        statistics: analytics.statistics,
        messageTypes: analytics.messageTypes,
        hourlySelf: analytics.hourlySelf,
        hourlyPeer: analytics.hourlyPeer,
        daily: analytics.daily,
        initiation: analytics.initiation,
        reply: analytics.reply,
        streak: analytics.streak,
        phrasesSelf: analytics.phrasesSelf,
        phrasesPeer: analytics.phrasesPeer,
        emojisSelf: analytics.emojisSelf.map((e) => ({
          faceId: e.faceId,
          faceText: e.faceText,
          count: e.count,
        })),
        emojisPeer: analytics.emojisPeer.map((e) => ({
          faceId: e.faceId,
          faceText: e.faceText,
          count: e.count,
        })),
        wordCloud: analytics.wordCloud,
      };
    },
  }),

  tool({
    name: 'inspect_timeline',
    description:
      '【单个好友的关系时间线】把我和某个好友的私聊摊成一条时间线：首次/最近一次聊天、**距今多久没联系**、' +
      '逐月消息量、**最长沉默期**（中间断得最久的一段）、近30天 vs 近90天对比、以及**建议进一步阅读的日期窗口**（消息量高峰的那几天）。' +
      '用于「我和 XX 是什么时候熟起来的/多久没联系了/关系降温了吗」这类关系深挖。传对方 uid（可用 find_contact 解析人名）。' +
      '注意：这是**时间结构线索**，不含具体聊了什么——想看某段窗口的原话，用返回的 readWindows 里的日期接 get_messages_by_date。',
    input: z.object({
      uid: z.string().min(1).describe('目标好友的 uid（可用 find_contact 把人名解析成 uid）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）'),
    }),
    run: async ({ uid, timeoutMs }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      const outcome = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          try {
            return {
              analytics: await svc.buddyAnalytics.getBuddyAnalytics(uid),
              timedOut: false,
            };
          } catch (error) {
            if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
              return { analytics: null, timedOut: true };
            }
            throw error;
          }
        },
      );
      if (outcome.timedOut || !outcome.analytics) {
        return {
          uid,
          found: false,
          timedOut: true,
          partial: false,
          timeoutMs: effectiveTimeoutMs,
          hint: `好友关系时间线计算超出 ${effectiveTimeoutMs} ms 时间预算；可调大 timeoutMs，或直接用 get_messages_by_date 查看指定日期。`,
        };
      }
      const a = outcome.analytics;
      const daily = [...a.daily].sort((x, y) => x.date.localeCompare(y.date)); // 只含有消息的日子，升序
      const now = Date.now();
      const dayMs = 86400_000;
      const nameByUid = await svc.profile.nicksByUids([uid]);

      if (daily.length === 0 || a.statistics.totalMessages === 0) {
        return {
          uid,
          name: nameByUid[uid] || uid,
          found: false,
          hint: '本地没有和该好友的私聊记录；确认 uid 是否正确（find_contact 解析），或消息尚未同步。',
        };
      }

      const first = a.statistics.firstMessageTime ?? 0;
      const last = a.statistics.lastMessageTime ?? 0;
      const daysSinceLast = last ? Math.floor((now / 1000 - last) / 86400) : null;

      // 最长沉默期：相邻两个「有消息日期」之间的最大间隔（天）。
      let longestSilence = { days: 0, from: '', to: '' };
      for (let i = 1; i < daily.length; i++) {
        const prev = timeFormat.timeDate(daily[i - 1]!.date)!.getTime();
        const cur = timeFormat.timeDate(daily[i]!.date)!.getTime();
        const gap = Math.round((cur - prev) / dayMs);
        if (gap > longestSilence.days)
          longestSilence = { days: gap, from: daily[i - 1]!.date, to: daily[i]!.date };
      }

      // 近 30 / 90 天消息量（用 daily 求和，省去再扫库）。
      const since = (d: number): number => {
        const cut = new Date(now - d * dayMs);
        const cutYmd = timeFormat.formatDate(cut);
        return daily.filter((x) => x.date >= cutYmd).reduce((s, x) => s + x.count, 0);
      };
      const last30 = since(30);
      const last90 = since(90);

      // 逐月消息量。
      const byMonth = new Map<string, number>();
      for (const d of daily)
        byMonth.set(d.date.slice(0, 7), (byMonth.get(d.date.slice(0, 7)) ?? 0) + d.count);
      const monthly = [...byMonth.entries()].map(([month, count]) => ({ month, count }));

      // 建议阅读窗口：消息量最高的前 3 天（最值得回看原话的高峰）。
      const readWindows = [...daily]
        .sort((x, y) => y.count - x.count)
        .slice(0, 3)
        .map((d) => ({ date: d.date, count: d.count }));

      return {
        uid,
        name: nameByUid[uid] || uid,
        found: true,
        coverage: RANK_COVERAGE,
        firstChat: fmtTime(first),
        lastChat: fmtTime(last),
        daysSinceLastChat: daysSinceLast,
        totalMessages: a.statistics.totalMessages,
        sentVsReceived: { mine: a.statistics.selfMessages, peer: a.statistics.peerMessages },
        activeDays: a.statistics.activeDays,
        initiation: a.initiation, // 谁更常先开口
        streak: a.streak, // 火花：连续双方都说话的天数
        last30Days: last30,
        last90Days: last90,
        recentTrend:
          last90 > 0
            ? last30 >= last90 * 0.5
              ? '近30天占近90天过半，最近更密集'
              : last30 === 0
                ? '近30天无往来，可能已降温'
                : '近30天明显少于前期，有降温迹象'
            : '近90天无往来',
        longestSilence,
        monthly,
        readWindows,
        hint: '想看某段具体聊了什么，用 readWindows 里的 date 接 get_messages_by_date(kind=c2c, conv=uid, date=…)。以上只是时间结构线索，别据此直接下关系结论。',
      };
    },
  }),

  tool({
    name: 'rank_friends_by_activity',
    description:
      '【私聊活跃排行】把所有私聊对象（含好友、已删好友、临时会话，排除公众号/服务号/机器人）按最近一段时间的私聊消息量从多到少排出来——直接回答' +
      '「我最近和谁聊得最多/最火热」「这周谁聊得最勤」。内部一次性聚合全部个人私聊（不是逐个查、也不会漏人），' +
      'days 控制窗口（默认 7 天，0=全部历史）。返回每位：rank 名次、name 名称、total 总条数、mine 我发的、peer 对方发的。' +
      '注意：消息条数只是**热度线索**，不等于关系亲疏；要判断关系还需结合具体聊了什么、谁主动。' +
      '想深挖某人再用 get_buddy_analytics / get_messages。',
    input: z.object({
      days: z.number().int().min(0).max(3650).default(7).describe('统计最近 N 天；0=全部历史'),
      limit: z.number().int().min(1).max(100).default(15).describe('返回前几名（最多 100）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）'),
    }),
    run: async ({ days, limit, timeoutMs }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      const outcome = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          try {
            return {
              result: await svc.buddyAnalytics.rankFriendsByActivity(days),
              timedOut: false,
            };
          } catch (error) {
            if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
              return { result: null, timedOut: true };
            }
            throw error;
          }
        },
      );
      if (outcome.timedOut || !outcome.result) {
        return {
          range: rangeLabel(days, null),
          coverage: RANK_COVERAGE,
          timedOut: true,
          partial: false,
          timeoutMs: effectiveTimeoutMs,
          activeFriends: 0,
          items: [],
          hint: `私聊活跃排行超出 ${effectiveTimeoutMs} ms 时间预算；建议传更小的 days（如 7 或 30）或调大 timeoutMs。`,
        };
      }
      const { windowStart, items } = outcome.result;
      const top = items.slice(0, limit).map((it, i) => ({
        rank: i + 1,
        name: it.remark || it.nick || it.uin || it.uid,
        uid: it.uid,
        uin: it.uin,
        total: it.total,
        mine: it.mine,
        peer: it.peer,
      }));
      return {
        range: rangeLabel(days, windowStart),
        coverage: RANK_COVERAGE,
        activeFriends: items.length,
        items: top,
        hint:
          items.length === 0
            ? '该时间窗内没有任何私聊记录；可把 days 调大或用 0 看全部历史。'
            : '这是「聊得多少」的热度排行，不代表关系深浅；要下结论请再看具体聊天内容（get_messages / get_buddy_analytics）。',
      };
    },
  }),

  tool({
    name: 'rank_my_groups_by_activity',
    description:
      '【群活跃排行】把我加入的**所有群**按最近一段时间的活跃度从高到低排出来。by="me"（默认）按' +
      '**我在群里的发言量**排——回答「我最近最活跃/最常冒泡的是哪个群」；by="all" 按**群总消息量**排——' +
      '回答「哪个群最热闹」。内部一次性聚合全部群（不逐个查、不漏群），days 控制窗口（默认 7 天，0=全部历史）。' +
      '返回每个群：rank 名次、groupName 群名、groupCode 群号、count 条数。' +
      '想知道某个群在聊什么，接着用 get_group_activity（词云/趋势）或 get_messages_by_date（逐条）。',
    input: z.object({
      days: z.number().int().min(0).max(3650).default(7).describe('统计最近 N 天；0=全部历史'),
      by: z
        .enum(['me', 'all'])
        .default('me')
        .describe('me=按我的发言量排（我最活跃的群）；all=按群总消息量排（最热闹的群）'),
      limit: z.number().int().min(1).max(100).default(15).describe('返回前几名（最多 100）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）'),
    }),
    run: async ({ days, by, limit, timeoutMs }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      let partialItems: Array<{ groupCode: string; groupName: string; count: number }> = [];
      const outcome = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          try {
            return {
              result: await svc.groupInfo.rankMyGroupsByActivity(days, by, undefined, {
                signal: ctx.signal,
                batchSize: days === 0 ? 40 : 0,
                onProgress: (items) => {
                  partialItems = items;
                },
              }),
              timedOut: false,
            };
          } catch (error) {
            if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
              return { result: null, timedOut: true };
            }
            throw error;
          }
        },
      );
      if (outcome.timedOut || !outcome.result) {
        const partialWindowStart = days > 0 ? Math.floor(Date.now() / 1000) - days * 86400 : null;
        const topPartial = partialItems.slice(0, limit).map((it, i) => ({
          rank: i + 1,
          groupName: it.groupName,
          groupCode: it.groupCode,
          count: it.count,
        }));
        return {
          range: rangeLabel(days, partialWindowStart),
          coverage: RANK_COVERAGE,
          countedBy: by === 'me' ? '我的发言量' : '群总消息量',
          timedOut: true,
          partial: topPartial.length > 0,
          timeoutMs: effectiveTimeoutMs,
          activeGroups: partialItems.length,
          items: topPartial,
          hint:
            topPartial.length > 0
              ? `群活跃排行超出 ${effectiveTimeoutMs} ms 时间预算，已返回最近活跃群的阶段性结果（${partialItems.length} 个有记录群）；可传更小的 days（如 30/90）或调大 timeoutMs。`
              : `群活跃排行超出 ${effectiveTimeoutMs} ms 时间预算；建议传更小的 days（如 7 或 30）或调大 timeoutMs。`,
        };
      }
      const { windowStart, items } = outcome.result;
      const top = items.slice(0, limit).map((it, i) => ({
        rank: i + 1,
        groupName: it.groupName,
        groupCode: it.groupCode,
        count: it.count,
      }));
      return {
        range: rangeLabel(days, windowStart),
        coverage: RANK_COVERAGE,
        countedBy: by === 'me' ? '我的发言量' : '群总消息量',
        activeGroups: items.length,
        items: top,
        hint:
          items.length === 0
            ? '该时间窗内你的群没有消息记录；可把 days 调大或用 0 看全部历史。'
            : '想看某个群具体在聊什么，用 groupCode 接 get_group_activity（词云/趋势）或 get_messages_by_date（逐条）。',
      };
    },
  }),

  tool({
    name: 'get_group_activity',
    description:
      '获取某个群聊的活跃度全量统计（活跃成员排行、24 时段分布、每日消息趋势、热词词云）。' +
      '默认统计全部历史（days=0），传 days>0 统计最近 N 天；传入群号（可由 find_contact 解析），全量扫描不截断。',
    input: z.object({
      groupCode: z.string().min(1).describe('群号（纯数字，可用 find_contact 把群名解析成群号）'),
      days: z
        .number()
        .int()
        .min(0)
        .max(3650)
        .default(0)
        .describe('统计最近 N 天；0=全部历史（默认，最不容易漏数据）'),
      wordLimit: z
        .number()
        .int()
        .min(0)
        .max(300)
        .default(60)
        .describe('词云返回的热词数量；0=不算词云（省时）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）；超时后返回已完成的分项统计'),
    }),
    run: async ({ groupCode, days, wordLimit, timeoutMs }) => {
      const svc = services();
      let gc: bigint;
      try {
        gc = BigInt(String(groupCode).trim());
      } catch {
        throw new Error(`群号必须是纯数字：${groupCode}（先用 find_contact 把群名解析成群号）`);
      }

      // 复刻「群聊分析」卡片：不限时间=全历史；days>0 时才下推 sendTime 时间窗（unix 秒）。
      let startTime: number | undefined;
      let endTime: number | undefined;
      if (days && days > 0) {
        endTime = Math.floor(Date.now() / 1000);
        startTime = endTime - days * 86400;
      }

      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;

      // 顺序在后台 bulk 优先级与时间预算下执行，避免 4 路并发全表扫描拖慢前台与其他点查；
      // 词云最重放最后，预算耗尽时返回已完成的分项。
      const { ranking, hourlyDistribution, daily, wordCloud, skippedSections } =
        await runHeavyMcpQuery(
          { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
          async (ctx) => {
            let rankingRes: Awaited<ReturnType<typeof svc.groupInfo.getGroupMessageRanking>> = [];
            let hourlyRes: Awaited<ReturnType<typeof svc.groupInfo.getGroupActiveHours>> = [];
            let dailyRes: Awaited<ReturnType<typeof svc.groupInfo.getGroupDailyActivity>> = [];
            let wordCloudRes: Awaited<ReturnType<typeof svc.groupInfo.getGroupWordCloud>> = [];
            const skipped: string[] = [];

            const steps: Array<{ name: string; run: () => Promise<void> }> = [
              {
                name: 'daily',
                run: async () => {
                  dailyRes = await svc.groupInfo.getGroupDailyActivity(gc, startTime, endTime);
                },
              },
              {
                name: 'topSenders',
                run: async () => {
                  rankingRes = await svc.groupInfo.getGroupMessageRanking(
                    gc,
                    20,
                    startTime,
                    endTime,
                  );
                },
              },
              {
                name: 'hourlyDistribution',
                run: async () => {
                  hourlyRes = await svc.groupInfo.getGroupActiveHours(gc, startTime, endTime);
                },
              },
              ...(wordLimit > 0
                ? [
                    {
                      name: 'wordCloud',
                      run: async () => {
                        wordCloudRes = await svc.groupInfo.getGroupWordCloud(
                          gc,
                          wordLimit,
                          startTime,
                          endTime,
                        );
                      },
                    },
                  ]
                : []),
            ];

            for (const step of steps) {
              if (ctx.timedOut()) {
                skipped.push(step.name);
                continue;
              }
              try {
                await step.run();
              } catch (error) {
                if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
                  skipped.push(step.name);
                  continue;
                }
                throw error;
              }
            }
            return {
              ranking: rankingRes,
              hourlyDistribution: hourlyRes,
              daily: dailyRes,
              wordCloud: wordCloudRes,
              skippedSections: skipped,
            };
          },
        );

      const timedOut = skippedSections.length > 0;
      const totalMessages = daily.reduce((sum, d) => sum + d.count, 0);

      return {
        groupCode,
        range: days && days > 0 ? `最近 ${days} 天` : '全部历史',
        totalMessages,
        activeDays: daily.length,
        ...(timedOut
          ? { timedOut: true, partial: true, skippedSections, timeoutMs: effectiveTimeoutMs }
          : {}),
        // 排行已解析成群名片/昵称（displayName），报告里可直接展示，不必再自己查名字。
        topSenders: ranking.map((r) => ({
          name: r.displayName,
          uid: r.uid,
          count: r.messageCount,
        })),
        hourlyDistribution,
        daily,
        wordCloud: wordCloud.map((w) => ({ word: w.word, count: w.count })),
        ...(timedOut
          ? {
              hint: `群活跃统计超出 ${effectiveTimeoutMs} ms 时间预算，已跳过：${skippedSections.join('、')}；可传 days 限定近期范围、设 wordLimit=0 跳过词云或调大 timeoutMs。`,
            }
          : totalMessages === 0
            ? { hint: '该范围内没有消息记录：确认群号是否正确，或用 days=0 看全部历史。' }
            : {}),
      };
    },
  }),

  tool({
    name: 'get_daily_digest',
    description:
      '按北京时间查询某天（date 默认今天，可传 YYYY-MM-DD）的活跃总览：包含 totals、逐小时分布、当天活跃群及私聊好友统计，附 coverage 覆盖范围说明。',
    input: z.object({
      date: z.string().default('').describe('某天 YYYY-MM-DD；空=今天'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）；超时后返回已扫描会话的部分汇总'),
    }),
    run: async ({ date, timeoutMs }) => {
      const svc = services();
      const { startSec, endSec, label } = dayWindow(date);
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      const self = await svc.profile.getSelfProfile();
      const selfUin = self?.uin ?? -1n;
      const selfUid = self?.uid ?? (await currentSelfUid(svc));

      // 快路径：直接走 SQL 聚合全天全量群聊与私聊统计（不解码历史 BLOB、不受 recentContacts(200) 截断）。
      if (svc.msgs.supportsDailyDigestStats?.()) {
        const fast = await runHeavyMcpQuery(
          { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
          async (ctx) => {
            const stats = await svc.msgs.getDailyDigestStats(startSec, endSec, selfUid, selfUin);
            const [allGroups, friendProfiles] = await Promise.all([
              stats.groups.length > 0 ? listAllGroupsUnbounded(svc) : Promise.resolve([]),
              profilesByUidsChunked(
                svc,
                stats.friends.map((f) => f.uid),
              ),
            ]);
            const groupNameByCode = new Map(
              allGroups.map((g) => [g.groupCode.toString(), g.groupName]),
            );
            const friendByUid = new Map(friendProfiles.map((p) => [p.uid, p]));

            const topGroups = [...stats.groups]
              .sort((a, b) => b.myCount - a.myCount || b.total - a.total)
              .slice(0, 40);
            const topFriends = [...stats.friends].sort((a, b) => b.total - a.total).slice(0, 40);

            const snippets = new Map<string, string>();
            const targets: Array<{ kind: 'c2c' | 'group'; conv: string }> = [
              ...topGroups.map((g) => ({ kind: 'group' as const, conv: g.groupCode })),
              ...topFriends.map((f) => ({ kind: 'c2c' as const, conv: f.uid })),
            ];
            for (let offset = 0; offset < targets.length; offset += 8) {
              if (ctx.timedOut()) break;
              const batch = targets.slice(offset, offset + 8);
              await Promise.allSettled(
                batch.map(async (item) => {
                  const { messages } = await svc.msgs.getLocalMessageRangePage(
                    item.kind,
                    item.conv,
                    { start: startSec, end: endSec - 1 },
                    1,
                  );
                  if (messages.length > 0) {
                    snippets.set(
                      `${item.kind}:${item.conv}`,
                      flattenElements(messages[0]!.elements).slice(0, 60),
                    );
                  }
                }),
              );
            }

            const myMessages =
              stats.groups.reduce((sum, g) => sum + g.myCount, 0) +
              stats.friends.reduce((sum, f) => sum + f.myCount, 0);
            const activeHours = Object.values(stats.hourlyMine).filter((n) => n > 0).length;
            const touchedCount = stats.groups.length + stats.friends.length;

            return {
              date: label,
              self: { uin: selfUin.toString(), nick: self?.nick ?? '' },
              totals: {
                myMessages,
                conversationsTouched: touchedCount,
                groupsIPostedIn: stats.groups.filter((g) => g.myCount > 0).length,
                friendsIChattedWith: stats.friends.length,
                firstActive: stats.firstActive ? hhmm(stats.firstActive) : '',
                lastActive: stats.lastActive ? hhmm(stats.lastActive) : '',
                activeHours,
              },
              hourlyMine: stats.hourlyMine,
              groups: topGroups.map((g) => ({
                groupCode: g.groupCode,
                groupName: groupNameByCode.get(g.groupCode) || g.groupCode,
                myCount: g.myCount,
                totalCount: g.total,
                lastActive: g.lastSec ? hhmm(g.lastSec) : '',
                lastSnippet: snippets.get(`group:${g.groupCode}`) ?? '',
              })),
              friends: topFriends.map((f) => {
                const prof = friendByUid.get(f.uid);
                const name =
                  prof?.remark || prof?.nick || (prof?.uin ? String(prof.uin) : '') || f.uid;
                return {
                  uid: f.uid,
                  name,
                  myCount: f.myCount,
                  peerCount: f.peerCount,
                  total: f.total,
                  lastActive: f.lastSec ? hhmm(f.lastSec) : '',
                  lastSnippet: snippets.get(`c2c:${f.uid}`) ?? '',
                };
              }),
              coverage: {
                scope: '全量本地会话',
                conversationsScanned: touchedCount,
                totalCandidates: touchedCount,
                conversationsLimited: false,
                messagesLimited: false,
              },
              hint:
                myMessages === 0 && touchedCount === 0
                  ? '当天本地记录里没有任何会话消息。'
                  : '用 get_messages_by_date 可继续查看指定会话当天的消息。',
            };
          },
        );
        return fast;
      }

      // 兼容仅实现 browse 替身的最小单测桩。
      // 最近消息晚于目标日的会话也可能在当天发过消息。
      const contacts = await svc.recentContacts.getRecentContact(200);
      const CAP = 80;
      const touched = contacts
        .filter((c) => Number(c.sendTime) >= startSec)
        .map((c) => ({ c, wire: recentContactToWire(c), kind: convKindOf(c.chatType) }))
        .filter(
          (t): t is { c: typeof t.c; wire: typeof t.wire; kind: 'c2c' | 'group' } =>
            t.kind !== null && Boolean(t.wire.targetUid),
        );
      const capped = touched.slice(0, CAP);

      // 群名映射：一次性建 code→名，避免逐群查询。
      const allGroups = capped.some((t) => t.kind === 'group')
        ? await svc.groupInfo.listAllGroups(500, 0)
        : [];
      const groupNameByCode = new Map(allGroups.map((g) => [g.groupCode.toString(), g.groupName]));

      // 2) 分批在后台 bulk 优先级与时间预算下读取，避免 80 路并发淹没交互查询队列。
      const READ_GROUP = 800;
      const READ_C2C = 500;
      const BATCH_SIZE = 3;
      const { perConv, scannedConversations, timedOut } = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          const collected: Array<{
            kind: 'c2c' | 'group';
            conv: string;
            name: string;
            total: number;
            myCount: number;
            peerCount: number;
            myFirstSec: number;
            myLastSec: number;
            lastSec: number;
            lastSnippet: string;
            hourly: Record<number, number>;
            truncated: boolean;
          }> = [];
          let scanned = 0;
          let hitTimeout = false;

          for (let offset = 0; offset < capped.length; offset += BATCH_SIZE) {
            if (ctx.timedOut()) {
              hitTimeout = true;
              break;
            }
            const batch = capped.slice(offset, offset + BATCH_SIZE);
            const settled = await Promise.allSettled(
              batch.map(async (t) => {
                const conv = t.wire.targetUid;
                const limit = t.kind === 'group' ? READ_GROUP : READ_C2C;
                const { messages: day, nextBefore } = await svc.msgs.getLocalMessageRangePage(
                  t.kind,
                  conv,
                  { start: startSec, end: endSec - 1 },
                  limit,
                );
                let myCount = 0;
                const hourly: Record<number, number> = {};
                let lastSec = 0;
                let myFirstSec = Infinity;
                let myLastSec = 0;
                for (const r of day) {
                  const sec = Number(r.sendTime);
                  if (sec > lastSec) lastSec = sec;
                  if (r.senderUin === selfUin) {
                    myCount += 1;
                    if (sec < myFirstSec) myFirstSec = sec;
                    if (sec > myLastSec) myLastSec = sec;
                    const { hour } = timeFormat.calendarParts(sec * 1000)!;
                    hourly[hour] = (hourly[hour] ?? 0) + 1;
                  }
                }
                const name =
                  t.kind === 'group'
                    ? groupNameByCode.get(conv) || t.wire.targetDisplayName || conv
                    : t.wire.targetRemark || t.wire.targetDisplayName || t.wire.senderNick || conv;
                return {
                  kind: t.kind,
                  conv,
                  name,
                  total: day.length,
                  myCount,
                  peerCount: day.length - myCount,
                  myFirstSec: myFirstSec === Infinity ? 0 : myFirstSec,
                  myLastSec,
                  lastSec,
                  lastSnippet: day.length ? flattenElements(day[0]!.elements).slice(0, 60) : '',
                  hourly,
                  truncated: Boolean(nextBefore),
                };
              }),
            );
            for (const entry of settled) {
              if (entry.status === 'fulfilled') {
                scanned++;
                if (entry.value.total > 0) collected.push(entry.value);
              } else if (isBudgetTimeout(entry.reason, ctx.budgetSignal, callerSignal)) {
                hitTimeout = true;
              } else {
                throw entry.reason;
              }
            }
            if (hitTimeout) break;
          }
          return { perConv: collected, scannedConversations: scanned, timedOut: hitTimeout };
        },
      );

      // 3) 汇总。
      const hourlyMine: Record<number, number> = {};
      for (let i = 0; i < 24; i++) hourlyMine[i] = 0;
      let myMessages = 0;
      let firstActive = Infinity;
      let lastActive = 0;
      for (const p of perConv) {
        myMessages += p.myCount;
        for (const [h, n] of Object.entries(p.hourly)) {
          hourlyMine[Number(h)] = (hourlyMine[Number(h)] ?? 0) + n;
        }
        if (p.myFirstSec && p.myFirstSec < firstActive) firstActive = p.myFirstSec;
        if (p.myLastSec > lastActive) lastActive = p.myLastSec;
      }
      const groups = perConv
        .filter((p) => p.kind === 'group')
        .sort((a, b) => b.myCount - a.myCount || b.total - a.total)
        .slice(0, 40)
        .map((p) => ({
          groupCode: p.conv,
          groupName: p.name,
          myCount: p.myCount,
          totalCount: p.total,
          lastActive: p.lastSec ? hhmm(p.lastSec) : '',
          lastSnippet: p.lastSnippet,
          ...(p.truncated ? { truncated: true } : {}),
        }));
      const friends = perConv
        .filter((p) => p.kind === 'c2c')
        .sort((a, b) => b.total - a.total)
        .slice(0, 40)
        .map((p) => ({
          uid: p.conv,
          name: p.name,
          myCount: p.myCount,
          peerCount: p.peerCount,
          total: p.total,
          lastActive: p.lastSec ? hhmm(p.lastSec) : '',
          lastSnippet: p.lastSnippet,
          ...(p.truncated ? { truncated: true } : {}),
        }));
      const activeHours = Object.values(hourlyMine).filter((n) => n > 0).length;

      return {
        date: label,
        self: { uin: selfUin.toString(), nick: self?.nick ?? '' },
        totals: {
          myMessages,
          conversationsTouched: perConv.length,
          groupsIPostedIn: perConv.filter((p) => p.kind === 'group' && p.myCount > 0).length,
          friendsIChattedWith: perConv.filter((p) => p.kind === 'c2c').length,
          firstActive: firstActive === Infinity ? '' : hhmm(firstActive),
          lastActive: lastActive ? hhmm(lastActive) : '',
          activeHours,
        },
        hourlyMine,
        groups,
        friends,
        ...(timedOut ? { timedOut: true, partial: true, timeoutMs: effectiveTimeoutMs } : {}),
        coverage: {
          scope: '本地最近会话',
          conversationsScanned: scannedConversations,
          totalCandidates: capped.length,
          conversationsLimited: timedOut || touched.length > CAP || contacts.length >= 200,
          messagesLimited: perConv.some((p) => p.truncated),
        },
        hint: timedOut
          ? `日程汇总超出 ${effectiveTimeoutMs} ms 时间预算，已返回前 ${scannedConversations}/${capped.length} 个会话的部分结果；可调大 timeoutMs 或用 get_messages_by_date 查具体会话。`
          : myMessages === 0
            ? '在已查询的会话和消息范围内没有找到你的发言。'
            : '用 get_messages_by_date 可继续查看指定会话当天的消息。',
      };
    },
  }),

  tool({
    name: 'get_period_overview',
    description:
      '账号级周报/月报总览：跨全部私聊与群汇总最近 days 天（默认 7）活跃度并自动与上一等长周期对比，返回 range、totals（含 delta 环比）、topFriends 与 topGroups。',
    input: z.object({
      days: z.number().int().min(1).max(365).default(7).describe('周期天数：7=周报，30=月报'),
      topN: z.number().int().min(1).max(30).default(8).describe('好友/群榜各取前几名'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）；超时后返回已完成的分项汇总'),
    }),
    run: async ({ days, topN, timeoutMs }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      const now = Math.floor(Date.now() / 1000);
      const span = days * 86400;
      const curWin = { startTime: now - span, endTime: now };
      const prevWin = { startTime: now - span * 2, endTime: now - span };

      // 顺序在后台 bulk 优先级与时间预算下执行，避免 4 路并发全表聚合拖慢前台与点查；
      // 先算当期再算上期对比，预算耗尽时返回已完成的分项。
      const { curFriends, prevFriends, curGroups, prevGroups, skippedSections } =
        await runHeavyMcpQuery(
          { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
          async (ctx) => {
            const state: {
              curFriends: Awaited<
                ReturnType<typeof svc.buddyAnalytics.rankFriendsByActivity>
              > | null;
              curGroups: Awaited<ReturnType<typeof svc.groupInfo.rankMyGroupsByActivity>> | null;
              prevFriends: Awaited<
                ReturnType<typeof svc.buddyAnalytics.rankFriendsByActivity>
              > | null;
              prevGroups: Awaited<ReturnType<typeof svc.groupInfo.rankMyGroupsByActivity>> | null;
            } = {
              curFriends: null,
              curGroups: null,
              prevFriends: null,
              prevGroups: null,
            };
            const skipped: string[] = [];

            const steps: Array<{ name: string; run: () => Promise<void> }> = [
              {
                name: 'currentFriends',
                run: async () => {
                  state.curFriends = await svc.buddyAnalytics.rankFriendsByActivity(days, curWin);
                },
              },
              {
                name: 'currentGroups',
                run: async () => {
                  state.curGroups = await svc.groupInfo.rankMyGroupsByActivity(days, 'me', curWin);
                },
              },
              {
                name: 'previousFriends',
                run: async () => {
                  state.prevFriends = await svc.buddyAnalytics.rankFriendsByActivity(days, prevWin);
                },
              },
              {
                name: 'previousGroups',
                run: async () => {
                  state.prevGroups = await svc.groupInfo.rankMyGroupsByActivity(
                    days,
                    'me',
                    prevWin,
                  );
                },
              },
            ];

            for (const step of steps) {
              if (ctx.timedOut()) {
                skipped.push(step.name);
                continue;
              }
              try {
                await step.run();
              } catch (error) {
                if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
                  skipped.push(step.name);
                  continue;
                }
                throw error;
              }
            }

            return {
              ...state,
              skippedSections: skipped,
            };
          },
        );
      const timedOut = skippedSections.length > 0;

      const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);
      const curFriendItems = curFriends?.items ?? [];
      const prevFriendItems = prevFriends?.items ?? [];
      const curGroupItems = curGroups?.items ?? [];
      const prevGroupItems = prevGroups?.items ?? [];
      // 私聊侧账号级汇总。
      const c2cMine = sum(curFriendItems.map((f) => f.mine));
      const c2cPeer = sum(curFriendItems.map((f) => f.peer));
      const c2cTotal = c2cMine + c2cPeer;
      const prevC2cTotal = sum(prevFriendItems.map((f) => f.total));
      // 群侧账号级汇总（by='me'，即我在群里发的）。
      const groupMine = sum(curGroupItems.map((g) => g.count));
      const prevGroupMine = sum(prevGroupItems.map((g) => g.count));

      const delta = (
        cur: number,
        prev: number | null,
      ): { value: number; delta: number | null; deltaPct: number | null } =>
        prev === null
          ? { value: cur, delta: null, deltaPct: null }
          : {
              value: cur,
              delta: cur - prev,
              deltaPct: prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null,
            };

      const startD = fmtDate(curWin.startTime);
      const endD = fmtDate(now);

      return {
        range: `最近 ${days} 天（${startD} ~ ${endD}）`,
        comparedTo: `上一个 ${days} 天（${fmtDate(prevWin.startTime)} ~ ${startD}）`,
        coverage: RANK_COVERAGE,
        ...(timedOut
          ? { timedOut: true, partial: true, skippedSections, timeoutMs: effectiveTimeoutMs }
          : {}),
        totals: {
          c2cMessages: delta(c2cTotal, prevFriends ? prevC2cTotal : null), // 私聊总消息（我+对方）
          c2cSent: c2cMine, // 私聊我发的
          c2cReceived: c2cPeer, // 私聊我收到的
          groupMessagesByMe: delta(groupMine, prevGroups ? prevGroupMine : null), // 我在群里发的
          activeFriends: delta(curFriendItems.length, prevFriends ? prevFriendItems.length : null),
          activeGroups: delta(curGroupItems.length, prevGroups ? prevGroupItems.length : null),
        },
        topFriends: curFriendItems.slice(0, topN).map((f, i) => ({
          rank: i + 1,
          name: f.remark || f.nick || f.uin || f.uid,
          uid: f.uid,
          total: f.total,
          mine: f.mine,
          peer: f.peer,
        })),
        topGroups: curGroupItems.slice(0, topN).map((g, i) => ({
          rank: i + 1,
          groupName: g.groupName,
          groupCode: g.groupCode,
          myMessages: g.count,
        })),
        hint: timedOut
          ? `周期总览超出 ${effectiveTimeoutMs} ms 时间预算，已跳过：${skippedSections.join('、')}；可缩小 days 或调大 timeoutMs。`
          : c2cTotal === 0 && groupMine === 0
            ? '该周期内没有你的聊天记录；确认账号数据已同步，或把 days 调大。'
            : toolExecutionOptions().externalMcp
              ? 'delta 为对上一等长周期的增减、deltaPct 为百分比（上期为 0 时为 null）；想深挖某人/某群可用 get_buddy_analytics / get_group_activity。'
              : 'delta 为对上一等长周期的增减、deltaPct 为百分比（上期为 0 时为 null）。可据此用 write_report 出一份带环比图表的 HTML 周报；想深挖某人/某群再用 get_buddy_analytics / get_group_activity。',
      };
    },
  }),

  tool({
    name: 'compare_periods',
    description:
      '【任意两个日期段对比】给两段自定义时间区间 periodA / periodB，对比消息量与我发/收到的变化——' +
      '回答「我和 XX 这个月比上个月聊得多还是少」「国庆那周 vs 平时的群活跃差多少」这类**指定区间**的对比。' +
      '不传 conv=账号级对比（跨所有私聊+群）；传 conv 则只比这一个会话（kind=c2c 传对方 uid，kind=group 传群号，可用 find_contact 解析）。' +
      '每段日期用 start/end（YYYY-MM-DD，含起止当天）。返回两段各自指标 + delta 差值/百分比。' +
      '想要「最近N天 vs 上一个等长周期」这种滚动环比，直接用 get_period_overview 更省事；本工具专用于**手动指定**的两段。',
    input: z.object({
      periodA: z
        .object({
          start: z.string().describe('起 YYYY-MM-DD'),
          end: z.string().describe('止 YYYY-MM-DD（含当天）'),
        })
        .describe('第一个日期段'),
      periodB: z
        .object({
          start: z.string().describe('起 YYYY-MM-DD'),
          end: z.string().describe('止 YYYY-MM-DD（含当天）'),
        })
        .describe('第二个日期段'),
      kind: z.enum(['c2c', 'group']).optional().describe('只比单个会话时传：c2c=私聊 / group=群聊'),
      conv: z.string().optional().describe('只比单个会话时传：私聊对方 uid 或群号（配合 kind）'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 35000）；超时后返回已完成的分项对比'),
    }),
    run: async ({ periodA, periodB, kind, conv, timeoutMs }) => {
      const svc = services();
      const { signal: callerSignal } = toolExecutionOptions();
      const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANALYTICS_TIMEOUT_MS;
      const winA = rangeWindow(periodA.start, periodA.end);
      const winB = rangeWindow(periodB.start, periodB.end);
      const selfUid = svc.msgs.selfUid();

      const diff = (
        a: number | null,
        b: number | null,
      ): { a: number | null; b: number | null; delta: number | null; deltaPct: number | null } =>
        a === null || b === null
          ? { a, b, delta: null, deltaPct: null }
          : {
              a,
              b,
              delta: a - b,
              deltaPct: b > 0 ? Math.round(((a - b) / b) * 100) : null,
            };

      // ── 单会话对比 ──────────────────────────────────────────────
      if (kind && conv) {
        const w = (win: { startSec: number; endSec: number }) => ({
          startTime: win.startSec,
          endTime: win.endSec - 1, // countConv 的 endTime 为闭区间上界
        });
        const { totalA, mineA, totalB, mineB, skippedSections } = await runHeavyMcpQuery(
          { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
          async (ctx) => {
            const state: {
              totalA: number | null;
              mineA: number | null;
              totalB: number | null;
              mineB: number | null;
            } = {
              totalA: null,
              mineA: null,
              totalB: null,
              mineB: null,
            };
            const skipped: string[] = [];
            const steps: Array<{ name: string; run: () => Promise<void> }> = [
              {
                name: 'periodATotal',
                run: async () => {
                  state.totalA = await svc.msgs.countConv(kind, conv, w(winA));
                },
              },
              {
                name: 'periodAMine',
                run: async () => {
                  state.mineA = selfUid
                    ? await svc.msgs.countConv(kind, conv, { ...w(winA), senderUid: selfUid })
                    : 0;
                },
              },
              {
                name: 'periodBTotal',
                run: async () => {
                  state.totalB = await svc.msgs.countConv(kind, conv, w(winB));
                },
              },
              {
                name: 'periodBMine',
                run: async () => {
                  state.mineB = selfUid
                    ? await svc.msgs.countConv(kind, conv, { ...w(winB), senderUid: selfUid })
                    : 0;
                },
              },
            ];
            for (const step of steps) {
              if (ctx.timedOut()) {
                skipped.push(step.name);
                continue;
              }
              try {
                await step.run();
              } catch (error) {
                if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
                  skipped.push(step.name);
                  continue;
                }
                throw error;
              }
            }
            return {
              ...state,
              skippedSections: skipped,
            };
          },
        );
        const timedOut = skippedSections.length > 0;
        return {
          scope: 'conversation',
          kind,
          conv,
          periodA: winA.label,
          periodB: winB.label,
          coverage: RANK_COVERAGE,
          ...(timedOut
            ? { timedOut: true, partial: true, skippedSections, timeoutMs: effectiveTimeoutMs }
            : {}),
          total: diff(totalA, totalB),
          mine: diff(mineA, mineB),
          peer: diff(
            totalA !== null && mineA !== null ? totalA - mineA : null,
            totalB !== null && mineB !== null ? totalB - mineB : null,
          ),
          hint: timedOut
            ? `日期段对比超出 ${effectiveTimeoutMs} ms 时间预算，已跳过：${skippedSections.join('、')}；可缩小区间或调大 timeoutMs。`
            : totalA === 0 && totalB === 0
              ? '两段区间该会话都没有消息；确认 conv/kind 是否正确、数据是否已同步。'
              : 'a=periodA、b=periodB；delta=a-b、deltaPct 为相对 b 的百分比（b 为 0 时 null）。想看具体聊了什么用 get_messages_by_date。',
        };
      }

      // ── 账号级对比（复用 ①② 的窗口聚合）──────────────────────────
      const win = (r: { startSec: number; endSec: number }) => ({
        startTime: r.startSec,
        endTime: r.endSec - 1,
      });
      const { fa, fb, ga, gb, skippedSections } = await runHeavyMcpQuery(
        { timeoutMs: effectiveTimeoutMs, signal: callerSignal },
        async (ctx) => {
          const state: {
            fa: Awaited<ReturnType<typeof svc.buddyAnalytics.rankFriendsByActivity>> | null;
            fb: Awaited<ReturnType<typeof svc.buddyAnalytics.rankFriendsByActivity>> | null;
            ga: Awaited<ReturnType<typeof svc.groupInfo.rankMyGroupsByActivity>> | null;
            gb: Awaited<ReturnType<typeof svc.groupInfo.rankMyGroupsByActivity>> | null;
          } = {
            fa: null,
            fb: null,
            ga: null,
            gb: null,
          };
          const skipped: string[] = [];
          const steps: Array<{ name: string; run: () => Promise<void> }> = [
            {
              name: 'periodAFriends',
              run: async () => {
                state.fa = await svc.buddyAnalytics.rankFriendsByActivity(0, win(winA));
              },
            },
            {
              name: 'periodBFriends',
              run: async () => {
                state.fb = await svc.buddyAnalytics.rankFriendsByActivity(0, win(winB));
              },
            },
            {
              name: 'periodAGroups',
              run: async () => {
                state.ga = await svc.groupInfo.rankMyGroupsByActivity(0, 'me', win(winA));
              },
            },
            {
              name: 'periodBGroups',
              run: async () => {
                state.gb = await svc.groupInfo.rankMyGroupsByActivity(0, 'me', win(winB));
              },
            },
          ];
          for (const step of steps) {
            if (ctx.timedOut()) {
              skipped.push(step.name);
              continue;
            }
            try {
              await step.run();
            } catch (error) {
              if (isBudgetTimeout(error, ctx.budgetSignal, callerSignal)) {
                skipped.push(step.name);
                continue;
              }
              throw error;
            }
          }
          return { ...state, skippedSections: skipped };
        },
      );
      const timedOut = skippedSections.length > 0;
      const sum = (ns: number[]): number => ns.reduce((s, n) => s + n, 0);
      const c2cA = fa ? sum(fa.items.map((f) => f.total)) : null;
      const c2cB = fb ? sum(fb.items.map((f) => f.total)) : null;
      const mineA = fa ? sum(fa.items.map((f) => f.mine)) : null;
      const mineB = fb ? sum(fb.items.map((f) => f.mine)) : null;
      const grpA = ga ? sum(ga.items.map((g) => g.count)) : null;
      const grpB = gb ? sum(gb.items.map((g) => g.count)) : null;

      return {
        scope: 'account',
        periodA: winA.label,
        periodB: winB.label,
        coverage: RANK_COVERAGE,
        ...(timedOut
          ? { timedOut: true, partial: true, skippedSections, timeoutMs: effectiveTimeoutMs }
          : {}),
        c2cMessages: diff(c2cA, c2cB),
        c2cSentByMe: diff(mineA, mineB),
        groupMessagesByMe: diff(grpA, grpB),
        activeFriends: diff(fa ? fa.items.length : null, fb ? fb.items.length : null),
        activeGroups: diff(ga ? ga.items.length : null, gb ? gb.items.length : null),
        hint: timedOut
          ? `日期段对比超出 ${effectiveTimeoutMs} ms 时间预算，已跳过：${skippedSections.join('、')}；可缩小区间、限定单个会话或调大 timeoutMs。`
          : c2cA === 0 && c2cB === 0 && grpA === 0 && grpB === 0
            ? '两段区间都没有聊天记录；确认日期与数据同步。'
            : 'a=periodA、b=periodB；delta=a-b、deltaPct 为相对 b 的百分比。想按人/群看差异用 rank_friends_by_activity / rank_my_groups_by_activity。',
      };
    },
  }),

  tool({
    name: 'get_messages_by_date',
    description:
      '读取【某个会话】在【某一天】的逐条消息，按时间正序返回——用于「今天/某天和 XX 聊了什么」做话题归纳，或回看某天群里的讨论。' +
      'kind: c2c=私聊（conv 传对方 uid），group=群聊（conv 传群号）；会话标识可由 find_contact 解析。date 默认今天，可传 YYYY-MM-DD。' +
      '每条为精简形：time（北京时间完整日期与时分秒）、sender 发送者（群名片优先，缺失时回退昵称或身份号）、mine 是否本人、text 文本；间隔较大时附 gap（距上一条多久）。' +
      '命中本地 OCR 缓存的图片会在占位里附带识别摘要。' +
      '需要 msgId/msgSeq 供 get_message_details 回查时把 includeIds 设为 true。' +
      '直接按北京时间查本机历史。hasMore 为 true 时，将同一 date 和返回的 nextBefore 传给 before 继续读取当天更早的消息。',
    input: z.object({
      kind: z
        .enum(['c2c', 'group'])
        .optional()
        .describe('会话类型（c2c 或 group；conv 以 u_ 开头时可省略，自动按 c2c 处理）'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      date: z.string().default('').describe('某天 YYYY-MM-DD；空=今天'),
      before: z.string().default('').describe('同一日期上一页的 nextBefore'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(300)
        .default(120)
        .describe('返回条数上限（取当天最近的若干条，最多 300）'),
      includeIds: z
        .boolean()
        .default(false)
        .describe(
          '是否附带 msgId/msgSeq/clientSeq（供 get_message_details 回查或私聊引用核对；默认 false）',
        ),
    }),
    run: async ({ kind: rawKind, conv, date, limit, includeIds, before }) => {
      const kind: 'c2c' | 'group' =
        rawKind ??
        (conv.trim().startsWith('u_')
          ? 'c2c'
          : (() => {
              throw new Error(
                '无法仅凭纯数字 conv 区分私聊 QQ 号与群号，请显式传入 kind（c2c 或 group）。',
              );
            })());
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const selfUin = currentMessageSelfUin();
      const { startSec, endSec, label } = dayWindow(date);
      let cursor: { time: number; rowId: string } | undefined;
      if (before) {
        const match = /^(-?\d{1,15}):(-?\d{1,19})$/.exec(before);
        const time = Number(match?.[1]);
        const rowId = match ? BigInt(match[2]!) : 0n;
        if (!match || time < startSec || time >= endSec || BigInt.asIntN(64, rowId) !== rowId)
          throw new Error('日期翻页游标无效，请使用同一日期上一页的 nextBefore');
        cursor = { time, rowId: String(rowId) };
      }
      const { messages: page, nextBefore } = await svc.msgs.getLocalMessageRangePage(
        kind,
        resolvedConv,
        { start: startSec, end: endSec - 1 },
        limit,
        cursor,
      );

      const { nameOf, senderResolution } = await messageSenderLookup(
        svc,
        kind,
        resolvedConv,
        page,
        selfUin,
      );

      const slice = page.reverse();
      const ocrCache = ocrResultCache();
      const messages: AiMsgLine[] = await Promise.all(
        slice.map(async (r, i) => {
          const line: AiMsgLine = {
            time: hhmm(r.sendTime),
            sender: rowIsMine(r, selfUin) ? '我' : nameOf(r) || String(r.senderUin),
            mine: rowIsMine(r, selfUin),
            text: await flattenElementsWithOcr(r.elements, ocrCache),
            ...(includeIds ? msgIdsOf(r) : {}),
          };
          if (i > 0) {
            const gapSec = Number(r.sendTime) - Number(slice[i - 1]!.sendTime);
            if (gapSec >= 1800) line.gap = humanDuration(gapSec);
          }
          return line;
        }),
      );

      return {
        date: label,
        kind,
        conv: resolvedConv,
        count: messages.length,
        coverage: RANK_COVERAGE,
        hasMore: Boolean(nextBefore),
        ...(nextBefore ? { nextBefore: `${nextBefore.time}:${nextBefore.rowId}` } : {}),
        messages,
        ...(senderResolution ? { senderResolution } : {}),
        ...(messages.length
          ? {}
          : { hint: cursor ? '当天没有更早的本地消息。' : '这一天该会话没有本地消息记录。' }),
      };
    },
  }),

  tool({
    name: 'export_conversation',
    description:
      '把某个会话的纯文字聊天记录快速导出到本地文件，返回文件路径与字节数（内置助手中同时呈现「导出」卡片）。' +
      'kind: c2c=私聊（conv 传对方 uid 或 QQ 号），group=群聊（conv 传群号）；会话标识可由 find_contact 解析。' +
      'format 默认 html（自带样式、可直接看），也支持 txt/json/jsonl/jsonl.gz/csv/xlsx。days 只导出最近 N 天（0/不传=全部）。' +
      '注意：本工具只导出纯文字记录、不含图片/语音/视频；要带媒体或超大批量，请在应用内「导出中心」操作。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      format: z
        .enum(['html', 'txt', 'json', 'jsonl', 'jsonl.gz', 'csv', 'xlsx'])
        .default('html')
        .describe('导出格式，默认 html'),
      name: z.string().default('').describe('文件名（建议传联系人/群名，便于识别）'),
      days: z
        .number()
        .int()
        .min(0)
        .max(3650)
        .default(0)
        .describe('只导出最近 N 天；0/不传=全部时间'),
    }),
    run: async ({ kind, conv, format, name, days }) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const stem = (name || '').trim() || `导出-${resolvedConv}`;
      const total = await svc.msgs.countConv(kind, resolvedConv);
      const range =
        days > 0 ? { start: Math.floor(Date.now() / 1000) - days * 86400, end: null } : undefined;

      const taskId = await svc.exportManager.startTask({
        kind,
        conv: resolvedConv,
        name: stem,
        format,
        total,
        range,
      });
      const task = await waitForExport(svc.exportManager, taskId);

      const path = task.filePath || task.bundleDir;
      if (!path) throw new Error('导出完成但未找到结果文件。');
      const { statSync } = await import('node:fs');
      let bytes = 0;
      try {
        bytes = statSync(path).size;
      } catch {
        bytes = 0;
      }

      return {
        artifactCard: {
          id: taskId,
          name: `${stem}.${format}`,
          kind: 'export' as const,
          mime: EXPORT_MIME[format] ?? 'application/octet-stream',
          bytes,
        },
        ok: true,
        kind,
        conv: resolvedConv,
        exported: total,
        format,
        path,
        bytes,
        message: `已导出${total ? ` ${total} 条` : ''}聊天记录为 ${format.toUpperCase()} 文件。`,
      };
    },
  }),

  tool({
    name: 'get_anti_recall_status',
    description:
      '查询当前账号的防撤回状态：是否开启、保护范围（selected=指定会话 / all=全部会话）、' +
      '已配置的保护目标数量、数据库里实际安装的触发器、以及 QQ 是否在运行。' +
      '只读本地查询，不发网络请求。回答「防撤回开没开」「保护了哪些会话」「现在装的触发器有哪些」。',
    input: z.object({}),
    run: async () => {
      const svc = services();
      const status = await svc.antiRecall.getStatus();
      const targets = status.targets.map((t) => ({
        kind: t.kind,
        id: t.id,
        ...(t.kind === 'dataline' ? { name: datalineName(t.id) ?? t.id } : {}),
      }));
      const triggerNames = status.installed.map((i) => i.name);
      return {
        enabled: status.enabled,
        mode: status.mode,
        method: status.enabled ? (status.method ?? 'database') : 'off',
        proxyConnected: status.proxyConnected ?? false,
        applying: status.applying ?? false,
        error: status.error || '',
        modeLabel: status.mode === 'all' ? '全部会话' : '仅指定会话',
        protectedTargets: targets,
        installedTriggers: triggerNames,
        databaseRules: status.databaseRules,
        qqRunning: status.qqRunning,
        hint: antiRecallHint(status),
      };
    },
  }),

  tool({
    name: 'set_anti_recall',
    assistantOnly: true, // 写数据库触发器 + 配置文件 → 只给内置助手，不进只读 MCP server
    description:
      '保存防撤回设置。method 为 weq（独立留存）、proxy（代理过滤）或 database（数据库触发器）；省略时沿用当前方式。' +
      'mode: selected=只保护 targets 里的会话，all=保护所有会话（无需列 targets）。targets 是会话清单：' +
      'kind=c2c 传对方 uid、kind=group 传群号、kind=dataline 传设备 uid（一般不需要手动加）。' +
      '此工具不会安装或移除触发器。数据库规则与设置不一致时，请在防撤回设置中处理。',
    input: z.object({
      method: z.enum(['weq', 'proxy', 'database']).optional(),
      enabled: z.boolean().describe('true=开启防撤回，false=关闭'),
      mode: z.enum(['selected', 'all']).optional().describe('保护范围：仅指定会话 / 全部会话'),
      targets: z
        .array(
          z.object({
            kind: z.enum(['c2c', 'group', 'dataline']).describe('会话类型'),
            id: z.string().min(1).describe('私聊/数据线为 uid，群聊为群号'),
          }),
        )
        .optional()
        .describe('要保护的会话清单（仅 mode=selected 时有意义）'),
    }),
    run: async ({ enabled, method, mode, targets }) => {
      const ctx = toolContext();
      if (enabled && ctx.accountIsStatic && !ctx.accountIsAndroidBackup) {
        throw new Error('静态账号的数据库是离线快照，QQ 不会写入，防撤回无法生效。');
      }
      const svc = services().antiRecall;
      // 这里只保存设置，数据库触发器由设置页单独操作。
      if (targets) await svc.setTargets(targets);
      if (mode) await svc.setMode(mode);
      if (enabled && method) await svc.setMethod(method);
      else await svc.setEnabled(enabled);
      const status = await svc.getStatus();
      return {
        ok: true,
        enabled: status.enabled,
        mode: status.mode,
        method: status.enabled ? (status.method ?? 'database') : 'off',
        protectedTargets: status.targets,
        installedTriggers: status.installed.map((i) => i.name),
        databaseRules: status.databaseRules,
        qqRunning: status.qqRunning,
        hint: antiRecallHint(status),
      };
    },
  }),

  tool({
    name: 'list_recalled_messages',
    description:
      '列出某个会话里最近被撤回过的消息（需曾开启防撤回且拦截成功才有记录；整页消息按原时间由旧到新顺读，覆盖最新的一批撤回）。' +
      'kind: c2c=私聊（conv 传对方 uid），group=群聊（conv 传群号）。' +
      '返回每条：msgId/msgSeq、time 发送时间、sender 发送者（群名片优先，缺失时回退昵称或身份号）、mine 是否本人发送、text 原文，以及 recall（byUid 撤回者、bySender 是否本人自撤、time 撤回时间）。' +
      '用来回答「TA 撤回了什么」「这个群里最近谁撤回过消息」。只读本地，不发网络。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型'),
      conv: z.string().min(1).describe('私聊为对方 uid，群聊为群号'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
    }),
    run: async ({ kind, conv, limit }) => {
      const svc = services();
      const native = (await svc.msgs.getRecalledMessages(kind, conv)) as AiMsgRowLike[];
      const cached = (await svc.gapHistory.cachedRecalls(kind, conv)).map((row) => ({
        ...row,
        sendTime: Number(row.sendTime),
      }));
      const key = (row: AiMsgRowLike) =>
        `${row.msgSeq}:${row.senderUid}:${row.msgRandom || row.msgId}`;
      const unique = new Map([...native, ...cached].map((row) => [key(row), row]));
      const rows = [...unique.values()].sort(
        (a, b) => Number(b.recall?.recallTs ?? 0) - Number(a.recall?.recallTs ?? 0),
      );
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const selfUin = (await svc.profile.getSelfProfile())?.uin ?? -1n;
      const { nameOf, senderResolution } = await messageSenderLookup(
        svc,
        kind,
        conv,
        page,
        selfUin,
      );
      const ordered = [...page].reverse(); // 旧→新给聊天式的顺读体验
      const lines = await projectRows(ordered, selfUin, nameOf);
      const items = lines.map((line, i) => {
        const rec = ordered[i]?.recall;
        if (!rec) return line;
        return {
          ...line,
          recall: {
            ...(rec.revokeUid ? { byUid: rec.revokeUid } : {}),
            bySender: rec.sameSender === true,
            time: fmtTime(Number(rec.recallTs ?? 0)),
          },
        };
      });
      return {
        kind,
        conv,
        count: items.length,
        hasMore,
        messages: items,
        ...(senderResolution ? { senderResolution } : {}),
        ...(items.length === 0
          ? {
              hint: '该会话没有撤回记录：可能是防撤回从未开启/从未拦截到撤回，或该会话没在保护范围内（可用 get_anti_recall_status 查）。',
            }
          : hasMore
            ? { hint: `记录较多，只返回最近 ${limit} 条；调大 limit 可看更多。` }
            : {}),
      };
    },
  }),

  tool({
    name: 'list_deleted_messages',
    description:
      '列出某个会话里“已删除”的消息（本地行被改成删除签名；整页按原发送时间由旧到新顺读，覆盖最新的一批删除）。' +
      'kind: c2c=私聊（conv 传对方 uid），group=群聊（conv 传群号）。' +
      '每条：msgId/msgSeq、time 发送时间、sender 发送者、mine、text 原文，deletedKind 标记删除来源：' +
      'weq=WeQ 本地删除（应用内可恢复）、qq=QQ 侧原生删除（不可恢复）。' +
      '用来回答「这个会话哪些消息被删了」「删掉的内容是什么」。只读本地，不发网络。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型'),
      conv: z.string().min(1).describe('私聊为对方 uid，群聊为群号'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
    }),
    run: async ({ kind, conv, limit }) => {
      const svc = services();
      const rows = (await svc.msgs.getDeletedMessages(kind, conv)) as AiMsgRowLike[];
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const selfUin = (await svc.profile.getSelfProfile())?.uin ?? -1n;
      const { nameOf, senderResolution } = await messageSenderLookup(
        svc,
        kind,
        conv,
        page,
        selfUin,
      );
      const ordered = [...page].reverse();
      const lines = await projectRows(ordered, selfUin, nameOf);
      const items = lines.map((line, i) => {
        const deletedKind = ordered[i]?.deletedKind;
        return {
          ...line,
          ...(deletedKind ? { deletedKind } : {}),
        };
      });
      return {
        kind,
        conv,
        count: items.length,
        hasMore,
        deletedCount: rows.length,
        messages: items,
        ...(senderResolution ? { senderResolution } : {}),
        ...(items.length === 0
          ? { hint: '该会话没有已删除（(1,1) 删除签名）的消息记录。' }
          : hasMore
            ? { hint: `记录较多，只返回最近 ${limit} 条；调大 limit 可看更多。` }
            : {}),
      };
    },
  }),

  tool({
    name: 'get_forward_messages',
    description:
      '展开合并转发消息内容。传入 kind、承载消息的 msgId（来自 get_messages 的 includeIds=true 或 execute_sql 查 40001）及可选 conv（本地缺缓存时在线补拉，需 QQ 在线）。返回按 depth 展开的 messages 与 hasMore/truncated，媒体仅保留占位。',
    externalDescription:
      '展开合并转发消息内容。传入 kind、承载消息的 msgId（来自 get_messages 的 includeIds=true）及可选 conv（本地缺缓存时在线补拉，需 QQ 在线）。返回按 depth 展开的 messages 与 hasMore/truncated，媒体仅保留占位。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('承载消息所在会话类型'),
      msgId: z.string().min(1).describe('承载「合并转发」的那条消息 msgId（数据库 40001）'),
      conv: chatMediaTarget.shape.conv.optional(),
      maxDepth: z
        .number()
        .int()
        .min(0)
        .max(4)
        .default(2)
        .describe('嵌套转发最多展开层数（0=只展开一层）'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(300)
        .default(100)
        .describe('返回子消息条数上限（最多 300）'),
    }),
    run: async ({ kind, conv, msgId, maxDepth, limit }) => {
      const { account: svc, check } = accountReadScope();
      const id = safeBigint(msgId);
      if (id === null) throw new Error(`msgId 无效：${msgId}（应为数字字符串）`);
      const resolvedConv = conv ? await resolveConv(svc, kind, conv) : undefined;
      check();
      const carrier = resolvedConv
        ? await readMcpMessage(svc, { kind, conv: resolvedConv, msgId })
        : null;
      check();
      if (resolvedConv && !carrier)
        return { found: false, kind, conv: resolvedConv, msgId, hint: '指定会话中没有这条消息。' };
      const records =
        kind === 'group'
          ? await svc.forwardMsgs.getGroupForward(id)
          : await svc.forwardMsgs.getC2cForward(id);
      check();
      interface ForwardNode {
        msgId?: string | number | bigint;
        sendNick?: unknown;
        senderUin?: string | number | bigint;
        senderUid?: string;
        isSender?: boolean;
        sendTime?: string | number | bigint;
        elements?: readonly unknown[];
        subMsgs?: ForwardNode[];
      }
      let roots = records.map((r) => forwardRecordToWire(r) as ForwardNode);
      const source = roots.length ? 'local' : 'online';
      if (source === 'online') {
        const resIds = new Set(
          carrier?.elements.flatMap((element) =>
            element.type === 'multiMsg' && element.data.resId ? [element.data.resId] : [],
          ),
        );
        const resId = resIds.size === 1 ? resIds.values().next().value : undefined;
        if (resId) {
          const online = accountReadScope(true);
          roots = await svc.forwardMsgs.fetchForExport(resId);
          online.check();
        }
        if (roots.length === 0) {
          return {
            found: false,
            kind,
            msgId,
            hint: !conv
              ? '没有本地缓存；传入承载消息所在的 conv 可尝试在线补拉。'
              : resId
                ? 'QQ 没有返回该转发的内容。'
                : '没有找到唯一可在线补拉的合并转发资源。',
          };
        }
      }
      const self = source === 'online' ? String(currentMessageSelfUin()) : '';
      const items: Array<{
        depth: number;
        time: string;
        sender: string;
        mine: boolean;
        text: string;
      }> = [];
      let truncated = false;
      const ocrCache = ocrResultCache();
      const walk = async (node: ForwardNode, depth: number): Promise<void> => {
        if (items.length >= limit) {
          truncated = true;
          return;
        }
        if (depth > maxDepth) return;
        const uin = node.senderUin !== undefined ? String(node.senderUin) : '';
        const sender = String(node.sendNick ?? '') || uin || node.senderUid || '未知';
        items.push({
          depth,
          time: node.sendTime !== undefined ? fmtTime(Number(node.sendTime)) : '',
          sender,
          mine: node.isSender ?? Boolean(self && self === uin),
          text: await flattenElementsWithOcr(node.elements ?? [], ocrCache),
        });
        for (const sub of node.subMsgs ?? []) await walk(sub, depth + 1);
      };
      for (const root of roots) await walk(root, 0);
      return {
        found: true,
        kind,
        msgId,
        source,
        count: items.length,
        truncated,
        hasMore: truncated,
        messages: items,
        hint:
          items.length === 0
            ? '缓存记录存在但没有可投影的文字内容（可能全是媒体/灰条）。'
            : truncated
              ? `转发内容较长，已截断为 ${limit} 条；如需更深层可调 maxDepth。`
              : '',
      };
    },
  }),

  tool({
    name: 'get_message_details',
    description:
      '读取单条本地消息的结构化详情（各 element 文案、可选 payload、回复引用原消息定位、戳一戳身份及本地媒体/转写/OCR 缓存）。' +
      '按 kind + conv 加 msgId 或 msgSeq 二选一定位（同序号多条返回候选）；有 payload.original 时用 original.msgId 回查原消息。只读本地，找不到返回 found=false。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型（数据线设备 uid 也按 c2c）'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      msgId: z
        .string()
        .min(1)
        .optional()
        .describe('目标消息 msgId（40001，数字字符串；与 msgSeq 二选一）'),
      msgSeq: z
        .string()
        .min(1)
        .optional()
        .describe('目标消息序号 msgSeq（数字字符串；与 msgId 二选一，同序号多条时返回候选列表）'),
      includePayload: z
        .boolean()
        .default(true)
        .describe('是否附带部分原始 payload（ark/markdown/灰条 XML/tipJson 等较长内容）'),
      includeMedia: z
        .boolean()
        .default(true)
        .describe('是否在本机媒体缓存里定位图片/语音/视频/文件的本地路径（不发网络）'),
      includeDecoration: z
        .boolean()
        .default(true)
        .describe(
          '是否附带该消息的本地装扮元信息（列 40801：气泡/字体/挂件 itemId、字体原始 wire 值与字号特效）',
        ),
    }),
    run: async ({ kind, conv, msgId, msgSeq, includePayload, includeMedia, includeDecoration }) => {
      if (!msgId && !msgSeq) throw new Error('请提供 msgId 或 msgSeq。');
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const selfUin = currentMessageSelfUin();
      type DetailRow = {
        msgId: bigint;
        msgSeq: bigint;
        senderUin: bigint;
        senderUid: string;
        sendTime: bigint;
        elements: RenderElement[];
        deletedKind?: 'weq' | 'qq';
        recall?: { revokeUid: string; sameSender: boolean; recallTs: number | bigint };
        setEmojiList?: ReadonlyArray<{
          emojiId: unknown;
          emojiType?: unknown;
          setNum: unknown;
          isSelfSet: unknown;
        }>;
      };
      let row: DetailRow | null = null;
      if (msgId) {
        const id = safeBigint(msgId);
        if (id === null) throw new Error(`msgId 无效：${msgId}（应为数字字符串）`);
        const local =
          kind === 'group'
            ? await svc.msgs.getGroupMessageById(resolvedConv, id)
            : await svc.msgs.getC2cMessageById(resolvedConv, id);
        const localConv =
          local && ('targetGroupCode' in local ? local.targetGroupCode : local.targetUid);
        const recalledCached = await svc.gapHistory.findByMsgId(msgId, { recalledOnly: true });
        const roamingFallback =
          !recalledCached?.recall && localConv !== resolvedConv
            ? await svc.gapHistory.findByMsgId(msgId)
            : null;
        const cachedHit =
          recalledCached?.recall &&
          recalledCached.kind === kind &&
          recalledCached.conv === resolvedConv
            ? recalledCached
            : roamingFallback &&
                roamingFallback.kind === kind &&
                roamingFallback.conv === resolvedConv
              ? roamingFallback
              : null;
        row = cachedHit
          ? {
              ...cachedHit,
              msgId: BigInt(cachedHit.msgId),
              msgSeq: BigInt(cachedHit.msgSeq),
              senderUin: BigInt(cachedHit.senderUin || '0'),
              sendTime: BigInt(cachedHit.sendTime),
              deletedKind: undefined,
            }
          : localConv === resolvedConv
            ? local
            : null;
        if (!row) {
          return {
            found: false,
            kind,
            conv: resolvedConv,
            msgId,
            hint: '本地消息表里没有这条消息（msgId 不在该会话/库中，或消息已被彻底清理）。',
          };
        }
      } else {
        const seq = safeBigint(msgSeq!);
        if (seq === null) throw new Error(`msgSeq 无效：${msgSeq}（应为数字字符串）`);
        const matches =
          kind === 'group'
            ? await svc.msgs.getGroupMessagesBySeq(resolvedConv, seq)
            : await svc.msgs.getC2cMessagesBySeq(resolvedConv, seq);
        if (matches.length === 0) {
          return {
            found: false,
            kind,
            conv: resolvedConv,
            msgSeq,
            hint: '本地消息表里没有该序号的消息（确认 conv / msgSeq 是否正确，或消息尚未同步）。',
          };
        }
        if (matches.length > 1) {
          const { nameOf } = await messageSenderLookup(svc, kind, resolvedConv, matches, selfUin);
          const ocrCache = ocrResultCache();
          return {
            found: false,
            ambiguous: true,
            kind,
            conv: resolvedConv,
            msgSeq,
            candidates: await Promise.all(
              matches.map(async (item) => ({
                msgId: String(item.msgId),
                msgSeq: String(item.msgSeq),
                sendTime: String(item.sendTime),
                time: fmtTime(item.sendTime),
                sender: rowIsMine(item, selfUin)
                  ? '我'
                  : (datalineName(item.senderUid) ?? nameOf(item) ?? String(item.senderUin)),
                text: await flattenElementsWithOcr(item.elements, ocrCache),
              })),
            ),
            hint: '同序号存在多条消息，请按其中一条的 msgId 重新调用 get_message_details。',
          };
        }
        row = matches[0]!;
      }

      const mine = rowIsMine(row, selfUin);
      const { nameOf, senderResolution } = await messageSenderLookup(
        svc,
        kind,
        resolvedConv,
        [row],
        selfUin,
      );
      const sender = mine
        ? '我'
        : (datalineName(row.senderUid) ?? nameOf(row) ?? String(row.senderUin));

      const ocrCache = ocrResultCache();
      const details = await Promise.all(
        row.elements.map(async (el, i) => {
          const text = await elementToAiTextWithOcr(el, ocrCache);
          const detail = elementAiDetail(el, i, includePayload, text);
          if (!includePayload || el.type !== 'reply') return detail;
          const original = await svc.msgs.resolveLocalReplyOriginal(
            kind,
            resolvedConv,
            row.msgId,
            el.data,
          );
          if (!original) return detail;
          return {
            ...detail,
            payload: {
              ...detail.payload,
              original: {
                msgId: String(original.msgId),
                msgSeq: String(original.msgSeq),
                sendTime: String(original.sendTime),
              },
            },
          };
        }),
      );
      const media = includeMedia
        ? await mediaForElements(svc.fileSearch, Number(row.sendTime), row.elements, 12, ocrCache)
        : [];

      const out: Record<string, unknown> = {
        found: true,
        kind,
        conv: resolvedConv,
        msgId: String(row.msgId),
        msgSeq: String(row.msgSeq),
        sendTime: String(row.sendTime),
        time: fmtTime(row.sendTime),
        sender,
        mine,
        senderUid: row.senderUid,
        ...(senderResolution ? { senderResolution } : {}),
        text: await flattenElementsWithOcr(row.elements, ocrCache),
        elementCount: row.elements.length,
        ...(kind === 'group' ? { mentionAll: mentionAllKind(row.elements) } : {}),
        elements: details,
        media,
      };
      if (row.deletedKind) out.deletedKind = row.deletedKind;
      if (row.recall) {
        out.recall = {
          byUid: row.recall.revokeUid,
          bySender: row.recall.sameSender,
          time: fmtTime(row.recall.recallTs),
        };
      }
      if ('setEmojiList' in row && Array.isArray(row.setEmojiList) && row.setEmojiList.length) {
        out.reactions = row.setEmojiList.map((e) => {
          const emojiType =
            typeof e.emojiType === 'number' && Number.isFinite(e.emojiType)
              ? e.emojiType
              : undefined;
          const emojiTypeLabel =
            emojiType === 1 ? 'sysface' : emojiType === 2 ? 'unicode' : undefined;
          return {
            emojiId: e.emojiId,
            ...(emojiType !== undefined ? { emojiType } : {}),
            ...(emojiTypeLabel ? { emojiTypeLabel } : {}),
            count: e.setNum,
            mine: e.isSelfSet,
          };
        });
      }
      if (includeDecoration !== false && typeof svc.msgs.getMsgDecoration === 'function') {
        const decoration = await svc.msgs.getMsgDecoration(row.msgId).catch(() => null);
        if (decoration) {
          const fontSizeEffect = messageFontSizeEffect(decoration);
          out.decoration = {
            bubbleId: decoration.bubbleId,
            fontId: decoration.fontId,
            widgetId: decoration.widgetId,
            fontId1Raw: decoration.fontId1Raw,
            fontId2Raw: decoration.fontId2Raw,
            ...(decoration.fontSizeRaw !== undefined
              ? { fontSizeRaw: decoration.fontSizeRaw }
              : {}),
            ...(fontSizeEffect ? { fontSizeEffect } : {}),
          };
        }
      }
      return out;
    },
  }),

  tool({
    name: 'get_chat_image_file',
    description:
      '按消息 ID 和图片序号取当前账号聊天图片的本机文件路径。先用本地原图，缺图时走 WeQ 原图下载链路（含已配置的 rkey），失败时可返回本地缩略图。不调用视觉模型。',
    input: z.object({
      kind: z.enum(['c2c', 'group']),
      conv: z.string().min(1).max(128),
      msgId: z.string().regex(/^-?\d{1,20}$/),
      imageIndex: z.number().int().nonnegative().default(0),
    }),
    run: async ({ kind, conv, msgId, imageIndex }) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const { chatImageFileForTool } = await import('./chat_image_file');
      return chatImageFileForTool({ kind, conv: resolvedConv, msgId, imageIndex });
    },
  }),

  tool({
    name: 'download_chat_video',
    structuredResult: true,
    description:
      '获取任意私聊或群聊视频原片的短时下载路径。msgId 来自 get_messages 的 includeIds 输出。' +
      '用同一 MCP 服务地址和 Bearer 令牌发起 GET；最大 64 MiB，本地缺片时走 WeQ 在线播放链路。' +
      '只返回下载信息，不发送消息、不返回视频封面或上游地址。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('私聊或群聊'),
      conv: z.string().min(1).max(128).describe('私聊对方 uid/QQ 号或群号'),
      msgId: z
        .string()
        .regex(/^[1-9]\d{0,19}$/)
        .describe('视频所在消息的数字 msgId'),
      videoIndex: z.number().int().min(0).default(0).describe('消息内的视频序号，从 0 开始'),
    }),
    run: async (target) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, target.kind, target.conv);
      return chatVideoForTool(svc, { ...target, conv: resolvedConv });
    },
  }),

  tool({
    name: 'download_group_file',
    structuredResult: true,
    description:
      '下载群文件目录中的单个文件。groupCode、folderId 和 fileId 来自 list_group_files；需 QQ 在线。' +
      '对返回的短时下载路径用同一 MCP 地址和 Bearer 令牌发起 GET，上限 64 MiB。',
    input: z.object({
      groupCode: groupResourceCode,
      folderId: z.string().min(1).max(4096).default('/'),
      fileId: z.string().min(1).max(2048),
    }),
    run: async (target) => {
      const { account, check } = accountReadScope(true);
      return groupFileForTool(account, check, target);
    },
  }),

  tool({
    name: 'download_chat_file',
    structuredResult: true,
    description:
      '下载私聊或群聊消息里的普通文件附件。按 msgId 和从 0 开始的文件序号定位；先查本地，缺失时使用 QQ 在线下载。' +
      '对返回的短时下载路径用同一 MCP 地址和 Bearer 令牌发起 GET，上限 64 MiB。',
    input: chatMediaTarget.extend({ fileIndex: z.number().int().nonnegative().default(0) }),
    run: async (target) => {
      const { account, check } = accountReadScope();
      const resolvedConv = await resolveConv(account, target.kind, target.conv);
      check();
      return chatFileForTool(account, check, { ...target, conv: resolvedConv });
    },
  }),

  tool({
    name: 'download_chat_voice',
    structuredResult: true,
    description:
      '下载私聊或群聊消息里的语音为 WAV。按 msgId 和从 0 开始的语音序号定位，使用已有语音播放链路。' +
      '对返回的短时下载路径用同一 MCP 地址和 Bearer 令牌发起 GET，上限 64 MiB。',
    input: chatMediaTarget.extend({ voiceIndex: z.number().int().nonnegative().default(0) }),
    run: async (target) => {
      const { account, check } = accountReadScope();
      const resolvedConv = await resolveConv(account, target.kind, target.conv);
      check();
      return chatVoiceForTool(account, check, { ...target, conv: resolvedConv });
    },
  }),

  tool({
    name: 'transcribe_voice_message',
    description:
      '把某条消息里的本地语音（ptt）交给 WeQ 已下载的语音转写模型即时转成文字。' +
      '除了文字，SenseVoice 还会给出说话人的语气情绪 emotion（如 开心/难过/生气）和识别到的非语音声音事件 events' +
      '（如 笑声/掌声/背景音）——它们是模型自带的多任务输出，回答“对方说话什么语气”这类问题时很有用。' +
      '只读本机已缓存的语音文件、不联网拉取，结果**不会写回数据库**（要写回 QQ 供导出复用属于改库副作用，不在本工具范围）。' +
      '如果该语音之前已经转写（get_message_details 的 media[].transcript 非空），直接读即可，无需再调本工具。' +
      '定位消息用 msgId：get_messages 开 includeIds 或 list_recalled_messages 会返回。' +
      '当消息里有多个语音时可传 fileName 指定；不传则尝试全部。模型未下载/未配置时返回明确错误。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型（数据线设备 uid 也按 c2c）'),
      conv: z.string().min(1).describe('私聊为对方 uid，群聊为群号'),
      msgId: z.string().min(1).describe('目标消息 msgId（40001，数字字符串）'),
      fileName: z
        .string()
        .optional()
        .describe('可选：只转写该文件名的 ptt（同一消息带多个语音时用）'),
    }),
    run: async ({ kind, conv, msgId, fileName }) => {
      const ctx = toolContext();
      const { account, check } = accountReadScope();
      const id = safeBigint(msgId);
      if (id === null) throw new Error(`msgId 无效：${msgId}（应为数字字符串）`);
      const resolvedConv = await resolveConv(account, kind, conv);
      check();
      const row = await readMcpMessage(account, { kind, conv: resolvedConv, msgId });
      check();
      if (!row) {
        return {
          found: false,
          kind,
          conv: resolvedConv,
          msgId,
          hint: '本地消息表里没有这条消息（msgId 不在该会话/库中）。',
        };
      }

      const ptts = row.elements.filter((el): el is Extract<RenderElement, { type: 'ptt' }> => {
        if (el.type !== 'ptt') return false;
        if (fileName) return String(el.data.fileName ?? '') === fileName;
        return true;
      });
      if (ptts.length === 0) {
        return {
          ok: false,
          found: true,
          kind,
          conv,
          msgId,
          error: '这条消息里没有匹配的语音元素。',
        };
      }

      const results: Array<Record<string, unknown>> = [];
      for (const ptt of ptts) {
        const name = String(ptt.data.fileName ?? '');
        const entry: Record<string, unknown> = {
          fileName: name || undefined,
          durationSec: Number(ptt.data.pttDuration ?? 0) || undefined,
        };
        const hit = name
          ? await account.fileSearch.findFile(Number(row.sendTime), name, 'ptt')
          : { source: null, thumb: null };
        check();
        if (!hit.source) {
          entry.ok = false;
          entry.error = '本机没有该语音的缓存文件（可能是旧消息被清理，或从未下载到本地）。';
          results.push(entry);
          continue;
        }
        const res = await ctx.transcribeSilk(hit.source);
        check();
        if (res.ok && res.text) {
          entry.ok = true;
          entry.transcript = res.text;
          // Emotion / sound events come free with SenseVoice — surface them as
          // structured fields so the model can reason about tone, not just words.
          if (res.emotion) entry.emotion = res.emotion.label;
          if (res.events?.length) entry.events = res.events.map((e) => e.label);
        } else {
          entry.ok = false;
          entry.error = res.error ?? '语音转写失败';
          entry.hint =
            '模型未下载时请先在 WeQ「设置 → AI 功能 → 语音识别」下载模型；结果不会写回数据库。';
        }
        results.push(entry);
      }

      const allOk = results.every((r) => r.ok === true);
      return {
        ok: allOk,
        found: true,
        kind,
        conv,
        msgId,
        count: results.length,
        results,
        hint: allOk
          ? '转写结果仅本工具返回；如需把文字写回语音消息（QQ 也会显示），请在内置助手里使用带写库能力的入口。'
          : '部分语音转写失败，多为模型未就绪或本地音频缺失。',
      };
    },
  }),

  tool({
    name: 'analyze_chat_image',
    description:
      '读取指定聊天消息的真实图片并分析内容。遵循 WeQ 助手的图片处理偏好及默认视觉模型；视觉不可用时回退 OCR，最终失败会明确返回未能读取。imageIndex 从 0 开始；question 可指定需要查看的细节。同图同问题复用结果；仅在用户明确要求重新分析时设置 refresh。',
    input: z.object({
      kind: z.enum(['c2c', 'group']),
      conv: z.string().min(1),
      msgId: z.string().regex(/^[0-9]+$/),
      imageIndex: z.number().int().nonnegative().default(0),
      question: z.string().max(4000).optional(),
      refresh: z.boolean().optional(),
    }),
    run: async ({ kind, conv, msgId, imageIndex, question, refresh }) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const { signal } = toolExecutionOptions();
      const result = await accountImagePort.prepare({
        feature: 'assistant',
        text: question ?? '',
        question,
        refresh,
        signal,
        visionTimeoutMs: DEFAULT_ANALYZE_IMAGE_VISION_TIMEOUT_MS,
        images: [
          {
            id: `${msgId}:${imageIndex}`,
            chat: { kind, conv: resolvedConv, msgId, index: imageIndex },
          },
        ],
      });
      if (services() !== svc) throw new Error('账号已切换');
      return {
        ok: result.outcomes.every((image) => image.status !== 'failed'),
        text: result.text,
        images: result.outcomes,
      };
    },
  }),

  // ── 图片文字识别（在线接口 / 本地离线模型） ────────────────────────────
  // 与灯箱（`account.ocrChatImage`）同一套策略：**在线优先、本地兜底**，两条腿都产出
  // 同构的 blocks。区别只在取图：外部调用者没有渲染层的 `weq-media://` 地址，所以图片
  // 字节直接从本机媒体缓存里捞（`fileSearch`，与 transcribe_voice_message 同一条路）。

  tool({
    name: 'get_ocr_status',
    description:
      '只读查询当前图片文字识别的可用状态：online（QQ 在线识别，需 QQ 在线且未完全离线）与 local（本地离线 PP-OCR 模型），供调用 ocr_image_text 前选择 engine。',
    input: z.object({}),
    run: async () => {
      const blocker = ocrOnlineBlocker();
      const local = resolveLocalOcrModel();
      /** 本地那条腿的不可用原因：先看这台机器有没有引擎（如 macOS Intel 没有），再看模型。 */
      const localEngine = localOcrBlocker();
      return {
        prefilterEnabled:
          toolContext().bootstrap?.userConfig.getSettings().ocr.prefilterEnabled === true,
        autoDownloadOriginal:
          toolContext().bootstrap?.userConfig.getSettings().ocr.autoDownloadOriginal === true,
        online: {
          available: blocker === null,
          ...(blocker ? { reason: blocker } : {}),
        },
        local: {
          available: local !== null,
          ...(local
            ? { modelId: local.modelId }
            : {
                reason:
                  localEngine ??
                  '还没选本地识别模型：去「设置 → 模型与识别 → 图片识别」下载并选中一个识别模型。',
              }),
        },
        policy:
          'ocr_image_text 的 engine 默认 auto：在线可用就先走在线，失败（图过期 / 服务端取不到）再回退本地模型。',
      };
    },
  }),

  tool({
    name: 'ocr_image_text',
    description:
      '识别聊天图片或本机图片文件（path，仅限本地模型）中的文字；只读，优先复用缓存并遵循全局预筛图设置（refresh=true 时强制重识）。' +
      'engine 默认 auto（在线优先、本地兜底），也可指定 online/local；返回 source、engine、offline、notes、text、lineCount 及可选 boxes。',
    externalDescription:
      '识别聊天消息图片中的文字（按 kind + conv + msgId + 可选 imageIndex 定位）；只读，优先复用缓存并遵循全局预筛图设置（refresh=true 时强制重识）。' +
      'engine 默认 auto（在线优先、本地兜底），也可指定 online/local；返回 source、engine、offline、notes、text、lineCount 及可选 boxes。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).optional().describe('会话类型（数据线设备 uid 也按 c2c）'),
      conv: z.string().optional().describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      msgId: z.string().optional().describe('目标消息 msgId（40001，数字字符串）'),
      imageIndex: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('同一条消息里第几张图（0 起，按元素顺序；不传 = 第一张）'),
      path: z
        .string()
        .optional()
        .describe('改为直接给本机图片文件路径（绝对路径或 ~/ 开头）；这种图只能走本地模型'),
      engine: z
        .enum(['auto', 'online', 'local'])
        .default('auto')
        .describe('auto=在线优先、本地兜底；online / local=只走那一条'),
      includeBoxes: z
        .boolean()
        .default(false)
        .describe('是否附带每段文字的像素坐标框（text / x / y / width / height / confidence）'),
      refresh: z.boolean().optional(),
    }),
    externalInput: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型（数据线设备 uid 也按 c2c）'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      msgId: z.string().min(1).describe('目标消息 msgId（40001，数字字符串）'),
      imageIndex: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('同一条消息里第几张图（0 起，按元素顺序；不传 = 第一张）'),
      engine: z
        .enum(['auto', 'online', 'local'])
        .default('auto')
        .describe('auto=在线优先、本地兜底；online / local=只走那一条'),
      includeBoxes: z
        .boolean()
        .default(false)
        .describe('是否附带每段文字的像素坐标框（text / x / y / width / height / confidence）'),
      refresh: z.boolean().optional(),
    }),
    run: async ({ kind, conv, msgId, imageIndex, path, engine, includeBoxes, refresh }) => {
      const execOptions = toolExecutionOptions();
      if (path && (execOptions.externalMcp || execOptions.permissionMode === 'sandbox')) {
        throw new Error(
          '外部 MCP 与沙箱模式不支持识别本机路径文件，请传 kind + conv + msgId 定位聊天图片。',
        );
      }
      const svc = services();
      const local = resolveLocalOcrModel();

      // ── 1) 定图：本机路径，或者聊天消息里的一个 pic 元素 ────────────────
      /** 在线那条腿要的随行元数据（只有聊天图片有；本机路径没有 fileToken）。 */
      let online:
        | { peerType: 'c2c' | 'group'; fileToken: string; width: number; height: number }
        | undefined;
      /** 本地模型要的图（本机文件路径）。 */
      let localPath: string | null = path ?? null;
      /** 识别用的是哪一份像素（原图 / 缩略图）—— 结果缓存里要记清楚，坐标才换得回来。 */
      let localVariant: 'original' | 'thumb' | 'downloaded' | 'unknown' = path
        ? 'original'
        : 'unknown';
      /** 给模型看的「这是哪张图」。 */
      let target = path ? `本机文件 ${path}` : '';
      /** 聊天图片的文件名 / 元素 md5（缓存键用；给 path 时外面传的是路径）。 */
      let fileName = '';
      let picMd5 = '';
      let downloadQuery: URLSearchParams | undefined;

      if (!path) {
        if (!kind || !conv || !msgId) {
          throw new Error(
            '要么给 path（本机图片文件），要么给 kind + conv + msgId 定位聊天里的图片。',
          );
        }
        const id = safeBigint(msgId);
        if (id === null) throw new Error(`msgId 无效：${msgId}（应为数字字符串）`);
        const resolvedConv = await resolveConv(svc, kind, conv);
        const row =
          kind === 'group'
            ? await svc.msgs.getGroupMessageById(resolvedConv, id)
            : await svc.msgs.getC2cMessageById(resolvedConv, id);
        if (!row) {
          return {
            ok: false,
            found: false,
            kind,
            conv: resolvedConv,
            msgId,
            hint: '本地消息表里没有这条消息（msgId 不在该会话/库中）。',
          };
        }
        const pics = row.elements.filter(
          (el): el is Extract<RenderElement, { type: 'pic' }> => el.type === 'pic',
        );
        if (pics.length === 0) {
          return {
            ok: false,
            found: true,
            kind,
            conv: resolvedConv,
            msgId,
            error: '这条消息里没有图片元素。',
          };
        }
        const index = imageIndex ?? 0;
        const pic = pics[index];
        if (!pic) {
          return {
            ok: false,
            found: true,
            kind,
            conv: resolvedConv,
            msgId,
            error: `这条消息只有 ${pics.length} 张图，imageIndex=${index} 超出范围。`,
          };
        }
        const isEmoji = Number(pic.data.subType) === 1;
        fileName = String(pic.data.fileName ?? '');
        picMd5 = String(pic.data.md5 ?? '');
        // 本地那条腿：本机媒体缓存里找原图，找不到退而求其次用缩略图（尺寸小一档，
        // 精度差些但总比没有强）；发送时间用来定位月份目录。
        const hit = fileName
          ? await svc.fileSearch.findFile(Number(row.sendTime), fileName, isEmoji ? 'emoji' : 'pic')
          : { source: null, thumb: null };
        localPath = hit.source ?? hit.thumb ?? null;
        localVariant = hit.source ? 'original' : hit.thumb ? 'thumb' : 'unknown';
        target = `消息 ${msgId} 里的第 ${index + 1} 张图${fileName ? `（${fileName}）` : ''}`;
        online = {
          peerType: kind,
          fileToken: String(pic.data.fileToken ?? ''),
          width: Number(pic.data.imgWidth ?? 0),
          height: Number(pic.data.imgHeight ?? 0),
        };
        downloadQuery = new URLSearchParams({
          name: fileName,
          t: String(Number(row.sendTime)),
          token: online.fileToken,
          md5: picMd5,
          orig: String(pic.data.originalUrl ?? ''),
          recv: isEmoji ? '1' : '0',
        });
      }

      // ── 2) 排腿：auto = 在线优先 + 本地兜底；显式指定就只走那一条 ────────
      const notes: string[] = [];
      const cache = ocrResultCache();
      const cacheKey = cache ? ocrCacheKeyOf(picMd5, fileName || (path ?? '')) : null;
      if (cache && cacheKey && !refresh) {
        // 同一张图在本机识别过就直接给（灯箱 / 导出 / 之前的 MCP 调用写下的都算）。
        // 明确要求某条腿（engine=online / local）时不拿另一条腿的缓存顶替。
        const prefer = engine === 'online' ? 'oidb' : engine === 'local' ? 'local' : 'auto';
        const hit = await cache.getText(cacheKey, prefer).catch(() => null);
        if (hit) {
          return {
            ok: true,
            found: true,
            source: hit.source === 'oidb' ? 'online' : 'local',
            engine: `${hit.source === 'oidb' ? '在线接口（QQ 图片文字识别 OIDB 0xe07_0）' : `本地离线模型（${hit.modelId ?? '未知模型'}，本机推理，未联网）`}·本机缓存`,
            offline: hit.source === 'local',
            cached: true,
            cachedAt: new Date(hit.at).toISOString(),
            target,
            text: hit.text,
            lineCount: hit.blocks?.length ?? (hit.text ? hit.text.split('\n').length : 0),
            ...(hit.lang ? { srcLang: hit.lang } : {}),
            ...(hit.modelId ? { modelId: hit.modelId } : {}),
            ...(hit.frame.width > 0 ? { imageWidth: hit.frame.width } : {}),
            ...(hit.frame.height > 0 ? { imageHeight: hit.frame.height } : {}),
            ...(includeBoxes && hit.blocks ? { boxes: ocrBoxes(hit.blocks) } : {}),
            notes: [...notes, '这次没有重新识别：本机缓存里已经有这张图的结果（同图同结果）。'],
            ...(hit.text ? {} : { hint: '缓存里这条结果就是空文字（这张图当时没识别到文字）。' }),
          };
        }
      }
      /** 把这次的结果落进缓存（写失败绝不影响工具返回）。 */
      const putCached = async (
        producer: string,
        result: {
          text: string;
          blocks: readonly OcrBlock[];
          imageWidth: number;
          imageHeight: number;
          modelId?: string;
          lang?: string;
          elapsedMs?: number;
          variant?: 'original' | 'thumb' | 'downloaded' | 'unknown';
        },
      ): Promise<void> => {
        if (!cache || !cacheKey) return;
        await cache
          .putText(cacheKey, producer, {
            text: result.text,
            ...(result.blocks.length > 0 ? { blocks: [...result.blocks] } : {}),
            frame: {
              width: result.imageWidth,
              height: result.imageHeight,
              variant: result.variant ?? 'unknown',
            },
            ...(result.modelId ? { modelId: result.modelId } : {}),
            ...(result.lang ? { lang: result.lang } : {}),
            ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
            ids: { ...(picMd5 ? { elementMd5: picMd5 } : {}), ...(fileName ? { fileName } : {}) },
          })
          .catch(() => undefined);
      };
      const blocker = ocrOnlineBlocker();
      const legs: Array<'online' | 'local'> = [];
      if (engine === 'online') {
        if (!online) {
          throw new Error(
            '在线接口只能识别聊天记录里的图片（要有图片的 fileToken）：请改用 kind/conv/msgId 定位，或把 engine 改成 local。',
          );
        }
        if (blocker) throw new Error(blocker);
        legs.push('online');
      } else if (engine === 'local') {
        if (!local) {
          // 平台能力优先：没有引擎的机器（如 macOS Intel）别把用户指去下模型。
          throw new Error(
            localOcrBlocker() ??
              '还没选本地识别模型：去「设置 → 模型与识别 → 图片识别」下载并选中一个识别模型。',
          );
        }
        legs.push('local');
      } else {
        if (online && !blocker) legs.push('online');
        else notes.push(blocker ?? '这张图来自本机文件，没有在线接口需要的 fileToken');
        legs.push('local');
      }

      const ocrSettings = toolContext().bootstrap?.userConfig.getSettings().ocr;
      if (
        localVariant !== 'original' &&
        downloadQuery &&
        (legs.includes('online') || (legs.includes('local') && local))
      ) {
        try {
          const image = await resolveOcrChatImageFile(
            downloadQuery,
            ocrSettings?.autoDownloadOriginal === true,
          );
          if (image.path) {
            localPath = image.path;
            localVariant = image.variant;
          } else if (!localPath) {
            notes.push(
              ocrSettings?.autoDownloadOriginal
                ? '未能取得原图，将继续尝试可用的 OCR 通道。'
                : '本机没有可用图片，OCR 自动获取原图已关闭。',
            );
          }
        } catch (error) {
          notes.push(`取图未成功：${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // ── 3) 依次尝试，第一个成功的就是本次用的腿 ─────────────────────────
      const prefilter = await prefilterAutomaticOcr({
        enabled: !refresh && ocrSettings?.prefilterEnabled === true,
        path: localPath,
        cache,
        cacheKey,
      });
      notes.push(...prefilter.notes);
      if (prefilter.skip)
        return {
          ok: true,
          found: true,
          source: 'filter',
          engine: '本地筛图模型',
          offline: true,
          skipped: true,
          target,
          text: '',
          lineCount: 0,
          notes,
          hint: '筛图未检测到文字，未执行 OCR。',
        };
      let failure: string | null = null;
      for (const leg of legs) {
        if (leg === 'online') {
          try {
            const result = await svc.chatImageOcr.recognize({
              peerType: online!.peerType,
              fileToken: online!.fileToken,
              width: online!.width,
              height: online!.height,
              ...(picMd5 ? { md5: picMd5 } : {}),
              ...(refresh ? { refresh } : {}),
            });
            const text = ocrBlocksToText(result.blocks);
            await putCached('oidb', {
              text,
              blocks: result.blocks,
              imageWidth: result.imageWidth,
              imageHeight: result.imageHeight,
              lang: result.srcLang,
              variant: 'original',
            });
            return {
              ok: true,
              found: true,
              source: 'online',
              engine: '在线接口（QQ 图片文字识别 OIDB 0xe07_0）',
              offline: false,
              target,
              text,
              lineCount: result.blocks.length,
              srcLang: result.srcLang,
              imageWidth: result.imageWidth,
              imageHeight: result.imageHeight,
              ...(includeBoxes ? { boxes: ocrBoxes(result.blocks) } : {}),
              ...(notes.length ? { notes } : {}),
              ...(text ? {} : { hint: '这张图里没识别到文字（可能是纯图，或文字太小/太艺术）。' }),
            };
          } catch (error) {
            // 在线这条腿最常见的失败是「图过期」；本地那条腿仍可能救回来，所以不立刻
            // 抛出，先记下来，等两条腿都折了再如实回报。
            failure = error instanceof Error && error.message ? error.message : String(error);
            notes.push(`在线接口没成：${failure}`);
          }
          continue;
        }

        // 本地离线模型那条腿
        if (!local) {
          notes.push('本机没有已下载的识别模型，本地这条腿走不了。');
          continue;
        }
        if (!localPath) {
          notes.push('本机媒体缓存里没有这张图，本地这条腿取不到图。');
          continue;
        }
        try {
          const result = refresh
            ? await runLocalOcr(localPath, local, undefined, true)
            : await runLocalOcr(localPath, local);
          const text = ocrBlocksToText(result.blocks);
          await putCached(`local:${result.modelId}`, {
            text,
            blocks: result.blocks,
            imageWidth: result.imageWidth,
            imageHeight: result.imageHeight,
            modelId: result.modelId,
            elapsedMs: result.elapsedMs,
            // 本机媒体缓存里可能只有缩略图（`findFile` 的 source 缺失时退到 thumb）。
            variant: localVariant,
          });
          return {
            ok: true,
            found: true,
            source: 'local',
            engine: `本地离线模型（${result.modelId}，本机推理，未联网）`,
            offline: true,
            target,
            text,
            lineCount: result.blocks.length,
            modelId: result.modelId,
            imageWidth: result.imageWidth,
            imageHeight: result.imageHeight,
            elapsedMs: result.elapsedMs,
            ...(includeBoxes ? { boxes: ocrBoxes(result.blocks) } : {}),
            ...(notes.length ? { notes } : {}),
            ...(text ? {} : { hint: '这张图里没识别到文字（可能是纯图，或文字太小/太艺术）。' }),
          };
        } catch (error) {
          failure = error instanceof Error && error.message ? error.message : String(error);
          notes.push(`本地模型没成：${failure}`);
        }
      }

      // 两条腿都没成：不抛错（抛出去只剩一句 message，notes 全丢了），把过程如实交回，
      // 让调用者能分清「识别没成功」和「工具本身坏了」。
      return {
        ok: false,
        found: true,
        source: null,
        offline: null,
        target,
        error:
          failure ?? notes[notes.length - 1] ?? '这次没识别成功：在线与本地两条腿都没能跑起来。',
        notes,
        hint: '先用 get_ocr_status 看两条腿的可用性：在线要 QQ 在线 + 物料齐全；本地要「设置 → 模型与识别 → 图片识别」里下好识别模型，且本机缓存过这张图。',
      };
    },
  }),

  tool({
    name: 'list_dataline_conversations',
    description:
      '列出「数据线」会话——QQ 跨设备同步的“我的手机 / 我的电脑 / 我的平板”聊天（数据存在 dataline_msg_table）。' +
      '返回：conv（设备伪 uid，读消息时传给 get_dataline_messages）、device 设备名、lastTime、lastSeq。' +
      '直接查询本地数据线历史。回答「我和手机或电脑之间传过什么」时可先用它选会话。',
    input: z.object({
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
    }),
    run: async ({ limit }) => {
      const sessions = (await services().msgs.listDatalineConversations()).slice(0, limit);
      return {
        count: sessions.length,
        source: 'local-dataline_msg_table',
        sessions: sessions.map((c) => ({
          conv: c.conv,
          device: datalineName(c.conv) ?? '未知设备',
          chatType: ChatType[ChatType.KCHATTYPEDATALINE],
          lastSeq: c.lastSeq.toString(),
          lastTime: fmtTime(c.lastTime),
        })),
        hint:
          sessions.length === 0
            ? '本机没有已保存的数据线消息。'
            : '会话列表按最后消息时间排序；想看具体内容用 get_dataline_messages。',
      };
    },
  }),

  tool({
    name: 'get_dataline_messages',
    description:
      '读取某个数据线会话（我的手机/我的电脑/我的平板）的消息，按时间正序返回。' +
      'conv 来自 list_dataline_conversations（设备伪 uid）。与普通私聊不同：本工具按设备判定方向——' +
      'PC 伪 uid 算“我”，手机/平板算对端，昵称直接给“我的手机”等。' +
      '返回同 get_messages 的精简行（time/sender/mine/text/gap）并带 hasMore/nextBefore 翻页。' +
      '只读本地 dataline_msg_table，不发网络。',
    input: z.object({
      conv: z.string().min(1).describe('数据线设备伪 uid（用 list_dataline_conversations 获得）'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
      before: z.string().default('').describe('翻页游标：上一次返回的 nextBefore；不传=最新一页'),
      includeIds: z
        .boolean()
        .default(false)
        .describe(
          '是否在每条消息上附带 msgId/msgSeq/clientSeq/sendTime（供 get_message_details 或下载附件使用；默认 false）',
        ),
    }),
    run: async ({ conv, limit, before, includeIds }) => {
      if (!isDatalineUid(conv)) {
        throw new Error(
          `「${conv}」不是数据线设备 uid；请先调 list_dataline_conversations 拿 conv。`,
        );
      }
      const svc = services();
      const selfUin = (await svc.profile.getSelfProfile())?.uin ?? -1n;
      const cursor = messageBefore(before);
      const probe = limit + 1;
      const rows =
        typeof cursor === 'bigint'
          ? await svc.msgs.getC2cBefore(conv, cursor, probe)
          : await svc.msgs.getLocalMessagePage('c2c', conv, probe, cursor);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const nextBefore = hasMore ? nextMessageBefore(page.at(-1)) : '';
      const ordered = [...page].reverse();
      const lines = await projectRows(ordered, selfUin, () => undefined);
      const messages = includeIds
        ? lines.map((line, idx) => {
            const row = ordered[idx]!;
            return {
              ...line,
              ...msgIdsOf(row),
              sendTime: String(row.sendTime),
              senderUid: row.senderUid,
              elementCount: row.elements.length,
            };
          })
        : lines;
      return {
        conv,
        device: datalineName(conv) ?? conv,
        count: messages.length,
        hasMore,
        ...(nextBefore ? { nextBefore } : {}),
        coverage: '数据线消息来自本地 dataline_msg_table 及 WeQ 设备发送缓存，仅覆盖已同步部分。',
        messages,
        ...(messages.length === 0
          ? {
              hint: cursor !== undefined ? '没有更早的消息了。' : '该数据线会话本地没有消息记录。',
            }
          : {}),
      };
    },
  }),

  tool({
    name: 'list_guild_direct_sessions',
    description:
      '列出 QQ 频道「私聊」会话（频道里的单聊，不是频道群聊；数据来自 guild_msg.db 的 direct_node_list_table）。' +
      '返回：nodeId（读频道私聊消息的键）、peerName 对方昵称、guildName 所在频道、lastSeq/lastTime、messageCount。' +
      '只读本地，不发网络。回答「我跟谁有频道私聊」先调它。',
    input: z.object({}),
    run: async () => {
      const svc = services();
      const sessions = await svc.guildDirect.listSessions();
      return {
        count: sessions.length,
        source: 'local-guild_msg.db',
        sessions: sessions.map((s) => ({
          nodeId: s.nodeId,
          peerName: s.peerNick,
          guildName: s.guildName,
          lastSeq: s.lastSeq,
          lastTime: s.lastTime ? fmtTime(Number(s.lastTime)) : '',
          messageCount: s.messageCount,
        })),
        hint:
          sessions.length === 0
            ? '本机没有频道私聊会话（guild_msg.db 不存在或为空）。'
            : '想看某会话的消息，把 nodeId 传给 get_guild_direct_messages。',
      };
    },
  }),

  tool({
    name: 'get_guild_direct_messages',
    description:
      '读取某个频道私聊会话的消息，按时间正序返回。nodeId 来自 list_guild_direct_sessions。' +
      '返回精简行 time/sender/mine/text（sender=我 或 对方昵称），带 hasMore/nextBefore 往前翻更早的页。' +
      '只读本地 guild_msg_table，不发网络。',
    input: z.object({
      nodeId: z.string().min(1).describe('会话 node id（list_guild_direct_sessions 返回）'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
      before: z.string().default('').describe('翻页游标：上一次返回的 nextBefore；不传=最新一页'),
    }),
    run: async ({ nodeId, limit, before }) => {
      try {
        BigInt(String(nodeId).trim());
      } catch {
        throw new Error(`nodeId 无效：${nodeId}（请用 list_guild_direct_sessions 获取）`);
      }
      const svc = services();
      let peerName: string;
      try {
        peerName = (await svc.guildDirect.buildExportMeta(nodeId)).peerNick;
      } catch {
        throw new Error(
          `未找到频道私聊会话（nodeId=${nodeId}）；可先用 list_guild_direct_sessions 确认。`,
        );
      }
      const cursor = messageBefore(before);
      const probe = limit + 1;
      const rows =
        typeof cursor === 'bigint'
          ? await svc.guildDirect.getBefore(nodeId, cursor, probe)
          : await svc.guildDirect.getLocalMessagePage(nodeId, probe, cursor);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit); // 最新在前
      const nextBefore = hasMore ? nextMessageBefore(page.at(-1)) : '';
      const ordered = [...page].reverse();
      const ocrCache = ocrResultCache();
      const messages: AiMsgLine[] = [];
      let prevSec: number | null = null;
      for (const m of ordered) {
        const sec = Number(m.sendTime);
        const mine = Number(m.sendType) !== 0;
        const line: AiMsgLine = {
          time: fmtTime(sec),
          sender: mine ? '我' : peerName,
          mine,
          text: await flattenElementsWithOcr(m.elements ?? [], ocrCache),
        };
        if (prevSec !== null && sec - prevSec >= 1800) line.gap = humanDuration(sec - prevSec);
        prevSec = sec;
        messages.push(line);
      }
      return {
        nodeId,
        peerName,
        count: messages.length,
        hasMore,
        ...(nextBefore ? { nextBefore } : {}),
        coverage: '频道私聊来自本地 guild_msg_table，仅覆盖已同步部分。',
        messages,
        ...(messages.length === 0
          ? {
              hint:
                cursor !== undefined ? '没有更早的消息了。' : '该频道私聊会话本地没有消息记录。',
            }
          : hasMore
            ? { hint: '还有更早的消息；把 nextBefore 传回 before 可继续往前读。' }
            : {}),
      };
    },
  }),

  tool({
    name: 'list_collections',
    description:
      '列出当前账号的 QQ 收藏（收藏夹）。只读本机 collection.db，**不联网同步微云**——比应用内收藏页可能少最新的网络收藏。' +
      '返回每条：cid、kind 类型（text 文本/link 链接/gallery 相册/audio 语音/video 视频/file 文件/location 位置/richMedia 富媒体）、' +
      'collectedAt 收藏日期、authorName/groupName 来源、content 一段纯文本摘要。type 可过滤（1文本 2链接 3相册 4语音 5视频 6文件 7位置 8富媒体）。' +
      '回答「我收藏过什么」「找一条收藏的链接/文章」用这个。',
    input: z.object({
      type: z
        .number()
        .int()
        .min(1)
        .max(8)
        .optional()
        .describe('按内容类型过滤：1=文本 2=链接 3=相册 4=语音 5=视频 6=文件 7=位置 8=富媒体'),
      limit: z.number().int().min(1).max(100).default(30).describe('返回条数上限（最多 100）'),
      offset: z.number().int().min(0).default(0).describe('分页偏移'),
    }),
    run: async ({ type, limit, offset }) => {
      const svc = services();
      const kindLabel: Record<string, string> = {
        text: '文本',
        link: '链接',
        gallery: '相册',
        audio: '语音',
        video: '视频',
        file: '文件',
        location: '位置',
        richMedia: '富媒体',
        unknown: '未知',
      };
      // type 过滤下「offset/limit 按匹配条数计」：底层接口不支持类型筛选，这里
      // 逐页扫本地库直到攒够 offset+limit 条匹配或扫完，避免每页截断后漏匹配。
      const PAGE = 100;
      const wantedEnd = offset + limit + 1; // 多取一条用于诚实的 hasMore
      const matched: Array<ReturnType<typeof collectionItemToWire>> = [];
      let scannedRows = 0;
      while (matched.length < wantedEnd) {
        const page = await svc.collection.listCollectionsFromDb(PAGE, scannedRows);
        if (!page || page.items.length === 0) break;
        scannedRows += page.items.length;
        for (const it of page.items) {
          if (type && it.type !== type) continue;
          matched.push(collectionItemToWire(it));
          if (matched.length >= wantedEnd) break;
        }
        if (!page.hasMore || page.items.length < PAGE) break;
      }
      const items = matched.slice(offset, offset + limit).map((w) => {
        let content = w.text;
        if (!content && w.link) {
          content = [w.link.title, w.link.brief, w.link.url].filter(Boolean).join(' | ');
        }
        if (!content && w.video?.title) content = `${w.video.title}[视频]`;
        if (!content && w.file?.name) content = `[文件:${w.file.name}]`;
        if (!content && w.location?.name) {
          content = [w.location.name, w.location.address].filter(Boolean).join(' ');
        }
        if (!content && w.richMedia?.title) {
          content = [w.richMedia.title, w.richMedia.brief, w.richMedia.originalUri]
            .filter(Boolean)
            .join(' | ');
        }
        if (!content && w.gallery?.pics?.length) content = `[相册 ${w.gallery.pics.length} 张图片]`;
        if (!content && w.audio?.stt) content = `[语音转写] ${w.audio.stt}`;
        return {
          cid: w.cid,
          kind: w.kind,
          kindLabel: kindLabel[w.kind] ?? w.kind,
          collectedAt: fmtMsDate(w.collectTime),
          ...(w.authorName ? { authorName: w.authorName } : {}),
          ...(w.groupName ? { groupName: w.groupName } : {}),
          content: content || '',
        };
      });
      if (items.length === 0 && matched.length === 0) {
        return {
          count: 0,
          source: 'db',
          items: [],
          hint: '本地 collection.db 里没有收藏记录（或该库不存在）。',
        };
      }
      return {
        count: items.length,
        hasMore: matched.length >= wantedEnd,
        source: 'db',
        items,
        hint: '来源为本地 collection.db（工具固定不走网络），仅包含本机已缓存的收藏。',
      };
    },
  }),

  tool({
    name: 'decode_blob',
    description:
      '将 hex/base64 二进制按 protobuf、JCE 或 schema-free 猜测树递归解码为可读 JSON（自动剥离 QQ 长度前缀、返回 fields/names/prefix），可用于解析数据库 BLOB 或任意二进制片段。',
    input: z.object({
      data: z.string().min(1).describe('hex（允许空格/冒号/0x 前缀）或 base64'),
      encoding: z
        .enum(['auto', 'hex', 'base64'])
        .default('auto')
        .describe('输入编码；auto 时先按 hex 判定'),
      format: z
        .enum(['auto', 'protobuf', 'jce'])
        .default('auto')
        .describe('auto=先 protobuf 再 JCE；也可强制按一种解析'),
    }),
    run: async ({ data, encoding, format }) => {
      const result = decodeBlobText(data, encoding, format);
      if (!result.ok) {
        return {
          ok: false,
          error: result.error,
          hint: '换更短的片段，或确认输入是完整的 hex / base64 字节。',
        };
      }
      return {
        ok: true,
        bytes: result.bytes,
        kind: result.kind,
        fields: result.fields,
        ...(result.names ? { names: result.names } : {}),
        ...(result.prefix ? { prefix: result.prefix } : {}),
        ...(result.truncatedHex ? { truncatedHex: true } : {}),
        ...(result.guessNote ? { guessNote: result.guessNote } : {}),
        hint:
          result.kind === 'guess' || result.kind === 'none'
            ? '未完整解析为 protobuf/JCE：上面是 schema-free 猜测。已自动试过剥离长度前缀；可调 format 强制，或检查字节是否被截断。'
            : result.prefix
              ? `已自动剥离 ${result.prefix.width} 字节长度前缀（${result.prefix.declared === 'total' ? '整包长度' : '负载长度'}）：fields 是剥离后的树。`
              : 'fields 的键是 wire 字段号，嵌套已展开；names 给出其中 tag ≥ 1001 的 QQ 字段名。',
      };
    },
  }),

  tool({
    name: 'decode_db_blob',
    description:
      '直接取当前账号某个数据库里【第一行满足 SQL 条件的目标列】的 BLOB/TEXT，并按 protobuf/JCE/schema-free 解码。' +
      '把「先 execute_sql 看 hex、再 decode_blob」两步合成一步：sql 必须是只读 SELECT，column 为要解的目标列名。' +
      '例：dbName=msg.db, sql=SELECT * FROM c2c_msg_table WHERE 40001=123, column=40800。' +
      '（BLOB 里若带 QQ 数据包开头的长度前缀，会自动识别并剥离，宽度不硬编码。）' +
      '返回与 decode_blob 相同的纯 JSON fields 树（嵌套自动展开）与 names 图例，并附 source（库/路径/SQL/列/字节数）。',
    input: z.object({
      dbName: z
        .string()
        .min(1)
        .describe('数据库文件名（如 msg.db / nt_msg.db），可用 list_databases 查'),
      sql: z
        .string()
        .min(1)
        .describe('只读 SELECT，取第一行作为目标（建议 WHERE 限定 msgId/rowid）'),
      column: z.string().min(1).describe('目标列名（结果集里要解码的那一列）'),
      format: z
        .enum(['auto', 'protobuf', 'jce'])
        .default('auto')
        .describe('同 decode_blob：auto=先 protobuf 再 JCE，失败给猜测树'),
      encoding: z
        .enum(['auto', 'hex', 'base64'])
        .default('auto')
        .describe('TEXT 单元格的输入编码（BLOB 单元格固定按 hex；auto 先判 hex）'),
    }),
    run: async ({ dbName, sql, column, format, encoding }) => {
      const dbFile = await accountDbFile(dbName);
      if (!dbFile) {
        return {
          ok: false,
          error: `未找到名为「${dbName}」的数据库。可通过 list_databases 查看可用数据库。`,
        };
      }
      if (!/^(select|with|explain)\b/i.test(sql.trim())) {
        return {
          ok: false,
          dbName: dbFile.name,
          error: 'decode_db_blob 只接受只读 SELECT / WITH / EXPLAIN，已阻止执行其它语句。',
        };
      }

      let result: Awaited<ReturnType<AccountServices['dbExplorer']['runSql']>>;
      try {
        result = await services().dbExplorer.runSql(dbFile.path, sql);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return { ok: false, dbName: dbFile.name, error: `SQL 执行失败：${message}` };
      }
      if (result.kind !== 'rows') {
        return {
          ok: false,
          dbName: dbFile.name,
          error: 'decode_db_blob 只接受只读 SELECT；当前语句不是读语句。',
        };
      }
      const colIndex = result.columns.indexOf(column);
      if (colIndex < 0) {
        return {
          ok: false,
          dbName: dbFile.name,
          column,
          availableColumns: result.columns,
          error: `结果集里没有列「${column}」。`,
        };
      }
      if (!result.rows.length) {
        return { ok: false, dbName: dbFile.name, error: 'SQL 没有返回任何行。' };
      }

      const cell: unknown = result.rows[0]?.[colIndex];
      let decoded: ReturnType<typeof decodeBlobHex>;
      if (
        cell !== null &&
        cell !== undefined &&
        typeof cell === 'object' &&
        't' in cell &&
        (cell as { t?: string }).t === 'blob' &&
        typeof (cell as { hex?: unknown }).hex === 'string'
      ) {
        decoded = decodeBlobHex(String((cell as { hex?: unknown }).hex), format);
      } else if (typeof cell === 'string') {
        decoded = decodeBlobText(cell, encoding, format);
      } else {
        decoded = {
          ok: false,
          kind: 'none',
          bytes: 0,
          fields: {},
          error: '目标单元格既不是 BLOB 也不是 TEXT。',
        };
      }
      if (!decoded.ok) {
        return {
          ok: false,
          dbName: dbFile.name,
          error: decoded.error,
        };
      }
      return {
        ok: true,
        source: {
          dbName: dbFile.name,
          dbPath: dbFile.path,
          sql,
          column,
        },
        bytes: decoded.bytes,
        kind: decoded.kind,
        fields: decoded.fields,
        ...(decoded.names ? { names: decoded.names } : {}),
        ...(decoded.prefix ? { prefix: decoded.prefix } : {}),
        ...(decoded.truncatedHex ? { truncatedHex: true } : {}),
        ...(decoded.guessNote ? { guessNote: decoded.guessNote } : {}),
      };
    },
  }),

  tool({
    name: 'execute_sql',
    description:
      '在当前 QQ 账号本地数据库里执行一条 SQL 语句（SELECT / INSERT / UPDATE / DELETE / PRAGMA / DDL 等均可）。' +
      '`dbName` 是数据库文件名（如 `msg.db`、`login.db`、`bc_09.db`），可先用 list_databases 查；`table` 是参考用的表名，' +
      '仅用于结果里的上下文，不参与执行。执行成功返回 `{ success: true, result }`，失败返回 `{ success: false, error }`。' +
      '⚠️ 这是**最后手段**：直写 SQL 要先猜表结构/列号、结果难读且易查错，非常低效；请优先用上层专用工具' +
      '（find_contact / get_messages / search_messages / inspect_timeline / rank_* / get_period_overview 等），' +
      '只有它们覆盖不到时才用本工具，并用 list_db_tables + list_db_columns 摸清结构后只写 SELECT。' +
      '⚠️ 写操作会真的改 QQ 数据库，谨慎使用，建议 QQ 关闭时操作。',
    input: z.object({
      dbName: z
        .string()
        .min(1)
        .describe('数据库文件名（如 msg.db、login.db、bc_09.db），可通过 list_databases 获得'),
      table: z.string().min(1).describe('参考用的表名（仅用于结果上下文，不参与 SQL 执行）'),
      sql: z.string().min(1).describe('要执行的 SQL 语句（可含多条，用 ; 分隔，末尾分号可省略）'),
    }),
    run: async ({ dbName, sql }) => {
      const dbExplorer = services().dbExplorer;

      // 把数据库文件名解析成完整路径
      const databases = await dbExplorer.listDatabases();
      const dbFile = databases.find((d) => d.name.toLowerCase() === dbName.toLowerCase());
      if (!dbFile) {
        return {
          success: false,
          dbName,
          error: `未找到名为「${dbName}」的数据库。可通过 list_databases 查看可用数据库。`,
        };
      }

      try {
        const result = await dbExplorer.runSql(dbFile.path, sql);
        return {
          success: true,
          dbName: dbFile.name,
          dbPath: dbFile.path,
          table: dbName,
          result,
        };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return {
          success: false,
          dbName: dbFile.name,
          dbPath: dbFile.path,
          table: dbName,
          error: message,
        };
      }
    },
  }),

  tool({
    name: 'list_databases',
    description:
      '列出当前账号目录下可访问的 QQ 数据库文件（name、完整 dbPath、bytes、kind：account=账号库 / login=全局登录库）。' +
      '把这里的 name 传给 list_db_tables 或 get_db_columns。只读本地目录。',
    input: z.object({}),
    run: async () => {
      const svc = services();
      const dbs = await svc.dbDecrypt.listDatabases();
      return {
        count: dbs.length,
        databases: dbs.map((d) => ({
          name: d.name,
          path: d.path,
          bytes: d.bytes,
          kind: d.kind,
        })),
        hint:
          dbs.length === 0
            ? '当前账号目录下没有找到 .db 文件。'
            : '把 name 传给 list_db_tables 查看数据库结构。',
      };
    },
  }),

  tool({
    name: 'list_db_tables',
    description:
      '列出当前账号某个 QQ 数据库里的表 / 视图 / 索引（来自 sqlite_master，不含内部 sqlite_* 与触发器）。' +
      'dbName 用 list_databases 的 name；把表名传给 get_db_columns 查看字段。',
    input: z.object({
      dbName: z.string().min(1).describe('数据库文件名（如 nt_msg.db），可用 list_databases 查'),
    }),
    run: async ({ dbName }) => {
      const dbFile = await accountDbFile(dbName);
      if (!dbFile) {
        return {
          ok: false,
          error: `未找到名为「${dbName}」的数据库。可通过 list_databases 查看可用数据库。`,
        };
      }
      const objects = await services().dbExplorer.listObjects(dbFile.path);
      return {
        ok: true,
        dbName: dbFile.name,
        dbPath: dbFile.path,
        count: objects.length,
        tables: objects.filter((o) => o.type === 'table'),
        views: objects.filter((o) => o.type === 'view'),
        indexes: objects
          .filter((o) => o.type === 'index')
          .map((o) => ({
            name: o.name,
            table: o.tableName,
          })),
      };
    },
  }),

  tool({
    name: 'sample_db_table',
    description:
      '面向本地排障的受控只读库表抽样：按数据库名与表名读取少量样本行（单次最多 50 行），支持按真实列名排序、列投影、游标翻页和轻量关键字筛选。' +
      '不接收任意 SQL、绝不写库；长文本和 BLOB 自动截断预览，BLOB 可再交给 decode_blob。',
    input: z.object({
      dbName: z.string().min(1).describe('数据库文件名（如 nt_msg.db），可用 list_databases 查'),
      table: z.string().min(1).describe('表名或视图名（用 list_db_tables 查询）'),
      limit: z.number().int().min(1).max(50).default(20).describe('返回行数上限（最多 50）'),
      cursor: z.string().optional().describe('翻页游标（上一页返回的 nextCursor）'),
      orderBy: z.string().min(1).optional().describe('可选排序列名（须为真实列名）'),
      orderDir: z.enum(['asc', 'desc']).default('desc').describe('排序方向（默认 desc）'),
      search: z
        .string()
        .max(120)
        .optional()
        .describe('可选轻量文本筛选（在大表上建议省略以免超时）'),
      columns: z
        .array(z.string().min(1))
        .max(40)
        .optional()
        .describe('可选返回列名子集；省略返回全部列'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_HEAVY_QUERY_TIMEOUT_MS)
        .max(MAX_HEAVY_QUERY_TIMEOUT_MS)
        .optional()
        .describe('可选时间预算（毫秒，默认 25000）'),
    }),
    run: async ({
      dbName,
      table,
      limit,
      cursor,
      orderBy,
      orderDir,
      search,
      columns,
      timeoutMs,
    }) => {
      const dbFile = await accountDbFile(dbName);
      if (!dbFile) {
        return {
          ok: false,
          error: `未找到名为「${dbName}」的数据库。可通过 list_databases 查看可用数据库。`,
        };
      }
      const { account, check } = accountReadScope();
      const { signal } = toolExecutionOptions();
      const result = await sampleDbTableForTool(account, {
        dbPath: dbFile.path,
        dbName: dbFile.name,
        table,
        limit,
        cursor,
        orderBy,
        orderDir,
        search,
        columns,
        signal,
        timeoutMs,
      });
      check();
      return result;
    },
  }),

  tool({
    name: 'get_db_columns',
    description:
      '列出当前账号某个 QQ 数据库里指定表/视图的列（cid、列名、类型、NOT NULL、是否主键）。' +
      '数据库名和表名分别由 list_databases 与 list_db_tables 提供。',
    input: z.object({
      dbName: z.string().min(1).describe('数据库文件名（如 nt_msg.db），可用 list_databases 查'),
      table: z.string().min(1).describe('表名或视图名（list_db_tables 可查）'),
    }),
    run: async ({ dbName, table }) => {
      const dbFile = await accountDbFile(dbName);
      if (!dbFile) {
        return {
          ok: false,
          error: `未找到名为「${dbName}」的数据库。可通过 list_databases 查看可用数据库。`,
        };
      }
      try {
        const columns = await services().dbExplorer.getColumns(dbFile.path, table);
        return {
          ok: true,
          dbName: dbFile.name,
          dbPath: dbFile.path,
          table,
          count: columns.length,
          columns,
        };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return { ok: false, dbName: dbFile.name, table, error: message };
      }
    },
  }),

  tool({
    name: 'query_sqlite_file',
    description:
      '对【已解密的明文 SQLite 文件】执行只读 SQL（SELECT / WITH / EXPLAIN；PRAGMA 不开放）——' +
      '例如 decrypt_database 生成的明文副本，或其它已知明文 .db。与 execute_sql 不同：' +
      '本工具直接接受文件路径、不校验账号目录、也不允许写语句（杜绝误改源库）。' +
      '返回与 execute_sql 相同的 rows 结构；BLOB 单元格以 hex 形式给出（可再交给 decode_blob / decode_db_blob）。',
    input: z.object({
      path: z
        .string()
        .min(1)
        .describe('明文 SQLite 文件的绝对路径（decrypt_database 返回的 outPath 即可直接填）'),
      sql: z
        .string()
        .min(1)
        .describe(
          '只读 SQL（SELECT / WITH / EXPLAIN；查表结构用 sqlite_master，查列用 pragma_table_info）',
        ),
    }),
    run: async ({ path, sql }) => {
      try {
        const result = await services().dbExplorer.queryPlainSqliteFile(path, sql);
        return { ok: true, path, sql, result };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return {
          ok: false,
          path,
          error: message,
          hint: '仅支持明文 SQLite（解密副本可直接查；加密的 nt_db 原库请走 execute_sql / list_databases）。',
        };
      }
    },
  }),

  tool({
    name: 'decrypt_database',
    description:
      '把当前账号的一个加密 QQ 数据库解密成明文 SQLite 副本写到本地目录（默认 fast 快路径；safe 更稳更慢）。' +
      'dbName 用 list_databases 的 name（如 msg.db / login.db / bc_09.db——bc_09 本就是明文，只做拷贝）。' +
      'outputDir 必须是本机真实存在的绝对目录（目录不存在会自动创建）。返回 outPath 明文文件路径，之后可用任意 SQLite 工具打开，' +
      '也可把路径交给 execute_sql 外的本地工具。⚠️ 本工具会写本地文件，且可能包含你全部聊天数据，注意输出目录权限。' +
      '只读源库（源文件不会被修改），不发网络。',
    input: z.object({
      dbName: z.string().min(1).describe('数据库文件名（list_databases 的 name）'),
      outputDir: z.string().min(1).describe('明文副本输出目录（绝对路径，不存在会自动创建）'),
      mode: z
        .enum(['fast', 'safe'])
        .default('fast')
        .describe('解密模式：fast=快路径（默认），safe=保守慢路径'),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(6)
        .optional()
        .describe('并发数（默认 3，单库无需传）'),
    }),
    run: async ({ dbName, outputDir, mode, concurrency }) => {
      const svc = services();
      const databases = await svc.dbDecrypt.listDatabases();
      const dbFile = databases.find((d) => d.name.toLowerCase() === dbName.toLowerCase());
      if (!dbFile) {
        return {
          ok: false,
          dbName,
          error: `未找到名为「${dbName}」的数据库。可先调 list_databases 查看可用数据库。`,
        };
      }
      const results = await svc.dbDecrypt.decryptDatabases({
        items: [{ dbPath: dbFile.path, name: dbFile.name }],
        outputDir: String(outputDir).trim(),
        mode,
        ...(concurrency ? { concurrency } : {}),
      });
      const r = results[0];
      if (!r?.ok) {
        return { ok: false, dbName, error: r?.error ?? '解密失败' };
      }
      return {
        ok: true,
        dbName: r.name,
        sourcePath: r.dbPath,
        outPath: r.outPath,
        mode,
        hint: `明文副本已写入 ${r.outPath}；源库未被修改。`,
      };
    },
  }),

  // ── 凭据类 ────────────────────────────────────────────────────────────

  tool({
    name: 'get_web_tokens',
    description:
      '获取当前账号在指定域的 web 凭据（skey / p_skey + bkn）。domain 可选 qzone.qq.com / qun.qq.com / ti.qq.com / vip.qq.com / pd.qq.com。' +
      'skey 在 QQ 在线会话就绪时预取一次；在线档位的 p_skey 只走 OIDB，低档位只有开启设置后才尝试本地 pt_login。' +
      'skey 与域无关；p_skey 按域缓存。⚠️ 返回的是登录凭据，不要泄露、不要写入日志。需要在线 QQ。',
    input: z.object({
      domain: z
        .enum(['qzone.qq.com', 'qun.qq.com', 'ti.qq.com', 'vip.qq.com', 'pd.qq.com'])
        .describe('要取票据的业务域名'),
      needSkey: z.boolean().default(false).describe('是否同时取 skey（默认只要 p_skey）'),
    }),
    run: async ({ domain, needSkey }) => {
      webCredentialPid();
      const uin = currentUin();
      const tokens = await services().webQuery.getWebTokens(domain, { needSkey });
      if (!tokens.pskey && !tokens.skey) {
        return {
          ok: false,
          domain,
          error: '凭据获取失败（QQ 可能刚重启、票据过期或当前档位没有可用的凭据来源）。',
        };
      }
      return {
        ok: true,
        domain,
        uin,
        ...(tokens.skey ? { skey: tokens.skey } : {}),
        ...(tokens.pskey ? { pskey: tokens.pskey } : {}),
        bkn: computeBkn(tokens.pskey || tokens.skey),
        hint: '凭据短期有效；调外部接口时 cookie 带 skey/p_skey，g_tk 用返回的 bkn。',
      };
    },
  }),

  tool({
    name: 'get_client_key',
    description:
      '获取当前账号的 clientKey（客户端票据，可换一次性免登跳转 URL）。需要已注入的在线 QQ。' +
      '⚠️ 一次性敏感凭据，不要泄露。',
    input: z.object({}),
    run: async () => {
      onlinePid(); // 只要求在线；clientKey 由 hook 提供
      const ck = await fetchClientKey(ntHelper(), onlinePid(), currentUin());
      if (!ck.clientKey) {
        return {
          ok: false,
          error: 'clientKey 获取失败 —— 确认 QQ 在线且已开启「启用 QQ 在线能力」。',
        };
      }
      return { ok: true, clientKey: ck.clientKey, keyIndex: ck.keyIndex };
    },
  }),

  tool({
    name: 'get_download_rkeys',
    description:
      '获取当前账号的媒体下载 rkey（媒体 CDN 签名 URL 的 &rkey=… 片段）。' +
      'type: 10=私聊图, 20=群图, 2=兜底（默认就这三档）。' +
      '同时返回各 rkey 的有效期（createTime + ttlSeconds）。需要在线 QQ（hook 实时取）。' +
      '\n【怎么用】拼在 CDN URL 后面：https://multimedia.nt.qq.com.cn/download?appid=<群 1407 / 私聊 1406>&fileid=<元素里的 fileid>&spec=0<rkey>。' +
      'rkey 与「场景 × 媒体类型」绑定，用错组合会得到 appid is not match / invalid rkey。' +
      '\n【已知】语音 / 视频的 rkey（14/24、12/22）**这个命令不给**：真机试过，传进去一律 170019002 (Service Failure)，' +
      '可能是 0x9067_202 只服务图片。要下语音 / 视频得走 OIDB 解析 URL（见 media_url 的 resolvePttUrl / resolveVideoUrl）。',
    input: z.object({
      types: z
        .array(z.number().int())
        .min(1)
        .optional()
        .describe('要取的 rkey 类型，缺省 [10,20,2]；只想要私聊图或只想要群图时可传 [10] / [20]'),
    }),
    run: async ({ types }) => {
      const pid = onlinePid();
      const items = await fetchDownloadRkeys(ntHelper(), pid, types);
      return {
        ok: true,
        count: items.length,
        items: items.map((r) => ({
          rkey: r.rkey,
          type: r.type,
          ttlSeconds: r.ttlSeconds,
          createTime: r.createTime,
          expiresAt: new Date((r.createTime + r.ttlSeconds) * 1000).toISOString(),
        })),
        hint: 'rkey 拼在 QQ 媒体 CDN URL 后面（&rkey=…）；过期后重新调用本工具即可。',
      };
    },
  }),

  tool({
    name: 'get_ptlogin_jump_url',
    description:
      '生成一个 QQ 空间 / QQ频道 的【免登录跳转 URL】——浏览器打开即已登录（ptlogin2 跳转链，302 落 cookie）。' +
      'site=qzone 落地到空间个人中心，site=channel 落地到频道 pd.qq.com。URL 含一次性 clientKey，点击时现取。需要在线且已注入的 QQ。',
    input: z.object({
      site: z.enum(['qzone', 'channel']).describe('目标站点'),
    }),
    run: async ({ site }) => {
      const pid = onlinePid();
      const uin = currentUin();
      const landing =
        site === 'qzone'
          ? `https://user.qzone.qq.com/${uin}/infocenter?loginfrom=31`
          : 'https://pd.qq.com/';
      const result = await ntHelper().ptFetchJumpUrl(pid, uin, landing);
      if (!result.success || !result.url) {
        return {
          ok: false,
          site,
          url: landing,
          autoLogin: false,
          hint: result.msg || 'clientKey 不可用，退回裸地址（需手动登录）。',
        };
      }
      return {
        ok: true,
        site,
        url: result.url,
        autoLogin: true,
        hint: 'URL 含一次性凭据，仅在本次会话使用，不要转发。',
      };
    },
  }),

  // ── 协议能力类（OIDB，需要在线 QQ）──────────────────────────────────

  tool({
    name: 'get_peer_stats',
    description:
      '查询某个用户的【QQ 等级 + 资料卡累计获赞】（两条 OIDB 并行：0xFE1_2 按 uin 查等级，0x7ED_12 按 uid 查获赞）。' +
      'uin 与 uid 至少传一个：只有 uin 时只查等级，只有 uid 时只查获赞，两个都传时全查。机器人和企业用户的获赞不适用，返回 null，不发起获赞请求。需要在线 QQ。',
    input: z.object({
      uin: z.string().optional().describe('目标 QQ 号（纯数字，查等级用）'),
      uid: z.string().optional().describe('目标 uid（u_ 开头，查获赞用；find_contact 可解析）'),
    }),
    run: async ({ uin, uid }) => {
      const svc = services().peerStats;
      const out: Record<string, unknown> = {};
      if (uin?.trim()) out.level = await svc.getQqLevel(uin.trim());
      if (uid?.trim()) out.likeCount = await svc.getLikeCount(uid.trim());
      if (Object.keys(out).length === 0) {
        throw new Error('uin 与 uid 至少传一个。');
      }
      return { ok: true, ...(uin ? { uin } : {}), ...(uid ? { uid } : {}), ...out };
    },
  }),

  tool({
    name: 'get_qq_show_url',
    description:
      '查询某个 QQ 号的【QQ 秀形象】（OIDB 0xFE1_3，按 uin 查），返回透明全身像 URL；没有 QQ 秀时 hasShow=false。需要在线 QQ。',
    input: z.object({
      uin: z.string().min(1).describe('目标 QQ 号（纯数字）'),
    }),
    run: async ({ uin }) => {
      const info = await services().peerStats.getQqShow(uin.trim());
      return {
        ok: true,
        uin,
        hasShow: info.hasShow,
        ...(info.hasShow && info.url ? { url: info.url } : {}),
        ...(!info.hasShow ? { hint: '该账号没有设置 QQ 秀。' } : {}),
      };
    },
  }),

  tool({
    name: 'get_flash_share_link',
    description:
      '把一条【QQ 闪传】卡片的 fileSetId 换成可分享的下载链接（OIDB 0x93d3_1）。' +
      'fileSetId 来自闪传消息的 fileTransferInfo。需要在线 QQ。',
    input: z.object({
      fileSetId: z.string().min(1).describe('闪传 fileset uuid'),
    }),
    run: async ({ fileSetId }) => {
      const shareUrl = await services().flashTransfer.getShareLink(fileSetId.trim());
      return {
        ok: shareUrl !== '',
        fileSetId,
        ...(shareUrl ? { shareUrl } : { error: '服务端没有返回分享链接（fileset 可能已过期）。' }),
      };
    },
  }),

  tool({
    name: 'fetch_history_window',
    description:
      '【从服务端拉取一段历史消息】（SsoGetGroupMsg / SsoGetC2cMsg，按 msgSeq 窗口，单次最多约 30 条）。' +
      '用于本地库有 seq 缺口、或想看比本地更早的消息。拉到的消息会写入本机漫游缓存，下次直接命中。' +
      'kind: c2c=私聊（conv 支持对方 uid 或 QQ 号），group=群聊（conv 传群号）。需要在线 QQ。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型'),
      conv: z.string().min(1).describe('私聊为对方 uid 或 QQ 号，群聊为群号'),
      startSeq: z.number().int().min(0).describe('窗口起始 seq（含，旧端）'),
      endSeq: z
        .number()
        .int()
        .min(0)
        .describe('窗口结束 seq（含，新端；end-start ≤ 30，更大的缺口返回 nextStartSeq 分页继续）'),
    }),
    run: async ({ kind, conv, startSeq, endSeq }) => {
      const svc = services();
      const resolvedConv = await resolveConv(svc, kind, conv);
      const result = await svc.gapHistory.fetch(kind, resolvedConv, startSeq, endSeq);
      if (!result.ok) {
        return {
          ok: false,
          kind,
          conv: resolvedConv,
          startSeq,
          endSeq,
          reason: result.reason,
          error: result.message,
        };
      }
      const ocrCache = ocrResultCache();
      return {
        ok: true,
        kind,
        conv: resolvedConv,
        fetched: result.fetched,
        count: result.messages.length,
        ...(result.nextStartSeq !== null ? { nextStartSeq: result.nextStartSeq } : {}),
        messages: await Promise.all(
          result.messages.map(async (m) => ({
            time: fmtTime(BigInt(m.sendTime)),
            msgSeq: m.msgSeq,
            sender: m.senderUin,
            text: await flattenElementsWithOcr(m.elements, ocrCache),
          })),
        ),
        ...(!result.nextStartSeq && result.fetched === 0
          ? { hint: '这段 seq 服务端没有返回消息（可能超出漫游覆盖范围）。' }
          : {}),
      };
    },
  }),

  // ── 发消息（真实副作用） ─────────────────────────────────────────────
  // 四个粒度：文本 / 媒体 / 文件 / 元素数组逃生舱。都走 services().messageSend，
  // 业务逻辑（uid 解析、上传、回执归一化）在 @weq/service 里只写一遍。
  //
  // 发送工具仅限明确授权的内置助手；外部 MCP 的显式只读清单不会注册它们。

  // 三个发送工具共用的「带装扮」入参 —— 注意这是**未通过真机验证**的实验开关：
  // 服务端不采信客户端自报的装扮（实测落库全 0），详见 @weqbot/protocol 的 SendDress。

  tool({
    name: 'send_text_message',
    description:
      '给群聊或私聊发送一条【真实的文本消息】（MessageSvc.PbSendMsg）。' +
      '⚠️ 这是真实的发送行为：会直接出现在对方/群里，且**本工具不能撤回**（需要撤回时走界面）。' +
      '⚠️ 需要该账号的 QQ 在线（完全离线模式下不可用），失败会如实返回 result / errMsg。' +
      '\n【目标怎么写】群聊传群号（纯数字）；私聊传 QQ 号，或传 uid（find_contact / search_buddies 能拿到 uid，更稳）。' +
      '\n【@ 与引用】at 传 QQ 号/uid 数组。引用回复群聊传 replyToMsgSeq（get_messages 返回的 msgSeq 即可）；' +
      '**私聊必须再传 replyToClientSeq** —— 私聊引用指针用的是「发送方本地 client sequence」，' +
      '只给 msgSeq 会发成一个定位不到原消息的引用框（get_messages 开 includeIds=true 会返回 clientSeq）。' +
      'replyToClientSeq 在群聊里不用传（群消息这两个编号本来就是同一个值）。' +
      '\n【聊天字体】默认自动跟随 QQ 账号当前字体，无需传参；' +
      'dressBubbleId / dressFontId / dressWidgetId 只保留为装扮实验开关，不能据此指定其他字体。' +
      '\n【结果怎么看】ok=false 就是**没发出去**（result 非 0，hint 里解释了常见码：79 = 场景/参数不符）。别把“调用了”当“发送成功”。' +
      '\n【不能代表什么】ok=true 只说明服务端接受了这条消息，不代表对方已读/已看到。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊，group=群聊'),
      targetId: z.string().min(1).describe('群号（群聊）或 QQ 号 / uid（私聊）'),
      tempGroupCode: tempGroupCodeField,
      text: z.string().min(1).max(4000).describe('消息正文'),
      at: z.array(z.string()).optional().describe('要 @ 的人（QQ 号或 uid）'),
      replyToMsgSeq: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('引用回复：被引用消息的 seq（群内/会话内序号）'),
      replyToClientSeq: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          '引用回复（私聊必传）：被引用消息的发送方本地 clientSeq（get_messages 开 includeIds=true 会给）。' +
            '私聊只给 replyToMsgSeq 会定位不到原消息',
        ),
      replyToSenderUin: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('被引用消息发送者的 QQ 号（可选，带上更稳）'),
      suppressDeviceEcho: z
        .boolean()
        .optional()
        .describe(
          '发送到「我的手机 / 我的平板」时，是否通过本地 QQ 代理拦截本机同步回声以避免电脑 QQ 出现未读红点（默认 true）',
        ),
      ...dressInputShape,
    }),
    run: async ({
      peerType,
      targetId,
      tempGroupCode,
      text,
      at,
      replyToMsgSeq,
      replyToClientSeq,
      replyToSenderUin,
      suppressDeviceEcho,
      ...dressArgs
    }) => {
      // 前置校验：未登录 QQ / 完全离线模式在这里就给出中文可读报错（与其它在线工具一致）。
      onlinePid();
      const svc = services();
      const resolvedTempGroup = await resolveMcpTempGroupCode(
        svc,
        peerType,
        targetId,
        tempGroupCode,
      );
      const dress = dressFromArgs(dressArgs);
      const trimmedTarget = targetId.trim();
      const cancelEchoSuppression =
        peerType === 'c2c' &&
        resolvedTempGroup === undefined &&
        isDatalineUid(trimmedTarget) &&
        !isDatalineSelfUid(trimmedTarget) &&
        suppressDeviceEcho !== false
          ? await svc.qqClientSync?.suppressDatalineEcho(trimmedTarget, text)
          : undefined;
      try {
        const outcome = await svc.messageSend.sendText({
          peerType,
          targetId,
          ...(resolvedTempGroup !== undefined ? { tempGroupCode: resolvedTempGroup } : {}),
          text,
          ...(at && at.length > 0 ? { at } : {}),
          ...(replyToMsgSeq !== undefined ? { replyToMsgSeq } : {}),
          ...(replyToClientSeq !== undefined ? { replyToClientSeq } : {}),
          ...(replyToSenderUin !== undefined ? { replyToSenderUin } : {}),
          ...(dress ? { dress } : {}),
        });
        if (!outcome.ok) cancelEchoSuppression?.();
        return { ...outcome, sent: outcome.ok };
      } catch (error) {
        cancelEchoSuppression?.();
        throw error;
      }
    },
  }),

  tool({
    name: 'send_media_message',
    description:
      '给群聊、私聊或我的设备发送【图片 / 语音 / 视频】：普通私聊/群聊走富媒体上传服务（NTV2 + highway）；' +
      '目标为设备伪 uid（我的手机/电脑/平板）时，图片与视频走设备专用 FTN 文件通道发送（不支持语音气泡）。' +
      '⚠️ 真实发送，不能撤回；需要该账号 QQ 在线（媒体上传走在线实例）。' +
      '\n【path 怎么给】必须是**本机**上的文件路径（绝对路径，或 ~/ 开头）。支持：图片 jpg/png/gif/webp/bmp；' +
      '语音 wav（自动转 SILK）或已是 SILK 的文件（mp3 等压缩格式不支持，仓库里没有转码器）；视频常见容器。' +
      '\n【语音】不传 durationSec 时用文件里的真实时长；波形会自动从 WAV 算（真实振幅）。' +
      '\n【视频】群聊建议给 width / height（不给也能发，但**安卓端会显示「文件已过期」**）；私聊固定不上报尺寸（服务端 schema 限制）。' +
      '\n【带装扮】聊天字体默认跟随 QQ 账号当前设置；dressBubbleId / dressFontId / dressWidgetId 仅为实验参数，不支持任意字体选择。' +
      '\n【结果怎么看】ok=false 就是没发出去（result / errMsg / hint 给出原因）。上传失败会直接报错（不会发半条）。' +
      '\n【uploads 是什么】每个媒体一项 { kind, fileName, fileSize, md5Hex, fastUpload }。fastUpload=true 表示服务端已按 md5 存着这份资源，这次是**秒传**（一个字节没传，直接用服务端回的 msgInfo）；=false 才是真的传了字节。收端说「已过期」时看这里就能分清是上传失败还是别的。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊或设备会话（需要 uid），group=群聊'),
      targetId: z.string().min(1).describe('群号（群聊）或 QQ 号 / uid / 设备伪 uid（私聊）'),
      tempGroupCode: tempGroupCodeField,
      kind: z.enum(['image', 'record', 'video']).describe('image=图片，record=语音，video=视频'),
      path: z.string().min(1).describe('本机文件路径（绝对路径或 ~/ 开头）'),
      fileName: z.string().optional().describe('收端显示的文件名（可选）'),
      imageSubType: z
        .number()
        .int()
        .min(0)
        .max(1)
        .optional()
        .describe('图片子类型：0 普通图，1 动画表情'),
      summary: z.string().optional().describe('图片在会话列表/引用里的摘要文字（可选）'),
      width: z.number().int().positive().optional().describe('像素宽（视频群聊建议给）'),
      height: z.number().int().positive().optional().describe('像素高（视频群聊建议给）'),
      // 不要求整数：语音时长天然带小数（如 1.6s），收端也是按秒数渲染。
      durationSec: z
        .number()
        .min(0)
        .max(3600)
        .optional()
        .describe('时长（秒，语音/视频，可带小数）'),
      voiceChanged: z
        .boolean()
        .optional()
        .describe(
          '语音：变声标记（缺省 false=原声）。置 true 时在 ptt 上写 changeVoice=1，' +
            '与 QQ 客户端「变声」发出的消息一致（收端会显示变声标识）。',
        ),
      ...dressInputShape,
    }),
    run: async ({
      peerType,
      targetId,
      tempGroupCode,
      kind,
      path,
      fileName,
      imageSubType,
      summary,
      width,
      height,
      durationSec,
      voiceChanged,
      ...dressArgs
    }) => {
      onlinePid(); // 同 send_text_message：离线/完全离线模式先报可读错误
      const filePath = resolveLocalPath(path);
      if (!existsSync(filePath)) {
        throw new Error(`文件不存在：${filePath}（path 必须是本机文件的实际路径）`);
      }
      const svc = services();
      const send = svc.messageSend;
      const resolvedTempGroup = await resolveMcpTempGroupCode(
        svc,
        peerType,
        targetId,
        tempGroupCode,
      );
      const dress = dressFromArgs(dressArgs);
      const common = {
        peerType,
        targetId,
        ...(resolvedTempGroup !== undefined ? { tempGroupCode: resolvedTempGroup } : {}),
        ...(dress ? { dress } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      };

      let outcome: Awaited<ReturnType<typeof send.sendMedia>>;
      let note = '';
      if (kind === 'record') {
        // 语音：WAV → SILK（时长来自文件）；非 WAV/SILK 会在这一步如实报错。
        // 动态 import：voice.ts 依赖 app_context，静态引入会把 wasm 拉进启动路径。
        const { encodeFileToSilk } = await import('../voice');
        const silk = await encodeFileToSilk(filePath);
        outcome = await send.sendMedia({
          ...common,
          kind: 'record',
          source: silk.silk,
          durationSec: durationSec ?? silk.durationSec,
          ...(voiceChanged !== undefined ? { voiceChanged } : {}),
          ...(silk.wav ? { waveform: { wav: silk.wav } } : {}),
        });
        note = `语音时长 ${durationSec ?? silk.durationSec}s（${silk.wav ? '波形按 WAV 真实振幅' : '波形用合成条'}）`;
      } else if (kind === 'image') {
        outcome = await send.sendMedia({
          ...common,
          kind: 'image',
          source: filePath,
          ...(imageSubType !== undefined ? { subType: imageSubType } : {}),
          ...(summary !== undefined ? { summary } : {}),
        });
      } else {
        outcome = await send.sendMedia({
          ...common,
          kind: 'video',
          source: filePath,
          ...(durationSec !== undefined ? { durationSec } : {}),
        });
        if (peerType === 'group' && (width === undefined || height === undefined)) {
          note =
            '未给 width/height：QQ-NT 安卓端可能把这条视频显示成「文件已过期」（服务端拿不到尺寸）。';
        }
      }

      return {
        ...outcome,
        sent: outcome.ok,
        kind,
        path: filePath,
        ...(note ? { note } : {}),
      };
    },
  }),

  tool({
    name: 'send_file_message',
    description:
      '给群聊、私聊或我的设备发送【文件】：群文件（传进群文件库并发布成气泡）/ 私聊离线文件 / 设备云端文件（FTN）。' +
      '⚠️ 真实发送，不能撤销；需要该账号 QQ 在线。' +
      '\n【和 send_media_message 的区别】文件走的是**另一条管线**（老 OIDB + highway 裸帧），不是 NTV2：' +
      '群文件 = 0x6D6_0 申请 → highway 71 → 0x6D9_4 发布；私聊文件 = 0xE37_1700 申请 → highway 95 → 0xE37_800 finalize → PbSendMsg（trans0x211 路由）。' +
      '所以文件**不受**图片/语音/视频那些格式限制，任意类型都行，且大文件是流式上传（不会整文件进内存）。' +
      '\n【path 怎么给】必须是**本机**上的文件路径（绝对路径，或 ~/ 开头）。' +
      '\n【fileName】收端显示的文件名；不给就用路径的文件名。' +
      '\n【folderId】只对群聊有意义：传进群文件库的哪个目录，缺省 `/`（根目录）。' +
      '\n【结果怎么看】ok=false 就是没发出去。fileName/fileSize/md5Hex/fileId 是服务端认的元数据；' +
      'fastUpload=true 表示服务端已按 md5 存着这份文件（**秒传**，一个字节没传）。' +
      '私聊还会给 finalized：=false 说明 0xE37_800 finalize 失败、已按不带 field6 的版本发出（文件仍可下载）。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊或设备会话（需要 uid），group=群聊'),
      targetId: z.string().min(1).describe('群号（群聊）或 QQ 号 / uid / 设备伪 uid（私聊）'),
      tempGroupCode: tempGroupCodeField,
      path: z.string().min(1).describe('本机文件路径（绝对路径或 ~/ 开头）'),
      fileName: z.string().optional().describe('收端显示的文件名（可选，缺省用路径的文件名）'),
      folderId: z.string().optional().describe('群文件目录（仅群聊；缺省 / 根目录）'),
    }),
    run: async ({ peerType, targetId, tempGroupCode, path, fileName, folderId }) => {
      onlinePid();
      const filePath = resolveLocalPath(path);
      if (!existsSync(filePath)) {
        throw new Error(`文件不存在：${filePath}（path 必须是本机文件的实际路径）`);
      }
      const svc = services();
      const resolvedTempGroup = await resolveMcpTempGroupCode(
        svc,
        peerType,
        targetId,
        tempGroupCode,
      );
      const outcome = await svc.messageSend.sendFile({
        peerType,
        targetId,
        ...(resolvedTempGroup !== undefined ? { tempGroupCode: resolvedTempGroup } : {}),
        path: filePath,
        ...(fileName !== undefined ? { fileName } : {}),
        ...(folderId !== undefined ? { folderId } : {}),
      });
      return {
        ...outcome,
        sent: outcome.ok,
        path: filePath,
        note: outcome.fastUpload
          ? '服务端已按 md5 持有该文件，本次为秒传（未上传字节）。'
          : '本次为真实上传（字节已上传）。',
      };
    },
  }),

  tool({
    name: 'send_rich_message',
    description:
      '给群聊或私聊发送【任意元素组合】的消息（表情/商城表情/引用/@/markdown/XML 卡片/JSON(Ark) 卡片/合并转发卡片/互动表情）。' +
      '文本、图片、语音、视频用更省事的 send_text_message / send_media_message，本工具是其余类型的入口。' +
      '⚠️ 真实发送，不能撤回；需要 QQ 在线。' +
      '\n【elements 写法】JSON 数组文本，每项必须有 kind：' +
      '\n  {"kind":"text","textContent":"你好"}' +
      '\n  {"kind":"at","atTargetUin":123456} / {"kind":"at","atTargetUid":"u_xxx"} / {"kind":"at","all":true}' +
      '\n  {"kind":"face","faceId":178} 经典小黄脸；普通动态表情 {"kind":"face","faceId":324,"smallFace":true}；' +
      '超级/动态表情需目录信息 {"kind":"face","faceId":358,"superSticker":{"packId":"1","stickerId":"33"}}' +
      '\n  {"kind":"mface","marketEmoticonId":"<32位hex>","emojiPackId":123}（商城贴纸，id 从收消息的元素里拿）' +
      '\n  {"kind":"reply","origMsgSeq":123,"origSenderUin":456}' +
      '　⚠️ 引用指针 origMsgSeq 群聊填群内 seq、**私聊填被引用消息的 clientSeq**（列 40005，' +
      'get_messages 开 includeIds=true 会给）；私聊填会话级 msgSeq 会定位不到原消息' +
      '\n  {"kind":"markdown","markdownContent":"**加粗**"}　{"kind":"xml","xmlContent":"<msg ...>"}　{"kind":"ark","arkData":"{...}"}' +
      '\n  {"kind":"forward","resId":"<已有长消息的 resid>"}' +
      '\n  {"kind":"pokeEmoji","pokeId":3,"combo":1}（戳一戳互动表情：pokeId 0~6、combo 0~3，群聊/私聊都能发）' +
      '\n  {"kind":"emojiBounce","faceId":182,"count":10,"name":"笑哭"}（表情弹射：表情「弹进」聊天窗口；' +
      'faceId 是小黄脸 id，count 是弹射个数，name 不带斜杠。真机验证可用）' +
      '\n  {"kind":"raw","elem":{...}} 逃生舱；媒体也可写 {"kind":"image","source":"/绝对/路径.jpg"}（需 uid）' +
      '\n  语音变声：{"kind":"record","source":"/绝对/路径.wav","voiceChanged":true}（缺省 false=原声）' +
      '\n【带装扮】聊天字体默认跟随 QQ 账号当前设置；dressBubbleId / dressFontId / dressWidgetId 仅为实验参数，不支持任意字体选择。' +
      '\n【结果怎么看】ok=false 就是没发出去；元素写错会在发送前报错（不会发半条）。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊，group=群聊'),
      targetId: z.string().min(1).describe('群号（群聊）或 QQ 号 / uid（私聊）'),
      tempGroupCode: tempGroupCodeField,
      elements: z
        .string()
        .min(2)
        .describe('元素数组的 JSON 文本，如 [{"kind":"markdown","markdownContent":"hi"}]'),
      ...dressInputShape,
    }),
    run: async ({ peerType, targetId, tempGroupCode, elements, ...dressArgs }) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(elements);
      } catch (error) {
        throw new Error(
          `elements 不是合法 JSON：${error instanceof Error ? error.message : String(error)}。` +
            '注意要传 JSON 文本（键名用双引号），例如 [{"kind":"face","faceId":178}]。',
        );
      }
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error('elements 必须是至少一个元素的 JSON 数组。');
      }
      parsed.forEach((item, index) => {
        if (
          !item ||
          typeof item !== 'object' ||
          typeof (item as { kind?: unknown }).kind !== 'string'
        ) {
          throw new Error(`elements[${index}] 缺少 kind 字段（每项都要有 kind，见工具说明）。`);
        }
      });
      onlinePid(); // 同 send_text_message：离线/完全离线模式先报可读错误
      const svc = services();
      const resolvedTempGroup = await resolveMcpTempGroupCode(
        svc,
        peerType,
        targetId,
        tempGroupCode,
      );
      const dress = dressFromArgs(dressArgs);
      const outcome = await svc.messageSend.sendElements({
        peerType,
        targetId,
        ...(resolvedTempGroup !== undefined ? { tempGroupCode: resolvedTempGroup } : {}),
        elements: parsed as unknown as SendElement[],
        ...(dress ? { dress } : {}),
      });
      return { ...outcome, sent: outcome.ok, elementCount: parsed.length };
    },
  }),

  // ── 轻互动（真实副作用）：戳一戳 / 贴表情回应 ────────────────────────
  // 都是 OIDB 包（不是消息），与发送工具一样受宿主的任意权限检查保护。

  tool({
    name: 'send_forward_message',
    description:
      '【发合并转发 / 聊天记录】—— 把若干条消息打包成一张「聊天记录」卡片发给群聊或私聊。' +
      '协议实现是 SsoSendLongMsg（不是普通发消息）：先上传内容拿 resId，再发承载它的卡片，两步都由本工具完成。' +
      '⚠️ 真实发送，不能撤回；需要该账号 QQ 在线（节点含图片/语音/视频时还要有对方 uid 才能上传）。' +
      '\n【nodes 怎么写】JSON 数组文本，每项是一个节点：' +
      '\n  {"userUin":123456,"nickname":"张三","elements":[{"kind":"text","textContent":"你好"}],"time":1700000000}' +
      '\n  elements 与 send_rich_message 完全一样（text / at / face / mface / image / record / video / ark / xml / markdown / forward …），' +
      '也可以把别处拿到的元素原样塞进来。userUin / nickname / time 都可选（缺省=自己、QQ 号、当前时间）。' +
      '\n【嵌套转发】节点加 "innerForward":[ ...同结构的节点... ] 就是「转发里再转发」，会自动 piggyback，收端只拉一次就能展开整棵树（最多 8 层）。' +
      '\n【节点装扮】节点可选 "dress"：bubbleId / widgetId 直接写 itemId；字体给**原始 wire 值**——' +
      '"fontId1Raw"(→tag 56) 与 "fontId2Raw"(→tag 15) 原样透传，即 40801 的 41525 / 41531。' +
      '⚠️ 从已有消息透传时**不要**用 "fontId"/"fontId2"（那是「真实 itemId → 自动字节交换」的便利通道）：' +
      '41531 的低 16 位是交换过的 itemId、bit 16 是标志位，反推会把它丢掉（真机 41531=116182 原样就是 tag 15）。' +
      '注意：普通实时消息实测服务端不采信客户端自报装扮；长消息是把字节原样存下来的，这条路径更可能保住，但尚未真机验证。' +
      '\n【结果怎么看】ok=true 才算发出去；返回 resId（长消息 id）与 levels（层数）。' +
      'ok=false 时看 card.result / card.errMsg：内容可能已上传成功但卡片没发出去，重发即可。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊，group=群聊'),
      targetId: z.string().min(1).describe('群号（群聊）或 QQ 号 / uid（私聊）'),
      tempGroupCode: tempGroupCodeField,
      nodes: z
        .string()
        .min(2)
        .describe(
          '节点数组的 JSON 文本，如 [{"userUin":123,"nickname":"张三","elements":[{"kind":"text","textContent":"hi"}]}]',
        ),
    }),
    run: async ({ peerType, targetId, tempGroupCode, nodes }) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(nodes);
      } catch (error) {
        throw new Error(
          `nodes 不是合法 JSON：${error instanceof Error ? error.message : String(error)}。` +
            '要传 JSON 文本（键名双引号），例如 [{"elements":[{"kind":"text","textContent":"hi"}]}]。',
        );
      }
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error('nodes 必须是至少一个节点的 JSON 数组。');
      }
      parsed.forEach((item, index) => {
        const node = item as { elements?: unknown; innerForward?: unknown } | null;
        if (!node || typeof node !== 'object') {
          throw new Error(`nodes[${index}] 必须是对象（节点）。`);
        }
        if (!Array.isArray(node.elements) && !Array.isArray(node.innerForward)) {
          throw new Error(
            `nodes[${index}] 缺少 elements（内容元素）或 innerForward（嵌套转发），见工具说明。`,
          );
        }
      });
      onlinePid(); // 同其它发送工具：离线 / 完全离线模式先报可读错误
      const svc = services();
      const resolvedTempGroup = await resolveMcpTempGroupCode(
        svc,
        peerType,
        targetId,
        tempGroupCode,
      );
      const outcome = await svc.messageSend.sendForward({
        peerType,
        targetId,
        ...(resolvedTempGroup !== undefined ? { tempGroupCode: resolvedTempGroup } : {}),
        nodes: parsed as never,
      });
      return { ...outcome, sent: outcome.ok };
    },
  }),

  tool({
    name: 'send_poke',
    description:
      '【戳一戳】（OIDB 0xED3_1）—— 群聊里戳某个成员，或私聊戳对方，会在会话里留下一条「戳一戳」灰条。' +
      '⚠️ 真实发送，不能撤回；需要该账号 QQ 在线。' +
      '\n【和互动表情的区别】互动表情用 send_rich_message 发 {"kind":"pokeEmoji","pokeId":1}；' +
      '本工具发送的是「戳一戳」灰条，不是表情消息。' +
      '\n【目标怎么写】peerType=group 时 targetId 传群号，targetUin 传被戳成员 QQ 号（不传 = 戳群）；' +
      'peerType=c2c 时 targetId 传对方 QQ 号或 uid（不传 targetUin = 戳对方）。' +
      '\n【结果怎么看】成功没有回执内容（服务端回空 ack）；失败会抛错误。' +
      '\n⚠️ 尚未真机验证（协议字段与 SnowLuma / Lagrange / NapCat 三边一致，但没在真机上发过）。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊，group=群聊'),
      targetId: z.string().min(1).describe('群号（group）或 QQ 号 / uid（c2c）'),
      targetUin: z.string().optional().describe('被戳成员 QQ 号（仅群聊有意义；不给则戳群本身）'),
    }),
    run: async ({ peerType, targetId, targetUin }) => {
      onlinePid(); // 需要在线且已注入的 QQ
      await services().interaction.sendPoke({
        peerType,
        targetId,
        ...(targetUin !== undefined ? { targetUin } : {}),
      });
      return {
        ok: true,
        peerType,
        targetId,
        ...(targetUin ? { targetUin } : {}),
        hint: '戳一戳已发出（服务端只回空 ack，无法从回执确认对方是否收到）。',
      };
    },
  }),

  tool({
    name: 'recall_message',
    description:
      '撤回一条私聊或群聊消息（群聊走 SsoGroupRecallMsg，私聊走 SsoC2CRecallMsg；权限如 2 分钟窗口或群主/管理员越级由 QQ 服务端判定）。' +
      '⚠️ 真实撤回操作，不可恢复；需要该账号 QQ 在线且已注入。' +
      '支持直接传 msgId（自动从本地消息表或缓存补全 sequence/random/timestamp/clientSequence），或显式传 sequence（可选附带 random/timestamp/clientSequence）。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('会话类型：c2c=私聊，group=群聊'),
      conv: z.string().min(1).describe('群号（群聊）或对方 uid / QQ 号（私聊）'),
      msgId: z
        .string()
        .min(1)
        .optional()
        .describe(
          '目标消息 msgId（推荐，传入后自动解析 sequence/random/timestamp/clientSequence）',
        ),
      sequence: z
        .number()
        .int()
        .safe()
        .positive()
        .optional()
        .describe('目标消息序号 msgSeq（与 msgId 二选一，也可与 msgId 一同提供）'),
      random: z.number().int().nonnegative().optional().describe('可选消息随机数 random'),
      timestamp: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('可选发送时间戳（秒，私聊撤回需要）'),
      clientSequence: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('可选发送方本地 clientSeq（私聊撤回需要）'),
    }),
    run: async ({ kind, conv, msgId, sequence, random, timestamp, clientSequence }) => {
      if (!msgId && sequence === undefined) {
        throw new Error('请至少提供 msgId 或 sequence 之一来定位要撤回的消息。');
      }
      onlinePid();
      const svc = services();
      const session = getAppContext().account;
      const resolvedConv = await resolveConv(svc, kind, conv);

      let resolvedSeq = sequence;
      let resolvedRandom = random;
      let resolvedTimestamp = timestamp;
      let resolvedClientSeq = clientSequence;

      const extractMeta = (row: {
        msgSeq?: bigint | string;
        msgRandom?: bigint | string;
        sendTime?: bigint | string;
        clientSeq?: bigint | string;
      }) => {
        if (resolvedSeq === undefined && row.msgSeq !== undefined) {
          const seqNum = Number(row.msgSeq);
          if (Number.isSafeInteger(seqNum) && seqNum > 0) resolvedSeq = seqNum;
        }
        if (resolvedRandom === undefined && row.msgRandom !== undefined) {
          const rndNum = Number(row.msgRandom);
          if (Number.isSafeInteger(rndNum) && rndNum >= 0) resolvedRandom = rndNum;
        }
        if (resolvedTimestamp === undefined && row.sendTime !== undefined) {
          const tsNum = Number(row.sendTime);
          if (Number.isSafeInteger(tsNum) && tsNum >= 0) resolvedTimestamp = tsNum;
        }
        if (resolvedClientSeq === undefined && row.clientSeq !== undefined) {
          const cseqNum = Number(row.clientSeq);
          if (Number.isSafeInteger(cseqNum) && cseqNum >= 0) resolvedClientSeq = cseqNum;
        }
      };

      if (msgId) {
        const id = safeBigint(msgId);
        if (id === null) throw new Error(`msgId 无效：${msgId}（应为数字字符串）`);
        const local =
          kind === 'group'
            ? await svc.msgs.getGroupMessageById(resolvedConv, id)
            : await svc.msgs.getC2cMessageById(resolvedConv, id);
        const localConv =
          local && ('targetGroupCode' in local ? local.targetGroupCode : local.targetUid);
        if (local && localConv === resolvedConv) {
          extractMeta(local as Parameters<typeof extractMeta>[0]);
        } else {
          const cached = await svc.gapHistory.findByMsgId(msgId);
          if (cached && cached.kind === kind && cached.conv === resolvedConv) {
            extractMeta(cached as Parameters<typeof extractMeta>[0]);
          }
        }
      } else if (
        resolvedSeq !== undefined &&
        (resolvedRandom === undefined ||
          (kind === 'c2c' && (resolvedTimestamp === undefined || resolvedClientSeq === undefined)))
      ) {
        const matches =
          kind === 'group'
            ? await svc.msgs.getGroupMessagesBySeq(resolvedConv, BigInt(resolvedSeq))
            : await svc.msgs.getC2cMessagesBySeq(resolvedConv, BigInt(resolvedSeq));
        if (matches.length === 1) {
          extractMeta(matches[0] as Parameters<typeof extractMeta>[0]);
        }
      }

      if (resolvedSeq === undefined) {
        throw new Error(
          '未能从本地消息或参数中解析出有效 sequence，请先确认 msgId 或显式传入 sequence。',
        );
      }

      const params = {
        kind,
        conv: resolvedConv,
        sequence: resolvedSeq,
        ...(resolvedRandom !== undefined ? { random: resolvedRandom } : {}),
        ...(resolvedTimestamp !== undefined ? { timestamp: resolvedTimestamp } : {}),
        ...(resolvedClientSeq !== undefined ? { clientSequence: resolvedClientSeq } : {}),
      };

      const send = () => {
        if (getAppContext().services !== svc || getAppContext().account !== session) {
          throw new Error('账号或数据源已切换，已停止撤回。');
        }
        return svc.groupModeration.recallMessage(params);
      };

      if (svc.antiRecall.protects(kind, resolvedConv)) {
        await svc.gapHistory.withSelfRecallProtection(params, send);
      } else {
        await send();
      }

      return {
        ok: true,
        recalled: true,
        kind,
        conv: resolvedConv,
        ...(msgId ? { msgId } : {}),
        sequence: resolvedSeq,
        ...(resolvedRandom !== undefined ? { random: resolvedRandom } : {}),
        hint: '服务端已受理撤回请求。',
      };
    },
  }),

  tool({
    name: 'set_message_reaction',
    description:
      '【贴表情回应 / 撤回】给某条**群消息**贴一个表情回应，或撤回自己贴过的回应（OIDB 0x9082_1 / 0x9082_2）。' +
      '⚠️ 真实操作：会改变群里那条消息上的表情回应，不能通过本工具撤销（只能再用 set=false 撤回自己的）。需要在线 QQ。' +
      '\n【怎么定位消息】groupId 传群号，sequence 传该消息的 msgSeq —— ' +
      'get_messages / get_messages_by_date 开 includeIds=true 会带 msgSeq，get_message_details 也返回 msgSeq。' +
      '\n【表情怎么写】code 传表情 id：1–3 位是 QQ 小黄脸 id（如 76、124），更长的是 Unicode 码点（如 128516 = 😄）；' +
      '客户端按长度自动分 type，不用手填。' +
      '\n【set】true = 贴（缺省），false = 撤回自己贴的同一个表情。' +
      '\n【已知缺口】只做了设置/撤回：查某个表情的回应人列表（0x9083_1）与常用表情目录（0x9084_1）没接。' +
      '想知道某条消息当前有哪些回应，读 get_message_details 返回的 reactions[]（来自本地库 40062 列）。' +
      '\n⚠️ 尚未真机验证。',
    input: z.object({
      groupId: z.string().min(1).describe('群号（纯数字）'),
      sequence: z.number().int().positive().describe('目标消息的 msgSeq'),
      code: z
        .string()
        .min(1)
        .describe('表情 id：1–3 位小黄脸 id（如 76），或 Unicode 码点（如 128516）'),
      set: z.boolean().default(true).describe('true=贴表情，false=撤回自己的回应'),
    }),
    run: async ({ groupId, sequence, code, set }) => {
      onlinePid();
      await services().interaction.setMessageReaction({ groupId, sequence, code, isSet: set });
      return {
        ok: true,
        groupId,
        sequence,
        code,
        set,
        hint: set
          ? '表情回应已发出（要确认是否生效可再看 get_message_details 的 reactions[]）。'
          : '已撤回自己在该消息上贴的这个表情。',
      };
    },
  }),

  // ── Web CGI 查询类 ──────────────────────────────────────────────────

  tool({
    name: 'get_group_honor',
    description:
      '查询某个群的【群荣誉榜单】（qun.qq.com 荣誉页）：type=talkative 龙王/群聊之火, performer 群聊炽焰, legend 群聊传说, emotion 快乐源泉。' +
      '返回每名：uin、nickname、desc 荣誉描述。在线档位走 OIDB，低档位需开启 pt_login 凭据选项。',
    input: z.object({
      groupCode: z.string().min(1).describe('群号（纯数字，find_contact 可解析群名）'),
      type: z
        .enum(['talkative', 'performer', 'legend', 'emotion'])
        .default('talkative')
        .describe('荣誉类型'),
    }),
    run: async ({ groupCode, type }) => {
      const map = {
        talkative: HonorType.Talkative,
        performer: HonorType.Performer,
        legend: HonorType.Legend,
        emotion: HonorType.Emotion,
      } as const;
      const list = await services().webQuery.getHonorList(groupCode.trim(), map[type]);
      return {
        ok: true,
        groupCode,
        type,
        count: list.length,
        members: list.map((m) => ({
          uin: m.uin !== null ? String(m.uin) : null,
          nickname: m.nickname,
          desc: m.description,
        })),
        ...(list.length === 0 ? { hint: '榜单为空（该群暂无此荣誉数据，或无查看权限）。' } : {}),
      };
    },
  }),

  tool({
    name: 'get_group_albums',
    description:
      '列出某个群的【相册列表】（qzone cgi）：相册 id、名称、照片数、封面、描述、创建/更新时间。' +
      '相册 id 传给 get_group_album_photos 看内容。complete=false 表示仅取得部分相册。' +
      '需要在线 QQ；读取失败会返回工具错误，不按空相册列表处理。',
    input: z.object({
      groupId: z.string().min(1).describe('群号（纯数字）'),
    }),
    run: async ({ groupId }) => {
      const { albums, complete } = await services().webQuery.getGroupAlbumListing(groupId.trim());
      return {
        ok: true,
        groupId,
        complete,
        count: albums.length,
        albums: albums.map((a) => ({
          id: a.id,
          title: a.title,
          photoCount: a.photoCount,
          ...(a.coverUrl ? { coverUrl: a.coverUrl } : {}),
          ...(a.desc.trim() ? { desc: a.desc } : {}),
          createTime: a.createTime,
          updateTime: a.updateTime,
        })),
        ...(albums.length === 0 ? { hint: '该群没有返回可查看的相册。' } : {}),
      };
    },
  }),

  tool({
    name: 'list_group_files',
    description:
      '在线读取指定群某一层的文件和子文件夹，不递归。先用 find_contact 核对群号；不传 folderId 从根目录开始。' +
      '子目录传 folders[].folderId，续页传 nextOffset。返回 fileId 可与群文件搜索结果对应。',
    input: z.object({
      groupCode: groupResourceCode.describe('准确群号'),
      folderId: z.string().min(1).max(4096).default('/'),
      offset: z.number().int().min(0).max(100_000).default(0),
    }),
    run: async ({ groupCode, folderId, offset }) => {
      const { account, check } = accountReadScope(true);
      const pageSize = 50;
      const { files, folders, isEnd } = await account.groupFile.listPage(
        Number(groupCode),
        folderId,
        offset,
        pageSize,
      );
      check();
      account.contentSearch?.remember(
        files.map((file) => ({
          target: { kind: 'groupFile' as const, groupCode, folderId, fileId: file.fileId },
          title: file.fileName,
          content: file.uploaderName,
          sourceName: `群 ${groupCode} · ${folderId === '/' ? '根目录' : folderId}`,
          time: file.uploadedTime,
        })),
      );
      const nextOffset = isEnd || files.length + folders.length === 0 ? null : offset + pageSize;
      return { groupCode, folderId, files, folders, nextOffset, hasMore: nextOffset !== null };
    },
  }),

  tool({
    name: 'get_group_album_photos',
    description:
      '在线读取指定群相册的一页照片和视频。groupId 与 get_group_albums 相同，albumId 取 albums[].id。' +
      '有下一页时，把 nextCursor 原样传给 cursor。',
    input: z.object({
      groupId: groupResourceCode.describe('准确群号'),
      albumId: z.string().min(1).max(4096),
      cursor: z.string().max(16384).default(''),
    }),
    run: async ({ groupId, albumId, cursor }) => {
      const { account, check } = accountReadScope(true);
      const page = await account.groupAlbumMedia.getMediaList(groupId, albumId, cursor);
      check();
      const nextCursor = nextAlbumMediaCursor(page);
      if (nextCursor && nextCursor === cursor)
        throw new Error('群相册返回了重复游标，无法继续翻页');
      return {
        groupId,
        albumId: page.albumId,
        albumName: page.albumName,
        media: page.mediaList.map(({ image, video, ...media }) => ({
          ...media,
          image: image && {
            id: image.lloc || image.sloc,
            name: image.name,
            preview: image.defaultUrl ?? image.photoUrls.find((photo) => photo.url)?.url ?? null,
          },
          video: video && {
            id: video.id,
            width: video.width,
            height: video.height,
            durationSeconds: video.videoTime,
            url: video.url,
          },
        })),
        nextCursor,
        hasMore: nextCursor !== null,
      };
    },
  }),

  tool({
    name: 'get_qzone_profile',
    description:
      '读取某个 QQ 号的【QQ 空间资料】：说说列表（get_emotion_list，pos+num 稳定深翻）或相册列表。' +
      'mode=msgs 返回说说（内容/时间/图片/视频/评论数），mode=albums 返回相册。需要在线 QQ。',
    input: z.object({
      targetUin: z.string().min(1).describe('目标 QQ 号（纯数字；不传查自己）').optional(),
      mode: z.enum(['msgs', 'albums']).default('msgs').describe('msgs=说说列表, albums=相册列表'),
      pos: z.number().int().min(0).default(0).describe('说说翻页偏移（mode=msgs）'),
      num: z.number().int().min(1).max(50).default(10).describe('说说条数上限（mode=msgs）'),
    }),
    run: async ({ targetUin, mode, pos, num }) => {
      const svc = services().webQuery;
      const uin = (targetUin ?? currentUin()).trim();
      if (mode === 'albums') {
        const albums = await svc.getQzoneAlbums(uin);
        return {
          ok: true,
          targetUin: uin,
          mode,
          count: albums.length,
          albums: albums.map((a) => ({
            id: a.id,
            name: a.name,
            mediaCount: a.mediaCount,
            ...(a.coverUrl ? { coverUrl: a.coverUrl } : {}),
            createTime: a.createTime ? fmtTime(BigInt(a.createTime)) : '',
          })),
        };
      }
      const result = await svc.getQzoneMsgList(uin, pos, num);
      return {
        ok: true,
        targetUin: uin,
        mode,
        total: result.total,
        count: result.list.length,
        ...(pos + result.list.length < result.total ? { nextPos: pos + result.list.length } : {}),
        list: result.list.map((e) => ({
          tid: e.tid,
          time: fmtTime(BigInt(e.time)),
          content: e.content,
          commentNum: e.commentNum,
          ...(e.isPrivate ? { isPrivate: true } : {}),
          ...(e.images.length ? { images: e.images } : {}),
          ...(e.videos.length
            ? {
                videos: e.videos.map((v) => ({
                  coverUrl: v.coverUrl,
                  videoUrl: v.videoUrl,
                  duration: v.duration,
                })),
              }
            : {}),
        })),
      };
    },
  }),

  tool({
    name: 'get_friend_dress',
    description:
      '查询某个用户【正在使用的个性装扮】：优先走毫秒级 SSO 查询，失败才回退好友装扮 SSR 页。' +
      '返回挂件/名片/浮屏/来电/戳一戳等服务端会解析的类别。' +
      '注意：气泡/字体/头像装扮服务端对他人查询永远回默认款（已剔除），查自己正在用的全部装扮用 get_self_dress。需要在线 QQ。',
    input: z.object({
      targetUin: z.string().min(1).describe('目标 QQ 号（纯数字）'),
    }),
    run: async ({ targetUin }) => {
      const uin = targetUin.trim();
      const svc = services();
      // 与 peerHome 路由同一条优先级：SSO 成功就不用再打 SSR（空数组也认，
      // 那表示对方确实没设可解析的装扮，而不是查询失败）。
      try {
        const using = await svc.peerDress.getUsingDress(uin);
        return {
          ok: true,
          targetUin: using.targetUin,
          source: 'sso' as const,
          items: using.items.map((i) => ({
            kind: dressKind(i.appId),
            name: i.name,
            itemId: i.itemId,
            appId: i.appId,
          })),
          ...(using.items.length === 0 ? { hint: '对方没有可解析到的装扮（或全是默认款）。' } : {}),
        };
      } catch {
        // SSO 不可用，回退 SSR。
      }
      const dress = await svc.webQuery.getFriendDress(uin);
      if (!dress) {
        return {
          ok: false,
          targetUin,
          error: '解析不出装扮数据（对方可能关闭了展示，或票据失效）。',
        };
      }
      return {
        ok: true,
        targetUin: dress.targetUin,
        source: 'ssr' as const,
        isSvip: dress.isSvip,
        items: dress.items.map((i) => ({
          kind: i.kind,
          name: i.name,
          itemId: i.itemId,
          ...(i.price ? { price: i.price } : {}),
        })),
        ...(dress.items.length === 0 ? { hint: '对方没有可解析到的装扮（或全是默认款）。' } : {}),
      };
    },
  }),

  tool({
    name: 'get_self_dress',
    description:
      '查询【本账号正在使用的全部个性装扮】（含查他人拿不到的气泡/字体/头像），返回各类目 itemId 与名称。需要在线 QQ。',
    input: z.object({}),
    run: async () => {
      const dress = await services().webQuery.getSelfDress();
      return {
        ok: true,
        uin: dress.uin,
        items: dress.items.map((i) => ({
          kind: i.kind,
          name: i.name,
          itemId: i.itemId,
          ...(i.hdUrl ? { hdUrl: i.hdUrl } : {}),
        })),
      };
    },
  }),

  tool({
    name: 'get_friend_mutual_mark',
    description:
      '查询我与某个好友之间的【互动标识】（友谊的小船/巨轮、火花、幸运字符等，含每个标识的等级、进度、是否点亮、佩戴状态）。' +
      '传对方 uin。需要在线 QQ。',
    input: z.object({
      targetUin: z.string().min(1).describe('目标好友的 QQ 号（纯数字）'),
    }),
    run: async ({ targetUin }) => {
      const mark = await services().webQuery.getFriendMutualMark(targetUin.trim());
      return {
        ok: true,
        targetUin: mark.targetUin,
        targetNickname: mark.targetNickname,
        totalNum: mark.totalNum,
        lightUpNum: mark.lightUpNum,
        categories: mark.categories.map((c) => ({
          name: c.name,
          lightUpNum: c.lightUpNum,
          totalNum: c.totalNum,
          marks: c.marks.map((m) => ({
            name: m.name,
            symbol: m.symbol,
            level: m.level,
            isLightup: m.isLightup,
            isWearing: m.isWearing,
            count: m.count,
            ...(m.nextLevelName ? { nextLevelName: m.nextLevelName } : {}),
          })),
        })),
      };
    },
  }),

  tool({
    name: 'get_dress_mall',
    description:
      '查询【装扮商城】目录（气泡/字体/挂件）：mode=rank 排行榜（离线可用，走本地静态榜单兜底），mode=search 关键词搜索（必须在线）。' +
      'kind: bubble=气泡, font=字体, widget=挂件。返回每款 itemId、名称、预览图、价格。',
    input: z.object({
      kind: z.enum(['bubble', 'font', 'widget']).describe('装扮类目'),
      mode: z
        .enum(['rank', 'search'])
        .default('rank')
        .describe('rank=排行榜（离线可用）, search=搜索（需在线）'),
      keyword: z.string().default('').describe('搜索关键词（mode=search 时必填）'),
      pageIndex: z.number().int().min(1).default(1).describe('排行榜页码（从 1 起，mode=rank）'),
      pageSize: z.number().int().min(1).max(50).default(20).describe('每页条数'),
    }),
    run: async ({ kind, mode, keyword, pageIndex, pageSize }): Promise<unknown> => {
      requireDevelopmentDressTools();
      const appId =
        kind === 'bubble'
          ? DressAppId.Bubble
          : kind === 'font'
            ? DressAppId.Font
            : DressAppId.Widget;
      const svc = services().webQuery;
      if (mode === 'search') {
        const kw = keyword.trim();
        if (!kw) throw new Error('mode=search 时必须传 keyword。');
        const { items, total } = await svc.searchDress(appId, kw, 0, pageSize);
        return dressMallResult(
          kind,
          'search',
          items,
          total,
          '搜索需要在线 QQ；没有在线实例时会抛错。',
        );
      }
      let items: DressMallItem[];
      let offline = false;
      try {
        items = await svc.getDressRank(appId, pageIndex, pageSize);
      } catch {
        // 离线兜底：读仓库里存的一份静态排行榜原始响应。
        const path = resolveResource('dress', `ranking-${kind}.json`);
        items = path ? normalizeMallItems(JSON.parse(readFileSync(path, 'utf-8'))) : [];
        offline = true;
      }
      return dressMallResult(
        kind,
        'rank',
        items,
        items.length,
        offline
          ? '当前为离线静态榜单（联网排行榜不可用时的兜底），内容可能不是最新。'
          : '在线排行榜。',
      );
    },
  }),

  tool({
    name: 'get_dress_resource_url',
    description:
      '从本地装扮离线索引查某款装扮某个部件的 CDN 下载 URL。' +
      '纯本地查询，不需要在线 QQ。kind: bubble/font/widget；name 部件名如 config.json / static.zip / other.zip / main / fzfont / aio_50.png / xydata.js。' +
      '查不到（bundle 没收录该款）返回 found=false，需要时改走在线换链。',
    input: z.object({
      kind: z.enum(['bubble', 'font', 'widget']).describe('装扮类目'),
      itemId: z.string().min(1).describe('装扮 id（纯数字）'),
      name: z.string().min(1).describe('部件名（如 config.json / static.zip / main / fzfont）'),
    }),
    run: async ({ kind, itemId, name }) => {
      requireDevelopmentDressTools();
      const native = ntHelper();
      const boot = toolContext().bootstrap;
      const store = boot && getDressIndexStore(boot.userConfig.cacheDir('dress_shared'), native);
      const r = store
        ? await store.resolve(native, kind, itemId.trim(), name.trim())
        : native.queryDressResourceUrl(kind, itemId.trim(), name.trim());
      if (!r) {
        return {
          found: false,
          kind,
          itemId,
          name,
          hint: '本地 bundle 没有这个条目（该款不在 QQ 自带资源里，或 name 不对）。',
        };
      }
      return {
        found: true,
        kind,
        itemId,
        name,
        url: r.url,
        bytes: r.size,
      };
    },
  }),

  tool({
    name: 'convert_font',
    description:
      '把 QQ 私有字体格式【FTF 转换成标准 TTF】（nt_helper 内置的 convertFont：识别 FTFH/FTFG 私有表、坐标解码、重组 glyf）。' +
      '输入已是普通 TTF 时会原样拷贝（并删掉 OTS 拒绝的空表）。返回输出文件路径与说明。⚠️ 会写本地文件。',
    input: z.object({
      inputPath: z.string().min(1).describe('输入字体文件绝对路径（.ttf，FTF 或普通 TTF）'),
      outputPath: z.string().min(1).describe('输出 TTF 的绝对路径'),
    }),
    run: async ({ inputPath, outputPath }) => {
      const message = await convertNativeFont(ntHelper(), inputPath.trim(), outputPath.trim());
      return { ok: true, inputPath, outputPath, message };
    },
  }),

  // ── 商城表情 ────────────────────────────────────────────────────────

  tool({
    name: 'search_market_emoji',
    description:
      '搜索【商城表情包目录】（需安装商城表情目录增强包）。' +
      'keyword 对名称/介绍做子串匹配；feeTypes 过滤来源（free/paid/vip/svip）。entries[].id 可作为 packId 传给 get_market_pack_detail。',
    input: z.object({
      keyword: z.string().default('').describe('搜索关键词（名称/介绍子串匹配，空=全部）'),
      feeTypes: z
        .array(z.enum(['free', 'paid', 'vip', 'svip']))
        .default([])
        .describe('来源过滤（空=全部）'),
      limit: z.number().int().min(1).max(200).default(30).describe('每页条数（最多 200）'),
      cursor: z.string().default('').describe('翻页游标（上一页返回的 nextCursor）'),
    }),
    run: async ({ keyword, feeTypes, limit, cursor }) => {
      requireDevelopmentDressTools();
      const page = searchCatalog({
        keyword,
        ...(feeTypes.length ? { feeTypes } : {}),
        limit,
        ...(cursor ? { cursor } : {}),
      });
      if (!page.catalogVersion) throw new Error('请先在「设置 → 应用 → 增强包」下载商城表情目录');
      return {
        total: page.total,
        count: page.entries.length,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        entries: page.entries,
        hint:
          page.entries.length === 0
            ? '没有命中；换个更短的关键词，或放宽 feeTypes。'
            : '把 entries[].id 作为 packId 传给 get_market_pack_detail 查看表情清单。',
      };
    },
  }),

  tool({
    name: 'get_market_pack_detail',
    description:
      '获取一套商城表情包的在线详情。返回名称、介绍、来源和单张表情的 hash、名称、关键词。',
    input: z.object({
      packId: z.string().min(1).describe('表情包 ID（search_market_emoji 返回的 id）'),
    }),
    run: async ({ packId }) => {
      const detail = await services().emoji.getMarketPackDetail(packId.trim());
      if (!detail) {
        return { ok: false, packId, error: '拉不到该表情包的详情（id 不存在或 CDN 不可达）。' };
      }
      return {
        ok: true,
        packId: detail.packId,
        name: detail.name,
        summary: detail.summary,
        feeType: detail.feeType,
        updateTime: detail.updateTime,
        count: detail.count,
        items: detail.items,
      };
    },
  }),

  tool({
    name: 'get_market_pack_key',
    description:
      '破解一套【商城表情包的图片解密密钥】（16 位 ASCII，md5(str(seed)) 前缀）。' +
      '不传 timestamp 时自动恢复（免费包读元数据种子，付费包在 updateTime 附近爆破 TEA 头）；' +
      '手动传 timestamp 则按 md5(str(ts))[:16] 本地派生（不查网络）。解密图片走 get_market_pack_image。',
    input: z.object({
      packId: z.string().min(1).describe('表情包 ID'),
      timestamp: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('手动指定种子时间戳（unix 秒；不传=自动恢复）'),
    }),
    run: async ({ packId, timestamp }) => {
      requireDevelopmentDressTools();
      const key = await services().emoji.getMarketPackKey(
        packId.trim(),
        timestamp && timestamp > 0 ? timestamp : undefined,
      );
      if (!key) {
        return {
          ok: false,
          packId,
          error: '密钥恢复失败（未知表情包 / 爆破窗口耗尽）。可试试手动传 timestamp。',
        };
      }
      return {
        ok: true,
        packId,
        key: key.key,
        timestamp: key.timestamp,
        source: key.source,
        hint: '密钥 = md5(str(timestamp)) 前 16 位；配合 CDN 加密 GIF 走 QQTEA 解密。',
      };
    },
  }),

  tool({
    name: 'get_market_pack_image',
    description:
      '下载并解密一张【商城表情图片】为明文 GIF（CDN 加密流 → packId 密钥 QQTEA 解密 → 本地缓存），返回本地文件路径。' +
      'keyOverride 可透传手动密钥跳过自动恢复。',
    input: z.object({
      packId: z.string().min(1).describe('表情包 ID'),
      hash: z.string().min(6).describe('表情图片 hash（get_market_pack_detail 的 items[].hash）'),
      keyOverride: z.string().optional().describe('手动密钥（16 位；不传=自动恢复）'),
    }),
    run: async ({ packId, hash, keyOverride }) => {
      requireDevelopmentDressTools();
      const path = await services().emoji.getMarketPackImage(
        packId.trim(),
        hash.trim(),
        keyOverride?.trim() || undefined,
      );
      if (!path) {
        return {
          ok: false,
          packId,
          hash,
          error:
            '解密失败（密钥不对或 CDN 不可达）。可先 get_market_pack_key 拿密钥再传 keyOverride。',
        };
      }
      return { ok: true, packId, hash, path, hint: '明文 GIF 已落盘，可用文件工具查看。' };
    },
  }),

  // ── 红包（sso_handle 加密载荷）────────────────────────────────────────────
  // 红包载荷不是 OIDB、也不是 JCE：它是「16B salt + AES-128-CBC」，key/iv 由 salt
  // 现场派生（协议实现与推导见 @weqbot/protocol 的 redbag 与 docs/develop/redbag.md）。
  // 所以喂给 decode_blob 只会得到乱码，必须先走这一层。
  //
  // pack_red_bag 会在服务端建订单，只在助手的任意权限模式开放。

  tool({
    name: 'decode_redbag_packet',
    description:
      '解码 QQ 红包 sso_handle 整包 hex（自动识别上行/下行并按 salt 派生密钥解密载荷），返回 direction、cmd/code、明文 hex 与 protobuf JSON 树；hb_pc_pre_pack 响应额外附二维码 PNG base64 与 token。',
    input: z.object({
      data: z.string().min(1).describe('sso_handle 包的 hex（允许空格 / 冒号 / 0x 前缀）'),
    }),
    run: async ({ data }) => {
      let packet: ReturnType<typeof decodeSsoHandlePacket>;
      try {
        packet = decodeSsoHandlePacket(new Uint8Array(parseInput(data, 'hex')));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: `不是红包 sso_handle 包：${message}`,
          hint: '要传整包的 protobuf 字节（从 msg 日志的 hexdump 粘过来即可），别只给密文那一段；也确认它确实是 sso_handle 那条命令的包。',
        };
      }

      const plain = decodeBlobBytes(packet.plain, 'protobuf');

      // 只有 pre_pack 的响应里有二维码，用带 schema 的解析补上 PNG / token。
      let qrcode: { bytes: number; size?: number; token?: string; pngBase64?: string } | undefined;
      if (packet.direction === 'response') {
        try {
          const parsed = RedBagPrePack.deserialize(packet.plain);
          if (parsed.qrcode) {
            qrcode = {
              bytes: parsed.qrcode.length,
              ...(parsed.qrcodeSize !== undefined ? { size: parsed.qrcodeSize } : {}),
              ...(parsed.qrcodeToken ? { token: parsed.qrcodeToken } : {}),
              pngBase64: Buffer.from(parsed.qrcode).toString('base64'),
            };
          }
        } catch {
          // 不是 pre_pack 响应（字段对不上），保持只给 protobuf 树。
        }
      }

      return {
        ok: true,
        direction: packet.direction,
        ...(packet.cmd ? { cmd: packet.cmd } : {}),
        ...(packet.code !== undefined ? { code: packet.code } : {}),
        ...(packet.message !== undefined ? { message: packet.message } : {}),
        salt: Buffer.from(packet.salt).toString('hex'),
        cipherBytes: packet.body.length,
        plainBytes: packet.plain.length,
        plainHex: Buffer.from(packet.plain).toString('hex'),
        fields: plain.fields,
        ...(plain.names ? { names: plain.names } : {}),
        ...(qrcode ? { qrcode } : {}),
        hint:
          'fields 的键是 protobuf 字段号，嵌套已展开；明文是 protobuf 时 kind=protobuf，否则看 kind=guess 的提示。' +
          '红包 key/iv 每包由 salt 派生，同一段密文离开 salt 解不开（所以别只存密文）。',
      };
    },
  }),

  // 抓包样本（trpc.qqhb.hbpanel.Hongbao.SsoGetToken）：服务端通常返回 9 条中文短句，
  // 无权重字段；口令红包的 f5 直接存这句口令字符串。
  tool({
    name: 'get_red_bag_passwords',
    description:
      '拉取 QQ 服务端返回的口令红包候选口令列表（需 QQ 在线）；发口令红包时可将选定短句传给 pack_red_bag 的 password。',
    externalDescription: '只读拉取 QQ 服务端返回的口令红包候选口令列表（需 QQ 在线）。',
    input: z.object({}),
    run: async () => {
      const pid = onlinePid();
      const passwords = await RedBagPasswordPool.invoke(ntHelper(), pid);
      return {
        ok: true,
        count: passwords.length,
        passwords,
        ...(toolExecutionOptions().externalMcp
          ? {}
          : { hint: '挑一条传给 pack_red_bag 的 password（kind 会自动按口令红包走）。' }),
      };
    },
  }),

  tool({
    name: 'pack_red_bag',
    description:
      '【下单发红包（预打包）】走 PC 端那条 `hb_pc_pre_pack`：先取 tenpay 的 p_skey，再让服务端生成这一个红包的**二维码 + 领取 token**。' +
      '支持 群/私聊 × 普通/口令 × 等额/拼手气（这三种组合的字段映射都已由五份真机抓包定死，见 docs/develop/redbag.md）。' +
      '⚠️ 这一步**不扣钱**——它只是下单出码，真正付款在二维码 / 财付通 H5 里完成；也**不能撤销**（订单已在服务端建好）。需要该账号 QQ 在线。' +
      '\n【参数怎么填】peerType 决定 recvUin 是群号（group）还是好友 QQ 号（c2c）；totalAmount 的单位是**分**（0.03 元传 3）；' +
      'kind=password 时必须给 password（可先 get_red_bag_passwords 挑一条）—— 口令红包的 f5 就是口令本身，且必然是拼手气。' +
      'nickname 默认取本机资料里**你自己**的昵称（请求 f3.8，五份抓包都是它）。' +
      '\n【结果怎么看】ok=true 且带 qrcodePngBase64 才是拿到了码；qrcodeToken 是领取标识。' +
      'ok=false 时看 bizCode / bizMessage 与 hint：服务端拒绝会在那里如实给出，不会假装成功。' +
      '\n请求里那 16 字节 f101 是**请求签名**：服务端会校验，对不上就直接回 66201015 数据检查失败、二维码为空。' +
      '签名由原生产物（nt_helper 的 signRedBagRequest）现算，调用方不用管。',
    input: z.object({
      peerType: z.enum(['c2c', 'group']).describe('c2c=私聊（好友），group=群聊'),
      recvUin: z.string().min(1).describe('领取方：群号（group）或好友 QQ 号（c2c）'),
      totalNum: z.number().int().min(1).max(100).describe('红包个数'),
      totalAmount: z.number().int().min(1).describe('总金额，单位**分**（0.01 元传 1）'),
      kind: z
        .enum(['normal', 'password'])
        .optional()
        .describe('红包类型：normal=普通（默认），password=口令（给了 password 就自动按它走）'),
      split: z
        .enum(['equal', 'lucky'])
        .optional()
        .describe('金额分配：equal=等额，lucky=拼手气；缺省「普通=等额、口令=拼手气」'),
      wishing: z.string().max(60).optional().describe('普通红包的祝福语（缺省不发）'),
      password: z
        .string()
        .max(60)
        .optional()
        .describe('口令红包的口令（可先 get_red_bag_passwords）'),
      nickname: z
        .string()
        .max(60)
        .optional()
        .describe('请求 f3.8：发红包者的昵称（不给就取本机资料里自己的昵称）'),
    }),
    run: async ({
      peerType,
      recvUin,
      totalNum,
      totalAmount,
      kind,
      split,
      wishing,
      password,
      nickname,
    }) => {
      const pid = onlinePid();
      const uin = currentUin();
      const selfNick = (await services().profile.getSelfProfile())?.nick ?? '';
      const result = await prePackRedBag(ntHelper(), pid, {
        uin,
        peerType,
        recvUin,
        totalNum,
        totalAmount,
        ...(kind !== undefined ? { kind } : {}),
        ...(split !== undefined ? { split } : {}),
        ...(wishing !== undefined ? { wishing } : {}),
        ...(password !== undefined ? { password } : {}),
        nickname: nickname ?? selfNick,
      });
      const ok = result.code === '0' && result.bizCode === 0;
      return {
        ok,
        peerType,
        recvUin,
        totalNum,
        totalAmount,
        code: result.code,
        message: result.message,
        bizCode: result.bizCode,
        bizMessage: result.bizMessage,
        ...(result.qrcodeSize !== undefined ? { qrcodeSize: result.qrcodeSize } : {}),
        ...(result.qrcodeToken ? { qrcodeToken: result.qrcodeToken } : {}),
        ...(result.qrcode
          ? { qrcodePngBase64: Buffer.from(result.qrcode).toString('base64') }
          : {}),
        plainHex: Buffer.from(result.plain).toString('hex'),
        hint: ok
          ? '红包订单已建好并拿到二维码：扫码（或把 qrcodePngBase64 拼成 data:image/png;base64,… 展示）后在财付通里付款才真正发出。'
          : '服务端没有给出二维码；bizCode / bizMessage 是它的原始回执，plainHex 是解密后的明文，可交给 decode_redbag_packet 交叉核对。',
      };
    },
  }),

  // ── 红包：查看领取明细 / 抢红包（hb_pc_detail / hb_pc_grab）──────────────
  // 与 pack_red_bag 一样，两个都要「在线且已注入」的 QQ：红包包走 hook 上的
  // sendPacket，tenpay.com 的 p_skey 只是请求体里的一个字段。
  //
  // grab_red_bag 是真实领取，只在助手任意权限模式开放；get_red_bag_detail 是只读查询。

  tool({
    name: 'get_red_bag_detail',
    description:
      '只读查看 QQ 红包领取明细（不领取、不改状态，需 QQ 在线且已注入）。传入 kind、conv 与红包消息 msgId（来自 get_messages/get_messages_by_date 的 includeIds=true）。' +
      '返回总额/已领金额（单位均为分）、总个数、已领人数、祝福语、selfClaim 及完整领取列表。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('c2c=私聊，group=群聊'),
      conv: z.string().min(1).describe('私聊为对方 uid，群聊为群号'),
      msgId: z.string().min(1).describe('红包消息的 msgId（40001，数字字符串）'),
    }),
    run: async ({ kind, conv, msgId }) => {
      const svc = services();
      const pid = onlinePid();
      const target = await resolveRedBagTarget(svc, { msgId, kind, conv });
      const detail = await svc.redbag.detail({ ...target, peerType: kind }, pid);
      return {
        ok: true,
        kind,
        conv,
        msgId,
        note: '金额单位是分（totalAmount / claims[].amount）；时间字段是 unix 秒。',
        ...detail,
      };
    },
  }),

  tool({
    name: 'grab_red_bag',
    description:
      '【抢红包】**真的会领一笔**（PC 端那条 `hb_pc_grab`）：服务端按当前账号记一次领取，成功后返回自己抢到的金额 / 时间。' +
      '⚠️ 这是有副作用的操作，**不能撤销**（要领回的只能是这笔钱本身，没有回滚接口）；自己的红包 / 已领过的红包 / 领完的红包都会被服务端拒绝，' +
      '本条返回 ok=false + 业务错误。' +
      '\n【怎么定位红包】msgId / kind / conv 与 get_red_bag_detail 完全一致；orderId、packetId、领取 token 会自动从消息本体解出。' +
      '\n【建议】先 get_red_bag_detail 看 selfClaim：如果已经有了就别再抢（重复调用会被拒）；自己发的红包也不要抢。' +
      '\n【前置条件】需要该账号 QQ **在线且已注入**（完全离线模式不可用）。' +
      '\n【结果怎么看】ok=true 时 amount（单位分）就是自己领到的钱；ok=false 时 error 是服务端原始原因（如已领完 / 已领过 / 该红包不可领）。',
    input: z.object({
      kind: z.enum(['c2c', 'group']).describe('c2c=私聊，group=群聊'),
      conv: z.string().min(1).describe('私聊为对方 uid，群聊为群号'),
      msgId: z.string().min(1).describe('红包消息的 msgId（40001，数字字符串）'),
    }),
    run: async ({ kind, conv, msgId }) => {
      const svc = services();
      const pid = onlinePid();
      const target = await resolveRedBagTarget(svc, { msgId, kind, conv });
      try {
        const result = await svc.redbag.grab({ ...target, peerType: kind }, pid);
        return {
          ok: true,
          kind,
          conv,
          msgId,
          note: 'amount 单位是分；claimTime 是 unix 秒。',
          ...result,
        };
      } catch (error) {
        return {
          ok: false,
          kind,
          conv,
          msgId,
          error: error instanceof Error ? error.message : String(error),
          hint:
            '服务端拒绝了这个红包（常见原因：自己的红包 / 已经领过 / 已领完 / 已过期 / token 不匹配）。' +
            '可先 get_red_bag_detail 看 selfClaim 与 claimedCount。',
        };
      }
    },
  }),

  // ── 代码沙箱 ─────────────────────────────────────────────────────────────
  // 上面每个工具都是「一次调用、一个结果」的原子能力；凡是需要**批量 / 聚合 / 跨工具**
  // 的活（把上百个群逐个核对、按角色筛人、把几份结果 join 后统计），模型只能一个个
  // 硬调，既慢又容易在参数上反复试错。run_js 把这类活交给一段脚本，它是助手唯一的
  // 「自己算」入口。
  //
  // 脚本仅供内置助手；callTool 仍检查本轮权限快照和当前设置，外部 MCP 不注册。
  tool({
    name: 'run_js',
    assistantOnly: true,
    description:
      '按本轮权限模式执行 JavaScript，用来把「需要自己算」的活一次做完：批量遍历 + 筛选 + 聚合 + 多份结果 join（例如把上百个群逐个核对身份、按角色筛人、把几份统计汇总）。这类活一个个工具零散调用既慢又容易在参数上反复试错，写一段脚本更快更准。' +
      '\n【脚本里有什么】① `callTool(name, args)`：**异步**调用本轮权限允许的工具（外部 MCP 仅在任意权限开放，参数与直接调用那个工具时一致），返回它解析后的结果；② `console.log/info/warn/error`：会被收进返回值的 logs；③ `sleep(ms)`。' +
      '\n【怎么用我】代码支持顶层 await，**必须用 `return` 把结果交出来**；若你习惯先写 `async function main() { … }`，那要写成 `return main()`。脚本在还有调用没 await 完时就结束会被**判失败**（否则会变成一个「看似没查到」的假结果）。写循环批量补查时自己控量：**单个脚本最多调 40 次工具**，超了会当场报错，那就把活拆成多轮对话。' +
      '\n【失败了怎么看】返回值里的 `calls[]` 是每次调用的轨迹，失败那条带 `error` 字段（写明为什么失败，比如参数不合法）；`notes[]` 是给你的提醒。照着 error 改参数重试，别直接放弃或改用别的工具硬堆。' +
      '\n【权限】默认沙箱使用 QuickJS/WASM：没有 require / fs / fetch / process，数据只能经 callTool 进来，工具必须通过宿主权限检查。若用户在助手设置中明确启用任意权限，脚本改为 Node 执行，可使用 require / process / fetch，能读写删除外部文件、执行命令及联网，不再具有隔离。超时不等于已发出的宿主操作已回滚，不要自动重试未知终态操作。超时（默认 ' +
      `${JS_SANDBOX_DEFAULT_TIMEOUT_MS / 1000}s，上限 ${JS_SANDBOX_MAX_TIMEOUT_MS / 1000}s）会被硬中止。` +
      '\n【结果不能代表什么】result 是脚本的返回值、logs 是脚本自己的输出，两者都不等于工具原文；脚本报错只说明这段代码有问题，不代表数据不存在——先看 error 与 calls 再改代码重试。单个工具一次就能查到的，别用沙箱包一层。',
    input: z.object({
      code: z
        .string()
        .min(1)
        .describe(
          'JavaScript 源码：可写顶层 await，用 return 给出结果，用 callTool(name, args) 调其他工具',
        ),
      timeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(JS_SANDBOX_MAX_TIMEOUT_MS)
        .default(JS_SANDBOX_DEFAULT_TIMEOUT_MS)
        .describe('执行超时（毫秒）'),
    }),
    run: async ({ code, timeoutMs }) => {
      const { toolExecutionOptions } = await import('./account_scope');
      const options = toolExecutionOptions();
      return runJsSandbox(
        code,
        (name, args, signal) => runAssistantTool(name, args, { ...options, signal }),
        timeoutMs,
        options,
      );
    },
  }),
];
import { accountImagePort } from '../ai_images';
import { resolveOcrChatImageFile } from '../media_protocol';
