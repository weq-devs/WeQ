/**
 * `group_member3.64022` —— 成员头衔展示配置的读取约定。
 *
 * 这一列只在本地库里存在（在线 0xFE7_3 成员列表没有对应字段），所以读取层
 * 必须保证两件事：
 *
 *  - 有列时原样读出数字，用来判断「强制显示哪类头衔」；
 *  - 旧库 / 缺列时读成 `null` 而不是 `0` —— `0` 在渲染层是「什么都不显示」
 *    这类真实取值，混用会让没有该列的库把所有成员的头衔都吃掉。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GroupMemberDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const GROUP = 777n;
let dir: string;
let db: GroupMemberDb;

afterEach(() => {
  db.close();
  closeAllFixtureDbs();
  rmSync(dir, { recursive: true, force: true });
});

function open(sql: string): GroupMemberDb {
  dir = mkdtempSync(join(tmpdir(), 'weq-member-title-display-'));
  const dbPath = join(dir, 'group_info.db');
  fixtureDb(dbPath).exec(sql);
  db = new GroupMemberDb(createSqliteStub(), { dbPath });
  return db;
}

describe('GroupMemberDb 读取 64022（头衔展示配置）', () => {
  it('原样返回每个成员的配置值，缺失行读成 null', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64022" INTEGER, "64023" TEXT, "64035" INTEGER);
      INSERT INTO group_member3 VALUES
        (777,'u_default',101,'','默认',0,0,0,0,0,10315,'',1),
        (777,'u_owner',102,'','群主',0,0,0,0,0,300,'专属',1),
        (777,'u_admin',103,'','管理',0,0,0,0,0,301,'',1),
        (777,'u_teacher',104,'','老师',0,0,0,0,0,333,'',1),
        (777,'u_none',105,'','空值',0,0,0,0,0,NULL,'',1);
    `);

    const members = await db.listMembersInGroup(GROUP, 10, 0);
    const byUid = new Map(members.map((member) => [member.uid, member.titleDisplay]));

    expect(byUid.get('u_default')).toBe(10315);
    expect(byUid.get('u_owner')).toBe(300);
    expect(byUid.get('u_admin')).toBe(301);
    expect(byUid.get('u_teacher')).toBe(333);
    expect(byUid.has('u_none')).toBe(true);
    expect(byUid.get('u_none')).toBeNull();
  });

  it('旧库没有 64022 列时读成 null，不影响其它字段', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64023" TEXT, "64035" INTEGER);
      INSERT INTO group_member3 VALUES
        (777,'u_old',201,'旧名片','旧昵称',0,0,0,1,0,'旧头衔',7);
    `);

    const [member] = await db.listMembersInGroup(GROUP, 10, 0);

    expect(member).toMatchObject({
      uid: 'u_old',
      card: '旧名片',
      nick: '旧昵称',
      adminFlag: 1,
      customTitle: '旧头衔',
      memberLevel: 7,
      titleDisplay: null,
    });
  });

  it('按 uid / uin 批量查成员的路径也带出 64022', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64022" INTEGER, "64023" TEXT, "64035" INTEGER);
      INSERT INTO group_member3 VALUES
        (777,'u_a',301,'','A',0,0,0,0,0,335,'',1),
        (777,'u_b',302,'','B',0,0,0,0,0,10315,'',1);
    `);

    const byUid = await db.getMembersByUids(GROUP, ['u_a', 'u_b']);
    expect(byUid.map((member) => member.titleDisplay)).toEqual([335, 10315]);

    const byUin = await db.getMembersByUins(GROUP, [302n]);
    expect(byUin.map((member) => member.titleDisplay)).toEqual([10315]);
  });
});
