/**
 * `group_msg_fts` — QQ's full-text-search content table for group message text.
 */

import type { DatabaseAlgorithms, NtHelperBinding } from '@weq/native';
import type { BuddyMsgFtsHit } from './types';
import { toBigint } from './util';
import { QqDb } from '../qq_db';
import { ftsRecordCandidates, type FtsRecordBounds } from './fts_record_candidates';
import {
  ftsLikePattern,
  ftsRowToHit,
  rankHitsByRelevance,
  searchFtsContent,
  searchFtsContentWithBudget,
  searchFtsFilePreview,
  sortHitsNewestFirst,
  type FtsContentSearchBudget,
  type SearchFtsOptions,
} from './fts_content_search';
import type { SourceMsgSearchDb } from './source_search';

const SELECT_COLUMNS = `"40001","40010","40021","40020","41701","40050","41702","40003"`;

const POOL_FACTOR = 20;
const MIN_POOL = 100;
const MAX_POOL = 500;

export interface GroupMsgFtsDbOptions {
  /** Absolute path to group_msg_fts.db. */
  dbPath: string;
  /** SQLCipher key. (omit for plain decrypted). */
  key?: string;
  /** Database algorithms (omit for plain decrypted). */
  algo?: DatabaseAlgorithms;
}

export class GroupMsgFtsDb {
  /** Encrypted source path (mirrors QqDb.dbPath). */
  readonly dbPath: string;
  private readonly qq: QqDb;

  constructor(nt: NtHelperBinding, opts: GroupMsgFtsDbOptions) {
    this.dbPath = opts.dbPath;
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
  }

  searchRecordCandidates(
    keyword: string,
    bounds: FtsRecordBounds,
    limit: number,
    index?: SourceMsgSearchDb,
  ) {
    return ftsRecordCandidates(
      this.qq,
      'group_msg_fts',
      SELECT_COLUMNS,
      rowToHit,
      keyword,
      bounds,
      limit,
      index,
    );
  }

  /**
   * Search group messages whose text or filename contains `keyword`, best matches first.
   */
  async search(keyword: string, limit = 20, index?: SourceMsgSearchDb): Promise<BuddyMsgFtsHit[]> {
    const needle = keyword.trim();
    if (!needle) return [];

    const poolSize = Math.min(MAX_POOL, Math.max(limit * POOL_FACTOR, MIN_POOL));
    const rows = await searchFtsContent(this.qq, {
      table: 'group_msg_fts',
      columns: SELECT_COLUMNS,
      keyword: needle,
      index,
      poolSize,
    });

    const hits = rows.map(rowToHit);
    return rankByRelevance(hits, needle).slice(0, limit);
  }

  /** 带时间预算的群聊全文搜索：预算耗尽时返回已扫出的阶段性命中并标记 timedOut。 */
  async searchWithBudget(
    keyword: string,
    limit = 20,
    index?: SourceMsgSearchDb,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    const needle = keyword.trim();
    if (!needle) return { hits: [], timedOut: false };

    const sort = options.sort ?? 'relevance';
    const poolSize =
      sort === 'recent'
        ? Math.min(MAX_POOL, Math.max(limit, 64))
        : Math.min(MAX_POOL, Math.max(limit * POOL_FACTOR, MIN_POOL));
    const { rows, timedOut } = await searchFtsContentWithBudget(
      this.qq,
      {
        table: 'group_msg_fts',
        columns: SELECT_COLUMNS,
        keyword: needle,
        index,
        poolSize,
        bounds: options.bounds,
      },
      budget,
    );
    const hits = rows.map(rowToHit);
    const ordered = sort === 'recent' ? sortHitsNewestFirst(hits) : rankByRelevance(hits, needle);
    return { hits: ordered.slice(0, limit), timedOut };
  }

  /**
   * Search messages within a specific group. Filters by the indexed group-code
   * column `40027` (same value as group_msg_table.40027); `40021` is unindexed.
   */
  async searchInGroup(
    groupCode: string,
    keyword: string,
    limit = 20,
    index?: SourceMsgSearchDb,
  ): Promise<BuddyMsgFtsHit[]> {
    const needle = keyword.trim();
    if (!needle) return [];

    const poolSize = Math.min(MAX_POOL, Math.max(limit * POOL_FACTOR, MIN_POOL));
    const rows = await searchFtsContent(this.qq, {
      table: 'group_msg_fts',
      columns: SELECT_COLUMNS,
      keyword: needle,
      index,
      poolSize,
      partition: { column: '40027', value: groupCode },
    });

    const hits = rows.map(rowToHit);
    return rankByRelevance(hits, needle).slice(0, limit);
  }

  /** 带时间预算的单群聊会话搜索：预算耗尽时返回已扫出的阶段性命中并标记 timedOut。 */
  async searchInGroupWithBudget(
    groupCode: string,
    keyword: string,
    limit = 20,
    index?: SourceMsgSearchDb,
    budget: FtsContentSearchBudget = {},
    options: SearchFtsOptions = {},
  ): Promise<{ hits: BuddyMsgFtsHit[]; timedOut: boolean }> {
    const needle = keyword.trim();
    if (!needle) return { hits: [], timedOut: false };

    const sort = options.sort ?? 'relevance';
    const poolSize =
      sort === 'recent'
        ? Math.min(MAX_POOL, Math.max(limit, 64))
        : Math.min(MAX_POOL, Math.max(limit * POOL_FACTOR, MIN_POOL));
    const { rows, timedOut } = await searchFtsContentWithBudget(
      this.qq,
      {
        table: 'group_msg_fts',
        columns: SELECT_COLUMNS,
        keyword: needle,
        index,
        poolSize,
        bounds: options.bounds,
        partition: { column: '40027', value: groupCode },
      },
      budget,
    );
    const hits = rows.map(rowToHit);
    const ordered = sort === 'recent' ? sortHitsNewestFirst(hits) : rankByRelevance(hits, needle);
    return { hits: ordered.slice(0, limit), timedOut };
  }

  /**
   * Search only by filename.
   */
  async searchFiles(
    keyword: string,
    limit = 20,
    index?: SourceMsgSearchDb,
  ): Promise<BuddyMsgFtsHit[]> {
    const needle = keyword.trim();
    if (!needle) return [];

    const poolSize = Math.min(MAX_POOL, Math.max(limit * POOL_FACTOR, MIN_POOL));
    const rows = await searchFtsContent(this.qq, {
      table: 'group_msg_fts',
      columns: SELECT_COLUMNS,
      keyword: needle,
      index,
      poolSize,
      filenameOnly: true,
    });

    const hits = rows.map(rowToHit);
    return rankByRelevance(hits, needle).slice(0, limit);
  }

  /**
   * Top conversations by match count for `keyword` (text column 41701 only),
   * most matches first. The 40027 partition here IS the group code, so callers
   * can join group details directly.
   */
  async topConversationsByKeyword(
    keyword: string,
    limit = 20,
  ): Promise<Array<{ partition: bigint; count: number }>> {
    const needle = keyword.trim();
    if (!needle) return [];
    // Bounded inner scan: the GROUP BY/sort only sees the first 200k matching
    // rows, so a hot keyword can't hash 1.5M rows. Counts for very common
    // keywords are approximate but the top conversations stay correct enough.
    const rows = await this.qq.query(
      `SELECT "40027", COUNT(*) FROM (
        SELECT "40027" FROM group_msg_fts
          WHERE "41701" LIKE ? ESCAPE '\\'
          LIMIT 200000
      ) GROUP BY "40027"
        ORDER BY COUNT(*) DESC
        LIMIT ?`,
      [ftsLikePattern(needle), BigInt(limit)],
    );
    return rows.map((row) => ({
      partition: toBigint(row[0]),
      count: Number(row[1] ?? 0),
    }));
  }

  /**
   * Paginated messages of ONE group (40027 = group code) matching `keyword` in
   * the text column (41701). Uses the 40027 index to narrow the scan to the
   * group before applying LIKE. Newest first. `total` counts every match.
   */
  async searchInPartition(
    partition: bigint,
    keyword: string,
    limit = 20,
    offset = 0,
    lookAhead = false,
  ): Promise<{ items: BuddyMsgFtsHit[]; total: number }> {
    const needle = keyword.trim();
    if (!needle) return { items: [], total: 0 };
    const like = ftsLikePattern(needle);
    const [countRows, rows] = await Promise.all([
      lookAhead
        ? undefined
        : this.qq.query(
            `SELECT COUNT(*) FROM group_msg_fts
          WHERE "40027" = ? AND "41701" LIKE ? ESCAPE '\\'`,
            [partition, like],
          ),
      this.qq.query(
        `SELECT ${SELECT_COLUMNS} FROM group_msg_fts
          WHERE "40027" = ? AND "41701" LIKE ? ESCAPE '\\'
          ORDER BY "40050" DESC
          LIMIT ? OFFSET ?`,
        [partition, like, BigInt(lookAhead ? limit + 1 : limit), BigInt(offset)],
      ),
    ]);
    return {
      items: (lookAhead ? rows.slice(0, limit) : rows).map(rowToHit),
      total: lookAhead ? offset + rows.length : Number(countRows?.[0]?.[0] ?? 0),
    };
  }

  /**
   * Paginated files (filename column 41702) matching `keyword`, newest first.
   * `total` counts every matching file row for the "more" modal.
   */
  async searchFilesByKeyword(
    keyword: string,
    limit = 20,
    offset = 0,
    lookAhead = false,
    index?: SourceMsgSearchDb,
  ): Promise<{ items: BuddyMsgFtsHit[]; total: number }> {
    const needle = keyword.trim();
    if (!needle) return { items: [], total: 0 };
    if (lookAhead && offset === 0 && index) {
      const rows = await searchFtsFilePreview(needle, limit, index);
      if (rows) return { items: rows.slice(0, limit).map(rowToHit), total: rows.length };
    }
    const like = ftsLikePattern(needle);
    const [countRows, rows] = await Promise.all([
      lookAhead
        ? undefined
        : this.qq.query(`SELECT COUNT(*) FROM group_msg_fts WHERE "41702" LIKE ? ESCAPE '\\'`, [
            like,
          ]),
      this.qq.query(
        `SELECT ${SELECT_COLUMNS} FROM group_msg_fts
          WHERE "41702" LIKE ? ESCAPE '\\'
          ORDER BY "40050" DESC
          LIMIT ? OFFSET ?`,
        [like, BigInt(lookAhead ? limit + 1 : limit), BigInt(offset)],
      ),
    ]);
    return {
      items: (lookAhead ? rows.slice(0, limit) : rows).map(rowToHit),
      // 候选池只需判断是否截断，多读一项即可。
      total: countRows ? Number(countRows[0]?.[0] ?? 0) : offset + rows.length,
    };
  }

  /** Drop the cached native connection. Call on account switch / shutdown. */
  close(): void {
    this.qq.close();
  }
}

const rankByRelevance = rankHitsByRelevance;
const rowToHit = ftsRowToHit;
