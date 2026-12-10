import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import { ChatType } from '@weq/codec';
import type { RecentContact } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub } from '@weq/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import type { GapFetchedMessage } from '../src/account/gap_history';
import { RecentContactService } from '../src/account/recent_contact';
import { RoamMsgCacheDb } from '../src/account/roam_msg_cache';

const roots: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function contact(id: string, time = 100, seq = 10): RecentContact {
  return {
    chatType: 'KCHATTYPEC2C',
    targetUid: id,
    targetUin: 20000n,
    msgSeq: BigInt(seq),
    sendTime: BigInt(time),
    senderUid: id,
    preview: { kind: 'text', textContent: '旧摘要' },
    senderDisplayName: '好友',
    senderNick: '好友',
    senderRemark: '备注',
    targetDisplayName: '好友',
    targetRemark: '',
    targetAvatar: '',
    targetGroupNick: '',
    topTime: 1n,
    pinned: true,
    notifyLevel: 4,
    tempSourceGroupCode: 0n,
  };
}

function sent(conv = 'u_friend', time = 200, seq = 11): GapFetchedMessage {
  return {
    kind: 'c2c',
    conv,
    msgId: String(seq),
    msgSeq: String(seq),
    sendTime: String(time),
    senderUid: 'u_self',
    senderUin: '10000',
    sourceFormat: 'protocol',
    localSent: true,
    ntSeqVerified: true,
    elements: [{ type: 'text', data: { textContent: '新消息' } }],
  };
}

function setup(rows: RecentContact[], messages: GapFetchedMessage[]) {
  const list = vi.fn(async (limit = 200, offset = 0) =>
    limit < 0 ? rows.slice(offset) : rows.slice(offset, offset + limit),
  );
  const session = {
    recentContacts: {
      getRecentContact: list,
      getByTargetUids: async (ids: string[]) => rows.filter((row) => ids.includes(row.targetUid)),
    },
  } as unknown as AccountSession;
  return { service: new RecentContactService(session, async () => messages), list };
}

it('已发送消息更新预览和排序，但不改 QQ 未读水位、置顶和备注', async () => {
  const old = contact('u_friend');
  const { service } = setup([contact('u_other', 150), old], [sent()]);
  const rows = await service.getRecentContact(1);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    targetUid: 'u_friend',
    sendTime: 200n,
    senderUid: 'u_self',
    msgSeq: old.msgSeq,
    pinned: true,
    topTime: old.topTime,
    notifyLevel: old.notifyLevel,
    senderRemark: '备注',
    preview: { kind: 'text', textContent: '新消息' },
  });
  expect(old.sendTime).toBe(100n);
});

it('在合并后分页，旧会话的新发送消息不会被原始分页截掉', async () => {
  const { service } = setup([contact('u_other', 150), contact('u_friend')], [sent()]);
  expect((await service.getRecentContact(1, 1)).map((row) => row.targetUid)).toEqual(['u_other']);
  expect(await service.getRecentContact(-1)).toHaveLength(2);
});

it('轻量目录仍按已发送时间排序，定向补齐的预览保留 QQ 水位', async () => {
  const { service } = setup([contact('u_other', 150), contact('u_friend')], [sent()]);
  const [summary] = await service.getRecentContact(1, 0, { summaryOnly: true });
  expect(summary).toMatchObject({
    targetUid: 'u_friend',
    sendTime: 200n,
    msgSeq: 10n,
    preview: null,
  });
  const [detail] = await service.readPreviewTargets(['u_friend']);
  expect(detail).toMatchObject({
    sendTime: summary?.sendTime,
    msgSeq: summary?.msgSeq,
    preview: { textContent: '新消息' },
  });
});

it.each([
  [210, 12],
  [200, 11],
  [200, 12],
])('QQ 摘要已追上或更新时优先采用 QQ：%i/%i', async (time, seq) => {
  const current = contact('u_friend', time, seq);
  const { service } = setup([current], [sent()]);
  expect((await service.getRecentContact())[0]).toEqual(current);
});

it('同秒发送的新序号仍更新预览，未确认、外部历史和其他会话不混入', async () => {
  const { service } = setup(
    [contact('u_friend', 200)],
    [
      sent('u_friend', 200),
      { ...sent('u_friend', 300, 12), ntSeqVerified: false },
      { ...sent('u_friend', 400, 13), localSent: false },
      sent('u_absent', 500),
    ],
  );
  expect((await service.getRecentContact())[0]?.preview).toMatchObject({ textContent: '新消息' });
  expect((await service.getRecentContact())[0]?.sendTime).toBe(200n);
});

it('只更新相同类型的会话，不让群与私聊同名键串线', async () => {
  const { service } = setup([contact('12345')], [{ ...sent('12345'), kind: 'group' }]);
  expect((await service.getRecentContact())[0]?.sendTime).toBe(100n);
});

it('表情与文本保留多元素预览，群聊也可使用已确认发送缓存', async () => {
  const group = { ...contact('12345'), chatType: 'KCHATTYPEGROUP' };
  const message = { ...sent('12345'), kind: 'group' as const, ntSeqVerified: false };
  message.elements.push({ type: 'face', data: { faceId: 1, faceText: '微笑' } });
  const { service } = setup([group], [message]);
  expect((await service.getRecentContact())[0]?.preview).toMatchObject({
    previewElements: [
      { kind: 'text', textContent: '新消息' },
      { kind: 'face', faceId: 1 },
    ],
  });
});

it('没有发送缓存时维持原有分页查询，不额外加载所有会话', async () => {
  const { service, list } = setup([contact('u_friend')], []);
  await service.getRecentContact(20, 40, { excludeChatTypes: [103, 118] });
  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledWith(20, 40, { excludeChatTypes: [103, 118] });
});

it('首屏只读前缀并补入发送目标，不把已排除的会话补回来', async () => {
  const { service, list } = setup(
    [contact('u_other', 150), { ...contact('12345'), chatType: 'KCHATTYPEGROUP' }],
    [{ ...sent('12345'), kind: 'group' }],
  );
  expect(
    (await service.getRecentContact(1, 0, { excludeChatTypes: [ChatType.KCHATTYPEGROUP] }))[0]
      ?.targetUid,
  ).toBe('u_other');
  expect(list).toHaveBeenCalledWith(1, 0, { excludeChatTypes: [ChatType.KCHATTYPEGROUP] });
});

it('缓存读取失败不阻断原始会话列表', async () => {
  const current = contact('u_friend');
  const { list } = setup([current], []);
  const session = { recentContacts: { getRecentContact: list } } as unknown as AccountSession;
  const service = new RecentContactService(session, async () => {
    throw Error('fixture');
  });
  expect(await service.getRecentContact()).toEqual([current]);
});

it('从持久化缓存读取每个会话最后一条已确认发送消息，重开仍可用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-sent-preview-'));
  roots.push(root);
  const nt = createSqliteStub();
  const path = join(root, 'cache.db');
  const cache = new RoamMsgCacheDb(nt, path);
  await cache.store([
    sent('u_friend', 100, 10),
    sent(),
    { ...sent('u_friend', 300, 12), ntSeqVerified: false },
    { ...sent('u_friend', 400, 13), localSent: false },
    { ...sent('12345'), kind: 'group', ntSeqVerified: false },
  ]);
  const rows = await new RoamMsgCacheDb(nt, path).latestSent();
  expect(rows.map((row) => [row.kind, row.conv, row.msgSeq]).sort()).toEqual([
    ['c2c', 'u_friend', '11'],
    ['group', '12345', '11'],
  ]);
});

it('设备文件零序号发送缓存更新「我的平板」摘要并可补出首条会话，且按时间让位于更新的 QQ 消息', async () => {
  const padUid = 'u_l7jpPIZxQo0mzJwoEt-SKw';
  const phoneUid = 'u_Wcc5rknRRqRO8y5gxMD6sA';
  const padRow: RecentContact = {
    ...contact(padUid, 100, 0),
    chatType: 'KCHATTYPEDATALINE',
    targetDisplayName: '',
  };
  const padSent: GapFetchedMessage = {
    kind: 'c2c',
    conv: padUid,
    msgId: '9001',
    msgSeq: '0',
    sendTime: '300',
    senderUid: 'u_rK7NMsbv2ZjEGPdCuOiCfw',
    senderUin: '10000',
    sourceFormat: 'protocol',
    localSent: true,
    ntSeqVerified: true,
    elements: [
      { type: 'file', data: { fileName: 'demo.mp4', fileSize: 1024, fileToken: '/uuid' } },
    ],
  };
  const phoneSent: GapFetchedMessage = {
    ...padSent,
    conv: phoneUid,
    msgId: '9002',
    sendTime: '250',
  };
  const { service } = setup([contact('u_other', 200, 20), padRow], [padSent, phoneSent]);
  const rows = await service.getRecentContact(3);
  expect(rows.map((row) => [row.targetUid, row.sendTime])).toEqual([
    [padUid, 300n],
    [phoneUid, 250n],
    ['u_other', 200n],
  ]);
  expect(rows[0]?.preview).toMatchObject({ textContent: '[文件: demo.mp4]' });
  expect(rows[1]?.targetDisplayName).toBe('我的手机');

  const newerPadRow = { ...padRow, sendTime: 400n };
  const { service: newerService } = setup([newerPadRow], [padSent]);
  expect((await newerService.getRecentContact())[0]).toEqual(newerPadRow);

  const root = mkdtempSync(join(tmpdir(), 'weq-dataline-latest-'));
  roots.push(root);
  const nt = createSqliteStub();
  const dbPath = join(root, 'cache.db');
  const cache = new RoamMsgCacheDb(nt, dbPath);
  await cache.store([{ ...padSent, msgId: '9000', sendTime: '280' }, padSent]);
  const latest = await new RoamMsgCacheDb(nt, dbPath).latestSent();
  expect(latest).toHaveLength(1);
  expect(latest[0]?.msgId).toBe('9001');
});
