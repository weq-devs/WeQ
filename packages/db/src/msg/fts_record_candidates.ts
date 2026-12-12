import type { QqDb } from '../qq_db';
import { toBigint } from './util';
import type { BuddyMsgFtsHit } from './types';
import type { SqlRow } from '@weq/native';
import { databaseRequestSignal } from '../query_schedule';
import type { SourceMsgSearchDb } from './source_search';
import { ftsLikePattern } from './fts_content_search';

export interface FtsRecordBounds {
  senderUid?: string;
  start?: number;
  end?: number;
  /** 仅返回发送时间或主键严格早于游标的消息（用于无漏分页）。 */
  before?: { sendTime: bigint; msgId: bigint };
  /** 附加必须同时包含的关键词（与主 keyword 取 AND）。 */
  extraKeywords?: readonly string[];
  /** 限定多个会话分区键（40027）。 */
  partitions?: ReadonlyArray<string | bigint>;
}

/** 搜索正文字段，先应用可用索引字段，再交给业务层有界回查原消息。 */
export async function ftsRecordCandidates(
  qq: QqDb,
  table: 'buddy_msg_fts' | 'group_msg_fts',
  columns: string,
  toHit: (row: SqlRow) => BuddyMsgFtsHit,
  keyword: string,
  bounds: FtsRecordBounds,
  limit: number,
  index?: SourceMsgSearchDb,
) {
  const indexed = await index?.likeCandidates({
    keyword,
    limit,
    fields: 'body',
    order: 'msgId',
    bounds,
  });
  databaseRequestSignal()?.throwIfAborted();
  if (indexed) return indexed.map((row) => ({ ...toHit(row), partition: toBigint(row[8]) }));
  const where = [`"41701" LIKE ? ESCAPE '\\'`];
  const values: Array<string | bigint> = [ftsLikePattern(keyword)];
  if (bounds.senderUid) {
    where.push('"40020" = ?');
    values.push(bounds.senderUid);
  }
  if (bounds.start !== undefined) {
    where.push('"40050" >= ?');
    values.push(BigInt(bounds.start));
  }
  if (bounds.end !== undefined) {
    where.push('"40050" <= ?');
    values.push(BigInt(bounds.end));
  }
  const rows = await qq.query(
    `SELECT ${columns},"40027" FROM ${table} WHERE ${where.join(' AND ')}
      ORDER BY "40050" DESC, "40001" DESC LIMIT ?`,
    [...values, BigInt(limit)],
  );
  return rows.map((row) => ({ ...toHit(row), partition: toBigint(row[8]) }));
}
