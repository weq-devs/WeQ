import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SqlRow } from '@weq/native';
import type { QqDb } from '../qq_db';
import { databaseRequestSignal } from '../query_schedule';
import { type GroupSenderName, readSenderNames } from './group_sender_history';
import {
  type ProfileNameFilter,
  readProfileSenderNamePeriods,
} from './profile_sender_name_periods';

const MAX_SAVED_PROFILES = 128;
const MAX_BUILDS = 2;
const ACCESS_INTERVAL_MS = 60 * 60_000;

interface SourceVersion {
  identity: string;
  revision: string;
}

type IndexEntry = SourceVersion & { updated: number; accessed: number };

type Build = {
  source: SourceVersion;
  preview?: GroupSenderName[];
  outcome?: { ok: true } | { ok: false; error: unknown };
};

function sourceVersion(path: string): SourceVersion {
  const db = statSync(path);
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  return {
    identity: `${db.dev}:${db.ino}:${db.birthtimeMs}`,
    // QQ 的消息 ID 可能逆序入库，也可能原地修改或删除，使用数据库及 WAL 的变更判断刷新。
    revision: JSON.stringify([db.size, db.mtimeMs, db.ctimeMs, wal?.ino, wal?.size, wal?.mtimeMs]),
  };
}

/** 按打开的资料维护完整时段。分页只读取生成的结果，不参与原消息查询。 */
export class GroupSenderPeriodIndex {
  private db?: DatabaseSync;
  private readonly builds = new Map<string, Build>();
  private readonly stop = new AbortController();

  constructor(
    private readonly source: QqDb,
    private readonly path: string,
  ) {}

  close() {
    this.stop.abort();
    this.builds.clear();
    this.db?.close();
    this.db = undefined;
  }

  read(filter: ProfileNameFilter) {
    (filter.signal ?? databaseRequestSignal())?.throwIfAborted();
    this.stop.signal.throwIfAborted();
    const db = this.database();
    const allGroups = `${filter.senderUid}:`;
    const key = allGroups + (filter.groupCode ?? '');
    const source = sourceVersion(this.source.dbPath);
    const entry = this.entry(db, key);
    const cached = entry?.identity === source.identity ? entry : undefined;
    if (filter.groupCode && cached?.revision !== source.revision) {
      const shared = this.entry(db, allGroups);
      if (shared?.identity === source.identity && shared.revision === source.revision)
        return {
          rows: this.cachedPage(db, allGroups, shared, filter, filter.groupCode),
          indexPending: false,
        };
    }
    const previous = this.builds.get(key);
    const finished = previous?.source.identity === source.identity ? previous.outcome : undefined;
    if (previous?.outcome) this.builds.delete(key);
    if (!cached && finished && !finished.ok) throw finished.error;

    const offset = filter.offset ?? 0;
    const working = previous !== undefined && !previous.outcome;
    // 完成一次刷新后先发布该快照。若数据库仍在写入，下次主动读取再校准。
    const needsRefresh =
      !cached || (!finished && offset === 0 && cached.revision !== source.revision);
    if (!working && needsRefresh) {
      const running = [...this.builds.values()].filter((build) => !build.outcome).length;
      if (running < MAX_BUILDS) {
        this.pruneOutcomes();
        const build = { source };
        this.builds.set(key, build);
        void this.refresh(db, key, filter, build, cached);
      }
    }
    const indexPending = working || needsRefresh;
    if (!cached) {
      const preview = previous?.source.identity === source.identity ? previous.preview : undefined;
      return { rows: preview?.slice(offset, offset + filter.limit) ?? [], indexPending };
    }
    return { rows: this.cachedPage(db, key, cached, filter), indexPending };
  }

  private cachedPage(
    db: DatabaseSync,
    key: string,
    cached: IndexEntry,
    filter: ProfileNameFilter,
    sharedGroup?: string,
  ) {
    if (cached.accessed < Date.now() - ACCESS_INTERVAL_MS)
      db.prepare('UPDATE profile_name_targets SET accessed=? WHERE target=?').run(Date.now(), key);
    const page = db.prepare(
      `SELECT groupCode,uid,uin,name,kind,first,last FROM profile_name_periods
       WHERE target=? ${sharedGroup ? 'AND groupCode=?' : ''} ORDER BY position LIMIT ? OFFSET ?`,
    );
    page.setReturnArrays(true);
    const params = sharedGroup ? [key, sharedGroup] : [key];
    return readSenderNames(
      page.all(...params, filter.limit, filter.offset ?? 0) as unknown as SqlRow[],
    );
  }

  private entry(db: DatabaseSync, key: string) {
    return db
      .prepare(
        'SELECT identity, revision, updated, accessed FROM profile_name_targets WHERE target=?',
      )
      .get(key) as IndexEntry | undefined;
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
        CREATE TABLE IF NOT EXISTS profile_name_targets (
          target TEXT PRIMARY KEY, identity TEXT NOT NULL, revision TEXT NOT NULL,
          updated INTEGER NOT NULL, accessed INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS profile_name_periods (
          target TEXT NOT NULL REFERENCES profile_name_targets(target) ON DELETE CASCADE,
          position INTEGER NOT NULL, groupCode TEXT, uid TEXT NOT NULL, uin TEXT,
          name TEXT NOT NULL, kind TEXT NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL,
          PRIMARY KEY(target,position)
        ) WITHOUT ROWID;
      `);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
    return db;
  }

  private pruneOutcomes() {
    if (this.builds.size < MAX_SAVED_PROFILES) return;
    for (const [key, build] of this.builds) if (build.outcome) this.builds.delete(key);
  }

  private async refresh(
    db: DatabaseSync,
    key: string,
    filter: ProfileNameFilter,
    build: Build,
    cached: IndexEntry | undefined,
  ) {
    const { senderUid, groupCode } = filter;
    const target = { senderUid, groupCode, signal: this.stop.signal };
    try {
      if (!cached) {
        const preview = await readProfileSenderNamePeriods(this.source, target, true);
        this.stop.signal.throwIfAborted();
        if (sourceVersion(this.source.dbPath).identity === build.source.identity)
          build.preview = readSenderNames(preview);
      }
      const source = sourceVersion(this.source.dbPath);
      if (source.identity === build.source.identity) {
        const rows = await readProfileSenderNamePeriods(this.source, target);
        this.stop.signal.throwIfAborted();
        if (sourceVersion(this.source.dbPath).identity === source.identity)
          this.save(db, key, source, cached, rows);
      }
      build.outcome = { ok: true };
    } catch (error) {
      if (!this.stop.signal.aborted) build.outcome = { ok: false, error };
    } finally {
      build.preview = undefined;
    }
  }

  private save(
    db: DatabaseSync,
    key: string,
    source: SourceVersion,
    cached: IndexEntry | undefined,
    rows: SqlRow[],
  ) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.entry(db, key);
      // 其他窗口或进程可能已提交较新的同源结果。
      if (
        current?.identity !== source.identity ||
        (current.updated === cached?.updated && current.revision === cached.revision)
      ) {
        const now = Date.now();
        db.prepare(
          `INSERT INTO profile_name_targets VALUES (?,?,?,?,?) ON CONFLICT(target) DO UPDATE SET
           identity=excluded.identity,revision=excluded.revision,updated=excluded.updated,accessed=excluded.accessed`,
        ).run(key, source.identity, source.revision, now, now);
        db.prepare('DELETE FROM profile_name_periods WHERE target=?').run(key);
        const insert = db.prepare('INSERT INTO profile_name_periods VALUES (?,?,?,?,?,?,?,?,?)');
        for (const [position, row] of rows.entries()) insert.run(key, position, ...row);
        db.prepare(
          `DELETE FROM profile_name_targets WHERE target IN (
             SELECT target FROM profile_name_targets ORDER BY accessed DESC,updated DESC,target LIMIT -1 OFFSET ?
           )`,
        ).run(MAX_SAVED_PROFILES);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
