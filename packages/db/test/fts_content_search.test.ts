import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import type { SqlRow } from '@weq/native';
import { BuddyMsgFtsDb } from '../src/msg/buddy_msg_fts';
import { GroupMsgFtsDb } from '../src/msg/group_msg_fts';
import { QqDb } from '../src/qq_db';
import { withDatabasePriority, withDatabaseSignal } from '../src/query_schedule';

const folders: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const folder of folders.splice(0)) rmSync(folder, { force: true, recursive: true });
});

function fixture(table: 'buddy_msg_fts' | 'group_msg_fts') {
  const folder = mkdtempSync(join(tmpdir(), 'weq-fts-content-'));
  folders.push(folder);
  const dbPath = join(folder, 'search.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`CREATE TABLE ${table} (
    "40001" INTEGER, "40003" INTEGER, "40010" INTEGER, "40020" TEXT, "40021" TEXT,
    "40027" INTEGER, "40050" INTEGER, "41701" TEXT, "41702" TEXT
  )`);
  const insert = sql.prepare(`INSERT INTO ${table} VALUES (?,1,2,'u_sender',?,?,?,?,?)`);
  sql.exec('BEGIN');
  for (let id = 1; id <= 1300; id++) insert.run(id, '234', 234, id, '普通正文', null);
  insert.run(2000, '123', 123, 3500, '业务报表', '进度%.txt');
  insert.run(2001, '123', 123, 3700, '业务报表', '进度x.txt');
  insert.run(2002, '234', 234, 3900, '业务报表', '另一群文件.txt');
  sql.exec(`UPDATE ${table} SET "41701"='业务报表',"40050"=4200 WHERE "40001"=1`);
  sql.exec('COMMIT');
  return { dbPath, nt: createSqliteStub() };
}

it('无预算接口也使用有界分页，旧 rowid 上的新消息不会被漏掉', async () => {
  const { dbPath, nt } = fixture('buddy_msg_fts');
  const query = vi.spyOn(nt, 'executeSql');
  const db = new BuddyMsgFtsDb(nt, { dbPath });
  expect((await db.search('业务报表', 4)).map(({ msgId }) => msgId)).toEqual([
    1n,
    2002n,
    2001n,
    2000n,
  ]);
  expect(
    query.mock.calls.filter(([, statement]) => statement.includes('page AS MATERIALIZED')),
  ).toHaveLength(3);
  expect((await db.searchFiles('进度%', 4)).map(({ msgId }) => msgId)).toEqual([2000n]);
  expect(
    (await db.searchInConversation({ uid: '123' }, '业务报表', 4)).map(({ msgId }) => msgId),
  ).toEqual([2001n, 2000n]);
});

it.each(['buddy_msg_fts', 'group_msg_fts'] as const)(
  '会话搜索预读一条即可续页，仍支持精确总数（%s）',
  async (table) => {
    const { dbPath, nt } = fixture(table);
    const db =
      table === 'buddy_msg_fts'
        ? new BuddyMsgFtsDb(nt, { dbPath })
        : new GroupMsgFtsDb(nt, { dbPath });
    const query = vi.spyOn(nt, 'executeSql');
    const exact = await db.searchInPartition(234n, '普通', 30);
    query.mockClear();
    const first = await db.searchInPartition(234n, '普通', 30, 0, true);
    expect(first).toEqual({ items: exact.items, total: 31 });
    expect(query).toHaveBeenCalledOnce();
    const last = await db.searchInPartition(234n, '普通', 30, exact.total - 1, true);
    expect(last.items).toHaveLength(1);
    expect(last.total).toBe(exact.total);
  },
);

it('长查询到预算后继续逐页读取，保留群分区和命中排序', async () => {
  const { dbPath, nt } = fixture('group_msg_fts');
  const sql = fixtureDb(dbPath);
  sql.exec('CREATE INDEX group_partition ON group_msg_fts("40027")');
  const scans: SqlRow[][] = [];
  const queries = vi.fn<NonNullable<typeof nt.executeSqlBudgeted>>(
    async (path, statement, params) => {
      if (statement.includes('ORDER BY "40050" DESC')) {
        throw new Error('database_query_execution_timeout');
      }
      const rows = await nt.executeSql(path, statement, params);
      if (statement.includes('page AS MATERIALIZED')) {
        const plan = sql.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(params ?? []));
        expect(
          plan.some(({ detail }) => String(detail).includes('USING INDEX group_partition')),
        ).toBe(true);
        scans.push(rows.slice());
      }
      return rows;
    },
  );
  nt.executeSqlBudgeted = queries;
  const db = new GroupMsgFtsDb(nt, { dbPath });
  expect((await db.searchInGroup('123', '业务报表', 2)).map(({ msgId }) => msgId)).toEqual([
    2001n,
    2000n,
  ]);
  expect(scans).toHaveLength(1);
  expect(scans[0]?.at(-1)?.[1]).toBe(2n);
});

it('无命中也能在两个扫描批次之间取消，停止后续读库', async () => {
  const { dbPath, nt } = fixture('group_msg_fts');
  const query = nt.executeSql;
  const abort = new AbortController();
  const bounded = vi.spyOn(nt, 'executeSql').mockImplementation(async (path, statement, params) => {
    const rows = await query(path, statement, params);
    if (statement.includes('page AS MATERIALIZED')) abort.abort();
    return rows;
  });
  const db = new GroupMsgFtsDb(nt, { dbPath });
  await expect(
    withDatabaseSignal(abort.signal, () => db.search('缺少关键字')),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(bounded).toHaveBeenCalledOnce();
});

it('扫描批次之间同库的交互读取可以先完成', async () => {
  const { dbPath, nt } = fixture('group_msg_fts');
  const search = new GroupMsgFtsDb(nt, { dbPath });
  const foreground = new QqDb(nt, { dbPath });
  const execute = nt.executeSql;
  const order: string[] = [];
  let latest: Promise<unknown> | undefined;
  vi.spyOn(nt, 'executeSql').mockImplementation(async (path, statement, params) => {
    const result = await execute(path, statement, params);
    if (statement.includes('page AS MATERIALIZED')) {
      order.push('扫描批次');
      latest ??= withDatabasePriority('interactive', () => foreground.query('SELECT 1'));
    } else order.push('交互读取');
    return result;
  });
  expect(await search.search('缺少关键字')).toEqual([]);
  await latest;
  expect(order).toEqual(['扫描批次', '交互读取', '扫描批次', '扫描批次']);
});

it('时间预算耗尽时保留已扫出候选并回查详情，调用方取消则直接抛 AbortError', async () => {
  const { dbPath, nt } = fixture('buddy_msg_fts');
  const execute = nt.executeSql;
  const budget = new AbortController();
  let pageCount = 0;
  const spy = vi.spyOn(nt, 'executeSql').mockImplementation(async (path, statement, params) => {
    const rows = await execute(path, statement, params);
    if (statement.includes('page AS MATERIALIZED')) {
      pageCount++;
      // 第一页已覆盖最新插入的 2000/2001/2002，第二页扫描时模拟预算耗尽，停止继续扫更旧页
      if (pageCount === 2) budget.abort(new DOMException('timeout', 'TimeoutError'));
    }
    return rows;
  });
  const db = new BuddyMsgFtsDb(nt, { dbPath });
  const partial = await db.searchWithBudget('业务报表', 4, undefined, {
    budgetSignal: budget.signal,
  });
  expect(partial.timedOut).toBe(true);
  expect(pageCount).toBe(2);
  expect(partial.hits.map(({ msgId }) => msgId)).toEqual([2002n, 2001n, 2000n]);

  // 调用方主动取消时必须直接抛出 AbortError，不做收尾回查
  spy.mockClear();
  const caller = new AbortController();
  const budget2 = new AbortController();
  spy.mockImplementation(async (path, statement, params) => {
    const rows = await execute(path, statement, params);
    if (statement.includes('page AS MATERIALIZED')) {
      caller.abort(new DOMException('client disconnected', 'AbortError'));
    }
    return rows;
  });
  await expect(
    db.searchWithBudget('业务报表', 4, undefined, {
      budgetSignal: budget2.signal,
      callerSignal: caller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(spy).toHaveBeenCalledOnce();
});

it('支持发送者/时间窗/多词 AND/多群分区过滤与 recent 游标无漏翻页', async () => {
  const { dbPath, nt } = fixture('group_msg_fts');
  const sql = fixtureDb(dbPath);
  sql.exec(`INSERT INTO group_msg_fts VALUES
    (3001, 1, 2, 'u_me', '100', 100, 5000, '技术垄断导致问题', null),
    (3002, 1, 2, 'u_other', '100', 100, 5100, '技术垄断与阶层讨论', null),
    (3003, 1, 2, 'u_me', '200', 200, 5200, '技术壁垒导致阶层固化', null),
    (3004, 1, 2, 'u_me', '300', 300, 5300, '只是技术聊一聊', null),
    (3005, 1, 2, 'u_me', '200', 200, 5400, '再提一次技术与阶层', null)`);

  const db = new GroupMsgFtsDb(nt, { dbPath });
  // 若先截断再过滤，会被 u_other / 其它群干扰；推入 SQL 后能准确命中 u_me 且支持多词 AND。
  const page1 = await db.searchWithBudget(
    '技术',
    1,
    undefined,
    {},
    {
      sort: 'recent',
      bounds: { senderUid: 'u_me', start: 5000, end: 5400, extraKeywords: ['阶层'] },
    },
  );
  expect(page1.hits.map((h) => h.msgId)).toEqual([3005n]);

  const page2 = await db.searchWithBudget(
    '技术',
    2,
    undefined,
    {},
    {
      sort: 'recent',
      bounds: {
        senderUid: 'u_me',
        start: 5000,
        end: 5400,
        extraKeywords: ['阶层'],
        before: { sendTime: 5400n, msgId: 3005n },
      },
    },
  );
  expect(page2.hits.map((h) => h.msgId)).toEqual([3003n]);

  const scoped = await db.searchWithBudget(
    '技术',
    10,
    undefined,
    {},
    {
      sort: 'recent',
      bounds: { senderUid: 'u_me', partitions: ['100', '300'] },
    },
  );
  expect(scoped.hits.map((h) => h.msgId)).toEqual([3004n, 3001n]);
});
