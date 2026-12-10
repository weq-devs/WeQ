import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { MsgDressBody } from '@weq/codec/proto/msg/40801';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const bodyCodec = new ProtoMsg(MsgBody);
const dressCodec = new ProtoMsg(MsgDressBody);

function textBody(text: string): Uint8Array {
  return bodyCodec.encode({ elements: [{ elementType: 1, textContent: text }] });
}

function dressBlob(bubbleId: number, fontId: number, widgetId = 0): Uint8Array {
  return dressCodec.encode({ dress: { bubbleId, fontId, widgetId } });
}

let root = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = '';
  }
});

describe('tallyDress 两阶段 SQL 聚合与定点抽样', () => {
  it('先 GROUP BY 40801 聚合计数与时间范围，再按套定点抽样 40800 文本', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-dress-tally-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE c2c_msg_table (
        "40020" TEXT,
        "40021" TEXT,
        "40050" INTEGER,
        "40800" BLOB,
        "40801" BLOB
      );
      CREATE TABLE group_msg_table (
        "40020" TEXT,
        "40033" INTEGER,
        "40050" INTEGER,
        "40800" BLOB,
        "40801" BLOB
      );
    `);

    const outfitA = dressBlob(101, 202, 303);
    const outfitB = dressBlob(104, 205, 0);
    const insertC2c = sql.prepare(
      'INSERT INTO c2c_msg_table ("40020","40021","40050","40800","40801") VALUES (?,?,?,?,?)',
    );
    // 自己发出的 3 条（套 A 2 条，套 B 1 条）+ 对方发出的 1 条（不计入）
    insertC2c.run('u_me', 'u_peer', 1000, textBody('今天天气真好'), outfitA);
    insertC2c.run('u_me', 'u_peer', 2000, textBody('晚上一起吃饭'), outfitA);
    insertC2c.run('u_me', 'u_peer', 1500, textBody('换了新气泡'), outfitB);
    insertC2c.run('u_peer', 'u_peer', 1600, textBody('对方消息'), outfitA);

    const insertGroup = sql.prepare(
      'INSERT INTO group_msg_table ("40020","40033","40050","40800","40801") VALUES (?,?,?,?,?)',
    );
    insertGroup.run('u_me', 10001, 3000, textBody('群里冒个泡'), outfitA);
    insertGroup.run('u_other', 10002, 3100, textBody('别人发的'), outfitA);

    const nt = createSqliteStub();
    const querySpy = vi.spyOn(nt, 'executeSql');
    const c2c = new C2cMsgDb(nt, { dbPath });
    const group = new GroupMsgDb(nt, { dbPath });

    const c2cTally = await c2c.tallyDress({ startTime: 500, endTime: 5000 });
    expect(c2cTally.decorated).toBe(3);
    expect(c2cTally.bubble).toEqual({ 101: 2, 104: 1 });
    expect(c2cTally.font).toEqual({ 202: 2, 205: 1 });
    expect(c2cTally.widget).toEqual({ 303: 2 });
    expect(c2cTally.outfits['101:202:303']).toMatchObject({
      count: 2,
      firstTime: 1000,
      lastTime: 2000,
      samples: ['今天天气真好', '晚上一起吃饭'],
    });
    expect(c2cTally.outfits['104:205:0']?.samples).toEqual(['换了新气泡']);
    // 确认首轮聚合 SQL 不再读取 40800 正文列
    const firstSql = String(querySpy.mock.calls[0]?.[1] ?? '');
    expect(firstSql).toContain('GROUP BY "40801"');
    expect(firstSql).not.toContain('"40800"');

    const groupTally = await group.tallyDress({
      startTime: 500,
      endTime: 5000,
      senderUid: 'u_me',
    });
    expect(groupTally.decorated).toBe(1);
    expect(groupTally.outfits['101:202:303']?.samples).toEqual(['群里冒个泡']);
  });
});
