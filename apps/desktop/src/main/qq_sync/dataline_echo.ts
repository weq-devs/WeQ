import { createHash } from 'node:crypto';
import { decode, message } from '@weqbot/protocol/protobuf';

const DATALINE_PUSH_HEAD = message([
  { name: 'msgType', tag: 1, type: 'uint32' },
  { name: 'subType', tag: 2, type: 'uint32' },
]);
const DATALINE_PUSH_BODY = message([{ name: 'msgContent', tag: 2, type: 'bytes' }]);
const DATALINE_PUSH_ENVELOPE = message([
  { name: 'contentHead', tag: 2, type: DATALINE_PUSH_HEAD },
  { name: 'body', tag: 3, type: DATALINE_PUSH_BODY },
]);

const DATALINE_HEADER = message([
  { name: 'srcTerType', tag: 9, type: 'uint32' },
  { name: 'dstTerType', tag: 10, type: 'uint32' },
]);
const DATALINE_GENERIC = message([
  { name: 'type', tag: 4, type: 'uint32' },
  { name: 'buf', tag: 5, type: 'bytes' },
]);
const DATALINE_CONTENT = message([
  { name: 'subCmd', tag: 1, type: 'uint32' },
  { name: 'header', tag: 2, type: DATALINE_HEADER },
  { name: 'generic', tag: 6, type: DATALINE_GENERIC },
]);
const DATALINE_TEXT_ITEM = message([
  { name: 'type', tag: 1, type: 'uint32' },
  { name: 'text', tag: 2, type: 'bytes' },
]);
const DATALINE_TEXT = message([
  { name: 'items', tag: 1, type: DATALINE_TEXT_ITEM, repeated: true },
]);

const PC_TERMINAL_TYPE = 1;

export interface DatalineTextEcho {
  dstTerType: 1 | 2 | 3;
  textHash: string;
}

export function hashDatalineText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readVarint(bytes: Uint8Array, start: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let pos = start;
  while (pos < bytes.length && shift <= 63n) {
    const byte = bytes[pos++]!;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }
  return null;
}

/** 按原始 wire 字节过滤顶层 repeated length-delimited 字段，其余字段逐字节保留。 */
function filterRepeatedLengthField(
  bytes: Uint8Array,
  targetTag: number,
  keep: (payload: Uint8Array) => boolean,
): { body: Buffer; removed: number } {
  const parts: Uint8Array[] = [];
  let pos = 0;
  let removed = 0;
  while (pos < bytes.length) {
    const start = pos;
    const tagInfo = readVarint(bytes, pos);
    if (!tagInfo) return { body: Buffer.from(bytes), removed: 0 };
    pos = tagInfo.next;
    const field = Number(tagInfo.value >> 3n);
    const wire = Number(tagInfo.value & 7n);
    let retain = true;
    if (wire === 0) {
      const value = readVarint(bytes, pos);
      if (!value) return { body: Buffer.from(bytes), removed: 0 };
      pos = value.next;
    } else if (wire === 1) {
      if (pos + 8 > bytes.length) return { body: Buffer.from(bytes), removed: 0 };
      pos += 8;
    } else if (wire === 2) {
      const lenInfo = readVarint(bytes, pos);
      if (!lenInfo) return { body: Buffer.from(bytes), removed: 0 };
      const length = Number(lenInfo.value);
      const payloadStart = lenInfo.next;
      const payloadEnd = payloadStart + length;
      if (!Number.isSafeInteger(length) || length < 0 || payloadEnd > bytes.length)
        return { body: Buffer.from(bytes), removed: 0 };
      pos = payloadEnd;
      if (field === targetTag) {
        retain = keep(bytes.subarray(payloadStart, payloadEnd));
        if (!retain) removed++;
      }
    } else if (wire === 5) {
      if (pos + 4 > bytes.length) return { body: Buffer.from(bytes), removed: 0 };
      pos += 4;
    } else {
      return { body: Buffer.from(bytes), removed: 0 };
    }
    if (retain) parts.push(bytes.subarray(start, pos));
  }
  return { body: removed ? Buffer.concat(parts) : Buffer.from(bytes), removed };
}

/** 仅识别来自电脑端（srcTerType=1）的 529/7 文本回声，不匹配手机/平板入站与文件通知。 */
export function extractDatalineTextEcho(rawPushMsgBody: Uint8Array): DatalineTextEcho | null {
  try {
    const msg = decode(DATALINE_PUSH_ENVELOPE, rawPushMsgBody) as {
      contentHead?: { msgType?: number; subType?: number };
      body?: { msgContent?: Uint8Array };
    };
    if (msg.contentHead?.msgType !== 529 || msg.contentHead?.subType !== 7) return null;
    const msgContent = msg.body?.msgContent;
    if (!msgContent?.length) return null;
    const dataline = decode(DATALINE_CONTENT, msgContent) as {
      subCmd?: number;
      header?: { srcTerType?: number; dstTerType?: number };
      generic?: { type?: number; buf?: Uint8Array };
    };
    if (dataline.subCmd !== 4) return null;
    if (dataline.header?.srcTerType !== PC_TERMINAL_TYPE) return null;
    const dstTerType = dataline.header?.dstTerType;
    if (dstTerType !== 1 && dstTerType !== 2 && dstTerType !== 3) return null;
    if (dataline.generic?.type !== 1 || !dataline.generic.buf?.length) return null;
    const decodedText = decode(DATALINE_TEXT, dataline.generic.buf) as {
      items?: Array<{ type?: number; text?: Uint8Array }>;
    };
    const chunks = (decodedText.items ?? [])
      .filter((item) => item.type === 1 && item.text && item.text.length > 0)
      .map((item) => Buffer.from(item.text!).toString('utf8'));
    if (!chunks.length) return null;
    return { dstTerType, textHash: hashDatalineText(chunks.join('')) };
  } catch {
    return null;
  }
}

/** 从 MsgPush body 中移除命中的 PC->设备文本回声子消息，其余子消息与未知字段按原字节保留。 */
export function filterDatalineEchoPush(
  body: Uint8Array,
  matches: (echo: DatalineTextEcho) => boolean,
): { body: Buffer; removed: number } {
  return filterRepeatedLengthField(body, 1, (payload) => {
    const echo = extractDatalineTextEcho(payload);
    if (!echo) return true;
    return !matches(echo);
  });
}
