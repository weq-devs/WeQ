import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { C2cMsgDb } from '../src/msg/c2c';
import { GroupMsgDb } from '../src/msg/group';
import { withRecordedGroupSenderNames } from '../src/msg/group_sender_history';
import { GroupMemberDb } from '../src/group_info/member';
import { GroupEssenceDb } from '../src/group_info/essence';
import { GroupExtDb } from '../src/group_info/ext';
import { GroupMemberLevelInfoDb } from '../src/group_info/member_level';
import { DeletedSessionDb } from '../src/contact/deleted_session';
import { FileAssistantDb } from '../src/file_assistant/file_assistant';
import { GroupDetailDb } from '../src/group_info/detail';
import { MiscDb } from '../src/profile/misc';

const dirs: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-legacy-pages-'));
  dirs.push(dir);
  const dbPath = join(dir, 'fixture.db');
  const sql = fixtureDb(dbPath);
  return { sql, nt: createSqliteStub(), opts: { dbPath } };
}

it('旧群成员无头衔和等级列时，列表、搜索、单人查询仍读取真实成员', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_member3 (
    "60001" INTEGER, "1000" TEXT, "1002" INTEGER, "64003" TEXT, "20002" TEXT,
    "64007" INTEGER, "64008" INTEGER, "64009" INTEGER, "64010" INTEGER, "64016" INTEGER);
    CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
    INSERT INTO group_member3 VALUES (777,'u_member',12345,'旧名片','旧昵称',10,20,0,0,0)`);
  const db = new GroupMemberDb(nt, opts);
  const expected = { uid: 'u_member', customTitle: '', memberLevel: 0, card: '旧名片' };
  expect((await db.listMembersInGroup(777n))[0]).toMatchObject(expected);
  expect((await db.listMembersByLevel(777n))[0]).toMatchObject(expected);
  expect((await db.searchMembersInGroup(777n, '旧')).items[0]).toMatchObject(expected);
  expect(await db.getMember(777n, 'u_member')).toMatchObject(expected);
  expect((await db.getMembersByUids(777n, ['u_member']))[0]).toMatchObject(expected);
  expect((await db.getMembersByUins(777n, [12345n]))[0]).toMatchObject(expected);
  expect((await db.listMemberBriefsInGroup(777n))[0]?.memberLevel).toBe(0);
  expect((await db.listMemberJoinBriefs(777n))[0]?.memberLevel).toBe(0);
  expect((await db.listUserGroups('u_member'))[0]).toMatchObject(expected);
  expect(await db.listLeftMembersInGroup(777n)).toEqual([]);
});

it('一次读取指定 UID 的全部在群记录，仍支持分页', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_member3 (
    "60001" INTEGER, "1000" TEXT, "1002" INTEGER, "64003" TEXT, "20002" TEXT,
    "64007" INTEGER, "64008" INTEGER, "64009" INTEGER, "64010" INTEGER, "64016" INTEGER);
    WITH RECURSIVE groups(code) AS (SELECT 1 UNION ALL SELECT code + 1 FROM groups WHERE code < 305)
    INSERT INTO group_member3 ("60001", "1000", "1002", "64016")
      SELECT code, 'u_member', 12345, CASE WHEN code % 2 = 0 THEN 0 END FROM groups;
    INSERT INTO group_member3 ("60001", "1000", "1002", "64016")
      VALUES (306, 'u_member', 12345, 1), (307, 'u_other', 23456, 0);`);
  const db = new GroupMemberDb(nt, opts);
  const groups = await db.listUserGroups('u_member', 'all');
  expect(new Set(groups.map((member) => member.groupCode))).toEqual(
    new Set(Array.from({ length: 305 }, (_, index) => BigInt(index + 1))),
  );
  expect(await db.listUserGroups('u_member')).toHaveLength(100);
  expect(await db.listUserGroups('u_member', 100, 300)).toHaveLength(5);
});

it('退群行可以按 UID 和 QQ 号回读，但不进入当前成员分页', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_member3 (
    "60001" INTEGER, "1000" TEXT, "1002" INTEGER, "64003" TEXT, "20002" TEXT,
    "64007" INTEGER, "64008" INTEGER, "64009" INTEGER, "64010" INTEGER, "64016" INTEGER);
    CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
    INSERT INTO group_member3 VALUES (777,'u_member',12345,'旧名片','旧昵称',10,20,0,0,1),
      (778,'u_member',12345,'另一个群的名片','旧昵称',10,20,0,0,0)`);
  const db = new GroupMemberDb(nt, opts);
  expect(await db.listMembersInGroup(777n)).toEqual([]);
  const left = await db.listLeftMembersInGroup(777n);
  expect(left).toHaveLength(1);
  expect(left[0]).toMatchObject({ uid: 'u_member', uin: 12345n, card: '旧名片', memberFlag: 1 });
  expect(await db.getMembersByUids(777n, ['u_member'])).toEqual(left);
  expect(await db.getMembersByUins(777n, [12345n])).toEqual(left);
});

it('旧备份没有可选功能表时返回空结果，不阻断群资料和会话列表', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec('CREATE TABLE unrelated (id INTEGER)');
  const essence = new GroupEssenceDb(nt, opts);
  expect(await essence.listEssence(777n)).toEqual([]);
  expect(await essence.listEssenceSeqs(777n)).toEqual([]);
  expect(await new GroupExtDb(nt, opts).getExt(777n)).toBeNull();
  expect(await new GroupExtDb(nt, opts).listAll()).toEqual([]);
  expect(await new GroupMemberLevelInfoDb(nt, opts).getLevelInfo(777n)).toBeNull();
  expect(await new DeletedSessionDb(nt, opts).listDeletedSessions()).toEqual([]);
  expect(await new MiscDb(nt, opts).getUserOnlineStatus('u_member')).toBeNull();
});

it('定向群扩展读取仅返回指定群，保留零活跃度和同一行的其他资料', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_ext_list (
    "60001" INTEGER PRIMARY KEY, "66720" INTEGER, "66721" INTEGER, "66722" INTEGER,
    "66723" TEXT, "66726" INTEGER, "66730" INTEGER, "66731" INTEGER,
    "66732" BLOB, "66733" INTEGER);
    INSERT INTO group_ext_list ("60001", "66720", "66723") VALUES
      (777, 60, ''), (778, 0, '合成幸运字符'), (779, 80, '');`);
  const db = new GroupExtDb(nt, opts);
  expect(await db.listAll(2, 0, ['778', '987'])).toEqual([
    expect.objectContaining({
      groupCode: 778n,
      activityScore: 0,
      luckyCharContent: '合成幸运字符',
    }),
  ]);
  expect(await db.listAll(2, 0, [])).toEqual([]);
  expect(await db.listAll()).toHaveLength(3);
});

it('旧群资料缺退群标记时不能把列号 60340 当成真实退群状态', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60007" TEXT, "60216" TEXT,
    "60217" TEXT, "60026" TEXT, "60002" TEXT, "60004" INTEGER, "60005" INTEGER,
    "60006" INTEGER, "60218" TEXT, "60224" TEXT, "60241" BLOB, "60242" BLOB);
    INSERT INTO group_detail_info_ver1 ("60001", "60007") VALUES (777, '旧群');
    CREATE TABLE group_list ("60001" INTEGER, "60018" INTEGER, "60022" INTEGER, "60006" INTEGER);
    INSERT INTO group_list VALUES (777,2,0,10)`);
  const db = new GroupDetailDb(nt, opts);
  expect(await db.getDetail(777n)).toMatchObject({ groupName: '旧群', leaveFlag: 0 });
  expect((await db.listDirectory())[0]).toMatchObject({
    groupCode: '777',
    notifyLevel: 0,
    unnamed: false,
  });
});

it('只有 v1 文件表时仍能按消息查找文件，而不是先查 v2 报错', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE file_assistant ("200002" TEXT, "200001" TEXT, "200016" INTEGER,
    "200005" INTEGER, "200009" INTEGER, "1000" TEXT, "40021" TEXT, "200011" TEXT);
    INSERT INTO file_assistant VALUES ('sample.jpg','abc',101,16,1000,'u_sender','u_peer','/old/sample.jpg')`);
  const db = new FileAssistantDb(nt, opts);
  expect(await db.getByMsgId(100n)).toMatchObject({
    fileName: 'sample.jpg',
    sourceTable: 'file_assistant',
  });
  expect(await db.listAll()).toHaveLength(1);
});

it('存在但结构错误的表不能被兼容路径吞成空数据', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec('CREATE TABLE group_member3 (wrong TEXT); CREATE TABLE file_assistant (wrong TEXT)');
  await expect(new GroupMemberDb(nt, opts).listMembersInGroup(777n)).rejects.toThrow();
  // 读取错误必须保留，不能再把所有 SQL 异常解释成旧版本缺表。
  const broken = new FileAssistantDb(
    {
      ...nt,
      executeSql: async () => {
        throw new Error('database disk image is malformed');
      },
    },
    opts,
  );
  await expect(broken.listAll()).rejects.toThrow('malformed');
});

it.each([false, true])('群消息历史称呼与旧表兼容（有历史字段 %s）', async (hasNames) => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40002" INTEGER, "40003" INTEGER, "40011" INTEGER,
    "40012" INTEGER, "40020" TEXT, "40027" TEXT, "40033" INTEGER,
    "40050" INTEGER, "40062" BLOB, "40800" BLOB, "40801" BLOB
    ${hasNames ? ', "40090" TEXT, "40093" TEXT' : ''});
    INSERT INTO group_msg_table VALUES (9007199254740993,0,0,2,0,'u_a','777',11111,10,NULL,NULL,NULL
      ${hasNames ? ",' 旧称呼 ',NULL" : ''});`);
  if (hasNames)
    sql.exec(`INSERT INTO group_msg_table VALUES
    (9007199254740994,0,2,2,0,'u_a','777',11111,20,NULL,NULL,NULL,'旧称呼',NULL),
    (9007199254740995,0,3,2,0,'u_a','777',11111,22,NULL,NULL,NULL,'','旧昵称'),
    (9007199254740996,0,4,2,0,'u_b','777',22222,21,NULL,NULL,NULL,'旧称呼',NULL),
    (9007199254740997,0,5,2,0,'u_a','888',11111,24,NULL,NULL,NULL,'另一个群的称呼',NULL),
    (9007199254740998,0,6,5,0,'u_a','777',11111,25,NULL,NULL,NULL,'灰条上的名字',NULL);`);
  const statements: string[] = [];
  const db = new GroupMsgDb(
    {
      ...nt,
      async executeSql(...args) {
        statements.push(args[1]);
        return nt.executeSql(...args);
      },
    },
    opts,
  );
  try {
    expect((await db.listByMsgIds([9007199254740993n]))[0]?.senderAtTime).toBeUndefined();
    await db.listNewestHistory('777', 10);
    await db.browse('777', {});
    await db.exportSourceRows('777', ['9007199254740993'], false);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.every((sql) => !/40090|40093|pragma_table_info/.test(sql))).toBe(true);
    expect(await db.recordedSenderNames('777', ['9007199254740993'])).toEqual(
      hasNames ? [{ msgId: '9007199254740993', sender: { name: '旧称呼', kind: 'display' } }] : [],
    );
    expect(await db.recordedSenderNames('888', ['9007199254740993'])).toEqual([]);
    const matches = await db.senderNames({
      groupCode: '777',
      keyword: '旧称呼',
      limit: 10,
      distinctSenders: true,
    });
    if (!hasNames) {
      expect(matches).toEqual([]);
      expect((await db.browse('777', {}))[0]?.message.senderAtTime).toBeUndefined();
      return;
    }
    expect(matches.map((row) => row.senderUid)).toEqual(['u_b', 'u_a']);
    expect(matches[1]).toMatchObject({
      first: { msgId: '9007199254740993', msgSeq: '0' },
      last: { msgId: '9007199254740994', msgSeq: '2' },
    });
    const aliases = await db.senderNames({ senderUid: 'u_a', limit: 10 });
    expect(aliases.map(({ groupCode, kind, name }) => [groupCode, kind, name])).toEqual([
      ['888', 'display', '另一个群的称呼'],
      ['777', 'nickname', '旧昵称'],
      ['777', 'display', '旧称呼'],
    ]);
    const exported = await withRecordedGroupSenderNames(() =>
      db.exportSourceRows('777', ['9007199254740995'], false),
    );
    expect(exported[0]?.message.senderAtTime).toEqual({ name: '旧昵称', kind: 'nickname' });
    const [regular, historical] = await Promise.all([
      db.listAfter('777', 1n),
      withRecordedGroupSenderNames(() => db.listAfter('777', 1n)),
    ]);
    expect(regular.every((row) => row.senderAtTime === undefined)).toBe(true);
    expect(historical[0]?.senderAtTime?.name).toBe('旧称呼');
  } finally {
    db.close();
  }
});

it.each([true, false])(
  '私聊按原消息读取历史昵称，兼容缺列的备份（昵称列 %s）',
  async (hasNickname) => {
    const { sql, nt, opts } = fixture();
    sql.exec(`CREATE TABLE c2c_msg_table (
    "40001" INTEGER PRIMARY KEY, "40021" TEXT, "40090" TEXT${hasNickname ? ', "40093" TEXT' : ''});
    INSERT INTO c2c_msg_table ("40001","40021","40090") VALUES
      (9007199254740993,'u_peer','另一种名称'),
      (9007199254740994,'u_peer','另一种名称'),
      (9007199254740995,'u_other','另一种名称'),
      (9007199254740996,'u_peer','另一种名称');`);
    if (hasNickname) {
      sql.exec(`UPDATE c2c_msg_table SET "40093" = ' 旧昵称 ' WHERE "40001"=9007199254740993;
      UPDATE c2c_msg_table SET "40093" = '   ' WHERE "40001"=9007199254740994;
      UPDATE c2c_msg_table SET "40093" = '另一个会话的昵称' WHERE "40001"=9007199254740995;`);
    }
    const db = new C2cMsgDb(nt, opts);
    try {
      expect(
        await db.recordedSenderNames('u_peer', [
          '9007199254740993',
          '9007199254740994',
          '9007199254740995',
          '9007199254740996',
        ]),
      ).toEqual(
        hasNickname
          ? [{ msgId: '9007199254740993', sender: { name: '旧昵称', kind: 'nickname' } }]
          : [],
      );
    } finally {
      db.close();
    }
  },
);

it('历史称呼索引先返回可用结果，索引可以复用并接续新增消息', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
    "40020" TEXT, "40027" TEXT, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);
    INSERT INTO group_msg_table VALUES (1,1,2,'u_speaker','777',10001,10,'旧称呼',NULL);`);
  let indexPathReads = 0;
  const config = {
    ...opts,
    senderNameIndexPath: () => {
      indexPathReads++;
      return opts.dbPath + '.names.sqlite';
    },
  };
  const filter = { keyword: '称呼', distinctSenders: true, limit: 10 };
  const first = new GroupMsgDb(nt, config);
  try {
    expect(await first.senderNames({ ...filter, groupCode: '777' })).toMatchObject([
      { name: '旧称呼' },
    ]);
    expect(indexPathReads).toBe(0);
    const reader = new AbortController();
    const request = first.senderNames({ ...filter, signal: reader.signal });
    reader.abort();
    await expect(request).resolves.toEqual([]);
    await expect.poll(() => first.senderNamesPending).toBe(false);
    expect(await first.senderNames(filter)).toEqual([]);
    expect(first.senderNamesPending).toBe(true);
    await expect.poll(() => first.senderNamesPending).toBe(false);
    expect(await first.senderNames(filter)).toMatchObject([
      { name: '旧称呼', last: { msgId: '1' } },
    ]);
  } finally {
    first.close();
  }
  fixtureDb(opts.dbPath).exec(
    `INSERT INTO group_msg_table VALUES (2,2,2,'u_speaker','777',10001,20,'新称呼',NULL)`,
  );
  const reopened = new GroupMsgDb(nt, config);
  try {
    expect(await reopened.senderNames(filter)).toMatchObject([{ name: '旧称呼' }]);
    await expect.poll(async () => (await reopened.senderNames(filter))[0]?.name).toBe('新称呼');
    expect(await reopened.senderNames({ senderUid: 'u_speaker', limit: 10 })).toMatchObject([
      { name: '新称呼' },
      { name: '旧称呼' },
    ]);
  } finally {
    reopened.close();
  }
});

it.each([false, true])(
  '资料页按消息拆出用过又换回的称呼，保留跨群首末锚点（索引 %s）',
  async (indexed) => {
    const { sql, nt, opts } = fixture();
    sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
    "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);
    CREATE INDEX group_sequence ON group_msg_table ("40027", "40003");
    INSERT INTO group_msg_table VALUES
      (1,1,2,'u_speaker',777,10001,10,'同名','同名'),
      (2,1,2,'u_speaker',888,10001,20,NULL,'同名'),
      (3,2,2,'u_speaker',888,10001,30,'另一个群昵称','中途昵称'),
      (4,2,2,'u_speaker',777,10001,30,'中途群昵称',NULL),
      (5,3,2,'u_speaker',777,10001,40,'同名','同名'),
      (6,3,2,'u_speaker',888,10001,50,'另一个群昵称','同名'),
      (7,4,2,'u_other',888,10002,50,'同名','同名'),
      (8,4,2,'u_speaker',777,10001,45,NULL,' '),
      (9,5,5,'u_speaker',777,10001,46,'灰条上的名字','灰条上的名字'),
      (10,6,2,'u_speaker',777,10001,10,'同名',NULL);`);
    const db = new GroupMsgDb(nt, {
      ...opts,
      senderNameIndexPath: indexed ? `${opts.dbPath}.names.sqlite` : undefined,
    });
    const filter = { senderUid: 'u_speaker', limit: 2 };
    const read = async (input: Parameters<GroupMsgDb['senderNamePeriods']>[0]) =>
      (await db.senderNamePeriods(input)).rows;
    try {
      if (indexed) {
        expect((await db.senderNamePeriods(filter)).indexPending).toBe(true);
        await expect
          .poll(async () => (await db.senderNamePeriods(filter)).indexPending)
          .toBe(false);
      }
      expect(await read(filter)).toMatchObject([
        {
          name: '同名',
          kind: 'nickname',
          groupCode: null,
          first: { msgId: '5', groupCode: '777' },
          last: { msgId: '6', groupCode: '888' },
        },
        { name: '中途昵称', kind: 'nickname', groupCode: null, first: { msgId: '3' } },
      ]);
      expect(await read({ ...filter, offset: 2, limit: 10 })).toMatchObject([
        {
          name: '同名',
          kind: 'nickname',
          groupCode: null,
          first: { msgId: '1', groupCode: '777' },
          last: { msgId: '2', groupCode: '888' },
        },
        { name: '另一个群昵称', kind: 'display', groupCode: '888', last: { msgId: '6' } },
        { name: '同名', kind: 'display', groupCode: '777', last: { msgId: '5' } },
        { name: '中途群昵称', kind: 'display', groupCode: '777', last: { msgId: '4' } },
        {
          name: '同名',
          kind: 'display',
          groupCode: '777',
          first: { msgId: '1' },
          last: { msgId: '10' },
        },
      ]);
      const singleGroup = { ...filter, groupCode: '777', limit: 10 };
      await expect
        .poll(async () => (await db.senderNamePeriods(singleGroup)).indexPending)
        .toBe(false);
      expect(await read(singleGroup)).toMatchObject([
        {
          name: '同名',
          kind: 'display',
          groupCode: '777',
          first: { msgId: '5' },
          last: { msgId: '5' },
        },
        { name: '中途群昵称', kind: 'display', groupCode: '777', first: { msgId: '4' } },
        {
          name: '同名',
          kind: 'display',
          groupCode: '777',
          first: { msgId: '1' },
          last: { msgId: '10' },
        },
      ]);
    } finally {
      db.close();
    }
  },
);

it('称呼时段先显示近期结果，索引分页和重开都不再访问原消息', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
    "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);
    INSERT INTO group_msg_table VALUES (1,1,2,'u_speaker',777,123,10,NULL,'旧昵称');
    WITH RECURSIVE seq(id) AS (SELECT 2 UNION ALL SELECT id+1 FROM seq WHERE id < 9000)
    INSERT INTO group_msg_table SELECT id,id,2,'u_other',777,456,id,NULL,'其他人' FROM seq;
    INSERT INTO group_msg_table VALUES (9001,2,2,'u_speaker',888,123,20,'群昵称','新昵称');`);

  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sourceReads = 0;
  let scanned = 0;
  let openedFullRead = false;
  const binding = {
    ...nt,
    executeSql: async (...args: Parameters<typeof nt.executeSql>) => {
      sourceReads++;
      if (args[1].includes('WITH wanted(uid,grp)') && ++scanned === 2) {
        openedFullRead = true;
        await hold;
      }
      return nt.executeSql(...args);
    },
  };
  const config = { ...opts, senderNameIndexPath: `${opts.dbPath}.names.sqlite` };
  const filter = { senderUid: 'u_speaker', limit: 1 };
  const initial = new GroupMsgDb(binding, config);
  try {
    expect(await initial.senderNamePeriods(filter)).toMatchObject({ rows: [], indexPending: true });
    await expect
      .poll(() => initial.senderNamePeriods(filter))
      .toMatchObject({
        rows: [{ name: '新昵称', first: { msgId: '9001', groupCode: '888' } }],
        indexPending: true,
      });
    expect(openedFullRead).toBe(true);
    release();
    await expect
      .poll(async () => (await initial.senderNamePeriods(filter)).indexPending)
      .toBe(false);
    const before = sourceReads;
    expect((await initial.senderNamePeriods({ ...filter, offset: 1 })).rows).toMatchObject([
      { name: '旧昵称', first: { msgId: '1' } },
    ]);
    expect(sourceReads).toBe(before);
  } finally {
    release();
    initial.close();
  }

  const reopened = new GroupMsgDb(binding, config);
  try {
    const before = sourceReads;
    expect(await reopened.senderNamePeriods(filter)).toMatchObject({
      rows: [{ name: '新昵称' }],
      indexPending: false,
    });
    expect(await reopened.senderNamePeriods({ ...filter, groupCode: '888' })).toMatchObject({
      rows: [{ name: '群昵称' }],
      indexPending: false,
    });
    expect(sourceReads).toBe(before);
  } finally {
    reopened.close();
  }
});

it('称呼索引局部更新低于最大行号的补录，并保留其他称呼插入造成的间隔', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
      "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);
    INSERT INTO group_msg_table VALUES (1,1,2,'u_speaker',777,123,10,NULL,'昵称甲'),
      (3,3,2,'u_speaker',888,123,30,NULL,'昵称甲');`);
  const db = new GroupMsgDb(nt, { ...opts, senderNameIndexPath: `${opts.dbPath}.names.sqlite` });
  const filter = { senderUid: 'u_speaker', limit: 10 };
  try {
    await expect
      .poll(() => db.senderNamePeriods(filter))
      .toMatchObject({
        rows: [{ name: '昵称甲', first: { msgId: '1' }, last: { msgId: '3' } }],
        indexPending: false,
      });
    sql.exec(`INSERT INTO group_msg_table VALUES (2,2,2,'u_speaker',999,123,20,NULL,'昵称乙');`);
    expect(await db.senderNamePeriods(filter)).toMatchObject({
      rows: [{ name: '昵称甲', first: { msgId: '1' }, last: { msgId: '3' } }],
      indexPending: false,
    });
    db.observeSenderNameMessages([{ targetGroupCode: '999', senderUid: 'u_speaker', msgId: 2n }]);
    await expect
      .poll(() => db.senderNamePeriods(filter))
      .toMatchObject({
        rows: [
          { name: '昵称甲', first: { msgId: '3' } },
          { name: '昵称乙', first: { msgId: '2', groupCode: '999' } },
          { name: '昵称甲', last: { msgId: '1' } },
        ],
        indexPending: false,
      });
    expect(await db.senderNamePeriods({ ...filter, summary: true })).toMatchObject({
      rows: [{ name: '昵称甲', first: { msgId: '1' }, last: { msgId: '3' } }, { name: '昵称乙' }],
    });
    expect((await db.senderNamePeriods({ ...filter, historyName: '昵称甲' })).rows).toMatchObject([
      { first: { msgId: '3' }, last: { msgId: '3' } },
      { first: { msgId: '1' }, last: { msgId: '1' } },
    ]);
    sql.exec('DELETE FROM group_msg_table WHERE rowid=2');
    db.refreshSenderNameMessage('999', 2n);
    await expect
      .poll(() => db.senderNamePeriods({ ...filter, historyName: '昵称甲' }))
      .toMatchObject({
        rows: [{ name: '昵称甲', first: { msgId: '1' }, last: { msgId: '3' } }],
      });
  } finally {
    db.close();
  }
});

it('迁移时保留旧快照，关闭后继续已写入的分批索引', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
    "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);
    WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id < 600)
    INSERT INTO group_msg_table SELECT id,id,2,'u_speaker',777,123,id,NULL,
      CASE WHEN id>300 THEN '较新称呼' ELSE '较早称呼' END FROM seq;`);
  const config = { ...opts, senderNameIndexPath: `${opts.dbPath}.names.sqlite` };
  const cache = fixtureDb(config.senderNameIndexPath);
  cache.exec(`CREATE TABLE profile_name_targets (target TEXT PRIMARY KEY,identity TEXT);
    CREATE TABLE profile_name_periods (target TEXT REFERENCES profile_name_targets(target) ON DELETE CASCADE,
      groupCode TEXT,uid TEXT,uin TEXT,name TEXT,kind TEXT,first TEXT,last TEXT);`);
  const source = statSync(opts.dbPath);
  cache
    .prepare('INSERT INTO profile_name_targets VALUES (?,?)')
    .run('u_speaker:', `${source.dev}:${source.ino}:${source.birthtimeMs}`);
  cache.exec(`INSERT INTO profile_name_periods VALUES
    ('u_speaker:',NULL,'u_speaker','123','旧索引缓存','nickname','1:1:1:777','10:10:10:777');`);

  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  const sourceCursors: unknown[] = [];
  const binding = {
    ...nt,
    async executeSql(...args: Parameters<typeof nt.executeSql>) {
      if (args[1].includes('WITH wanted(uid,grp)')) {
        sourceCursors.push(args[2]?.[2]);
        if (sourceCursors.length === 2) await hold;
      }
      return nt.executeSql(...args);
    },
  };
  const filter = { senderUid: 'u_speaker', summary: true, limit: 10 };
  const initial = new GroupMsgDb(binding, config);
  try {
    expect(await initial.senderNamePeriods(filter)).toMatchObject({
      rows: [{ name: '旧索引缓存' }],
      indexPending: true,
    });
    await expect.poll(() => sourceCursors.length).toBe(2);
  } finally {
    initial.close();
    release();
  }
  const resumed = new GroupMsgDb(binding, config);
  try {
    await expect
      .poll(() => resumed.senderNamePeriods(filter))
      .toMatchObject({
        rows: [{ name: '较新称呼' }, { name: '较早称呼' }],
        indexPending: false,
      });
    expect(sourceCursors.slice(1, 3)).toEqual([345n, 345n]);
  } finally {
    resumed.close();
  }
});

it('高密度同名块保留长时段，频繁改名分小块且详情从本地索引分页', async () => {
  const { sql, nt, opts } = fixture();
  sql.exec(`CREATE TABLE group_msg_table (
    "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
    "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);
    WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id<2400)
    INSERT INTO group_msg_table SELECT id,id,2,'u_speaker',777,123,id,NULL,
      CASE WHEN id<=2300 OR id%2=0 THEN '甲' ELSE '乙' END FROM seq;`);
  let sourceReads = 0;
  const binding = {
    ...nt,
    async executeSql(...args: Parameters<typeof nt.executeSql>) {
      sourceReads++;
      return nt.executeSql(...args);
    },
  };
  const path = `${opts.dbPath}.names.sqlite`;
  const db = new GroupMsgDb(binding, { ...opts, senderNameIndexPath: path });
  const filter = { senderUid: 'u_speaker', limit: 10 };
  try {
    await expect
      .poll(() => db.senderNamePeriods({ ...filter, summary: true }))
      .toMatchObject({
        rows: [{ name: '甲', first: { msgId: '1' }, last: { msgId: '2400' } }, { name: '乙' }],
        indexPending: false,
      });
    const before = sourceReads;
    // 用同名查询的末页验证跨块同名合并，同时保留乙隔开的 50 次换回。
    expect(await db.senderNamePeriods({ ...filter, historyName: '甲', offset: 49 })).toMatchObject({
      rows: [
        { first: { msgId: '2302' }, last: { msgId: '2302' } },
        { first: { msgId: '1' }, last: { msgId: '2300' } },
      ],
      indexPending: false,
    });
    const cache = fixtureDb(path);
    const blocks = cache
      .prepare(`SELECT b.count AS observations,count(r.first) AS runs
      FROM sender_history_blocks b JOIN sender_history_runs r ON r.block=b.id GROUP BY b.id`)
      .all();
    expect(
      blocks.some((block) => Number(block.observations) > 512 && Number(block.runs) === 1),
    ).toBe(true);
    expect(blocks.every((block) => Number(block.runs) <= 32)).toBe(true);
    sql.exec(
      `INSERT INTO group_msg_table VALUES (2401,2401,2,'u_untracked',777,456,2401,NULL,'其他人');`,
    );
    db.observeSenderNameMessages([
      { targetGroupCode: '777', senderUid: 'u_untracked', msgId: 2401n },
    ]);
    expect((await db.senderNamePeriods({ ...filter, summary: true })).indexPending).toBe(false);
    await new Promise<void>((done) => setImmediate(done));
    expect(sourceReads).toBe(before);
  } finally {
    db.close();
  }
});
