import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { SqlRow } from '@weq/native';
import { readSenderNames } from './group_sender_history';
import type { ProfileNameFilter } from './profile_sender_name_periods';
import { senderNameEvidence } from './sender_name_source';

const UNIFORM_LIMIT = 2048;
const MIXED_LIMIT = 512;
const RUN_LIMIT = 32;

export type NameObservation = {
  message: string;
  scope: string;
  name: string;
  point: string;
  uin: string;
};
type SavedObservation = NameObservation & { block: number; generation: number };
type Run = { name: string; first: string; last: string; uin: string; start: number };
type Block = { id: number; scope: string; fence: string; count: number };

export function createSenderNameBlockTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sender_history_blocks (
      id INTEGER PRIMARY KEY, target TEXT NOT NULL REFERENCES sender_history_targets(target) ON DELETE CASCADE,
      scope TEXT NOT NULL, fence TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(target,scope,fence)
    );
    CREATE TABLE IF NOT EXISTS sender_history_observations (
      target TEXT NOT NULL REFERENCES sender_history_targets(target) ON DELETE CASCADE,
      message TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL, point TEXT NOT NULL,
      uin TEXT NOT NULL, block INTEGER NOT NULL REFERENCES sender_history_blocks(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL,
      PRIMARY KEY(target,message,scope)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sender_history_observations_block
      ON sender_history_observations(block,point);
    CREATE INDEX IF NOT EXISTS sender_history_observations_generation
      ON sender_history_observations(target,generation);
    CREATE INDEX IF NOT EXISTS sender_history_observations_message
      ON sender_history_observations(message,target);
    CREATE TABLE IF NOT EXISTS sender_history_runs (
      block INTEGER NOT NULL REFERENCES sender_history_blocks(id) ON DELETE CASCADE,
      target TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, uin TEXT NOT NULL,
      PRIMARY KEY(target,scope,first)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sender_history_runs_block ON sender_history_runs(block);
    CREATE INDEX IF NOT EXISTS sender_history_runs_name ON sender_history_runs(target,scope,name,first);
    CREATE INDEX IF NOT EXISTS sender_history_runs_name_last ON sender_history_runs(target,scope,name,last);
    CREATE TABLE IF NOT EXISTS sender_history_names (
      target TEXT NOT NULL REFERENCES sender_history_targets(target) ON DELETE CASCADE,
      scope TEXT NOT NULL, name TEXT NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, uin TEXT NOT NULL,
      PRIMARY KEY(target,scope,name)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sender_history_names_order
      ON sender_history_names(target,(scope<>''),last DESC,scope,name);
  `);
}

function runsOf(rows: readonly NameObservation[]) {
  const runs: Run[] = [];
  for (const [start, row] of rows.entries()) {
    const previous = runs.at(-1);
    if (previous?.name === row.name) previous.last = row.point;
    else runs.push({ name: row.name, first: row.point, last: row.point, uin: row.uin, start });
  }
  return runs;
}

/** 保存原消息的轻量锚点，拆分和合并只接触被改动的小块。 */
export class SenderNameBlocks {
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {}

  private sql(text: string) {
    let stmt = this.statements.get(text);
    if (!stmt) {
      stmt = this.db.prepare(text);
      this.statements.set(text, stmt);
    }
    return stmt;
  }

  apply(
    target: string,
    generation: number,
    observations: readonly NameObservation[],
    removed: readonly { message: string; scope: string }[],
  ) {
    const dirty = new Map<number, NameObservation[] | null>();
    const get = this.sql(
      'SELECT message,scope,name,point,uin,block,generation FROM sender_history_observations WHERE target=? AND message=? AND scope=?',
    );
    const drop = this.sql(
      'DELETE FROM sender_history_observations WHERE target=? AND message=? AND scope=? RETURNING block',
    );
    for (const { message, scope } of removed) {
      const row = drop.get(target, message, scope);
      if (row) dirty.set(Number(row.block), null);
    }

    const save = this.sql(`INSERT INTO sender_history_observations VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(target,message,scope) DO UPDATE SET
      name=excluded.name,point=excluded.point,uin=excluded.uin,block=excluded.block,generation=excluded.generation`);
    for (const row of observations) {
      const old = get.get(target, row.message, row.scope) as SavedObservation | undefined;
      const same = old?.name === row.name && old.point === row.point && old.uin === row.uin;
      if (same && old.generation === generation) continue;
      const block =
        old?.point === row.point ? old.block : this.findBlock(target, row.scope, row.point);
      save.run(target, row.message, row.scope, row.name, row.point, row.uin, block, generation);
      if (same) continue;
      if (old) {
        dirty.set(old.block, null);
        dirty.set(block, null);
      } else {
        const appended = dirty.get(block);
        if (appended) appended.push(row);
        else if (appended === undefined) dirty.set(block, [row]);
      }
    }

    const affectedNames = new Map<string, Set<string>>();
    for (const [block, appended] of dirty) {
      const info = this.sql(
        'SELECT id,scope,fence,count FROM sender_history_blocks WHERE id=?',
      ).get(block) as Block | undefined;
      if (info && (!appended || !this.extend(target, info, appended, affectedNames)))
        this.rebuild(target, info, affectedNames);
    }
    for (const [scope, names] of affectedNames)
      for (const name of names) this.updateSummary(target, scope, name);
    return dirty.size > 0;
  }

  private findBlock(target: string, scope: string, point: string) {
    const before = this.sql(`SELECT id FROM sender_history_blocks
      WHERE target=? AND scope=? AND fence<=? ORDER BY fence DESC LIMIT 1`).get(
      target,
      scope,
      point,
    );
    if (before) return Number(before.id);
    const first = this.sql(`SELECT id FROM sender_history_blocks
      WHERE target=? AND scope=? ORDER BY fence LIMIT 1`).get(target, scope);
    return first ? Number(first.id) : this.create(target, scope, '');
  }

  private create(target: string, scope: string, fence: string) {
    return Number(
      this.sql('INSERT INTO sender_history_blocks(target,scope,fence) VALUES (?,?,?)').run(
        target,
        scope,
        fence,
      ).lastInsertRowid,
    );
  }

  private rows(id: number) {
    return this.sql(`SELECT message,scope,name,point,uin FROM sender_history_observations
      WHERE block=? ORDER BY point`).all(id) as unknown as NameObservation[];
  }

  private clearRuns(id: number, scope: string, changed: Map<string, Set<string>>) {
    const names = this.affected(scope, changed);
    for (const row of this.sql('DELETE FROM sender_history_runs WHERE block=? RETURNING name').all(
      id,
    ))
      names.add(String(row.name));
    return names;
  }

  private affected(scope: string, changed: Map<string, Set<string>>) {
    let names = changed.get(scope);
    if (!names) {
      names = new Set();
      changed.set(scope, names);
    }
    return names;
  }

  /** 纯追加或向前补齐时只改边界，避免反复重读整个同名块。 */
  private extend(
    target: string,
    block: Block,
    added: NameObservation[],
    changed: Map<string, Set<string>>,
  ) {
    if (!block.count) return false;
    const existing = this.sql(
      'SELECT name,first,last FROM sender_history_runs WHERE block=? ORDER BY first',
    ).all(block.id) as Pick<Run, 'name' | 'first' | 'last'>[];
    const first = existing[0];
    const last = existing.at(-1);
    if (!first || !last) return false;
    added.sort((a, b) => (a.point < b.point ? -1 : Number(a.point > b.point)));
    const prepend = added.at(-1)!.point < first.first;
    if (!prepend && added[0]!.point <= last.last) return false;
    const runs = runsOf(added);
    const seam = prepend ? runs.at(-1)! : runs[0]!;
    const boundary = prepend ? first : last;
    const joined = boundary.name === seam.name;
    const count = block.count + added.length;
    const runCount = existing.length + runs.length - Number(joined);
    if (count > (runCount === 1 ? UNIFORM_LIMIT : MIXED_LIMIT) || runCount > RUN_LIMIT)
      return false;

    const names = this.affected(block.scope, changed);
    if (joined) {
      if (prepend) {
        this.sql(
          'UPDATE sender_history_runs SET first=?,uin=? WHERE target=? AND scope=? AND first=?',
        ).run(seam.first, seam.uin, target, block.scope, boundary.first);
        runs.pop();
      } else {
        this.sql(
          'UPDATE sender_history_runs SET last=? WHERE target=? AND scope=? AND first=?',
        ).run(seam.last, target, block.scope, boundary.first);
        runs.shift();
      }
      names.add(boundary.name);
    }
    this.sql('UPDATE sender_history_blocks SET count=? WHERE id=?').run(count, block.id);
    this.insertRuns(target, block, runs, names);
    return true;
  }

  private rebuild(target: string, block: Block, changed: Map<string, Set<string>>) {
    const affected = this.clearRuns(block.id, block.scope, changed);
    let rows = this.rows(block.id);
    if (!rows.length) {
      this.sql('DELETE FROM sender_history_blocks WHERE id=?').run(block.id);
      return;
    }
    let runs = runsOf(rows);
    if (rows.length <= UNIFORM_LIMIT / 2 && runs.length <= RUN_LIMIT / 2) {
      const next = this.sql(`SELECT id,scope,fence,count FROM sender_history_blocks
        WHERE target=? AND scope=? AND fence>? ORDER BY fence LIMIT 1`).get(
        target,
        block.scope,
        block.fence,
      ) as Block | undefined;
      if (next && next.count + rows.length <= UNIFORM_LIMIT / 2) {
        const merged = rows.concat(this.rows(next.id));
        const mergedRuns = runsOf(merged);
        if (
          merged.length <= (mergedRuns.length === 1 ? UNIFORM_LIMIT : MIXED_LIMIT) / 2 &&
          mergedRuns.length <= RUN_LIMIT / 2
        ) {
          this.clearRuns(next.id, block.scope, changed);
          this.sql('UPDATE sender_history_observations SET block=? WHERE block=?').run(
            block.id,
            next.id,
          );
          this.sql('DELETE FROM sender_history_blocks WHERE id=?').run(next.id);
          rows = merged;
          runs = mergedRuns;
        }
      }
    }
    this.writeBlock(target, block, rows, runs, affected);
  }

  private writeBlock(
    target: string,
    block: Block,
    rows: NameObservation[],
    runs: Run[],
    changed: Set<string>,
  ) {
    if (
      rows.length > (runs.length === 1 ? UNIFORM_LIMIT : MIXED_LIMIT) ||
      runs.length > RUN_LIMIT
    ) {
      const middle = Math.floor(rows.length / 2);
      const near = runs
        .slice(1)
        .reduce<number | undefined>(
          (best, run) =>
            best === undefined || Math.abs(run.start - middle) < Math.abs(best - middle)
              ? run.start
              : best,
          undefined,
        );
      // 在均衡区间内优先沿换名处切，避免一个极长的同名段造成偏斜递归。
      const at = near !== undefined && Math.abs(near - middle) <= middle / 2 ? near : middle;
      const right = rows.slice(at);
      const fence = right[0]!.point;
      const id = this.create(target, block.scope, fence);
      this.sql('UPDATE sender_history_observations SET block=? WHERE block=? AND point>=?').run(
        id,
        block.id,
        fence,
      );
      const left = rows.slice(0, at);
      this.writeBlock(target, block, left, runsOf(left), changed);
      this.writeBlock(
        target,
        { id, scope: block.scope, count: 0, fence },
        right,
        runsOf(right),
        changed,
      );
      return;
    }
    this.sql('UPDATE sender_history_blocks SET count=? WHERE id=?').run(rows.length, block.id);
    this.insertRuns(target, block, runs, changed);
  }

  private insertRuns(target: string, block: Block, runs: readonly Run[], changed: Set<string>) {
    const insert = this.sql('INSERT INTO sender_history_runs VALUES (?,?,?,?,?,?,?)');
    for (const run of runs) {
      insert.run(block.id, target, block.scope, run.name, run.first, run.last, run.uin);
      changed.add(run.name);
    }
  }

  private updateSummary(target: string, scope: string, name: string) {
    const first = this.sql(`SELECT first FROM sender_history_runs
      WHERE target=? AND scope=? AND name=? ORDER BY first LIMIT 1`).get(target, scope, name);
    if (!first) {
      this.sql('DELETE FROM sender_history_names WHERE target=? AND scope=? AND name=?').run(
        target,
        scope,
        name,
      );
      return;
    }
    const last = this.sql(`SELECT last,uin FROM sender_history_runs
      WHERE target=? AND scope=? AND name=? ORDER BY last DESC LIMIT 1`).get(target, scope, name)!;
    this.sql(`INSERT INTO sender_history_names VALUES (?,?,?,?,?,?)
      ON CONFLICT(target,scope,name) DO UPDATE SET first=excluded.first,last=excluded.last,uin=excluded.uin`).run(
      target,
      scope,
      name,
      first.first!,
      last.last!,
      last.uin!,
    );
  }

  stale(target: string, generation: number) {
    return this.sql(`SELECT message,scope FROM sender_history_observations
      WHERE target=? AND generation<? LIMIT 256`).all(target, generation) as Pick<
      NameObservation,
      'message' | 'scope'
    >[];
  }

  messageScopes(target: string, messages: readonly string[]) {
    return this.sql(`SELECT message,scope FROM sender_history_observations
      WHERE target=? AND message IN (SELECT value FROM json_each(?))`).all(
      target,
      JSON.stringify(messages),
    ) as Pick<NameObservation, 'message' | 'scope'>[];
  }

  page(target: string, filter: ProfileNameFilter) {
    const params: (string | number)[] = [target];
    const scoped = filter.groupCode !== undefined || filter.historyName !== undefined;
    if (scoped) params.push(filter.groupCode ?? '');
    if (filter.historyName !== undefined) params.push(filter.historyName);
    const where = `target=?${scoped ? ' AND scope=?' : ''}${filter.historyName !== undefined ? ' AND name=?' : ''}`;
    // 查看一个称呼时，比较其上个候选与全序前驱。被其他称呼隔开的片段不会拼到一起。
    const source = filter.summary
      ? `SELECT scope,name,first,last,uin FROM sender_history_names WHERE ${where}`
      : `
      WITH candidates AS (
        SELECT scope,name,first,last,uin,
          LAG(name) OVER timeline AS priorName, LAG(first) OVER timeline AS priorFirst,
          (SELECT p.first FROM sender_history_runs p WHERE p.target=r.target AND p.scope=r.scope
             AND p.first<r.first ORDER BY p.first DESC LIMIT 1) AS previous
        FROM sender_history_runs r WHERE ${where}
        WINDOW timeline AS (PARTITION BY scope ORDER BY first)
      ), numbered AS (
        SELECT *, SUM(priorName IS NOT name OR priorFirst IS NOT previous)
          OVER (PARTITION BY scope ORDER BY first) AS period
        FROM candidates
      )
      SELECT scope,name,min(first) AS first,max(last) AS last,uin
      FROM numbered GROUP BY scope,period,name`;
    const stmt = this.db.prepare(`SELECT NULLIF(scope,''),?,uin,name,
      CASE WHEN scope='' THEN 'nickname' ELSE 'display' END,first,last FROM (${source})
      ORDER BY scope<>'',last DESC,scope,name,first DESC LIMIT ? OFFSET ?`);
    stmt.setReturnArrays(true);
    const rows = stmt.all(
      filter.senderUid,
      ...params,
      filter.limit,
      filter.offset ?? 0,
    ) as unknown as SqlRow[];
    for (const row of rows) {
      row[5] = senderNameEvidence(String(row[5]));
      row[6] = senderNameEvidence(String(row[6]));
    }
    return readSenderNames(rows);
  }
}
