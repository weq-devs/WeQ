/**
 * RoamMsgCacheDb — 按账号缓存「缺失消息」（漫游消息回填）的本地 SQLite。
 *
 * 布局：weq 缓存目录下新开 `roam-msg/` 文件夹，每个账号一个数据库文件
 * `<cacheBase>/roam-msg/<uin>.db`。正常消息保存渲染视图，增强来源另保留原始数据；
 * 前端再次遇到同一个缺口时先查这里，命中就直接渲染，不用重新联网。
 *
 * `gap_msg` 保留旧单 seq 主键；native/protocol 表保留同 seq 不同身份。
 * 不完整协议观察独立存表，不进入消息读取和恢复覆盖。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { compareMessageOrder, FaceSubType } from '@weq/codec';
import { QqDb, scheduleDatabase } from '@weq/db';
import { decodeMessage } from '@weqbot/protocol';
import type { GapFetchedMessage } from './gap_history';
import { renderDecodedElements } from './msg_view';
import { nativeHistoryElements } from './native_history_projection';
import type { ProtocolHistoryObservation } from './sso_history_window';
import type { UnreadSequenceRange } from './unread_info';
import { verifiedTimelineIdentity } from '../common/roaming_timeline';

const TABLE = 'gap_msg';
const NATIVE_TABLE = 'native_gap_msg';
const PROTOCOL_TABLE = 'protocol_gap_msg';
const OBSERVATION_TABLE = 'protocol_gap_observation';
const SENT_FILE_TABLE = 'protocol_sent_file';
const CONFIRMED_SENT =
  "json_extract(payload,'$.localSent')=1 AND (kind='group' OR nt_seq_verified=1)";

export interface SentFileRecord {
  kind: 'c2c' | 'group';
  conv: string;
  fileToken: string;
  senderUid: string;
  sentAt?: number;
}

function fileTokensOf(message: GapFetchedMessage): string[] {
  const tokens: string[] = [];
  for (const element of message.elements) {
    if (element.type !== 'file') continue;
    const token = typeof element.data.fileToken === 'string' ? element.data.fileToken.trim() : '';
    if (token) tokens.push(token);
  }
  return tokens;
}

/** SQLite 存不了 bigint 字段值，渲染元素里又有 elementId/origMsgId 等 bigint，JSON 序列化时包一层。 */
function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    typeof v === 'bigint' ? { __bigint: v.toString() } : v,
  );
}

function parseJson<T>(text: string): T {
  return JSON.parse(text, (_key, v) => {
    if (
      v !== null &&
      typeof v === 'object' &&
      typeof (v as { __bigint?: unknown }).__bigint === 'string'
    ) {
      return BigInt((v as { __bigint: string }).__bigint);
    }
    return v;
  }) as T;
}

function parseProtocolMessage(payload: SqlRow[number]): GapFetchedMessage {
  const message = parseJson<GapFetchedMessage>(String(payload));
  if (message.localSent === true) {
    // 旧 WeQ 自发快照由已验证的发送包生成，经典表情 0 曾省略 ID。
    for (const element of message.elements) {
      if (
        element.type === 'face' &&
        element.data.subType === FaceSubType.QQ_BUILTIN_OLD &&
        element.data.faceId === undefined
      ) {
        element.data.faceId = 0;
      }
    }
  } else if (
    message.kind === 'c2c' &&
    message.protocolRaw &&
    message.elements.some((element) => element.type === 'file' && element.data.subType === 1)
  ) {
    // 旧缓存将 fileType=1 的接收回执投影为普通文件。用保留的原包重新确认。
    try {
      const { elements } = decodeMessage(Buffer.from(message.protocolRaw, 'base64'));
      if (elements.some((element) => element.kind === 'grayTipFileRecv')) {
        message.elements = renderDecodedElements(elements);
      }
    } catch {
      // 原包不完整时继续使用已有投影。
    }
  }
  return message;
}

/** 字符串安全转 bigint（空串 / 非数字回退 0，避免单条脏数据打挂整批写入）。 */
function toBigIntSafe(value: string | undefined, fallback = 0n): bigint {
  if (!value) return fallback;
  try {
    return BigInt(value);
  } catch {
    return fallback;
  }
}

function rowToMessage(row: SqlRow): GapFetchedMessage {
  // The SELECT below returns kind, conv first; they are read via row[0]/row[1],
  // so the destructure must skip those two columns.
  const [, , msgId, msgSeq, senderUid, senderUin, sendTime, elements, decoration, ntSeqVerified] =
    row;
  const message: GapFetchedMessage = {
    kind: String(row[0] ?? '') as GapFetchedMessage['kind'],
    conv: String(row[1] ?? ''),
    msgId: String(msgId ?? ''),
    msgSeq: String(msgSeq ?? ''),
    ...(String(row[0]) === 'c2c'
      ? { msgRandom: String(msgId ?? ''), ntSeqVerified: Number(ntSeqVerified) === 1 }
      : {}),
    senderUid: String(senderUid ?? ''),
    senderUin: String(senderUin ?? ''),
    sendTime: String(sendTime ?? ''),
    elements: parseJson<GapFetchedMessage['elements']>(String(elements ?? '[]')),
  };
  if (decoration !== null && decoration !== undefined) {
    message.decoration = parseJson<NonNullable<GapFetchedMessage['decoration']>>(
      String(decoration),
    );
  }
  return message;
}

function nativeRow(row: SqlRow): GapFetchedMessage {
  const message = JSON.parse(String(row[0])) as GapFetchedMessage;
  return {
    ...message,
    sourceFormat: 'native',
    elements: nativeHistoryElements(message.nativeRaw?.elements),
  };
}

function combineCache(
  legacy: GapFetchedMessage[],
  native: GapFetchedMessage[],
  protocol: GapFetchedMessage[] = [],
): GapFetchedMessage[] {
  const key = (row: GapFetchedMessage) =>
    `${row.msgSeq}:${row.msgRandom || row.msgId}:${row.senderUid}:${row.sendTime}`;
  const protectedRows = protocol.filter((row) => row.localSent && row.recall);
  const protectedKeys = new Set(protectedRows.map(key));
  legacy = legacy.filter((row) => !protectedKeys.has(key(row)));
  native = native.filter((row) => !protectedKeys.has(key(row)));
  protocol = protocol.filter((row) => !protectedKeys.has(key(row)));
  const nativeExact = new Set(
    native.filter((row) => row.msgRandom && row.msgRandom !== '0').map(key),
  );
  const nativeIds = new Set(native.map((row) => `${row.msgSeq}:${row.msgId}`));
  const enriched = [
    ...protocol.filter(
      (row) => !nativeIds.has(`${row.msgSeq}:${row.msgId}`) && !nativeExact.has(key(row)),
    ),
    ...native,
  ];
  const identity = (row: GapFetchedMessage) => verifiedTimelineIdentity(row.kind, row);
  const sentKeys = new Set(protocol.filter((row) => row.localSent).map(identity));
  const remoteKeys = new Set(
    [...legacy, ...enriched]
      .filter((row) => !row.localSent)
      .map(identity)
      .filter(Boolean),
  );
  const exact = new Set(
    enriched.filter((row) => !row.localSent && row.msgRandom && row.msgRandom !== '0').map(key),
  );
  return [
    ...protectedRows,
    ...legacy.filter((row) => !exact.has(key(row))),
    ...enriched.filter((row) => !row.localSent || !remoteKeys.has(identity(row))),
  ].map((row): GapFetchedMessage => {
    const sentKey = identity(row);
    return !row.localSent && !row.sentFromWeq && sentKey !== null && sentKeys.has(sentKey)
      ? { ...row, sentFromWeq: true }
      : row;
  });
}

export class RoamMsgCacheDb {
  readonly dbPath: string;
  private readonly nt: Pick<NtHelperBinding, 'executeSql' | 'executeSqlWrite' | 'closeDb'>;
  private schemaReady = false;
  private schemaPending: Promise<void> | undefined;
  /**
   * 写串行化：导出「消息补全」会 5-10 路并发拉窗，每个窗口都 store 一批并
   * `closeDb` 释放写连接——并发写同一库文件会让 closeDb 与在途写竞争。这里把
   * store 排成一条 promise 链，写永远逐个进行。
   */
  private storeQueue: Promise<void> = Promise.resolve();

  constructor(
    nt: Pick<NtHelperBinding, 'executeSql' | 'executeSqlWrite' | 'closeDb'>,
    dbPath: string,
    private readonly hiddenIds: (kind: 'c2c' | 'group', conv: string) => string[] = () => [],
  ) {
    this.nt = nt;
    this.dbPath = dbPath;
  }

  /** 每个会话最近一次已确认发送，用于 QQ 尚未同步时的会话摘要。 */
  async latestSent(): Promise<GapFetchedMessage[]> {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT payload FROM ${PROTOCOL_TABLE} WHERE ${CONFIRMED_SENT}
       AND (kind,conv,msg_seq) IN (
         SELECT kind,conv,MAX(msg_seq) FROM ${PROTOCOL_TABLE} WHERE ${CONFIRMED_SENT} GROUP BY kind,conv
       )`,
      null,
    );
    const latest = new Map<string, GapFetchedMessage>();
    for (const row of rows) {
      const message = parseProtocolMessage(row[0]!);
      const key = `${message.kind}:${message.conv}`;
      const previous = latest.get(key);
      if (!previous || compareMessageOrder(message, previous) > 0) latest.set(key, message);
    }
    return [...latest.values()];
  }

  /** 只按发送索引读取未读区间内已确认的自发序号。 */
  async unreadSentSequences(
    selfUid: string,
    ranges: UnreadSequenceRange[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (!selfUid || !ranges.length || !existsSync(this.dbPath)) return result;
    await this.ensureSchema();
    for (let offset = 0; offset < ranges.length; offset += 128) {
      const batch = ranges.slice(offset, offset + 128);
      const rows = await scheduleDatabase(
        this.dbPath,
        () =>
          this.nt.executeSql(
            this.dbPath,
            `WITH targets(peer, chat_kind, target_conv, after_seq, through_seq) AS
          (VALUES ${batch.map(() => '(?,?,?,?,?)').join(',')})
         SELECT DISTINCT t.peer, s.msg_seq FROM targets t
         CROSS JOIN ${PROTOCOL_TABLE} s INDEXED BY protocol_sent_preview
         WHERE s.kind=t.chat_kind AND s.conv=t.target_conv
           AND s.msg_seq>t.after_seq AND s.msg_seq<=t.through_seq
           AND ${CONFIRMED_SENT} AND json_extract(s.payload,'$.senderUid')=?`,
            [
              ...batch.flatMap(({ peer, kind, conv, after, through }) => [
                peer,
                kind,
                conv,
                after,
                through,
              ]),
              selfUid,
            ],
          ),
        this.nt,
      );
      for (const [peer, seq] of rows) {
        const key = String(peer);
        const sequences = result.get(key) ?? [];
        sequences.push(String(seq));
        result.set(key, sequences);
      }
    }
    return result;
  }

  /** 独立读取发送快照，不能被同身份的空漫游观察遮住。 */
  async sentMessages(
    kind?: 'c2c' | 'group',
    conv?: string,
    seq?: number,
    recalledOnly = false,
  ): Promise<GapFetchedMessage[]> {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT payload FROM ${PROTOCOL_TABLE} WHERE ${CONFIRMED_SENT}
       ${recalledOnly ? "AND json_type(payload,'$.recall')='object'" : ''}
       ${kind ? 'AND kind=?' : ''} ${conv ? 'AND conv=?' : ''} ${seq !== undefined ? 'AND msg_seq=?' : ''}`,
      [...(kind ? [kind] : []), ...(conv ? [conv] : []), ...(seq !== undefined ? [seq] : [])],
    );
    return rows.map((row) => parseProtocolMessage(row[0]!));
  }

  async matchingMessage(
    kind: 'c2c' | 'group',
    conv: string,
    seq: number,
    project: (message: GapFetchedMessage) => GapFetchedMessage | undefined,
  ): Promise<GapFetchedMessage[]> {
    return this.query(
      kind,
      conv,
      seq,
      seq,
      kind === 'c2c',
      2000,
      true,
      false,
      undefined,
      false,
      undefined,
      project,
    );
  }

  /** 读一段缓存，输出始终按 seq 升序；descending 决定限额前选最新还是最旧的行。 */
  async query(
    kind: 'c2c' | 'group',
    conv: string,
    startSeq: number,
    endSeq: number,
    verifiedOnly = false,
    limit = 2000,
    descending = true,
    includeHidden = false,
    cursor?: { msgSeq: number; sendTime: number; msgId: string },
    metadataOnly = false,
    timeRange?: { start: number; end: number },
    project?: (message: GapFetchedMessage) => GapFetchedMessage | undefined,
  ): Promise<GapFetchedMessage[]> {
    if (startSeq > endSeq) return [];
    if (metadataOnly) {
      if (!existsSync(this.dbPath)) return [];
    } else await this.ensureSchema();
    const hidden = JSON.stringify(
      includeHidden
        ? []
        : this.hiddenIds(kind, conv).map((id) =>
            id.replace(/^roaming:(?:(?:native|protocol):)?/, ''),
          ),
    );
    const size = Math.max(1, Math.min(2000, limit));
    if (cursor && !/^-?\d+$/.test(cursor.msgId)) throw new Error('缓存历史消息游标 ID 无效');
    const cursorId = cursor ? BigInt(cursor.msgId).toString() : '';
    if (cursorId && BigInt(cursorId) < -0x8000000000000000n)
      throw new Error('缓存负数 ID 超出 int64');
    const params: SqlValue[] = [
      kind,
      conv,
      BigInt(startSeq),
      BigInt(endSeq),
      hidden,
      ...(timeRange ? [BigInt(timeRange.start), BigInt(timeRange.end)] : []),
      ...(cursor
        ? [
            cursor.msgSeq,
            cursor.sendTime,
            cursorId.startsWith('-') ? 0 : 1,
            cursorId.startsWith('-') ? BigInt(cursorId) : 0,
            cursorId.length,
            cursorId,
          ]
        : []),
      size,
    ];
    const direction = descending ? 'DESC' : 'ASC';
    const timeFilter = (column: string) =>
      timeRange ? `AND CAST(${column} AS INTEGER)>=? AND CAST(${column} AS INTEGER)<?` : '';
    // 原生记录可能纠正到另一天，日期筛选不能让旧协议副本重新进入统计。
    const nativeOverride = timeRange
      ? `AND ((json_extract(payload,'$.localSent')=1 AND json_type(payload,'$.recall')='object') OR NOT EXISTS (
         SELECT 1 FROM ${NATIVE_TABLE} n WHERE n.kind=${PROTOCOL_TABLE}.kind AND n.conv=${PROTOCOL_TABLE}.conv
         AND n.msg_seq=${PROTOCOL_TABLE}.msg_seq AND n.msg_id=${PROTOCOL_TABLE}.msg_id AND n.accepted=1))`
      : '';
    // 正数用长度和字典序比较 uint64；负数仅在原生 int64 域内转型。
    const sign = "CASE WHEN substr(msg_id,1,1)='-' THEN 0 ELSE 1 END";
    const negative = "CASE WHEN substr(msg_id,1,1)='-' THEN CAST(msg_id AS INTEGER) ELSE 0 END";
    const keyset = (time: string) =>
      cursor
        ? `AND (msg_seq,CAST(${time} AS INTEGER),${sign},${negative},length(msg_id),msg_id) ${descending ? '<' : '>'} (?,?,?,?,?,?)`
        : '';
    const order = (time: string) =>
      `ORDER BY msg_seq ${direction},CAST(${time} AS INTEGER) ${direction},${sign} ${direction},${negative} ${direction},length(msg_id) ${direction},msg_id ${direction}`;
    // 各来源先独立限额，再沿用原有去重；不能在 UNION 上提前 LIMIT，重复来源会挤掉消息。
    const sentOrigin = (table: string, random: string, sender: string) => `EXISTS (
      SELECT 1 FROM ${PROTOCOL_TABLE} AS sent INDEXED BY protocol_sent_preview
      WHERE sent.kind=${table}.kind AND sent.conv=${table}.conv AND sent.msg_seq=${table}.msg_seq
        AND ${CONFIRMED_SENT} AND ${random} NOT IN ('','0') AND ${sender} <> ''
        AND json_extract(sent.payload,'$.msgRandom')=${random}
        AND json_extract(sent.payload,'$.senderUid')=${sender}
    )`;
    // 查同序号的发送索引，发送快照排在另一页时也能识别云端副本。
    const projection = (format: 'native' | 'protocol', table: string) => {
      if (metadataOnly)
        return `json_object('kind',kind,'conv',conv,'msgId',msg_id,'msgSeq',CAST(msg_seq AS TEXT),'sendTime',json_extract(payload,'$.sendTime'),'msgRandom',json_extract(payload,'$.msgRandom'),'senderUid',json_extract(payload,'$.senderUid'),'senderUin',json_extract(payload,'$.senderUin'),'localSent',json_extract(payload,'$.localSent'),'ntSeqVerified',json_extract(payload,'$.ntSeqVerified'),'recall',json_extract(payload,'$.recall'),'sourceFormat','${format}','elements',json('[]'))`;
      return `CASE WHEN json_extract(payload,'$.localSent') IS NOT 1
        AND (kind='group' OR json_extract(payload,'$.ntSeqVerified')=1)
        AND ${sentOrigin(table, `json_extract(${table}.payload,'$.msgRandom')`, `json_extract(${table}.payload,'$.senderUid')`)}
        THEN json_set(payload,'$.sentFromWeq',json('true')) ELSE payload END`;
    };
    const legacySent = metadataOnly
      ? '0'
      : `kind='c2c' AND nt_seq_verified=1 AND ${sentOrigin('page', 'page.msg_id', 'page.sender_uid')}`;
    const read = metadataOnly
      ? (sql: string, values: SqlValue[]) =>
          new QqDb(this.nt as NtHelperBinding, { dbPath: this.dbPath }).query(sql, values)
      : (sql: string, values: SqlValue[]) =>
          scheduleDatabase(
            this.dbPath,
            () => this.nt.executeSql(this.dbPath, sql, values),
            this.nt,
          );
    const rows = await read(
      `SELECT 0, ${legacySent}, page.* FROM (SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, ${metadataOnly ? "'[]' AS elements,NULL AS decoration" : 'elements, decoration'}, nt_seq_verified
         FROM ${TABLE}
        WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
          ${verifiedOnly ? 'AND nt_seq_verified = 1' : ''}
          AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
        ${timeFilter('send_time')}
        ${keyset('send_time')}
        ${order('send_time')} LIMIT ?) AS page
       UNION ALL
       SELECT 1, payload, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM (
       SELECT ${projection('native', NATIVE_TABLE)} AS payload FROM ${NATIVE_TABLE} WHERE kind = ? AND conv = ? AND accepted = 1 AND msg_seq BETWEEN ? AND ?
       AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
       ${timeFilter("json_extract(payload,'$.sendTime')")}
       ${keyset("json_extract(payload,'$.sendTime')")}
       ${order("json_extract(payload,'$.sendTime')")} LIMIT ?)
       UNION ALL
       SELECT 2, payload, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM (
       SELECT ${projection('protocol', PROTOCOL_TABLE)} AS payload FROM ${PROTOCOL_TABLE} WHERE kind=? AND conv=? AND msg_seq BETWEEN ? AND ?
       AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
       ${timeFilter("json_extract(payload,'$.sendTime')")}
       ${nativeOverride}
       ${verifiedOnly ? 'AND nt_seq_verified=1' : ''} ${keyset("json_extract(payload,'$.sendTime')")} ${order("json_extract(payload,'$.sendTime')")} LIMIT ?)`,
      [...params, ...params, ...params],
    );
    const legacy = rows
      .filter((row) => Number(row[0]) === 0)
      .map((row) => ({
        ...rowToMessage(row.slice(2)),
        ...(row[1] ? { sentFromWeq: true as const } : {}),
      }));
    const native = rows.filter((row) => Number(row[0]) === 1).map((row) => nativeRow([row[1]!]));
    const protocol = rows
      .filter((row) => Number(row[0]) === 2)
      .map((row) => parseProtocolMessage(row[1]!));
    if (metadataOnly)
      for (const message of [...native, ...protocol])
        message.ntSeqVerified = Number(message.ntSeqVerified) === 1;
    // 特殊消息按正文命中：在来源去重前筛选，以免原生纯文本盖住同一条协议正文。
    const resolve = (messages: GapFetchedMessage[]) =>
      project ? messages.map(project).filter((row) => row !== undefined) : messages;
    const messages = combineCache(resolve(legacy), resolve(native), resolve(protocol))
      .sort((a, b) => {
        const order = compareMessageOrder(a, b);
        return descending ? -order : order;
      })
      .slice(0, Math.max(1, Math.min(2000, limit)));
    const ordered = descending ? messages.reverse() : messages;
    return metadataOnly ? ordered : this.markSentFiles(kind, conv, ordered);
  }

  /** 只查日历当前范围内的会话，按现有索引判断有无缓存。 */
  async calendarConversations(kind: 'c2c' | 'group', convs: readonly string[]): Promise<string[]> {
    if (!convs.length || !existsSync(this.dbPath)) return [];
    const qq = new QqDb(this.nt as NtHelperBinding, { dbPath: this.dbPath });
    const matches: string[] = [];
    // 每批独立进入后台读取队列，避免会话范围大时占满一个读取时间片。
    const batchSize = 128;
    for (let offset = 0; offset < convs.length; offset += batchSize) {
      const rows = await qq.query(
        `SELECT candidate.value FROM json_each(?) AS candidate
         WHERE EXISTS (SELECT 1 FROM ${TABLE} WHERE kind=? AND conv=candidate.value)
            OR EXISTS (SELECT 1 FROM ${NATIVE_TABLE} WHERE kind=? AND conv=candidate.value AND accepted=1)
            OR EXISTS (SELECT 1 FROM ${PROTOCOL_TABLE} WHERE kind=? AND conv=candidate.value)`,
        [JSON.stringify(convs.slice(offset, offset + batchSize)), kind, kind, kind],
      );
      for (const [conv] of rows) matches.push(String(conv));
    }
    return matches;
  }

  /** 只读身份和时间列，隐藏记录与未确认的私聊不进入分析对象目录。 */
  async listConversations(): Promise<
    Array<{ kind: 'c2c' | 'group'; conv: string; lastMessageTime: number }>
  > {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT kind,conv FROM ${TABLE} WHERE kind='group' OR nt_seq_verified=1
       UNION SELECT kind,conv FROM ${NATIVE_TABLE} WHERE accepted=1 AND (kind='group' OR json_extract(payload,'$.ntSeqVerified')=1)
       UNION SELECT kind,conv FROM ${PROTOCOL_TABLE} WHERE kind='group' OR nt_seq_verified=1`,
      null,
    );
    const result = [];
    for (const row of rows) {
      const kind = String(row[0]) as 'c2c' | 'group';
      const conv = String(row[1]);
      const hidden = JSON.stringify(
        this.hiddenIds(kind, conv).map((id) =>
          id.replace(/^roaming:(?:(?:native|protocol):)?/, ''),
        ),
      );
      const latest = await this.nt.executeSql(
        this.dbPath,
        `SELECT MAX(send_time) FROM (
           SELECT msg_seq,msg_id,send_time FROM ${TABLE} WHERE kind=? AND conv=? ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
           UNION ALL SELECT msg_seq,msg_id,CAST(json_extract(payload,'$.sendTime') AS INTEGER) FROM ${NATIVE_TABLE}
             WHERE kind=? AND conv=? AND accepted=1 ${kind === 'c2c' ? "AND json_extract(payload,'$.ntSeqVerified')=1" : ''}
           UNION ALL SELECT msg_seq,msg_id,CAST(json_extract(payload,'$.sendTime') AS INTEGER) FROM ${PROTOCOL_TABLE}
             WHERE kind=? AND conv=? ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
         ) WHERE msg_seq>0 AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))`,
        [kind, conv, kind, conv, kind, conv, hidden],
      );
      if (latest[0]?.[0] != null)
        result.push({ kind, conv, lastMessageTime: Number(latest[0][0]) || 0 });
    }
    return result;
  }

  /** 全量读取正常消息，包含同序号的不同原生消息身份。 */
  async allForExport(
    kind: 'c2c' | 'group',
    conv: string,
    keys?: readonly (readonly [string, string])[],
  ): Promise<GapFetchedMessage[]> {
    if (keys?.length === 0) return [];
    await this.ensureSchema();
    const onlyKeys = keys
      ? "AND (msg_seq, msg_id) IN (SELECT CAST(json_extract(value,'$[0]') AS INTEGER), json_extract(value,'$[1]') FROM json_each(?))"
      : '';
    const keyParams = keys ? [JSON.stringify(keys)] : [];
    const legacy: GapFetchedMessage[] = [],
      native: GapFetchedMessage[] = [];
    let seq = 0n;
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        `SELECT kind,conv,msg_id,msg_seq,sender_uid,sender_uin,send_time,elements,decoration,nt_seq_verified
         FROM ${TABLE} WHERE kind = ? AND conv = ? AND msg_seq > ? ${kind === 'c2c' ? 'AND nt_seq_verified = 1' : ''} ${onlyKeys}
         ORDER BY msg_seq LIMIT 1000`,
        [kind, conv, seq, ...keyParams],
      );
      if (!rows.length) break;
      const page = rows.map(rowToMessage);
      legacy.push(...page);
      seq = BigInt(page.at(-1)!.msgSeq);
    }
    seq = 0n;
    let id = '';
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        `SELECT payload FROM ${NATIVE_TABLE} WHERE kind = ? AND conv = ? AND accepted = 1
         AND (msg_seq > ? OR (msg_seq = ? AND msg_id > ?)) ${onlyKeys} ORDER BY msg_seq,msg_id LIMIT 250`,
        [kind, conv, seq, seq, id, ...keyParams],
      );
      if (!rows.length) break;
      const page = rows.map(nativeRow);
      for (const row of page) {
        const { nativeRaw: _raw, ...view } = row;
        native.push(view);
      }
      seq = BigInt(page.at(-1)!.msgSeq);
      id = page.at(-1)!.msgId;
    }
    const protocol: GapFetchedMessage[] = [];
    seq = 0n;
    id = '';
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        `SELECT payload FROM ${PROTOCOL_TABLE} WHERE kind=? AND conv=?
         ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
         AND (msg_seq>? OR (msg_seq=? AND msg_id>?)) ${onlyKeys} ORDER BY msg_seq,msg_id LIMIT 250`,
        [kind, conv, seq, seq, id, ...keyParams],
      );
      if (!rows.length) break;
      const page = rows.map((row) => parseProtocolMessage(row[0]!));
      for (const { protocolRaw: _raw, ...view } of page) protocol.push(view);
      seq = BigInt(page.at(-1)!.msgSeq);
      id = page.at(-1)!.msgId;
    }
    return this.markSentFiles(kind, conv, combineCache(legacy, native, protocol));
  }

  /** 按 msgId 找一条已缓存的缺失消息（媒体补全 / 文件下载回查用）。 */
  async findByMsgId(
    msgId: string,
    { recalledOnly = false }: { recalledOnly?: boolean } = {},
  ): Promise<GapFetchedMessage | null> {
    if (!msgId) return null;
    await this.ensureSchema();
    // 保持协议条目优先；仅查撤回时，先定来源再检查标记，普通缓存正文不跨 N-API。
    const [cached] = await this.nt.executeSql(
      this.dbPath,
      `WITH preferred AS MATERIALIZED (
         SELECT 1 AS protocol, payload FROM (
           SELECT payload FROM ${PROTOCOL_TABLE} WHERE msg_id=? ORDER BY rowid LIMIT 1
         ) UNION ALL
         SELECT 0, payload FROM (
           SELECT payload FROM ${NATIVE_TABLE} WHERE msg_id=? AND accepted=1 ORDER BY rowid LIMIT 1
         ) LIMIT 1
       ) SELECT protocol, payload FROM preferred
       ${recalledOnly ? "WHERE json_type(payload,'$.recall')='object'" : ''}`,
      [msgId, msgId],
    );
    if (cached) {
      const message = Number(cached[0])
        ? parseProtocolMessage(cached[1]!)
        : nativeRow([cached[1]!]);
      return (await this.markSentFiles(message.kind, message.conv, [message]))[0] ?? message;
    }
    if (recalledOnly) return null; // 旧格式 gap_msg 无撤回元数据。
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, elements, decoration, nt_seq_verified
         FROM ${TABLE}
        WHERE msg_id = ? LIMIT 1`,
      [msgId],
    );
    if (rows.length === 0) return null;
    const message = rowToMessage(rows[0]!);
    return (await this.markSentFiles(message.kind, message.conv, [message]))[0] ?? message;
  }

  async resolveReplySeq(
    conv: string,
    clientSeq: string,
    senderUin?: string,
    sendTime?: string,
    senderUid?: string,
  ): Promise<string | null> {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT msg_seq, MAX(CASE WHEN json_extract(payload,'$.sendTime')=? THEN 1 ELSE 0 END) AS exact_time
       FROM ${PROTOCOL_TABLE} WHERE kind='c2c' AND conv=? AND nt_seq_verified=1 AND msg_seq>0
       AND json_extract(payload,'$.clientSeq')=?
       AND (? IS NULL OR json_extract(payload,'$.senderUid')=?)
       AND (? IS NULL OR json_extract(payload,'$.senderUin')=?)
       GROUP BY msg_seq ORDER BY exact_time DESC LIMIT 2`,
      [
        sendTime ?? null,
        conv,
        clientSeq,
        senderUid ?? null,
        senderUid ?? null,
        senderUid ? null : (senderUin ?? null),
        senderUid ? null : (senderUin ?? null),
      ],
    );
    const [first, second] = rows;
    return first && (!second || Number(first[1]) > Number(second[1])) ? String(first[0]) : null;
  }

  /** 把拉取到的消息全部写入缓存（幂等：同一 seq 覆盖为最新）。 */
  async store(messages: GapFetchedMessage[]): Promise<void> {
    const protocol = messages.filter((message) => message.sourceFormat === 'protocol');
    if (protocol.length) await this.storeProtocol(protocol);
    const native = messages.filter((message) => message.sourceFormat === 'native');
    if (native.length) await this.storeNative(native, true);
    messages = messages.filter((message) => !message.sourceFormat);
    if (messages.length === 0) return;
    await this.ensureSchema();
    const run = async (): Promise<void> => {
      // 一批合成单条多行 INSERT：一次 native 调用 + 一个事务写完，避免每条
      // 消息一次 executeSqlWrite 往返（导出补全并发时尤其明显）。
      const fetchedAt = BigInt(Date.now());
      const rowSql: string[] = [];
      const params: SqlValue[] = [];
      for (const message of messages) {
        rowSql.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        params.push(
          message.kind,
          message.conv,
          toBigIntSafe(message.msgSeq),
          message.msgId,
          message.senderUid,
          message.senderUin,
          toBigIntSafe(message.sendTime),
          serializeJson(message.elements),
          message.decoration ? serializeJson(message.decoration) : null,
          fetchedAt,
          message.ntSeqVerified ? 1 : 0,
        );
      }
      await this.nt.executeSqlWrite(
        this.dbPath,
        `INSERT OR REPLACE INTO ${TABLE}
           (kind, conv, msg_seq, msg_id, sender_uid, sender_uin, send_time, elements, decoration, fetched_at, nt_seq_verified)
         VALUES ${rowSql.join(', ')}`,
        params,
      );
      // 写完释放写连接，避免长期持有 RESERVED 锁（与 QqDb.write 同一约定）。
      try {
        this.nt.closeDb(this.dbPath);
      } catch {
        /* ignore */
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  async storeNative(messages: GapFetchedMessage[], accepted: boolean): Promise<void> {
    if (!messages.length) return;
    await this.ensureSchema();
    const run = async () => {
      try {
        for (let i = 0; i < messages.length; i += 80) {
          const batch = messages.slice(i, i + 80);
          const params: SqlValue[] = [];
          for (const message of batch) {
            if (!message.nativeRaw || message.sourceFormat !== 'native')
              throw Error('原生缓存缺少原始消息。');
            const { elements: _elements, ...payload } = message;
            params.push(
              message.kind,
              message.conv,
              BigInt(message.msgSeq),
              message.msgId,
              accepted ? 1 : 0,
              JSON.stringify(payload),
            );
          }
          await this.nt.executeSqlWrite(
            this.dbPath,
            `INSERT OR REPLACE INTO ${NATIVE_TABLE} (kind,conv,msg_seq,msg_id,accepted,payload) VALUES ${batch.map(() => '(?,?,?,?,?,?)').join(',')}`,
            params,
          );
        }
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  private async storeProtocol(messages: GapFetchedMessage[]): Promise<void> {
    await this.ensureSchema();
    const previous = `${PROTOCOL_TABLE}.payload`;
    const incoming = 'excluded.payload';
    const previousSent = `json_extract(${previous},'$.localSent')`;
    const incomingSent = `json_extract(${incoming},'$.localSent')`;
    const sameSentMessage = `(${previousSent}=1 OR ${incomingSent}=1)
      AND excluded.msg_seq>0
      AND (excluded.kind='group' OR (${PROTOCOL_TABLE}.nt_seq_verified=1 AND excluded.nt_seq_verified=1))
      AND json_extract(${incoming},'$.msgRandom') NOT IN ('','0')
      AND json_extract(${incoming},'$.msgRandom')=json_extract(${previous},'$.msgRandom')
      AND json_extract(${incoming},'$.senderUid')<>''
      AND json_extract(${incoming},'$.senderUid')=json_extract(${previous},'$.senderUid')`;
    // 同 ID 的正式正文覆盖发送快照，空回填和重放的快照保留已取得的正文。
    const keepPrevious = `json_type(${incoming},'$.recall') IS NULL
      AND json_array_length(${previous},'$.elements')>0 AND (
        json_array_length(${incoming},'$.elements')=0 OR (${incomingSent}=1 AND (
          ${previousSent} IS NOT 1 OR json_extract(${previous},'$.sentFromWeq')=1
        ))
      )`;
    const withSentOrigin = (payload: string) => `CASE WHEN json_extract(${payload},'$.localSent')=1
      THEN ${payload} ELSE json_set(${payload},'$.localSent',json('true'),'$.sentFromWeq',json('true')) END`;
    const run = async () => {
      try {
        for (let i = 0; i < messages.length; i += 500) {
          const batch = messages.slice(i, i + 500);
          const params: SqlValue[] = [];
          for (const message of batch)
            params.push(
              message.kind,
              message.conv,
              BigInt(message.msgSeq),
              message.msgId,
              message.ntSeqVerified ? 1 : 0,
              serializeJson(message),
            );
          await this.nt.executeSqlWrite(
            this.dbPath,
            `INSERT INTO ${PROTOCOL_TABLE}(kind,conv,msg_seq,msg_id,nt_seq_verified,payload)
             VALUES ${batch.map(() => '(?,?,?,?,?,?)').join(',')}
             ON CONFLICT(kind,conv,msg_seq,msg_id) DO UPDATE SET
               nt_seq_verified=excluded.nt_seq_verified,
               payload=CASE WHEN ${sameSentMessage} THEN
                 CASE WHEN ${keepPrevious} THEN ${withSentOrigin(previous)} ELSE ${withSentOrigin(incoming)} END
                 ELSE ${incoming} END
             WHERE json_type(${previous},'$.recall') IS NULL
               AND NOT (${previousSent} IS 1 AND excluded.kind='c2c'
                 AND ${PROTOCOL_TABLE}.nt_seq_verified=1 AND excluded.nt_seq_verified=0)`,
            params,
          );
        }
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  async storeProtocolObservations(rows: ProtocolHistoryObservation[]): Promise<void> {
    if (!rows.length) return;
    await this.ensureSchema();
    const run = async () => {
      try {
        const params: SqlValue[] = [];
        for (const row of rows)
          params.push(
            row.kind,
            row.conv,
            BigInt(row.msgSeq),
            createHash('sha256').update(Buffer.from(row.protocolRaw, 'base64')).digest('hex'),
            row.reason,
            row.protocolRaw,
          );
        await this.nt.executeSqlWrite(
          this.dbPath,
          `INSERT OR IGNORE INTO ${OBSERVATION_TABLE}(kind,conv,msg_seq,raw_hash,reason,protocol_raw)
           VALUES ${rows.map(() => '(?,?,?,?,?,?)').join(',')}`,
          params,
        );
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  async recordSentFile(entry: SentFileRecord): Promise<void> {
    const fileToken = entry.fileToken.trim();
    if (!entry.conv || !fileToken) return;
    await this.ensureSchema();
    const run = async () => {
      try {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `INSERT OR REPLACE INTO ${SENT_FILE_TABLE}(kind,conv,file_token,sender_uid,sent_at)
           VALUES (?,?,?,?,?)`,
          [
            entry.kind,
            entry.conv,
            fileToken,
            entry.senderUid,
            entry.sentAt ?? Math.floor(Date.now() / 1000),
          ],
        );
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  private async markSentFiles(
    kind: 'c2c' | 'group',
    conv: string,
    messages: GapFetchedMessage[],
  ): Promise<GapFetchedMessage[]> {
    const tokens = new Set<string>();
    for (const message of messages) {
      if (message.localSent || message.sentFromWeq) continue;
      for (const token of fileTokensOf(message)) tokens.add(token);
    }
    if (tokens.size === 0) return messages;
    const rows = await scheduleDatabase(
      this.dbPath,
      () =>
        this.nt.executeSql(
          this.dbPath,
          `SELECT file_token, sender_uid FROM ${SENT_FILE_TABLE}
           WHERE kind=? AND conv=? AND file_token IN (SELECT value FROM json_each(?))`,
          [kind, conv, JSON.stringify([...tokens])],
        ),
      this.nt,
    );
    if (rows.length === 0) return messages;
    const sentByToken = new Map(rows.map((row) => [String(row[0] ?? ''), String(row[1] ?? '')]));
    return messages.map((message) => {
      if (message.localSent || message.sentFromWeq) return message;
      const matched = fileTokensOf(message).some((token) => {
        const senderUid = sentByToken.get(token);
        return senderUid !== undefined && (!senderUid || senderUid === message.senderUid);
      });
      return matched ? { ...message, sentFromWeq: true } : message;
    });
  }

  /** 关闭缓存的 native 连接（账号切换 / 退出时调用）。 */
  close(): void {
    try {
      this.nt.closeDb(this.dbPath);
    } catch {
      /* ignore */
    }
  }

  private async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    this.schemaPending ??= this.createSchema().catch((error: unknown) => {
      this.schemaPending = undefined;
      throw error;
    });
    await this.schemaPending;
  }

  private async createSchema(): Promise<void> {
    if (!existsSync(this.dbPath)) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      // SQLite 空文件即空库；先落一个空文件再建表。
      writeFileSync(this.dbPath, '');
    }
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
        kind TEXT NOT NULL,
        conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL,
        sender_uid TEXT NOT NULL,
        sender_uin TEXT NOT NULL,
        send_time INTEGER NOT NULL,
        elements TEXT NOT NULL,
        decoration TEXT,
        fetched_at INTEGER NOT NULL,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, conv, msg_seq)
      )`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${NATIVE_TABLE} (kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
       msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
       PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted))`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE INDEX IF NOT EXISTS native_gap_seq ON ${NATIVE_TABLE}(kind,conv,accepted,msg_seq)`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${PROTOCOL_TABLE}(kind TEXT NOT NULL,conv TEXT NOT NULL,
       msg_seq INTEGER NOT NULL,msg_id TEXT NOT NULL,nt_seq_verified INTEGER NOT NULL,payload TEXT NOT NULL,
       PRIMARY KEY(kind,conv,msg_seq,msg_id))`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${OBSERVATION_TABLE}(kind TEXT NOT NULL,conv TEXT NOT NULL,
       msg_seq INTEGER NOT NULL,raw_hash TEXT NOT NULL,reason TEXT NOT NULL,protocol_raw TEXT NOT NULL,
       PRIMARY KEY(kind,conv,msg_seq,raw_hash))`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${SENT_FILE_TABLE}(kind TEXT NOT NULL,conv TEXT NOT NULL,
       file_token TEXT NOT NULL,sender_uid TEXT NOT NULL,sent_at INTEGER NOT NULL,
       PRIMARY KEY(kind,conv,file_token))`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE INDEX IF NOT EXISTS protocol_sent_preview ON ${PROTOCOL_TABLE}(kind,conv,msg_seq)
       WHERE ${CONFIRMED_SENT}`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE INDEX IF NOT EXISTS protocol_gap_id ON ${PROTOCOL_TABLE}(msg_id)`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE INDEX IF NOT EXISTS native_gap_accepted_id ON ${NATIVE_TABLE}(msg_id) WHERE accepted=1`,
      null,
    );
    const columns = await this.nt.executeSql(
      this.dbPath,
      `SELECT name FROM pragma_table_info('${TABLE}') WHERE name = 'nt_seq_verified'`,
      null,
    );
    if (columns.length === 0) {
      try {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `ALTER TABLE ${TABLE} ADD COLUMN nt_seq_verified INTEGER NOT NULL DEFAULT 0`,
          null,
        );
      } catch (error) {
        // Another process may have completed the same additive migration.
        const present = await this.nt.executeSql(
          this.dbPath,
          `SELECT name FROM pragma_table_info('${TABLE}') WHERE name = 'nt_seq_verified'`,
          null,
        );
        if (present.length === 0) throw error;
      }
    }
    this.schemaReady = true;
  }
}
