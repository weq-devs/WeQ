/**
 * Decode the 40801 message-decoration column.
 *
 * The BLOB wraps a single MsgDressWire payload inside an outer tag-40801 field
 * (i.e. the full column bytes start with field key 40801).
 */

import { ProtoMsg, type ProtoDecodeStructType } from '../../core';
import { MsgDressBody, MsgDressWire } from '../../proto/msg/40801';
import { sanitizeBytes } from '../../raw';

export type MsgDressRecord = ProtoDecodeStructType<typeof MsgDressWire>;

/** DB 列 40801 形态：外层 tag 40801 包一层 MsgDressWire。 */
const dressCodec = new ProtoMsg(MsgDressBody);
/** 40900 内 proto40801 形态：直接就是 MsgDressWire 的原始 payload，无外层包。 */
const dressWireCodec = new ProtoMsg(MsgDressWire);

/**
 * Decoded per-message decoration data from column 40801.
 *
 * Only fields confirmed against real data are included; others remain opaque.
 *
 * 除了给显示用的 itemId（`bubbleId` / `fontId` / `widgetId`），这里**同时保留**
 * 字体两个槽位的**原始 wire 值**（{@link fontId1Raw} / {@link fontId2Raw}）。原因：
 * 40801 的字段与消息元素（PushMsgBody）里的装扮是**恒等映射**（真机实测
 * `41531 = 116182` 与 `elem generalFlags.font.fontId2 = 116182` 完全相等），转发
 * 已有消息时必须原样回写，绝不能「解码出 itemId 再自己编码」——那会把绘制类型丢掉
 * （见 {@link fontId2Raw} 的说明）。
 */
export interface MsgDecoration {
  /** Bubble skin itemId (41510)。**原值**，与 elem `bubble.id` 恒等。0 = no bubble. */
  bubbleId: number;
  /**
   * 解码后的聊天字体 itemId（41525 优先，否则 41531 低 16 位字节序交换）。
   * 仅用于显示 / 资源解析，**不要拿它反推 wire 值**（那会丢失绘制类型）。
   * 0 = no custom font.
   */
  fontId: number;
  /** Widget (挂件) itemId (41528)。**原值**，与 elem `generalFlags.widgetId` 恒等。0 = no widget. */
  widgetId: number;
  /**
   * 41525 的**原始 wire 值**（0 = 未设置）→ elem `generalFlags.font.fontId1`(tag 56)，
   * 原样写、不换算。
   */
  fontId1Raw: number;
  /**
   * 41531 的**原始 wire 值**（0 = 未设置）→ elem `generalFlags.font.fontId2`(tag 15)，
   * 原样写、**不做字节交换**。
   *
   * 低 16 位是字节交换过的 itemId，第 16–19 位是绘制类型，最高字节记录大小字标识。
   * `65536` 只有类型。{@link fontId} 只返回 itemId，转发必须保留原值。
   */
  fontId2Raw: number;
  /** 41535 的原值，2000 表示超大字。 */
  fontSizeRaw?: number;
}

export type MessageFontSizeEffect = 'mixed' | 'huge';

/** 字号与字体 itemId 独立。两种特效同时设置时，超大字优先。 */
export function messageFontSizeEffect(
  decoration: Partial<Pick<MsgDecoration, 'fontId2Raw' | 'fontSizeRaw'>> | undefined,
): MessageFontSizeEffect | undefined {
  if (decoration?.fontSizeRaw === 2000) return 'huge';
  if ((decoration?.fontId2Raw ?? 0) >>> 24 === 1) return 'mixed';
  return undefined;
}

function swapFontBytes(value: number): number {
  return ((value & 0xff) << 8) | ((value >>> 8) & 0xff);
}

/** 主动选款默认用类型 1，搭配发送字号特效时用类型 2。 */
export function encodeSelectedDressFont(itemId: number, type: 1 | 2 = 1): number {
  return (type << 16) | swapFontBytes(itemId);
}

/** Lift one decoded MsgDressWire into the public shape, or null when all-zero. */
function dressToDecoration(d: MsgDressRecord): MsgDecoration | null {
  const bubbleId = d.bubbleId ?? 0;
  // 两个槽位都留原值；`fontId` 只做「给人看 / 查资源」的解码。
  const fontId1Raw = d.fontId ?? 0;
  const fontId2Raw = d.flag41531 ?? 0;
  const fontId = fontId1Raw !== 0 ? fontId1Raw : swapFontBytes(fontId2Raw);
  const widgetId = d.widgetId ?? 0;
  const fontSizeRaw = d.flag41535 ?? 0;
  const decoration = {
    bubbleId,
    fontId,
    widgetId,
    fontId1Raw,
    fontId2Raw,
    ...(fontSizeRaw !== 0 ? { fontSizeRaw } : {}),
  };
  return bubbleId || fontId || widgetId || fontSizeRaw || messageFontSizeEffect(decoration)
    ? decoration
    : null;
}

/** DB 列 40801 形态（外层 tag 40801 包 MsgDressWire）。 */
export function decodeMsgDressColumn(blob: unknown): MsgDecoration | null {
  if (!(blob instanceof Uint8Array) || blob.byteLength === 0) return null;
  try {
    const outer = dressCodec.decode(sanitizeBytes(blob, MsgDressBody));
    const d = outer.dress;
    if (!d) return null;
    return dressToDecoration(d);
  } catch {
    return null;
  }
}

/**
 * 40900 内 proto40801 形态：字段 tag 40801 的原始 payload 直接就是 MsgDressWire
 * （合并转发每条子消息的装扮），没有 DB 列那层外层包。解码失败 / 全零 → null。
 */
export function decodeMsgDressWire(blob: unknown): MsgDecoration | null {
  if (!(blob instanceof Uint8Array) || blob.byteLength === 0) return null;
  try {
    const d = dressWireCodec.decode(sanitizeBytes(blob, MsgDressWire));
    return dressToDecoration(d);
  } catch {
    return null;
  }
}
