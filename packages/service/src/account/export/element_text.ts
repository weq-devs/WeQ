import * as timeFormat from '@weq/time';
/**
 * 表格与 ChatLab 使用的紧凑正文摘要、媒体路径和表情收集工具。
 * TXT 的完整消息通过 messageToText 接入公共纯文本格式，不再使用紧凑摘要。
 */

import type { RenderElement, ForwardMessage } from '../msg_view';
import type { ExportedMessage } from './types';
import { parseArkData } from '../../common/arkCards';
import { giftArkDetail, giftArkSummary, resolveGiftArk } from '../../common/giftArk';
import {
  plainMessageText,
  type PlainSender,
  type PlainSenderLookup,
} from '../../common/message_plain_text';

/** Fixed bracket labels for media kinds that carry no useful text. */
const LABEL: Record<string, string> = {
  pic: '[图片]',
  video: '[视频]',
  ptt: '[语音]',
  mface: '[表情]',
  multiMsg: '[合并转发]',
  call: '[通话]',
  wallet: '[红包/转账]',
  qqDynamic: '[动态]',
  emojiBounce: '[表情]',
  onlineFolder: '[文件夹]',
  shareLocation: '[位置共享]',
  grayTipTempSession: '[临时会话]',
};

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Append ` (relPath)` when an export injected a bundled-media path. */
function withPath(label: string, el: RenderElement): string {
  const p = bundleRelPath(el);
  return p ? `${label.replace(/\]$/, '')} → ${p}]` : label;
}

/**
 * 图片的文本标签：有文件名 → `[图片: <名字>]`，没有 → 沿用旧的 `[图片]`。
 *
 * 文件名是给批量 OCR 回写用的锚点（同语音的 `[语音: 名字]`）：OCR 是最后跑完的
 * 一步，靠这个键把 `[图片: 名字]` 换成 `[图片] 识别文字`（见 `ocr_rewrite`）。
 */
function picLabel(fileName: string | undefined): string {
  return fileName ? `[图片: ${fileName}]` : '[图片]';
}

/** Bundle-relative path stamped by {@link annotateExportPaths}, if any. */
function bundleRelPath(el: RenderElement): string | undefined {
  return (el.data as { exportPath?: string }).exportPath;
}

/** One element → its text fragment. `depth` scales nested-forward indentation. */
export function elementToText(el: RenderElement, depth = 0): string {
  switch (el.type) {
    case 'text':
      return el.data.textContent ?? '';
    case 'at':
      return el.data.textContent ?? '';
    case 'face':
      return el.data.faceText ? `[${el.data.faceText}]` : '[表情]';
    case 'pic':
      // 表情图（subType 1）不认字，保持旧形状；普通图片带文件名锚点（见 picLabel）。
      return withPath(el.data.subType === 1 ? '[表情]' : picLabel(el.data.fileName), el);
    case 'video':
      return withPath('[视频]', el);
    case 'ptt':
      // 带上文件名作为锚点：转写是最后跑完的一步，靠这个键把 `[语音: 名字]`
      // 回写成 `[语音] 转写文本`（见 voice_rewrite）。
      return withPath(el.data.fileName ? `[语音: ${el.data.fileName}]` : '[语音]', el);
    case 'file':
    case 'onlineFile':
      return withPath(`[文件: ${el.data.fileName || ''}]`, el);
    case 'reply': {
      const summary = elementsToText(el.data.origElements ?? []).trim();
      return summary ? `[回复: ${truncate(summary, 30)}] ` : '[回复] ';
    }
    case 'markdown':
      return el.data.markdownTextSummary || el.data.markdownContent || '[Markdown]';
    case 'ark': {
      const gift = resolveGiftArk(parseArkData(el.data.arkData));
      return gift
        ? [giftArkSummary(gift), giftArkDetail(gift)].filter(Boolean).join(' ')
        : '[卡片消息]';
    }
    case 'grayTipRevoke':
      return `[${el.data.recallDisplayText || '撤回了一条消息'}]`;
    case 'grayTipPoke':
      return '[戳一戳]';
    case 'grayTipGroup':
    case 'grayTipXml':
      return '[群提示]';
    case 'grayTipFileRecv':
      return el.data.fileName ? `[文件传输完成: ${el.data.fileName}]` : '[文件传输完成]';
    case 'grayTipTempSession': {
      const code = el.data.tempSessionGroupCode;
      return code ? `[临时会话: 来自群 ${code}]` : '[临时会话]';
    }
    case 'shareLocation':
      return `[${el.data.shareLocationText || '位置共享'}]`;
    case 'emojiBounce':
      return el.data.emojiBounceTextSummary || el.data.emojiBouncePcText || '[表情]';
    case 'qqDynamic': {
      const main = el.data.dynamicDesc?.mainDesc || el.data.dynamicDesc2?.mainDesc || '';
      return main ? `[QQ动态: ${main}]` : '[动态]';
    }
    case 'multiMsg':
      return forwardToText(el.data.forwardMessages, depth + 1);
    case 'unknown':
      return '';
    default:
      return LABEL[el.type] ?? '';
  }
}

/** All elements → concatenated text. `depth` propagates to nested forwards. */
export function elementsToText(elements: RenderElement[], depth = 0): string {
  return elements.map((el) => elementToText(el, depth)).join('');
}

/**
 * A merged-forward's expanded content as an indented, multi-line block. Each
 * forwarded message becomes `名字: 内容`, prefixed by a depth-scaled indent so
 * nested forwards (forward-inside-forward) read as a tree. Falls back to the
 * `[合并转发]` label when the 40900 cache wasn't expanded (offline / no cache).
 */
export function forwardToText(messages: ForwardMessage[] | undefined, depth: number): string {
  if (!messages || messages.length === 0) return '[合并转发]';
  const pad = '　'.repeat(depth); // full-width space keeps alignment in monospace + Excel
  const lines = messages.map((msg) => {
    const body = elementsToText(msg.elements, depth).trim();
    return `${pad}${msg.senderName}: ${body}`;
  });
  return `[合并转发]\n${lines.join('\n')}`;
}

function _pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/** Unix 秒按北京时间显示到秒。 */
export function formatTime(unixSec: number): string {
  return timeFormat.formatUnixTime(unixSec);
}

/** TXT 与多选复制共用消息格式；表格与 ChatLab 继续使用各自的正文契约。 */
export function messageToText(
  m: ExportedMessage,
  sender: PlainSender = {},
  resolveSender?: PlainSenderLookup,
): string {
  return plainMessageText({
    ...sender,
    ...(m.senderName ? { name: m.senderName } : {}),
    uin: sender.uin || m.senderUin,
    time: new Date(m.sendTime * 1000),
    elements: m.elements,
    resolveSender,
  });
}

/**
 * Column headers for the tabular exporters (CSV / XLSX), in cell order. Sender
 * names are NOT resolved — the sender columns show uin / uid.
 */
export const TABLE_HEADERS = ['时间', '发送者QQ', '发送者ID', '内容', '消息ID', '序号'] as const;

/** One message → its row of cells, aligned with {@link TABLE_HEADERS}. */
export function messageToCells(m: ExportedMessage, senderName?: string): string[] {
  return [
    formatTime(m.sendTime),
    m.senderUin,
    m.senderUid,
    elementsToText(m.elements),
    m.msgId,
    m.msgSeq,
    ...(senderName !== undefined ? [senderName] : []),
  ];
}

/** Drop a trailing extension: `AB.MP4` → `AB`. */
function dropExt(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i > 0 ? filename.slice(0, i) : filename;
}

/**
 * Deterministic relative path of one media element inside the export bundle, or
 * null for non-media. Predictable from (kind, fileName) alone — no scan needed,
 * which is what lets the message file reference media that the later media
 * stages will (or won't) materialize at that exact path.
 *
 *   pic (subType 1 = emoji) / pic → media/image/<fileName>
 *   video                         → media/video/<fileName>
 *   file / onlineFile             → media/file/<fileName>
 *   ptt                           → media/record/<stem>.wav   (decoded)
 */
export function mediaRelPath(
  el: RenderElement | { type: string; data: { fileName?: string } },
): string | null {
  switch (el.type) {
    case 'pic':
      return el.data.fileName ? `media/image/${el.data.fileName}` : null;
    case 'video':
      return el.data.fileName ? `media/video/${el.data.fileName}` : null;
    case 'file':
    case 'onlineFile':
      return el.data.fileName ? `media/file/${el.data.fileName}` : null;
    case 'ptt':
      return el.data.fileName ? `media/record/${dropExt(el.data.fileName)}.wav` : null;
    default:
      return null;
  }
}

/**
 * Mutate a message's media elements in place, stamping each with its bundle
 * relative path (`data.exportPath`). Recurses into reply quotes so quoted media
 * is referenced too. Called by the exporters only when media export is on.
 *
 * The key is `exportPath`, deliberately NOT `localPath`: several wire elements
 * already carry a `localPath` of their own — PIC / FACE tag 45004, the file's
 * **absolute path on this machine** in QQ's own cache. Stamping the bundle path
 * onto that same key silently overwrote the recorded cache path, so the two now
 * live under two names: `localPath` = where the file is on this machine,
 * `exportPath` = where it sits inside the export bundle.
 */
export function annotateExportPaths(elements: RenderElement[]): void {
  for (const el of elements) {
    const rel = mediaRelPath(el);
    if (rel) (el.data as { exportPath?: string }).exportPath = rel;
    if (el.type === 'reply' && Array.isArray(el.data.origElements)) {
      annotateExportPaths(el.data.origElements);
    }
    if (el.type === 'multiMsg') {
      for (const message of el.data.forwardMessages ?? []) annotateExportPaths(message.elements);
    }
  }
}

/**
 * 收集一条消息里的 QQ 系统表情（小黄脸）faceId，供「导出 QQ 系统表情」阶段
 * 复制对应图片。只收数字 faceId（Unicode 码点表情按文字渲染，无需图片）；
 * 递归进入回复引用的原消息。与 HTML 导出的 collectFaces 逻辑一致。
 */
export function collectFaceIds(elements: RenderElement[], out: Set<string>): void {
  for (const el of elements) {
    if (el.type === 'multiMsg') {
      for (const message of el.data.forwardMessages ?? []) collectFaceIds(message.elements, out);
    }
    if (el.type === 'face') {
      const id = el.data.faceId;
      if (typeof id === 'number' && Number.isInteger(id)) out.add(String(id));
      else if (typeof id === 'string' && /^\d+$/.test(id)) out.add(id);
    }
    if (el.type === 'reply' && Array.isArray(el.data.origElements)) {
      collectFaceIds(el.data.origElements, out);
    }
  }
}
