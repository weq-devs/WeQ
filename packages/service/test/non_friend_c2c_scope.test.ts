import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { C2cMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { friendsPage } from '../src/account/annual_report/pages/friends/compute';
import { monthsPage } from '../src/account/annual_report/pages/months/compute';
import { openersPage } from '../src/account/annual_report/pages/openers/compute';
import type { ReportQueries } from '../src/account/annual_report/types';
import { BuddyAnalyticsService } from '../src/account/buddy_analytics';

const tempDirs: string[] = [];

afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createC2cFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-c2c-nonfriend-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'nt_msg.db');
  const sql = fixtureDb(dbPath);
  sql.exec(`
    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40003" INTEGER,
      "40010" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" INTEGER,
      "40050" INTEGER
    );
    INSERT INTO c2c_msg_table ("40001","40003","40010","40020","40021","40027","40050") VALUES
      -- 普通好友（chatType=1）
      (1, 1, 1, 'u_me', 'u_friend', 1, 1736000000),
      (2, 2, 1, 'u_friend', 'u_friend', 1, 1736000060),
      -- 已删好友（chatType=1，但不在 buddy_list 里），消息最多
      (3, 1, 1, 'u_me', 'u_ex_friend', 2, 1736000000),
      (4, 2, 1, 'u_ex_friend', 'u_ex_friend', 2, 1736000060),
      (5, 3, 1, 'u_me', 'u_ex_friend', 2, 1736086400),
      (6, 4, 1, 'u_ex_friend', 'u_ex_friend', 2, 1736086460),
      -- 群临时会话（chatType=100）
      (7, 1, 100, 'u_temp', 'u_temp', 3, 1736000000),
      (8, 2, 100, 'u_me', 'u_temp', 3, 1736000060),
      -- 公众号（chatType=103），即使双向也应按 40010 排除
      (9, 1, 103, 'u_me', 'u_official', 4, 1736000000),
      (10, 2, 103, 'u_official', 'u_official', 4, 1736000060),
      -- 服务号（chatType=118），应按 40010 排除
      (11, 1, 118, 'u_me', 'u_service', 5, 1736000000),
      (12, 2, 118, 'u_service', 'u_service', 5, 1736000060),
      -- 单向陌生人（只收到，从未回复）
      (13, 1, 1, 'u_oneway', 'u_oneway', 6, 1736000000),
      -- 机器人（chatType=1，但属于 botUids）
      (14, 1, 1, 'u_me', 'u_bot', 7, 1736000000),
      (15, 2, 1, 'u_bot', 'u_bot', 7, 1736000060);
  `);
  return new C2cMsgDb(createSqliteStub(), { dbPath });
}

describe('非好友私聊范围（年度报告 & 私聊活跃排行）', () => {
  it('C2cMsgDb 聚合包含已删好友与临时会话，同时按 40010 排除公众号与服务号', async () => {
    const db = createC2cFixture();
    const [dayTallies, initTallies, dirCounts] = await Promise.all([
      db.peerDayTallies(),
      db.initiationTallies(),
      db.countByPeerDirection({ senderUid: 'u_me' }),
    ]);

    const dayPeers = new Set(dayTallies.map((r) => r.peerUid));
    expect(dayPeers.has('u_friend')).toBe(true);
    expect(dayPeers.has('u_ex_friend')).toBe(true);
    expect(dayPeers.has('u_temp')).toBe(true);
    expect(dayPeers.has('u_official')).toBe(false);
    expect(dayPeers.has('u_service')).toBe(false);

    const initByPeer = new Map(initTallies.map((r) => [r.peerUid, r]));
    expect(initByPeer.has('u_ex_friend')).toBe(true);
    expect(initByPeer.has('u_temp')).toBe(true);
    expect(initByPeer.has('u_official')).toBe(false);
    expect(initByPeer.get('u_oneway')?.myMessages).toBe(0);
    expect(initByPeer.get('u_oneway')?.theirMessages).toBe(1);

    const dirPeers = new Map(dirCounts.map((r) => [r.peerUid, r]));
    expect(dirPeers.get('u_ex_friend')).toEqual({ peerUid: 'u_ex_friend', total: 4, mine: 2 });
    expect(dirPeers.get('u_temp')).toEqual({ peerUid: 'u_temp', total: 2, mine: 1 });
    expect(dirPeers.has('u_official')).toBe(false);
    expect(dirPeers.has('u_service')).toBe(false);
  });

  it('年度报告好友榜 / 谁先开口 / 12 个月均包含非好友私聊并排除公众号、机器人和单向消息', async () => {
    const db = createC2cFixture();
    const profiles = new Map([
      ['u_friend', { uid: 'u_friend', uin: '1001', nick: '好友A', remark: '' }],
      ['u_ex_friend', { uid: 'u_ex_friend', uin: '1002', nick: '已删好友B', remark: '' }],
      ['u_temp', { uid: 'u_temp', uin: '1003', nick: '临时会话C', remark: '' }],
      ['u_bot', { uid: 'u_bot', uin: '1004', nick: '机器人D', remark: '' }],
    ]);
    const q = {
      c2c: {
        peerDayTallies: (startTime: number, endTime: number) =>
          db.peerDayTallies({ startTime, endTime }),
        initiationTallies: (startTime: number, endTime: number) =>
          db.initiationTallies({ startTime, endTime }),
        peerProfiles: async (uids: string[]) =>
          uids
            .map((uid) => profiles.get(uid))
            .filter((p): p is NonNullable<typeof p> => Boolean(p)),
      },
      // 刻意只放 u_friend，验证不再按 buddy_list 裁掉 u_ex_friend / u_temp。
      buddies: {
        list: async () => [{ uid: 'u_friend', uin: '1001' }],
      },
      meta: {
        selfIdentity: async () => ({ uid: 'u_me', uin: '9999' }),
        botUids: async () => new Set(['u_bot']),
      },
    } as unknown as ReportQueries;

    const friendsData = await friendsPage.compute({ year: 2025, q });
    expect(friendsData.messageTop.map((row) => row.peerUid)).toEqual([
      'u_ex_friend',
      'u_friend',
      'u_temp',
    ]);
    expect(friendsData.sparkTop[0]?.peerUid).toBe('u_ex_friend');

    const openersData = await openersPage.compute({ year: 2025, q });
    expect(openersData.peerCount).toBe(3);

    const monthsData = await monthsPage.compute({ year: 2025, q });
    expect(monthsData.months[0]?.top?.peerUid).toBe('u_ex_friend');
  });

  it('BuddyAnalyticsService.rankFriendsByActivity 包含已删好友与临时会话，排除机器人与公众号', async () => {
    const db = createC2cFixture();
    const session = {
      selfUid: 'u_me',
      c2cMsgs: db,
      uidMap: { uinByUid: () => undefined },
      profileInfo: {
        botUids: async () => new Set(['u_bot']),
        profilesByUids: async (uids: string[]) =>
          uids.map((uid) => ({
            uid,
            uin: uid === 'u_ex_friend' ? 1002n : uid === 'u_temp' ? 1003n : 1001n,
            nick: uid,
            remark: '',
          })),
      },
      buddies: {
        // 即使好友名册为空，私聊活跃排行依然能扫出真实私聊
        listBuddies: async () => [],
      },
    };
    const svc = new BuddyAnalyticsService(session as never);
    const ranked = await svc.rankFriendsByActivity(0);
    expect(ranked.items.map((row) => row.uid)).toEqual([
      'u_ex_friend',
      'u_friend',
      'u_temp',
      'u_oneway',
    ]);
    expect(ranked.items[0]).toMatchObject({ uid: 'u_ex_friend', total: 4, mine: 2, peer: 2 });
  });
});
