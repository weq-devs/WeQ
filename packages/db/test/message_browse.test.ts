import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GroupMsgDb, C2cMsgDb } from '@weq/db';
import { fixtureDb, createSqliteStub, closeAllFixtureDbs } from '@weq/testkit';

let dir = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  dir = mkdtempSync(join(tmpdir(), 'weq-browse-'));
  const path = join(dir, 'nt_msg.db');
  const sql = fixtureDb(path);
  for (const table of ['group_msg_table', 'c2c_msg_table']) {
    sql.exec(
      `CREATE TABLE ${table} ("40001" INTEGER,"40002" INTEGER,"40003" INTEGER,"40005" INTEGER,"40011" INTEGER,"40012" INTEGER,"40020" TEXT,"40021" TEXT,"40027" TEXT,"40030" INTEGER,"40033" INTEGER,"40050" INTEGER,"40062" BLOB,"40800" BLOB,"40801" BLOB)`,
    );
    const add = sql.prepare(
      `INSERT INTO ${table} ("40001","40003","40020","40021","40027","40033","40050") VALUES(?,?,?,?,?,?,?)`,
    );
    sql.exec(`ALTER TABLE ${table} ADD COLUMN "40013" INTEGER DEFAULT 0`);
    // 私聊专用：带 40002（random）/ 40005（client sequence）的行，用来钉住列映射
    // 不错位 —— SELECT_COLUMNS 是按位置索引的，新列只能追加在末尾。
    const addIds = sql.prepare(
      `INSERT INTO ${table} ("40001","40002","40003","40005","40020","40021","40027","40033","40050") VALUES(?,?,?,?,?,?,?,?,?)`,
    );
    const midnight = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
    // 单独一个会话（'888'），免得改动上面那批既有断言用的行序。
    addIds.run(8, 424242, 13, 6851, 'u_bob', 'u_peer2', '888', 456, midnight + 2);
    addIds.run(9, 0, 14, null, 'u_bob', 'u_peer2', '888', 456, midnight + 3);
    add.run(1, 10, 'u_alice', 'u_peer', '777', 123, midnight - 1);
    add.run(2, 11, 'u_alice', 'u_peer', '777', 123, midnight);
    add.run(3, 11, 'u_bob', 'u_peer', '777', 456, midnight);
    add.run(4, 0, 'u_alice', 'u_peer', '777', 123, midnight + 1);
    add.run(5, 12, 'u_alice', 'u_other', '999', 123, midnight);
    add.run(6, 0, 'u_alice', 'u_peer', '777', 123, null);
    add.run(7, 0, 'u_alice', 'u_peer', '777', 123, null);
  }
  const groupBinding = createSqliteStub();
  return {
    sql,
    groupBinding,
    group: new GroupMsgDb(groupBinding, { dbPath: path }),
    c2c: new C2cMsgDb(createSqliteStub(), { dbPath: path }),
  };
}
it('多群日期统计复用本地时间索引，并保留群和发送者筛选', async () => {
  const { group, groupBinding, sql } = fixture();
  const startTime = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const opts = { startTime, endTime: startTime, senderUid: 'u_alice' };
  expect(await group.countByGroups(['777', '999'], opts)).toEqual({ '777': 1, '999': 1 });
  sql.exec('CREATE INDEX "date "" index" ON group_msg_table ("40050", "40027")');
  const execute = vi.spyOn(groupBinding, 'executeSql');
  expect(await group.countByGroups(['777', '999'], opts)).toEqual({ '777': 1, '999': 1 });
  expect(execute.mock.calls.some(([, query]) => query.includes('INDEXED BY "date "" index"'))).toBe(
    true,
  );
});
it('占位发送者（40020 写成群号）不进任何发言人统计', async () => {
  const { group, sql } = fixture();
  // QQ 删除/撤回留下的是占位行：40020 直接写成群号，40033 = 0，40800 为空。
  // 这类行不是人，任何「谁发过言」的聚合都不能把它算成发言人。
  sql.exec(
    `INSERT INTO group_msg_table ("40001","40003","40020","40027","40033","40050") VALUES (20,13,'777','777',0,NULL)`,
  );
  const identities = await group.listSenderIdentities('777');
  expect(identities.some((row) => row.uid === '777')).toBe(false);
  expect(identities).toHaveLength(2);
  expect(await group.countBySenders('777')).toEqual({ u_alice: 5, u_bob: 1 });
  const timeline = await group.browseSenderTimeline('777', {}, undefined, 100);
  expect(timeline.some((row) => row.uid === '777')).toBe(false);
});
it('calendar groups by Beijing date and never leaks another conversation', async () => {
  const { group, c2c } = fixture();
  expect(await group.calendar('777')).toEqual([
    { day: '2026-10-14', count: 1 },
    { day: '2026-10-15', count: 3 },
  ]);
  expect(await c2c.calendar({ uid: 'u_peer' })).toEqual(await group.calendar('777'));
});
it('按自然日分批读取计数，边界上的消息只统计一次', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  expect(await group.calendar('777', { start: start - 86400, end: start - 1 })).toEqual([
    { day: '2026-10-14', count: 1 },
  ]);
  expect(await c2c.calendar({ uid: 'u_peer' }, { start, end: start + 86399 })).toEqual([
    { day: '2026-10-15', count: 3 },
  ]);
});
it('date boundary uses chronological time and reports no usable seq explicitly', async () => {
  const { group } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  expect((await group.boundary('777', false, { start, end: start + 86399 }))?.msgId).toBe('2');
  expect((await group.boundary('777', true))?.msgId).toBe('3');
  expect(await group.boundary('777', false, { start: start + 1 })).toBeNull();
});
it('browse cursor handles same-time/same-seq rows without skipping and includes seqless records', async () => {
  const { group } = fixture();
  const first = await group.browse('777', {}, undefined, 2);
  expect(first.map((row) => String(row.message.msgId))).toEqual(['4', '3']);
  const last = first[1]!;
  const next = await group.browse(
    '777',
    {},
    { time: Number(last.message.sendTime), rowId: last.rowId },
    2,
  );
  expect(next.map((row) => String(row.message.msgId))).toEqual(['2', '1']);
  const lastNext = next[1]!;
  const undated = await group.browse(
    '777',
    {},
    { time: Number(lastNext.message.sendTime), rowId: lastNext.rowId },
    1,
  );
  expect(undated.map((row) => String(row.message.msgId))).toEqual(['7']);
  expect(
    (await group.browse('777', {}, { time: 0, rowId: undated[0]!.rowId }, 1)).map((row) =>
      String(row.message.msgId),
    ),
  ).toEqual(['6']);
});
it('sender UID/UIN and inclusive date bounds combine using bound SQL parameters', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const filter = { start, end: start, sender: '123' };
  expect((await group.browse('777', filter)).map((row) => String(row.message.msgId))).toEqual([
    '2',
  ]);
  expect(
    (await c2c.browse({ uid: 'u_peer' }, { ...filter, sender: 'u_alice' })).map((row) =>
      String(row.message.msgId),
    ),
  ).toEqual(['2']);
  expect(await group.browse('777', { sender: "123' OR 1=1 --" })).toEqual([]);
});

it('日期页可走普通复合时间索引，空时间与零时间的跨页顺序保持一致', async () => {
  const { group, groupBinding, sql } = fixture();
  const time = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  sql.exec(`CREATE INDEX by_conversation_time ON group_msg_table ("40027", "40050");
    INSERT INTO group_msg_table ("40001","40027","40050") VALUES (21,'777',0),(22,'777',-1);`);
  const execute = vi.spyOn(groupBinding, 'executeSql');
  const first = await group.browse('777', { start: time - 1, end: time + 1 }, undefined, 2);
  const anchor = first[1]!;
  const remaining = await group.browse(
    '777',
    { start: time - 1, end: time + 1 },
    {
      time: anchor.message.sendTime,
      rowId: anchor.rowId,
    },
  );
  expect([...first, ...remaining].map(({ message }) => message.msgId)).toEqual([4n, 3n, 2n, 1n]);
  const [, statement, params] = execute.mock.calls.at(-1)!;
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(params ?? []));
  expect(
    plan.some(({ detail }) => String(detail).includes('COVERING INDEX by_conversation_time')),
  ).toBe(true);

  const rowId = (id: number) =>
    String(sql.prepare('SELECT rowid FROM group_msg_table WHERE "40001"=?').get(id)?.rowid);
  const undated = await group.browse('777', {}, { time: 0, rowId: rowId(21) }, 4);
  expect(undated.map(({ message }) => message.msgId)).toEqual([7n, 6n, 22n]);
  const newer = await group.browse('777', {}, { time: 0, rowId: rowId(7) }, 3, 'newer');
  expect(newer.map(({ message }) => message.msgId)).toEqual([21n, 1n, 2n]);
});

it('QQ 号和 UID 可同时匹配多个发送者，并保留会话及时间条件', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const filter = { start, end: start, senders: ['123', 'u_bob'] };
  expect((await group.browse('777', filter)).map(({ message }) => String(message.msgId))).toEqual([
    '3',
    '2',
  ]);
  expect(
    (await c2c.browse({ uid: 'u_peer' }, filter)).map(({ message }) => String(message.msgId)),
  ).toEqual(['3', '2']);
  expect(await group.browse('777', { senders: ['u_missing'] })).toEqual([]);
});
it('正序浏览按时间与行号完整翻页，不遗漏空序号或同时间记录', async () => {
  const { c2c, group } = fixture();
  const first = await c2c.browse({ uid: 'u_peer' }, {}, undefined, 2, 'newer');
  expect(first.map((row) => String(row.message.msgId))).toEqual(['6', '7']);
  const last = first.at(-1)!;
  const second = await c2c.browse(
    { uid: 'u_peer' },
    {},
    { time: Number(last.message.sendTime), rowId: last.rowId },
    2,
    'newer',
  );
  expect(second.map((row) => String(row.message.msgId))).toEqual(['1', '2']);
  const anchor = second.at(-1)!;
  expect(
    (
      await group.browse(
        '777',
        {},
        { time: Number(anchor.message.sendTime), rowId: anchor.rowId },
        2,
        'newer',
      )
    ).map((row) => String(row.message.msgId)),
  ).toEqual(['3', '4']);
  const timeline = await group.browseSenderTimeline('777', {}, undefined, 2);
  expect(timeline.map((row) => row.rowId)).toEqual(first.map((row) => row.rowId));
  const midnight = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  expect(await group.countBySenders('777', { start: midnight, end: midnight })).toEqual({
    u_alice: 1,
    u_bob: 1,
  });
});

it('私聊行把 40005 映射成 clientSeq，且不挤动 40002/40801 的位置', async () => {
  const { c2c } = fixture();
  const rows = await c2c.listLatest({ uid: 'u_peer2' }, 20);
  const withIds = rows.find((row) => row.msgId === 8n);
  expect(withIds?.msgSeq).toBe(13n);
  // 列是追加在 SELECT_COLUMNS 末尾的：位置错一格就会把 random / 装扮串成别的字段。
  expect(withIds?.clientSeq).toBe(6851n);
  expect(withIds?.msgRandom).toBe(424242n);
  expect(withIds?.decoration).toBeUndefined();
  expect(withIds?.sendType).toBe(0n);
  // 没有该列的老行不受影响：clientSeq 缺席（0n）而不是填到别人的值。
  expect(rows.find((row) => row.msgId === 9n)?.clientSeq).toBe(0n);
});

it('dailyDigestStats 一次聚合全天群聊与私聊统计及北京小时分布', async () => {
  const { group, c2c } = fixture();
  const start = Date.parse('2026-10-15T00:00:00+08:00') / 1000;
  const end = start + 86400;

  const gStats = await group.dailyDigestStats(start, end, { senderUid: 'u_alice' });
  expect(gStats.groups).toEqual([
    { groupCode: '777', total: 3, myCount: 2, lastSec: start + 1 },
    { groupCode: '888', total: 2, myCount: 0, lastSec: start + 3 },
    { groupCode: '999', total: 1, myCount: 1, lastSec: start },
  ]);
  expect(gStats.hourlyMine).toEqual([{ hour: 0, count: 3, firstSec: start, lastSec: start + 1 }]);

  const cStats = await c2c.dailyDigestStats(start, end, { senderUid: 'u_alice' });
  expect(cStats.peers).toEqual([
    { peerUid: 'u_other', total: 1, myCount: 1, lastSec: start },
    { peerUid: 'u_peer', total: 3, myCount: 2, lastSec: start + 1 },
    { peerUid: 'u_peer2', total: 2, myCount: 0, lastSec: start + 3 },
  ]);
});
