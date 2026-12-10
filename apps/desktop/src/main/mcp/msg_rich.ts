/**
 * Rich-message helpers for the AI tool registry.
 *
 * The old `flattenElements` in tools.ts treated everything as a coarse
 * bracket label, which hid exactly the parts users ask about (quoted replies,
 * markdown bodies, gray-tips, QQ 动态, voice transcripts …). WeQ's export
 * pipeline already knows how to render every element kind into plain text
 * (`elementToText` / `elementsToText`), so this module reuses that as the
 * single source of truth and adds the extras the exporter deliberately drops:
 * stored voice transcripts and on-disk media resolution.
 */

import { POKE_DETAILED_ID, parsePokeParties } from '@weq/codec';
import {
  elementToText,
  elementsToText,
  ocrCacheKey,
  type OcrCacheFrameVariant,
  type OcrCacheTextHit,
  type RenderElement,
} from '@weq/service';
import type { FileType } from '@weq/service';
import {
  giftArkDetail,
  giftArkSummary,
  parseArkData,
  resolveArkCard,
  resolveGiftArk,
} from '@weq/service/ark-cards';

export interface OcrCacheReader {
  getText(key: string): Promise<OcrCacheTextHit | null>;
}

/** The surface of FileSearchService the helpers need (avoids service import
 *  cycles and keeps this module usable in tests with a stub). */
export interface MediaLocator {
  findFile(
    timestamp: number,
    filename: string,
    type: FileType,
  ): Promise<{
    source: string | null;
    thumb: string | null;
  }>;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Truncate long payload strings for model output while saying they were cut. */
function snippet(s: string, max = 4000): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…（已截断，原文 ${s.length} 字）`;
}

export function picOcrCacheKey(el: RenderElement): string | null {
  if (el.type !== 'pic') return null;
  return ocrCacheKey(el.data.md5) ?? ocrCacheKey(el.data.fileName);
}

function formatOcrPreview(text: string, max = 180): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max)}…（共 ${normalized.length} 字）`;
}

export async function elementToAiTextWithOcr(
  el: RenderElement,
  ocrCache?: OcrCacheReader | null,
): Promise<string> {
  if (el.type === 'pic' && ocrCache) {
    const key = picOcrCacheKey(el);
    if (key) {
      const hit = await ocrCache.getText(key).catch(() => null);
      const preview = hit ? formatOcrPreview(hit.text) : '';
      if (preview) {
        const base = elementToText(el);
        if (base.startsWith('[') && base.endsWith(']')) {
          return `${base.slice(0, -1)} | OCR: ${preview}]`;
        }
        return `${base} [OCR: ${preview}]`;
      }
    }
  }
  return elementToAiText(el);
}

function isPokeElement(
  el: RenderElement,
): el is Extract<RenderElement, { type: 'grayTipPoke' | 'grayTipXml' }> {
  return (
    el.type === 'grayTipPoke' || (el.type === 'grayTipXml' && el.data.detailId === POKE_DETAILED_ID)
  );
}

interface ArkSummary {
  text: string;
  app?: string;
  prompt?: string;
  source?: string;
  title?: string;
  desc?: string;
  summary?: string;
  jump?: string;
  gift?: Record<string, unknown>;
}

function compactText(value: string, max = 160): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}…`;
}

function summarizeArk(raw: unknown): ArkSummary | null {
  const ark = parseArkData(raw);
  if (!ark) return null;
  const app = str(ark.app).trim() || undefined;
  const prompt = compactText(str(ark.prompt), 120) || undefined;
  const gift = resolveGiftArk(ark);
  if (gift) {
    const giftText = [giftArkSummary(gift), giftArkDetail(gift)].filter(Boolean).join(' ');
    return {
      text: giftText || '[礼物]',
      ...(app ? { app } : {}),
      ...(prompt ? { prompt } : {}),
      gift:
        gift.kind === 'direct'
          ? { kind: gift.kind, name: gift.name, ...(gift.message ? { message: gift.message } : {}) }
          : {
              kind: gift.kind,
              name: gift.name,
              ...(gift.recipient ? { recipient: gift.recipient } : {}),
              ...(gift.count !== undefined ? { count: gift.count } : {}),
              allMembers: gift.allMembers,
            },
    };
  }
  const resolved = app && ark.meta ? resolveArkCard(app, ark.meta) : null;
  const firstMeta = ark.meta
    ? Object.values(ark.meta).find((v) => v && typeof v === 'object')
    : undefined;
  const metaStr = (key: string): string =>
    firstMeta && typeof firstMeta[key] === 'string' ? firstMeta[key].trim() : '';
  const source = compactText(
    resolved?.values?.source ||
      resolved?.values?.footerSource ||
      metaStr('tag') ||
      metaStr('source'),
    60,
  );
  const title = compactText(
    resolved?.values?.title || resolved?.values?.name || metaStr('title') || metaStr('nickname'),
    120,
  );
  const desc = compactText(resolved?.values?.desc || metaStr('desc') || metaStr('digest'), 140);
  const summary = compactText(resolved?.values?.summary || metaStr('summary'), 140);
  const jump =
    str(resolved?.values?.jump).trim() ||
    metaStr('jumpUrl') ||
    metaStr('qqdocurl') ||
    metaStr('url') ||
    undefined;
  const detail = desc && desc !== title ? desc : summary && summary !== title ? summary : '';
  const headline = [title, detail].filter(Boolean).join(' - ');
  let text = '[卡片消息]';
  if (headline) {
    const body = source && !headline.includes(source) ? `${source}: ${headline}` : headline;
    text = `[卡片: ${compactText(body, 180)}]`;
  } else if (prompt) {
    text = prompt.startsWith('[') && prompt.endsWith(']') ? prompt : `[卡片: ${prompt}]`;
  }
  return {
    text,
    ...(app ? { app } : {}),
    ...(prompt ? { prompt } : {}),
    ...(source ? { source } : {}),
    ...(title ? { title } : {}),
    ...(desc ? { desc } : {}),
    ...(summary ? { summary } : {}),
    ...(jump ? { jump } : {}),
  };
}

/** One element → a human-readable line. Voice transcripts and reply quotes are
 *  included here even though the plain exporters collapse them. */
export function elementToAiText(el: RenderElement): string {
  if (el.type === 'ptt') {
    const transcript = str(el.data.pttTranscript).trim();
    if (transcript) return `[语音转写: ${transcript}]`;
    return elementToText(el);
  }
  if (el.type === 'reply') {
    const quote = elementsToText(el.data.origElements ?? []).trim();
    return quote ? `[回复: ${quote}]` : '[回复]';
  }
  if (isPokeElement(el)) {
    const parties = parsePokeParties(el.data);
    const initiator = parties.initiatorName || parties.initiatorUin || parties.initiatorUid;
    const target = parties.targetName || parties.targetUin || parties.targetUid;
    if (initiator && target) return `[戳一戳: ${initiator} 戳了 ${target}]`;
    if (initiator) return `[戳一戳: ${initiator} 发起]`;
    if (target) return `[戳一戳: 目标 ${target}]`;
    return '[戳一戳]';
  }
  if (el.type === 'ark') {
    return summarizeArk(el.data.arkData)?.text ?? elementToText(el);
  }
  return elementToText(el);
}

/** All elements → concatenated text with the same fallback as the old
 *  projection (`[空消息]` only when nothing meaningful survived). */
export function elementsToAiText(elements: readonly unknown[]): string {
  const parts = (elements ?? [])
    .map((el) => elementToAiText(el as RenderElement))
    .filter((t) => t.trim());
  return parts.join(' ').trim() || '[空消息]';
}

/** Same as {@link elementsToAiText}, attaching cached image OCR previews when available. */
export async function elementsToAiTextWithOcr(
  elements: readonly unknown[],
  ocrCache?: OcrCacheReader | null,
): Promise<string> {
  const list = elements ?? [];
  if (!ocrCache || !list.some((el) => (el as RenderElement | null)?.type === 'pic')) {
    return elementsToAiText(list);
  }
  const parts = (
    await Promise.all(list.map((el) => elementToAiTextWithOcr(el as RenderElement, ocrCache)))
  ).filter((t) => t.trim());
  return parts.join(' ').trim() || '[空消息]';
}

export function mentionAllKind(
  elements: readonly RenderElement[],
): 'only' | 'with_content' | undefined {
  const isAll = (element: RenderElement) =>
    element.type === 'at' && element.data.atTargetUid === 'all';
  if (!elements.some(isAll)) return undefined;
  return elements.some(
    (element) =>
      !isAll(element) &&
      element.type !== 'reply' &&
      !(element.type === 'text' && !str(element.data.textContent).trim()),
  )
    ? 'with_content'
    : 'only';
}

/** Optional structured payload for a single element — enough for the model to
 *  quote real content without seeing every raw CDN token. */
export function elementAiPayload(el: RenderElement): Record<string, unknown> {
  const d = el.data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  switch (el.type) {
    case 'text':
    case 'at':
      out.text = str(d.textContent);
      break;
    case 'face':
      out.faceId = num(d.faceId);
      out.faceText = str(d.faceText);
      break;
    case 'reply':
      if (d.origMsgId !== undefined && d.origMsgId !== null && d.origMsgId !== 0n) {
        out.origMsgId = String(d.origMsgId);
      }
      for (const field of ['origMsgSeq', 'origMsgIndex', 'origMsgTime'] as const) {
        const value = el.data[field];
        if (Number.isSafeInteger(value) && value > 0) out[field] = String(value);
      }
      if (str(d.origSenderUid)) out.origSenderUid = str(d.origSenderUid);
      if (Array.isArray(d.origElements) && d.origElements.length) {
        out.quoteText = elementsToText(d.origElements as RenderElement[]).trim();
      }
      break;
    case 'markdown': {
      const content = str(d.markdownContent).trim();
      const summary = str(d.markdownTextSummary).trim();
      if (content) out.content = snippet(content);
      else if (summary) out.content = snippet(summary);
      break;
    }
    case 'ark':
      if (str(d.arkData)) out.payload = snippet(str(d.arkData));
      {
        const parsed = summarizeArk(d.arkData);
        if (parsed) {
          if (parsed.app) out.app = parsed.app;
          if (parsed.prompt) out.prompt = parsed.prompt;
          if (parsed.source) out.source = parsed.source;
          if (parsed.title) out.title = parsed.title;
          if (parsed.desc) out.desc = parsed.desc;
          if (parsed.summary) out.summary = parsed.summary;
          if (parsed.jump) out.jump = parsed.jump;
          if (parsed.gift) out.gift = parsed.gift;
        }
      }
      break;
    case 'multiMsg':
      if (str(d.resId)) out.resId = str(d.resId);
      if (str(d.sessionId)) out.sessionId = str(d.sessionId);
      break;
    case 'grayTipRevoke':
      if (str(d.recallDisplayText)) out.text = str(d.recallDisplayText);
      break;
    case 'grayTipPoke':
    case 'grayTipXml':
      if (isPokeElement(el)) {
        for (const [key, value] of Object.entries(parsePokeParties(el.data))) {
          if (value) out[key] = value;
        }
      }
      if (str(d.grayTipXmlContent)) out.xml = snippet(str(d.grayTipXmlContent), 2000);
      if (str(d.tipJson)) out.tipJson = snippet(str(d.tipJson), 2000);
      break;
    case 'grayTipGroup':
      if (str(d.user1GroupNick) || str(d.user1Nick))
        out.user1 = str(d.user1GroupNick) || str(d.user1Nick);
      if (str(d.user2GroupNick) || str(d.user2Nick))
        out.user2 = str(d.user2GroupNick) || str(d.user2Nick);
      if (str(d.groupTipGroupName)) out.groupName = str(d.groupTipGroupName);
      break;
    case 'call':
      if (Array.isArray(d.callSummary)) out.callSummary = d.callSummary;
      break;
    case 'qqDynamic': {
      const desc = d.dynamicDesc as Record<string, unknown> | undefined;
      const desc2 = d.dynamicDesc2 as Record<string, unknown> | undefined;
      const main = str(desc?.mainDesc) || str(desc2?.mainDesc);
      if (main) out.title = main;
      if (str(d.dynamicCoverUrl)) out.coverUrl = str(d.dynamicCoverUrl);
      break;
    }
    case 'emojiBounce':
      if (str(d.emojiBounceTextSummary) || str(d.emojiBouncePcText)) {
        out.text = str(d.emojiBounceTextSummary) || str(d.emojiBouncePcText);
      }
      break;
    case 'inlineKeyboard': {
      const rows = d.rows as Array<Array<Record<string, unknown>>> | undefined;
      if (Array.isArray(rows)) {
        out.buttons = rows
          .flat()
          .map((b) => str(b.label))
          .filter(Boolean);
      }
      break;
    }
    case 'shareLocation':
      if (str(d.shareLocationText)) out.text = str(d.shareLocationText);
      break;
    default:
      break;
  }
  return out;
}

/** A resolved local-media view returned to the model. */
export interface ElementMedia {
  kind: string;
  fileName?: string;
  fileSize?: number;
  transcript?: string;
  ocrText?: string;
  ocrSource?: 'oidb' | 'local';
  ocrVariant?: OcrCacheFrameVariant;
  durationSec?: number;
  width?: number;
  height?: number;
  widthHeightLabel?: string;
  localPath?: string;
  thumbnailPath?: string;
  foundLocally: boolean;
}

/**
 * Try to find a media element's actual file in QQ's local media caches.
 * Pure local lookup — never downloads from CDN.
 */
export async function mediaForElement(
  locator: MediaLocator,
  sendTimeSec: number,
  el: RenderElement,
  ocrCache?: OcrCacheReader | null,
): Promise<ElementMedia | null> {
  const d = el.data as Record<string, unknown>;
  const fileName = str(d.fileName).trim();
  const out: ElementMedia = { kind: el.type, foundLocally: false };
  if (el.type === 'pic') {
    out.fileName = fileName || undefined;
    out.fileSize = num(d.fileSize);
    out.width = num(d.imgWidth);
    out.height = num(d.imgHeight);
    out.widthHeightLabel = out.width && out.height ? `${out.width}×${out.height}` : undefined;
    const isEmoji = num(d.subType) === 1;
    out.kind = isEmoji ? 'emoji' : 'image';
    if (ocrCache) {
      const key = picOcrCacheKey(el);
      const cached = key ? await ocrCache.getText(key).catch(() => null) : null;
      const ocrText = cached?.text.trim() ?? '';
      if (cached && ocrText) {
        out.ocrText = snippet(ocrText, 4000);
        out.ocrSource = cached.source;
        out.ocrVariant = cached.frame.variant;
      }
    }
    if (!fileName) return out.ocrText ? out : null;
    const hit = await locator.findFile(sendTimeSec, fileName, isEmoji ? 'emoji' : 'pic');
    out.localPath = hit.source ?? (isEmoji ? hit.thumb : undefined) ?? undefined;
    out.thumbnailPath = hit.thumb ?? undefined;
    out.foundLocally = Boolean(out.localPath || out.thumbnailPath);
    return out;
  }
  if (el.type === 'ptt') {
    out.fileName = fileName || undefined;
    out.fileSize = num(d.fileSize);
    out.durationSec = num(d.pttDuration);
    out.transcript = str(d.pttTranscript).trim() || undefined;
    if (fileName) {
      const hit = await locator.findFile(sendTimeSec, fileName, 'ptt');
      out.localPath = hit.source ?? undefined;
      out.foundLocally = Boolean(out.localPath);
    }
    return out;
  }
  if (el.type === 'video') {
    out.fileName = fileName || undefined;
    out.fileSize = num(d.fileSize);
    out.durationSec = num(d.videoDuration);
    out.width = num(d.videoWidth);
    out.height = num(d.videoHeight);
    out.widthHeightLabel = out.width && out.height ? `${out.width}×${out.height}` : undefined;
    if (fileName) {
      const hit = await locator.findFile(sendTimeSec, fileName, 'video');
      out.localPath = hit.source ?? undefined;
      out.thumbnailPath = hit.thumb ?? undefined;
      out.foundLocally = Boolean(out.localPath || out.thumbnailPath);
    }
    return out;
  }
  if (el.type === 'file' || el.type === 'onlineFile' || el.type === 'grayTipFileRecv') {
    out.fileName = fileName || undefined;
    out.fileSize = num(d.fileSize);
    if (fileName) {
      const hit = await locator.findFile(sendTimeSec, fileName, 'file');
      out.localPath = hit.source ?? undefined;
      out.foundLocally = Boolean(out.localPath);
    }
    return out;
  }
  return null;
}

/** Resolve all local media references in a message's elements (capped). */
export async function mediaForElements(
  locator: MediaLocator,
  sendTimeSec: number,
  elements: readonly RenderElement[],
  cap = 12,
  ocrCache?: OcrCacheReader | null,
): Promise<ElementMedia[]> {
  const mediaTypes = new Set(['pic', 'ptt', 'video', 'file', 'onlineFile', 'grayTipFileRecv']);
  const targets = (elements ?? []).filter((el) => mediaTypes.has(el.type)).slice(0, cap);
  const out: ElementMedia[] = [];
  for (const el of targets) {
    const hit = await mediaForElement(locator, sendTimeSec, el, ocrCache);
    if (hit) out.push(hit);
  }
  return out;
}

/** Compact per-element view used by `get_message_details`. */
export function elementAiDetail(
  el: RenderElement,
  index: number,
  includePayload: boolean,
  textOverride?: string,
): { index: number; kind: string; text: string; payload?: Record<string, unknown> } {
  const base = {
    index,
    kind: el.type,
    text: textOverride ?? elementToAiText(el),
  };
  if (!includePayload) return base;
  const payload = elementAiPayload(el);
  return Object.keys(payload).length ? { ...base, payload } : base;
}
