/**
 * 共享 AI 消息水合层 —— 为推荐回复、意图分析、语料提取等 AI 消费侧
 * 从本地 SQLite 40900 缓存（`session.forwardMsgs.listForMessages`）批量补全：
 * 1. 合并转发 / 长消息（`multiMsg` / `structLongMsg`）的真实子消息树；
 * 2. 窗口外引用（`reply`）的完整原消息正文与发言人称呼。
 *
 * 设计约束：
 * - 零网络开销：仅读本地 40900 缓存，毫秒级完成，不拖慢前台交互；
 * - 前缀缓存单调性：单条合并转发的展开上限只依赖该消息自身与固定单包预算，
 *   不随“距最新消息的滑动位置”动态重裁，避免新消息到来打碎 KV Prefix Cache；
 * - 二阶不可信边界：转发子消息保留独立结构与原始发言人，不裸拼进外层正文。
 */

import { deriveModelBudgets } from '@weq/agentlab';
import { decodeElement, type MsgCacheRecord, withFlashPhotoFlag } from '@weq/codec';
import type { ForwardCacheKind } from '@weq/db';
import { formatUnixTime } from '@weq/time';
import {
  suggestionElementsToText,
  type SuggestionElement,
  type SuggestionMessage,
} from './intent_suggestion_prompt';

export interface AiHydrationBudgets {
  /** 合并转发最大递归展开层数（1 = 仅顶层转发，2 = 支持嵌套一层转发）。 */
  forwardMaxDepth: number;
  /** 单个合并转发包最多展开的子消息条数。 */
  forwardMaxMessages: number;
  /** 单个合并转发包的总字符预算（固定单包上限，保障前缀缓存单调）。 */
  forwardCharBudget: number;
  /** 单条转发子消息的正文字符上限。 */
  forwardMessageCharCap: number;
  /** 本轮最多回查的窗口外引用条数（优先最新消息）。 */
  quoteMaxLookups: number;
  /** 单条窗口外引用回查正文的字符上限。 */
  quoteCharBudget: number;
}

export const DEFAULT_AI_HYDRATION_BUDGETS: AiHydrationBudgets = {
  forwardMaxDepth: 2,
  forwardMaxMessages: 20,
  forwardCharBudget: 4000,
  forwardMessageCharCap: 500,
  quoteMaxLookups: 5,
  quoteCharBudget: 800,
};

/** 水合预算与目标模型窗口共用同一套档位，避免各消费侧各自硬编码。 */
export function hydrationBudgetsFromModel(contextWindowTokens?: number): AiHydrationBudgets {
  return deriveModelBudgets(contextWindowTokens).hydration;
}

export interface HydratedForwardAttachment {
  kind: string;
  title?: string;
  messages?: HydratedForwardMessage[];
  truncated?: boolean;
}

export interface HydratedForwardMessage {
  sender?: string;
  sentAt?: string;
  text?: string;
  attachments?: HydratedForwardAttachment[];
}

export interface HydratedForwardResult {
  status: 'expanded' | 'unavailable';
  totalCount?: number;
  messages?: HydratedForwardMessage[];
  truncated?: boolean;
}

export interface HydratedQuoteResult {
  senderName?: string;
  text?: string;
}

export interface RowAiHydration {
  /** 与消息中 `multiMsg` / `structLongMsg` 元素出现顺序一一对应。 */
  forwards?: HydratedForwardResult[];
  /** key 为 `elementsRaw` 中对应 `reply` 元素的下标。 */
  quotes?: Record<number, HydratedQuoteResult>;
}

export interface AiHydrationSummary {
  forwardsExpanded: number;
  forwardsUnavailable: number;
  quotesResolved: number;
  durationMs: number;
}

export interface ForwardCacheReader {
  listForMessages(kind: ForwardCacheKind, msgIds: bigint[]): Promise<Map<bigint, MsgCacheRecord[]>>;
}

interface CacheRecordFields {
  senderUin?: number | bigint;
  senderUid?: string;
  sendTime?: number | bigint;
  sendNick?: string;
  msgType?: number;
  msgSubType?: number;
  elements?: unknown[];
  subMsgs?: MsgCacheRecord[];
}

const MAX_SENDER_NAME_CHARS = 80;

const nonempty = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function truncateText(value: string, max: number): string {
  const text = value.trim();
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, Math.max(0, max));
  const end =
    text.charCodeAt(max - 1) >= 0xd800 && text.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

function formatSentAt(raw: number | bigint | undefined): string | undefined {
  const sec = raw == null ? 0 : Number(raw);
  if (!Number.isFinite(sec) || sec <= 0 || !Number.isFinite(new Date(sec * 1000).getTime())) {
    return undefined;
  }
  return formatUnixTime(sec);
}

function resolveRecordSender(rec: CacheRecordFields): string | undefined {
  const nick = nonempty(rec.sendNick);
  if (nick) return truncateText(nick, MAX_SENDER_NAME_CHARS);
  const uin = rec.senderUin == null ? 0 : Number(rec.senderUin);
  if (Number.isFinite(uin) && uin > 0) return String(uin);
  const uid = nonempty(rec.senderUid);
  if (uid) return truncateText(uid, MAX_SENDER_NAME_CHARS);
  return undefined;
}

function decodeCacheElements(rec: MsgCacheRecord): SuggestionElement[] {
  const raw = (rec as CacheRecordFields).elements;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  try {
    const withFlags = withFlashPhotoFlag(
      raw as never,
      (rec as CacheRecordFields).msgType,
      (rec as CacheRecordFields).msgSubType,
    );
    return withFlags.map((el) => decodeElement(el as never)) as unknown as SuggestionElement[];
  } catch {
    return [];
  }
}

const FORWARD_ATTACHMENT_LABELS: Record<string, string> = {
  pic: 'image',
  mface: 'sticker',
  ptt: 'voice',
  video: 'video',
  bubbleVideo: 'video',
  file: 'file',
  onlineFile: 'file',
  onlineFolder: 'folder',
  ark: 'card',
  markdown: 'card',
  shareLocation: 'location',
  wallet: 'wallet',
  call: 'call',
};

function summarizeInnerAttachments(
  elements: readonly SuggestionElement[],
): HydratedForwardAttachment[] {
  const out: HydratedForwardAttachment[] = [];
  for (const el of elements) {
    const kind = FORWARD_ATTACHMENT_LABELS[el.kind];
    if (!kind) continue;
    const title =
      nonempty(el.fileName) ||
      nonempty(el.pttTranscript) ||
      nonempty(el.shareLocationText) ||
      nonempty(el.markdownTextSummary) ||
      nonempty(el.emojiDesc) ||
      undefined;
    out.push({
      kind,
      ...(title ? { title: truncateText(title, 160) } : {}),
    });
  }
  return out;
}

function parseBigIntId(raw: string): bigint | null {
  try {
    return /^\d+$/.test(raw) ? BigInt(raw) : null;
  } catch {
    return null;
  }
}

function isForwardElement(el: SuggestionElement): boolean {
  return el.kind === 'multiMsg' || el.kind === 'structLongMsg';
}

function hasPrecedingReplyTarget(
  kind: 'c2c' | 'group',
  quote: SuggestionElement,
  preceding: readonly SuggestionMessage[],
): boolean {
  const uinText = (v: unknown) => {
    const t = typeof v === 'bigint' || typeof v === 'number' ? String(v) : nonempty(v);
    return /^[1-9]\d*$/.test(t) ? t : '';
  };
  const sequence = uinText(quote.origMsgSeq);
  const index = uinText(quote.origMsgIndex);
  const uid = nonempty(quote.origSenderUid);
  const uin = uinText(quote.origSenderUin);
  const time = uinText(quote.origMsgTime);
  let matches = 0;
  for (const row of preceding) {
    const seqMatch =
      kind === 'group'
        ? Boolean(sequence && row.msgSeq === sequence)
        : index
          ? row.msgSeq === index
          : Boolean(sequence && (uid || uin || time) && row.clientSeq === sequence);
    if (
      seqMatch &&
      (!uid || row.senderUid === uid) &&
      (!uin || row.senderUin === uin) &&
      (!time || String(row.sendTime) === time) &&
      (kind !== 'c2c' || !sequence || !row.clientSeq || row.clientSeq === sequence)
    ) {
      matches++;
      if (matches > 1) return false;
    }
  }
  return matches === 1;
}

/** 将一条 40900 缓存记录列表按固定预算展开为结构化转发子消息。 */
export function expandForwardRecordsForAi(
  records: readonly MsgCacheRecord[],
  budgets: AiHydrationBudgets = DEFAULT_AI_HYDRATION_BUDGETS,
): HydratedForwardResult {
  if (!Array.isArray(records) || records.length === 0) {
    return { status: 'unavailable' };
  }
  let remainingChars = Math.max(200, budgets.forwardCharBudget);
  let remainingMsgs = Math.max(1, budgets.forwardMaxMessages);
  let truncated = false;

  const walk = (list: readonly MsgCacheRecord[], depth: number): HydratedForwardMessage[] => {
    const out: HydratedForwardMessage[] = [];
    for (const raw of list) {
      if (remainingMsgs <= 0 || remainingChars <= 0) {
        truncated = true;
        break;
      }
      remainingMsgs--;
      const rec = raw as CacheRecordFields;
      const elements = decodeCacheElements(raw);
      const rawText = suggestionElementsToText(elements);
      const textCap = Math.min(budgets.forwardMessageCharCap, remainingChars);
      let text: string | undefined;
      if (rawText) {
        if (rawText.length > textCap) truncated = true;
        text = truncateText(rawText, textCap);
        remainingChars = Math.max(0, remainingChars - text.length);
      }

      const attachments = summarizeInnerAttachments(elements);
      const hasNestedElement = elements.some(isForwardElement);
      const nestedRecords = Array.isArray(rec.subMsgs) ? rec.subMsgs : [];
      if (nestedRecords.length > 0 || hasNestedElement) {
        if (
          nestedRecords.length > 0 &&
          depth < budgets.forwardMaxDepth &&
          remainingMsgs > 0 &&
          remainingChars > 0
        ) {
          const children = walk(nestedRecords, depth + 1);
          attachments.push({
            kind: 'forward',
            ...(children.length ? { messages: children } : {}),
            ...(children.length < nestedRecords.length ? { truncated: true } : {}),
          });
        } else {
          truncated = true;
          attachments.push({ kind: 'forward', truncated: true });
        }
      }

      const sender = resolveRecordSender(rec);
      const sentAt = formatSentAt(rec.sendTime);
      if (sender) remainingChars = Math.max(0, remainingChars - Math.min(20, sender.length));
      if (!text && !attachments.length) continue;
      out.push({
        ...(sender ? { sender } : {}),
        ...(sentAt ? { sentAt } : {}),
        ...(text ? { text } : {}),
        ...(attachments.length ? { attachments } : {}),
      });
    }
    return out;
  };

  const messages = walk(records, 1);
  if (!messages.length) {
    return { status: 'unavailable' };
  }
  return {
    status: 'expanded',
    totalCount: records.length,
    messages,
    ...(truncated || messages.length < records.length ? { truncated: true } : {}),
  };
}

function escapePromptText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderForwardAttachments(attachments: readonly HydratedForwardAttachment[]): string[] {
  const out: string[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === 'forward' && attachment.messages?.length) {
      out.push(
        `<forwarded_messages>\n${renderForwardMessages(attachment.messages)}\n</forwarded_messages>`,
      );
      continue;
    }
    out.push(
      `<attachment kind="${escapePromptText(attachment.kind)}"` +
        `${attachment.title ? ` title="${escapePromptText(attachment.title)}"` : ''}` +
        `${attachment.truncated ? ' truncated="true"' : ''}>` +
        `${attachment.kind === 'forward' ? '[合并转发内容未缓存]' : '[附件]'}</attachment>`,
    );
  }
  return out;
}

function renderForwardMessages(messages: readonly HydratedForwardMessage[]): string {
  return messages
    .map((message) => {
      const parts = [
        ...(message.sender ? [`<sender>${escapePromptText(message.sender)}</sender>`] : []),
        ...(message.sentAt ? [`<time>${escapePromptText(message.sentAt)}</time>`] : []),
        ...(message.text ? [`<text>${escapePromptText(message.text)}</text>`] : []),
        ...renderForwardAttachments(message.attachments ?? []),
      ];
      return `<message>\n${parts.join('\n')}\n</message>`;
    })
    .join('\n');
}

/** 把水合结果渲染为明确的外层正文 + 引用 + 独立转发数据块。 */
export function formatHydratedRowForTextPrompt(
  baseText: string,
  hydration?: RowAiHydration,
): string {
  const blocks: string[] = [];
  const quotes = Object.values(hydration?.quotes ?? {}).filter((quote) => quote.text);
  for (const quote of quotes) {
    blocks.push(
      `<quoted_message${quote.senderName ? ` sender="${escapePromptText(quote.senderName)}"` : ''}>` +
        `${escapePromptText(quote.text!.trim())}</quoted_message>`,
    );
  }
  for (const forward of hydration?.forwards ?? []) {
    if (forward.status === 'expanded' && forward.messages?.length) {
      blocks.push(
        `<forwarded_messages>\n${renderForwardMessages(forward.messages)}\n</forwarded_messages>`,
      );
    } else if (forward.status === 'unavailable') {
      blocks.push('[合并转发（未缓存）]');
    }
  }
  const base = baseText.trim();
  const hasOnlyPlaceholder = !base || /^(\s*(\[回复\]|\[合并转发\]|\[长消息\]))+\s*$/.test(base);
  if (!blocks.length) return base;
  return [hasOnlyPlaceholder ? '' : base, ...blocks].filter(Boolean).join('\n');
}

/**
 * 批量水合一组待送入 AI 的消息：
 * - 对含 `multiMsg` / `structLongMsg` 的消息，读取本地 40900 转发缓存并按固定单包预算展开；
 * - 对窗口外 `reply` 引用，尝试从同批 40900 缓存补全被引用原消息的完整正文与发言人。
 */
export async function hydrateMessagesForAi(
  kind: 'c2c' | 'group',
  rows: readonly SuggestionMessage[],
  reader?: ForwardCacheReader,
  budgets: AiHydrationBudgets = DEFAULT_AI_HYDRATION_BUDGETS,
): Promise<{ hydrations: Map<string, RowAiHydration>; summary: AiHydrationSummary }> {
  const started = performance.now();
  const hydrations = new Map<string, RowAiHydration>();
  let forwardsExpanded = 0;
  let forwardsUnavailable = 0;
  let quotesResolved = 0;

  const forwardRows: Array<{ row: SuggestionMessage; id: bigint; count: number }> = [];
  const quoteCandidates: Array<{ row: SuggestionMessage; id: bigint; replyIndex: number }> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const id = parseBigIntId(row.msgId);
    const forwardCount = row.elementsRaw.filter(isForwardElement).length;
    if (forwardCount > 0) {
      if (id !== null) {
        forwardRows.push({ row, id, count: forwardCount });
      } else {
        hydrations.set(row.msgId, {
          forwards: Array.from({ length: forwardCount }, () => ({ status: 'unavailable' })),
        });
        forwardsUnavailable += forwardCount;
      }
    }
    if (id !== null) {
      const preceding = rows.slice(0, i);
      row.elementsRaw.forEach((el, elIdx) => {
        if (el.kind === 'reply' && !hasPrecedingReplyTarget(kind, el, preceding)) {
          quoteCandidates.push({ row, id, replyIndex: elIdx });
        }
      });
    }
  }

  // 窗口外引用按最新优先受限于 quoteMaxLookups。
  const selectedQuotes =
    budgets.quoteMaxLookups > 0 ? quoteCandidates.slice(-budgets.quoteMaxLookups) : [];
  const lookupIds = new Set<bigint>();
  for (const item of forwardRows) lookupIds.add(item.id);
  for (const item of selectedQuotes) lookupIds.add(item.id);

  let caches = new Map<bigint, MsgCacheRecord[]>();
  if (lookupIds.size > 0 && reader) {
    try {
      caches = await reader.listForMessages(kind, [...lookupIds]);
    } catch {
      caches = new Map();
    }
  }

  for (const item of forwardRows) {
    const records = caches.get(item.id) ?? [];
    const results: HydratedForwardResult[] = [];
    for (let idx = 0; idx < item.count; idx++) {
      // QQ 单条消息通常只挂一个 40900 转发列表；若极端情况出现多个 multiMsg 元素，仅首个消费缓存，其余标 unavailable。
      const result =
        idx === 0 && records.length > 0
          ? expandForwardRecordsForAi(records, budgets)
          : { status: 'unavailable' as const };
      if (result.status === 'expanded') forwardsExpanded++;
      else forwardsUnavailable++;
      results.push(result);
    }
    const existing = hydrations.get(item.row.msgId) ?? {};
    existing.forwards = results;
    hydrations.set(item.row.msgId, existing);
  }

  for (const item of selectedQuotes) {
    const records = caches.get(item.id);
    if (records?.length !== 1) continue;
    const rec = records[0]!;
    const elements = decodeCacheElements(rec);
    const rawText = suggestionElementsToText(elements);
    const innerAttachments = summarizeInnerAttachments(elements);
    const attachmentSummary = innerAttachments.length
      ? innerAttachments.map((a) => (a.title ? `[${a.kind}:${a.title}]` : `[${a.kind}]`)).join(' ')
      : '';
    const combined = [rawText, attachmentSummary].filter(Boolean).join(' ').trim();
    const senderName = resolveRecordSender(rec as CacheRecordFields);
    if (!combined && !senderName) continue;
    const existing = hydrations.get(item.row.msgId) ?? {};
    existing.quotes = existing.quotes ?? {};
    existing.quotes[item.replyIndex] = {
      ...(senderName ? { senderName } : {}),
      ...(combined ? { text: truncateText(combined, budgets.quoteCharBudget) } : {}),
    };
    hydrations.set(item.row.msgId, existing);
    quotesResolved++;
  }

  return {
    hydrations,
    summary: {
      forwardsExpanded,
      forwardsUnavailable,
      quotesResolved,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    },
  };
}
