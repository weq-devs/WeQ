import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SqlRow } from '@weq/native';
import type { QqDb } from '../qq_db';
import { databaseRequestSignal, withDatabasePriority } from '../query_schedule';
import { type GroupSenderName, readSenderNames } from './group_sender_history';
import type { ProfileNameFilter } from './profile_sender_name_periods';
import { createSenderNameBlockTables, SenderNameBlocks } from './sender_name_blocks';
import { senderNameSource, type SenderNameSourceRow } from './sender_name_source';
import type { GroupMsg } from './types';

const MAX_PROFILES = 128;
const MAX_BUILDS = 2;
const READER_IDLE_MS = 15_000;
const UNKNOWN_CHANGE_MS = 10 * 60_000;
const PERIODIC_RECHECK_MS = 24 * 60 * 60_000;
const ACCESS_INTERVAL_MS = 60 * 60_000;
const READ_BUDGET_MS = 15;

type SourceVersion = { identity: string; revision: string };
type Target = SourceVersion & {
  target: string;
  uid: string;
  grp: string;
  phase: 'scan' | 'prune' | 'ready';
  cursor: string | null;
  generation: number;
  version: number;
  updated: number;
  accessed: number;
};

type ObservedMessage = Pick<GroupMsg, 'msgId' | 'senderUid' | 'targetGroupCode'>;

function sourceVersion(path: string): SourceVersion {
  const db = statSync(path);
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  return {
    identity: `${db.dev}:${db.ino}:${db.birthtimeMs}`,
    revision: JSON.stringify([db.size, db.mtimeMs, db.ctimeMs, wal?.ino, wal?.size, wal?.mtimeMs]),
  };
}

/** 按资料访问启动可续读的历史扫描。明确的新消息和修改只更新涉及的小块。 */
export class GroupSenderPeriodIndex {
  private db?: DatabaseSync;
  private blocks?: SenderNameBlocks;
  private legacy = false;
  private readonly running = new Set<string>();
  private readonly readers = new Map<string, number>();
  private readonly errors = new Map<string, unknown>();
  private readonly synchronized = new Set<string>();
  private observedRevision?: string;
  private readonly changed = new Map<string, Set<string>>();
  private observing = false;
  private readonly stop = new AbortController();
  private source?: ReturnType<typeof senderNameSource>;
  private sourceWork = Promise.resolve();

  constructor(
    private readonly qq: QqDb,
    private readonly path: string,
  ) {}

  close() {
    this.stop.abort();
    this.changed.clear();
    this.db?.close();
    this.db = undefined;
    this.blocks = undefined;
  }

  read(filter: ProfileNameFilter) {
    (filter.signal ?? databaseRequestSignal())?.throwIfAborted();
    this.stop.signal.throwIfAborted();
    const db = this.database();
    const source = sourceVersion(this.qq.dbPath);
    const all = `${filter.senderUid}:`;
    const requested = all + (filter.groupCode ?? '');
    const shared = filter.groupCode ? this.entry(db, all) : undefined;
    const dedicated = filter.groupCode ? this.entry(db, requested) : undefined;
    const target =
      shared?.identity === source.identity &&
      (shared.phase === 'ready' ||
        dedicated?.identity !== source.identity ||
        dedicated.phase !== 'ready')
        ? all
        : requested;
    let row = this.entry(db, target);
    if (row?.identity !== source.identity) {
      this.synchronized.delete(target);
      this.errors.delete(target);
      this.transaction(db, () => {
        db.prepare('DELETE FROM sender_history_targets WHERE target=?').run(target);
        db.prepare(`INSERT INTO sender_history_targets
          (target,uid,grp,identity,revision,phase,generation,version,updated,accessed)
          VALUES (?,?,?,?,?,'scan',1,0,0,?)`).run(
          target,
          filter.senderUid,
          target === all ? '' : filter.groupCode!,
          source.identity,
          source.revision,
          Date.now(),
        );
        this.trim(db, target);
      });
      row = this.entry(db, target)!;
    }
    const now = Date.now();
    this.readers.set(target, now);
    if (now - row.accessed >= ACCESS_INTERVAL_MS)
      db.prepare('UPDATE sender_history_targets SET accessed=? WHERE target=?').run(now, target);
    const error = this.errors.get(target);
    if (error !== undefined) {
      this.errors.delete(target);
      throw error;
    }
    const revisionChanged = row.revision !== source.revision;
    const observed = this.synchronized.has(target) && this.observedRevision === source.revision;
    const stale =
      revisionChanged &&
      (!observed || now - row.updated >= PERIODIC_RECHECK_MS) &&
      now - row.updated >= UNKNOWN_CHANGE_MS;
    if (row.phase === 'ready' && !revisionChanged) this.synchronized.add(target);
    if (
      !this.running.has(target) &&
      this.running.size < MAX_BUILDS &&
      (row.phase !== 'ready' || (stale && (filter.offset ?? 0) === 0))
    ) {
      if (row.phase === 'ready') {
        db.prepare(`UPDATE sender_history_targets SET generation=generation+1, cursor=NULL,
          phase='scan', revision=?, version=version+1 WHERE target=? AND phase='ready' AND generation=?`).run(
          source.revision,
          target,
          row.generation,
        );
        row = this.entry(db, target)!;
      }
      this.running.add(target);
      void withDatabasePriority('background', () => this.build(db, target), this.stop.signal);
    }

    const indexPending = row.phase !== 'ready' || stale;
    let rows: GroupSenderName[] = [];
    if (!filter.statusOnly) {
      const legacy =
        row.phase !== 'ready' ? this.legacyPage(db, target, source.identity, filter) : undefined;
      rows = legacy ?? this.blocks!.page(target, filter);
    }
    return { rows, indexPending, revision: `${target}:${row.version}` };
  }

  /** 活跃资料的入库通知提供精确的群和消息号。其他人的消息不会补读原库。 */
  observe(messages: readonly ObservedMessage[]) {
    if (!this.db || this.stop.signal.aborted) return;
    try {
      this.observedRevision = sourceVersion(this.qq.dbPath).revision;
      if (!messages.length) return;
      const indexed = this.db.prepare(
        'SELECT 1 FROM sender_history_targets WHERE target IN (?,?) LIMIT 1',
      );
      const checks = new Map<string, boolean>();
      for (const msg of messages) {
        const all = `${msg.senderUid}:`;
        const key = all + msg.targetGroupCode;
        let exists = checks.get(key);
        if (exists === undefined) {
          exists = Boolean(indexed.get(all, key));
          checks.set(key, exists);
        }
        if (exists) this.queue(msg.targetGroupCode, String(msg.msgId));
      }
    } catch (error) {
      this.observedRevision = undefined;
      console.warn('[历史称呼] 无法接收消息变化', error);
    }
  }

  messageChanged(group: string, id: string) {
    if (!this.db || this.stop.signal.aborted) return;
    this.queue(group, id);
  }

  private queue(group: string, id: string) {
    let ids = this.changed.get(group);
    if (!ids) {
      ids = new Set();
      this.changed.set(group, ids);
    }
    ids.add(id);
    if (this.observing) return;
    this.observing = true;
    setImmediate(
      () => void withDatabasePriority('background', () => this.flush(), this.stop.signal),
    );
  }

  private async flush() {
    try {
      while (this.db && this.changed.size && !this.stop.signal.aborted) {
        const [group, queue] = this.changed.entries().next().value!;
        const ids = [...queue].slice(0, 64);
        for (const id of ids) queue.delete(id);
        if (!queue.size) this.changed.delete(group);
        const db = this.db;
        await this.withSourceWork(async () => {
          const source = await this.sourceReader();
          const rows = source ? await source.messages(group, ids) : [];
          this.stop.signal.throwIfAborted();
          const version = sourceVersion(this.qq.dbPath);
          this.transaction(db, () => {
            const keys = ids.map((id) => `${group}:${id}`);
            const existing = db
              .prepare(`SELECT DISTINCT target FROM sender_history_observations
            WHERE message IN (SELECT value FROM json_each(?))`)
              .all(JSON.stringify(keys));
            const targets = new Set(existing.map((row) => String(row.target)));
            for (const row of rows) {
              targets.add(`${row.uid}:`);
              targets.add(`${row.uid}:${group}`);
            }
            for (const target of targets) {
              const entry = this.entry(db, target);
              if (!entry || entry.identity !== version.identity) continue;
              const observations = this.observations(rows, entry);
              const current = new Set(observations.map((row) => `${row.message}:${row.scope}`));
              const removed = this.blocks!.messageScopes(target, keys).filter(
                (row) => !current.has(`${row.message}:${row.scope}`),
              );
              if (this.blocks!.apply(target, entry.generation, observations, removed))
                db.prepare(
                  'UPDATE sender_history_targets SET version=version+1 WHERE target=?',
                ).run(target);
            }
          });
        });
        await new Promise<void>((done) => setImmediate(done));
      }
    } catch (error) {
      // 未确认的变化由下一次资料读取或定期对账补齐。
      this.observedRevision = undefined;
      this.changed.clear();
      if (!this.stop.signal.aborted) console.warn('[历史称呼] 更新已索引消息失败', error);
    } finally {
      this.observing = false;
    }
  }

  private observations(rows: readonly SenderNameSourceRow[], entry: Target) {
    return rows
      .filter((row) => row.uid === entry.uid && (!entry.grp || entry.grp === row.group))
      .flatMap((row) =>
        entry.grp ? row.observations.filter((item) => item.scope === entry.grp) : row.observations,
      );
  }

  private sourceReader() {
    this.source ??= senderNameSource(this.qq).catch((error: unknown) => {
      this.source = undefined;
      throw error;
    });
    return this.source;
  }

  private withSourceWork<T>(work: () => Promise<T>) {
    const pending = this.sourceWork.then(() => {
      this.stop.signal.throwIfAborted();
      return work();
    });
    this.sourceWork = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private async build(db: DatabaseSync, target: string) {
    let size = 256;
    let quick = 0;
    try {
      const source = await this.sourceReader();
      while ((this.readers.get(target) ?? 0) > Date.now() - READER_IDLE_MS) {
        this.stop.signal.throwIfAborted();
        const before = this.entry(db, target);
        if (!before || before.phase === 'ready') return;
        if (sourceVersion(this.qq.dbPath).identity !== before.identity) return;

        if (before.phase === 'prune') {
          this.transaction(db, () => {
            const current = this.entry(db, target);
            if (
              current?.phase !== 'prune' ||
              current.generation !== before.generation ||
              current.identity !== before.identity
            )
              return;
            const removed = this.blocks!.stale(target, before.generation);
            if (removed.length) {
              this.blocks!.apply(target, before.generation, [], removed);
              db.prepare('UPDATE sender_history_targets SET version=version+1 WHERE target=?').run(
                target,
              );
              return;
            }
            db.prepare(`UPDATE sender_history_targets SET phase='ready', cursor=NULL,
              version=version+1, updated=? WHERE target=?`).run(Date.now(), target);
            this.synchronized.add(target);
            if (this.legacy)
              db.prepare('DELETE FROM profile_name_targets WHERE target=? AND identity=?').run(
                target,
                before.identity,
              );
            this.trim(db, target);
          });
        } else {
          await this.withSourceWork(async () => {
            const start = performance.now();
            const page = source
              ? await source.page(before.uid, before.grp || undefined, before.cursor, size)
              : undefined;
            this.stop.signal.throwIfAborted();
            const readElapsed = performance.now() - start;
            const writeStart = performance.now();
            this.transaction(db, () => {
              const current = this.entry(db, target);
              if (
                current?.generation !== before.generation ||
                current.cursor !== before.cursor ||
                current.phase !== 'scan' ||
                current.identity !== before.identity
              )
                return;
              const changed = this.blocks!.apply(
                target,
                before.generation,
                this.observations(page?.rows ?? [], before),
                [],
              );
              const next =
                page && page.cursor !== null && page.scanned === page.limit ? 'scan' : 'prune';
              db.prepare(
                'UPDATE sender_history_targets SET cursor=?,phase=?,version=version+? WHERE target=?',
              ).run(page?.cursor ?? null, next, Number(changed || next !== before.phase), target);
            });
            if (page) {
              size = page.limit;
              const writeElapsed = performance.now() - writeStart;
              if (writeElapsed > READ_BUDGET_MS) size = Math.max(1, Math.floor(size / 2));
              quick = readElapsed + writeElapsed < READ_BUDGET_MS / 2 ? quick + 1 : 0;
              if (quick >= 3) {
                size = Math.min(1024, size * 2);
                quick = 0;
              }
            }
          });
        }
        await new Promise<void>((done) => setImmediate(done));
      }
    } catch (error) {
      if (!this.stop.signal.aborted) this.errors.set(target, error);
    } finally {
      this.running.delete(target);
    }
  }

  private legacyPage(
    db: DatabaseSync,
    target: string,
    identity: string,
    filter: ProfileNameFilter,
  ) {
    if (!this.legacy) return undefined;
    const exists = db.prepare('SELECT 1 FROM profile_name_targets WHERE target=? AND identity=?');
    const fallback = `${filter.senderUid}:`;
    const saved = exists.get(target, identity)
      ? target
      : filter.groupCode && exists.get(fallback, identity)
        ? fallback
        : undefined;
    if (!saved) return undefined;
    const scope = filter.groupCode ?? '';
    const scoped = filter.groupCode !== undefined || filter.historyName !== undefined;
    const stmt = db.prepare(`SELECT groupCode,uid,uin,name,kind,
      ${filter.summary ? 'min(first) AS first,max(last) AS last' : 'first,last'}
      FROM profile_name_periods WHERE target=?
      ${scoped ? "AND coalesce(groupCode,'')=?" : ''}
      ${filter.historyName !== undefined ? 'AND name=?' : ''}
      ${filter.summary ? 'GROUP BY groupCode,name,kind' : ''}
      ORDER BY groupCode IS NOT NULL,last DESC,groupCode,name,first DESC LIMIT ? OFFSET ?`);
    stmt.setReturnArrays(true);
    return readSenderNames(
      stmt.all(
        saved,
        ...(scoped ? [scope] : []),
        ...(filter.historyName !== undefined ? [filter.historyName] : []),
        filter.limit,
        filter.offset ?? 0,
      ) as unknown as SqlRow[],
    );
  }

  private trim(db: DatabaseSync, keep: string) {
    const removed = db
      .prepare(`DELETE FROM sender_history_targets WHERE target IN (
      SELECT target FROM sender_history_targets WHERE target<>?
      ORDER BY accessed DESC,updated DESC,target LIMIT -1 OFFSET ?
    ) RETURNING target`)
      .all(keep, MAX_PROFILES - 1);
    for (const row of removed) {
      const target = String(row.target);
      this.readers.delete(target);
      this.errors.delete(target);
      this.synchronized.delete(target);
    }
  }

  private entry(db: DatabaseSync, target: string) {
    return db.prepare('SELECT * FROM sender_history_targets WHERE target=?').get(target) as
      | Target
      | undefined;
  }

  private transaction(db: DatabaseSync, write: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      write();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  private database() {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout=1000;
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS sender_history_targets (
          target TEXT PRIMARY KEY, uid TEXT NOT NULL, grp TEXT NOT NULL,
          identity TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL, cursor TEXT,
          generation INTEGER NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL, accessed INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
      createSenderNameBlockTables(db);
      this.legacy = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE name='profile_name_targets'`).get(),
      );
    } catch (error) {
      db.close();
      throw error;
    }
    this.blocks = new SenderNameBlocks(db);
    this.db = db;
    return db;
  }
}
