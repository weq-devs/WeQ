import { calendarParts, calendarStart, formatDate } from '@weq/time';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AgentLabUsage } from '@weq/agentlab';
import { classifyApiUsage } from './api_usage_categories';

export interface TokenUsageRecord extends AgentLabUsage {
  ts: number;
  /** 归属克隆体（构建/聊天）；WeQ 助手或未知则缺省。 */
  personaId?: string;
  /** 功能场景；细分用途由 feature 保存。 */
  scope: string;
}

export type ApiUsagePeriod = '24h' | '7d' | '30d' | 'retained';

interface UsageHistory {
  firstRecordAt: number | null;
  legacyMayBeIncomplete: boolean;
}

export interface ApiUsageSummary {
  totalTokens: number;
  recentTokens: number;
  totalCalls: number;
  recentCalls: number;
  unknownCalls: number;
  recentUnknownCalls: number;
}

export interface TokenStats {
  totalTokens: number;
  totalCalls: number;
  period: ApiUsagePeriod;
  range: { since: number | null; until: number };
  history: UsageHistory;
  knownCalls: number;
  unknownCalls: number;
  promptUnknownCalls: number;
  completionUnknownCalls: number;
  failedCalls: number;
  cancelledCalls: number;
  pendingCalls: number;
  interruptedCalls: number;
  /** 累计输入（prompt）/ 输出（completion）token，用于输入输出占比展示。 */
  promptTokens: number;
  completionTokens: number;
  /** 累计缓存读 / 缓存写 / 思考 token（仅统计上游明确返回的分项）。 */
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** 仅汇总返回了缓存读 / 思考分项请求的对应输入 / 输出基数，避免未记录分项的历史数据稀释占比。 */
  cachedPromptTokens: number;
  reasoningCompletionTokens: number;
  byModel: Array<
    UsageBucket & {
      key: string;
      model: string;
      providerId: string | null;
      providerName: string | null;
      providerKind: 'model' | 'tts';
    }
  >;
  byPersona: Array<{ personaId: string; tokens: number; calls: number; unknownCalls: number }>;
  byScope: Array<{ scope: string; tokens: number; calls: number; unknownCalls: number }>;
  byFeature: Array<{ feature: string; tokens: number; calls: number; unknownCalls: number }>;
  /** 业务大类及其用途明细；每条请求只归入一个大类和一个小类。 */
  byCategory: Array<
    UsageBucket & {
      category: string;
      label: string;
      features: Array<UsageBucket & { feature: string; label: string }>;
    }
  >;
  /** 最近 7／30 天的已知 token、请求与未知次数，包含北京时间的空白天。 */
  byDay: Array<UsageBucket & { day: string }>;
  /** 滚动 24 小时按整点分桶，空白小时补零。 */
  byHour: Array<UsageBucket & { hour: string }>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const LEGACY_RECORD_LIMIT = 5000;
const ASSISTANT_KEY = '__assistant__';

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeRecord(raw: unknown): TokenUsageRecord | null {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('model' in raw) ||
    typeof raw.model !== 'string' ||
    !('scope' in raw) ||
    typeof raw.scope !== 'string' ||
    !('ts' in raw) ||
    typeof raw.ts !== 'number' ||
    !Number.isFinite(raw.ts) ||
    !('kind' in raw) ||
    !['chat', 'embedding', 'vision', 'speech'].includes(String(raw.kind))
  )
    return null;
  if ('source' in raw && raw.source === 'local') return null;
  const value = raw as TokenUsageRecord;
  return {
    ...value,
    ts: Math.trunc(value.ts),
    promptTokens: tokenCount(value.promptTokens),
    completionTokens: tokenCount(value.completionTokens),
    totalTokens: tokenCount(value.totalTokens),
    cachedTokens: tokenCount(value.cachedTokens),
    cacheWriteTokens: tokenCount(value.cacheWriteTokens),
    reasoningTokens: tokenCount(value.reasoningTokens),
    status:
      value.status === 'pending' ||
      value.status === 'failed' ||
      value.status === 'cancelled' ||
      value.status === 'interrupted'
        ? value.status
        : 'success',
  };
}

interface TokenUsageOptions {
  legacyCacheRoots?: () => readonly string[];
  legacyFile?: string;
  onWriteError?: (error: unknown) => void;
}

const COUNTS = `
  COALESCE(SUM(total_tokens), 0) AS tokens,
  COUNT(*) AS calls,
  COUNT(*) - COUNT(total_tokens) AS unknownCalls
`;

/** 一个宿主共享同一份请求账本；汇总与每条请求的 upsert 在同一事务内完成。 */
export class TokenUsageStore {
  private database?: DatabaseSync;
  private upsert?: StatementSync;
  private migration?: Promise<void>;
  private lastWarningAt?: number;

  constructor(
    private readonly path: string,
    private readonly options: TokenUsageOptions = {},
  ) {}

  private db(): DatabaseSync {
    if (this.database) return this.database;
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 1000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS api_usage (
          id TEXT PRIMARY KEY NOT NULL,
          ts INTEGER NOT NULL,
          model TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope TEXT NOT NULL,
          feature TEXT,
          persona_id TEXT,
          provider_id TEXT,
          provider_name TEXT,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          total_tokens INTEGER,
          cached_tokens INTEGER,
          cache_write_tokens INTEGER,
          reasoning_tokens INTEGER,
          status TEXT NOT NULL,
          writer_pid INTEGER
        );
        CREATE INDEX IF NOT EXISTS api_usage_recent ON api_usage (ts, total_tokens);
        CREATE INDEX IF NOT EXISTS api_usage_pending
          ON api_usage (writer_pid) WHERE status = 'pending';
        CREATE TABLE IF NOT EXISTS api_usage_lifetime (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          calls INTEGER NOT NULL,
          tokens INTEGER NOT NULL,
          unknown_calls INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO api_usage_lifetime VALUES (1, 0, 0, 0);
        CREATE TRIGGER IF NOT EXISTS api_usage_insert AFTER INSERT ON api_usage BEGIN
          UPDATE api_usage_lifetime SET
            calls = calls + 1,
            tokens = tokens + COALESCE(NEW.total_tokens, 0),
            unknown_calls = unknown_calls + (NEW.total_tokens IS NULL)
          WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS api_usage_update
        AFTER UPDATE OF total_tokens ON api_usage
        WHEN OLD.total_tokens IS NOT NEW.total_tokens BEGIN
          UPDATE api_usage_lifetime SET
            tokens = tokens + COALESCE(NEW.total_tokens, 0) - COALESCE(OLD.total_tokens, 0),
            unknown_calls = unknown_calls + (NEW.total_tokens IS NULL) - (OLD.total_tokens IS NULL)
          WHERE id = 1;
        END;
        CREATE TABLE IF NOT EXISTS api_usage_imports (
          source TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          may_be_incomplete INTEGER NOT NULL,
          PRIMARY KEY (source, fingerprint)
        );
      `);
      const columns = new Set(
        (db.prepare('PRAGMA table_info(api_usage)').all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      for (const column of ['cached_tokens', 'cache_write_tokens', 'reasoning_tokens']) {
        if (!columns.has(column)) db.exec(`ALTER TABLE api_usage ADD COLUMN ${column} INTEGER`);
      }
      this.upsert = db.prepare(`
        INSERT INTO api_usage (
          id, ts, model, kind, scope, feature, persona_id, provider_id, provider_name,
          prompt_tokens, completion_tokens, total_tokens,
          cached_tokens, cache_write_tokens, reasoning_tokens,
          status, writer_pid
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = CASE WHEN excluded.writer_pid IS NULL THEN api_usage.scope ELSE excluded.scope END,
          feature = COALESCE(excluded.feature, api_usage.feature),
          persona_id = COALESCE(excluded.persona_id, api_usage.persona_id),
          provider_id = COALESCE(excluded.provider_id, api_usage.provider_id),
          provider_name = COALESCE(excluded.provider_name, api_usage.provider_name),
          ${[
            'prompt_tokens',
            'completion_tokens',
            'total_tokens',
            'cached_tokens',
            'cache_write_tokens',
            'reasoning_tokens',
          ]
            .map(
              (column) => `
            ${column} = CASE
              WHEN excluded.writer_pid IS NOT NULL
                OR (api_usage.status = 'interrupted' AND excluded.status <> 'interrupted')
              THEN COALESCE(excluded.${column}, api_usage.${column})
              ELSE COALESCE(api_usage.${column}, excluded.${column})
            END
          `,
            )
            .join(',')},
          status = CASE
            WHEN excluded.status IN ('pending', 'interrupted') AND api_usage.status <> 'pending'
              THEN api_usage.status
            WHEN excluded.writer_pid IS NULL AND api_usage.writer_pid IS NOT NULL
              THEN api_usage.status
            ELSE excluded.status
          END,
          writer_pid = COALESCE(excluded.writer_pid, api_usage.writer_pid)
        WHERE excluded.writer_pid IS NOT NULL OR api_usage.writer_pid IS NULL
      `);
      this.database = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private write(id: string, value: TokenUsageRecord, writerPid: number | null): void {
    this.db();
    const providerId =
      typeof value.providerId === 'string' && value.providerId.trim() ? value.providerId : null;
    this.upsert!.run(
      id,
      value.ts,
      value.model,
      value.kind,
      value.scope,
      typeof value.feature === 'string' ? value.feature : null,
      typeof value.personaId === 'string' ? value.personaId : null,
      providerId,
      providerId && typeof value.providerName === 'string' ? value.providerName : null,
      value.promptTokens,
      value.completionTokens,
      value.totalTokens,
      value.cachedTokens ?? null,
      value.cacheWriteTokens ?? null,
      value.reasoningTokens ?? null,
      value.status ?? 'success',
      writerPid,
    );
  }

  record(entry: TokenUsageRecord): void {
    const value = normalizeRecord(entry);
    if (!value) return;
    try {
      this.write(`request:${value.requestId || randomUUID()}`, value, process.pid);
    } catch (error) {
      const now = Date.now();
      if (this.lastWarningAt === undefined || now - this.lastWarningAt >= 60_000) {
        this.lastWarningAt = now;
        this.options.onWriteError?.(error);
      }
    }
  }

  private transaction<T>(db: DatabaseSync, begin: 'BEGIN' | 'BEGIN IMMEDIATE', run: () => T): T {
    db.exec(begin);
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 原账本只读；恢复流程换入新档后，下次进程启动可重新合并。 */
  migrateLegacy(): Promise<void> {
    this.migration ??= this.migrateLegacyFiles().catch((error: unknown) => {
      this.migration = undefined;
      throw new Error('旧版 API 用量记录读取失败，原始记录已保留', { cause: error });
    });
    return this.migration;
  }

  invalidateLegacyMigration(): void {
    this.migration = undefined;
  }

  private async migrateLegacyFiles(): Promise<void> {
    const roots = new Set((this.options.legacyCacheRoots?.() ?? []).map((root) => resolve(root)));
    const single = this.options.legacyFile;
    if (single) await this.importLegacy('standalone', single);
    for (const root of roots) {
      await this.importLegacy('global', join(root, 'api_usage', 'global.json'));
      const agentlab = join(root, 'agentlab');
      const accounts = await readdir(agentlab, { withFileTypes: true }).catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const account of accounts)
        if (account.isDirectory())
          await this.importLegacy(
            `account:${account.name}`,
            join(agentlab, account.name, 'usage.json'),
          );
    }
  }

  private async importLegacy(source: string, path: string): Promise<void> {
    const contents = await readFile(path, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (contents === null) return;
    const fingerprint = hash(contents);
    const db = this.db();
    if (
      db
        .prepare('SELECT 1 FROM api_usage_imports WHERE source = ? AND fingerprint = ?')
        .get(source, fingerprint)
    )
      return;
    const rows: unknown = JSON.parse(contents);
    if (!Array.isArray(rows)) throw new Error('API 用量记录格式无效');
    const occurrences = new Map<string, number>();
    for (let start = 0; start < rows.length; start += 256) {
      this.transaction(db, 'BEGIN IMMEDIATE', () => {
        for (const raw of rows.slice(start, start + 256)) {
          const value = normalizeRecord(raw);
          if (!value) continue;
          if (value.status === 'pending') value.status = 'interrupted';
          if (value.requestId) {
            this.write(`request:${value.requestId}`, value, null);
          } else {
            // 无 ID 的旧记录保留同账本内的重数，重复导入或搬迁同一账本时仍能去重。
            const key = legacyRecordKey(value);
            const occurrence = (occurrences.get(key) ?? 0) + 1;
            occurrences.set(key, occurrence);
            this.write(`legacy:${source}:${key}:${occurrence}`, value, null);
          }
        }
      });
      if (start + 256 < rows.length) await new Promise<void>((done) => setImmediate(done));
    }
    db.prepare('INSERT OR IGNORE INTO api_usage_imports VALUES (?, ?, ?)').run(
      source,
      fingerprint,
      Number(rows.length >= LEGACY_RECORD_LIMIT),
    );
  }

  getSummary(now = Date.now()): ApiUsageSummary {
    const db = this.db();
    return this.transaction(db, 'BEGIN', () => {
      const totals = db
        .prepare(
          'SELECT tokens, calls, unknown_calls AS unknownCalls FROM api_usage_lifetime WHERE id = 1',
        )
        .get() as unknown as UsageBucket;
      const recent = db
        .prepare(`
          SELECT ${COUNTS} FROM api_usage WHERE ts > ? AND ts <= ?
      `)
        .get(now - DAY_MS, now) as unknown as UsageBucket;
      return {
        totalTokens: totals.tokens,
        recentTokens: recent.tokens,
        totalCalls: totals.calls,
        recentCalls: recent.calls,
        unknownCalls: totals.unknownCalls,
        recentUnknownCalls: recent.unknownCalls,
      };
    });
  }

  private interruptExitedWriters(db: DatabaseSync): void {
    const writers = db
      .prepare(`
      SELECT DISTINCT writer_pid FROM api_usage WHERE status = 'pending' AND writer_pid <> ?
    `)
      .all(process.pid) as Array<{ writer_pid: number }>;
    for (const { writer_pid } of writers) {
      try {
        process.kill(writer_pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH')
          db.prepare(
            "UPDATE api_usage SET status = 'interrupted' WHERE status = 'pending' AND writer_pid = ?",
          ).run(writer_pid);
      }
    }
  }

  getStats(period: ApiUsagePeriod = 'retained', now = Date.now()): TokenStats {
    const db = this.db();
    this.interruptExitedWriters(db);
    return this.transaction(db, 'BEGIN', () => this.readStats(db, period, now));
  }

  private readStats(db: DatabaseSync, period: ApiUsagePeriod, now: number): TokenStats {
    const nowHour = Math.floor(now / HOUR_MS);
    const date = calendarParts(now)!;
    const todayStart = calendarStart(date.year, date.month, date.day);
    const days = period === '7d' ? 7 : 30;
    const since =
      period === 'retained'
        ? null
        : period === '24h'
          ? now - DAY_MS
          : todayStart - (days - 1) * DAY_MS;
    const start = since === null ? Number.MIN_SAFE_INTEGER : since + Number(period === '24h');
    const end = since === null ? Number.MAX_SAFE_INTEGER : now;
    const history: UsageHistory = {
      firstRecordAt:
        (db.prepare('SELECT ts FROM api_usage ORDER BY ts LIMIT 1').get()?.ts as
          | number
          | undefined) ?? null,
      legacyMayBeIncomplete: Boolean(
        db.prepare('SELECT 1 FROM api_usage_imports WHERE may_be_incomplete = 1 LIMIT 1').get(),
      ),
    };
    const stats = db
      .prepare(`
      SELECT
        ${COUNTS},
        COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
        COALESCE(SUM(completion_tokens), 0) AS completionTokens,
        COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
        COALESCE(SUM(CASE WHEN cached_tokens IS NOT NULL THEN prompt_tokens ELSE 0 END), 0) AS cachedPromptTokens,
        COALESCE(SUM(CASE WHEN reasoning_tokens IS NOT NULL THEN completion_tokens ELSE 0 END), 0) AS reasoningCompletionTokens,
        COUNT(*) - COUNT(prompt_tokens) AS promptUnknownCalls,
        COUNT(*) - COUNT(completion_tokens) AS completionUnknownCalls,
        COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failedCalls,
        COUNT(CASE WHEN status = 'cancelled' THEN 1 END) AS cancelledCalls,
        COUNT(CASE WHEN status = 'pending' THEN 1 END) AS pendingCalls,
        COUNT(CASE WHEN status = 'interrupted' THEN 1 END) AS interruptedCalls
      FROM api_usage WHERE ts BETWEEN ? AND ?
    `)
      .get(start, end) as unknown as UsageBucket &
      Pick<
        TokenStats,
        | 'promptTokens'
        | 'completionTokens'
        | 'cachedTokens'
        | 'cacheWriteTokens'
        | 'reasoningTokens'
        | 'cachedPromptTokens'
        | 'reasoningCompletionTokens'
        | 'promptUnknownCalls'
        | 'completionUnknownCalls'
        | 'failedCalls'
        | 'cancelledCalls'
        | 'pendingCalls'
        | 'interruptedCalls'
      >;
    const groups = db
      .prepare(`
      SELECT ${COUNTS}, model, kind, scope, feature, persona_id AS personaId,
             provider_id AS providerId, provider_name AS providerName, MAX(ts) AS latest
      FROM api_usage WHERE ts BETWEEN ? AND ?
      GROUP BY model, kind, scope, feature, persona_id, provider_id, provider_name
      ORDER BY latest
    `)
      .iterate(start, end) as Iterable<
      UsageBucket &
        Pick<
          TokenUsageRecord,
          'model' | 'kind' | 'scope' | 'feature' | 'personaId' | 'providerId' | 'providerName'
        >
    >;
    const byModel = new Map<string, UsageBucket>();
    const models = new Map<string, Omit<TokenStats['byModel'][number], keyof UsageBucket>>();
    const byPersona = new Map<string, UsageBucket>();
    const byScope = new Map<string, UsageBucket>();
    const byFeature = new Map<string, UsageBucket>();
    const categories = new Map<
      string,
      {
        label: string;
        features: Map<string, UsageBucket>;
        labels: Map<string, string>;
      }
    >();
    const byCategory = new Map<string, UsageBucket>();
    for (const r of groups) {
      const providerId =
        typeof r.providerId === 'string' && r.providerId.trim() ? r.providerId : null;
      const providerKind = r.kind === 'speech' ? 'tts' : 'model';
      const modelKey = JSON.stringify([providerKind, providerId, r.model]);
      bump(byModel, modelKey, r);
      models.set(modelKey, {
        key: modelKey,
        model: r.model,
        providerId,
        providerKind,
        providerName: providerId && typeof r.providerName === 'string' ? r.providerName : null,
      });
      bump(
        byPersona,
        r.personaId ?? (r.scope === 'assistant' ? ASSISTANT_KEY : '__unassigned__'),
        r,
      );
      bump(byScope, r.scope, r);
      bump(byFeature, r.feature ?? r.scope, r);
      const { category, categoryLabel, feature, featureLabel } = classifyApiUsage(r);
      let group = categories.get(category);
      if (!group) {
        group = { label: categoryLabel, features: new Map(), labels: new Map() };
        categories.set(category, group);
      }
      group.labels.set(feature, featureLabel);
      bump(group.features, feature, r);
      bump(byCategory, category, r);
    }

    // 仅聚合可见的趋势范围；滚动区间首尾均可能是未满一小时的桶。
    const firstDay = todayStart - (days - 1) * DAY_MS;
    const dayBuckets = this.trend(db, Math.max(firstDay, start), now, firstDay, DAY_MS);
    const byDay: TokenStats['byDay'] = Array.from({ length: days }, (_, index) => {
      return {
        day: formatDate(firstDay + index * DAY_MS),
        ...(dayBuckets.get(index) ?? emptyBucket()),
      };
    });
    const hourStart = now - DAY_MS;
    const firstHour = Math.floor(hourStart / HOUR_MS);
    const hourly = this.trend(db, Math.max(hourStart, start), now, firstHour * HOUR_MS, HOUR_MS);
    const byHour: TokenStats['byHour'] = [];
    for (let h = firstHour; h <= nowHour; h += 1) {
      const label = `${String(calendarParts(h * HOUR_MS)!.hour).padStart(2, '0')}:00`;
      byHour.push({ hour: label, ...(hourly.get(h - firstHour) ?? emptyBucket()) });
    }

    const { tokens, calls, ...counts } = stats;
    return {
      ...counts,
      totalTokens: tokens,
      totalCalls: calls,
      period,
      range: { since, until: now },
      history,
      knownCalls: calls - counts.unknownCalls,
      byModel: toSorted(byModel).map(([key, v]) => ({ ...models.get(key)!, ...v })),
      byPersona: toSorted(byPersona).map(([personaId, v]) => ({ personaId, ...v })),
      byScope: toSorted(byScope).map(([scope, v]) => ({ scope, ...v })),
      byFeature: toSorted(byFeature).map(([feature, v]) => ({ feature, ...v })),
      byCategory: toSorted(byCategory).map(([category, v]) => {
        const group = categories.get(category)!;
        return {
          category,
          label: group.label,
          ...v,
          features: toSorted(group.features).map(([feature, bucket]) => ({
            feature,
            label: group.labels.get(feature)!,
            ...bucket,
          })),
        };
      }),
      byDay,
      byHour,
    };
  }

  private trend(
    db: DatabaseSync,
    start: number,
    end: number,
    anchor: number,
    unit: number,
  ): Map<number, UsageBucket> {
    const rows = db
      .prepare(`
      SELECT CAST((ts - ?) / ? AS INTEGER) AS bucket, ${COUNTS}
      FROM api_usage WHERE ts BETWEEN ? AND ? GROUP BY bucket
    `)
      .all(anchor, unit, start, end) as unknown as Array<UsageBucket & { bucket: number }>;
    return new Map(rows.map(({ bucket, ...counts }) => [bucket, counts]));
  }
}

interface UsageBucket {
  tokens: number;
  calls: number;
  unknownCalls: number;
}

function bump(map: Map<string, UsageBucket>, key: string, row: UsageBucket): void {
  const cur = map.get(key) ?? emptyBucket();
  cur.tokens += row.tokens;
  cur.calls += row.calls;
  cur.unknownCalls += row.unknownCalls;
  map.set(key, cur);
}

function emptyBucket(): UsageBucket {
  return { tokens: 0, calls: 0, unknownCalls: 0 };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function legacyRecordKey(value: TokenUsageRecord): string {
  return hash(
    JSON.stringify([
      value.ts,
      value.model,
      value.kind,
      value.scope,
      value.feature,
      value.personaId,
      value.providerId,
      value.providerName,
      value.status,
      value.promptTokens,
      value.completionTokens,
      value.totalTokens,
      value.stream,
    ]),
  );
}

function toSorted(map: Map<string, UsageBucket>): Array<[string, UsageBucket]> {
  return [...map.entries()].sort(
    (a, b) => b[1].tokens - a[1].tokens || b[1].calls - a[1].calls || a[0].localeCompare(b[0]),
  );
}

export { ASSISTANT_KEY };
