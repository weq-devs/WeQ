import { describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { ChatType } from '@weq/codec';
import { decode, encode, message } from '@weqbot/protocol';
import { MediaUrlService, mediaNodeFromElement } from '../src/account/media_url';

describe('mediaNodeFromElement', () => {
  it('ptt 缺省 storeId 为 1，显式值优先', () => {
    expect(mediaNodeFromElement({ kind: 'ptt', fileToken: 'x' }).storeId).toBe(1);
    expect(mediaNodeFromElement({ kind: 'ptt', fileToken: 'x', storeId: 7 }).storeId).toBe(7);
  });
});

const DOWNLOAD_RESP = message([
  {
    name: 'download',
    tag: 3,
    type: message([
      { name: 'rKeyParam', tag: 1, type: 'string' },
      {
        name: 'info',
        tag: 3,
        type: message([
          { name: 'domain', tag: 1, type: 'string' },
          { name: 'urlPath', tag: 2, type: 'string' },
        ]),
      },
    ]),
  },
]);

const C2C_SCENE_PROBE = message([
  {
    name: 'reqHead',
    tag: 1,
    type: message([
      {
        name: 'scene',
        tag: 2,
        type: message([
          {
            name: 'c2c',
            tag: 201,
            type: message([
              { name: 'accountType', tag: 1, type: 'uint32' },
              { name: 'targetUid', tag: 2, type: 'string' },
              { name: 'c2cRoutingHead', tag: 3, type: 'bytes' },
            ]),
          },
        ]),
      },
    ]),
  },
]);

const GRP_TMP_HEAD = message([
  {
    name: 'grpTmp',
    tag: 3,
    type: message([
      { name: 'groupUin', tag: 3, type: 'uint64' },
      { name: 'toUid', tag: 4, type: 'string' },
    ]),
  },
]);

function makeMediaUrlService(
  rows: Array<{ chatType: number | string; tempSourceGroupCode: bigint }>,
) {
  const calls: Array<{ command: number; subCommand: number; body: Buffer }> = [];
  const nt = {
    sendOidbPacket: vi.fn(
      async (_pid: number, command: number, subCommand: number, body: Buffer) => {
        calls.push({ command, subCommand, body });
        return Buffer.from(
          encode(DOWNLOAD_RESP, {
            download: {
              rKeyParam: '&rkey=TEST',
              info: { domain: 'multimedia.nt.qq.com.cn', urlPath: '/download?fileid=tok' },
            },
          }),
        );
      },
    ),
  };
  const session = {
    selfUid: 'u_me',
    context: { uin: '10001' },
    profileInfo: { getUidByUin: vi.fn(async () => 'u_me') },
    recentContacts: { getByTargetUids: vi.fn(async () => rows) },
  } as unknown as AccountSession;
  return { service: new MediaUrlService(nt, session, () => 42), calls };
}

describe('MediaUrlService 群临时会话 NTV2 下载', () => {
  it('chatType=100 且 60001 非零时，语音/视频私聊 OIDB 自动携带 grpTmp 路由头', async () => {
    const { service, calls } = makeMediaUrlService([
      { chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP, tempSourceGroupCode: 2863253201n },
    ]);

    const pttUrl = await service.resolvePttUrl(
      'c2c',
      0,
      { kind: 'ptt', fileToken: 'ptt-tok' },
      { peerUid: 'u_temp_peer' },
    );
    const videoUrl = await service.resolveVideoUrl(
      'c2c',
      0,
      { kind: 'video', fileToken: 'vid-tok' },
      { peerUid: 'u_temp_peer' },
    );

    expect(pttUrl).toContain('multimedia.nt.qq.com.cn');
    expect(videoUrl).toContain('multimedia.nt.qq.com.cn');
    expect(calls.map((c) => c.command)).toEqual([0x126d, 0x11e9]);
    for (const call of calls) {
      const parsed = decode(C2C_SCENE_PROBE, call.body) as {
        reqHead?: { scene?: { c2c?: { targetUid?: string; c2cRoutingHead?: Uint8Array } } };
      };
      expect(parsed.reqHead?.scene?.c2c?.targetUid).toBe('u_me');
      expect(parsed.reqHead?.scene?.c2c?.c2cRoutingHead).toBeInstanceOf(Uint8Array);
      const head = decode(GRP_TMP_HEAD, parsed.reqHead!.scene!.c2c!.c2cRoutingHead!) as {
        grpTmp?: { groupUin?: bigint; toUid?: string };
      };
      expect(head.grpTmp).toEqual({ groupUin: 2863253201n, toUid: 'u_temp_peer' });
    }
  });

  it('反例：已转为普通好友（chatType=1）即使残留 60001 也不写 grpTmp 路由头', async () => {
    const { service, calls } = makeMediaUrlService([
      { chatType: ChatType.KCHATTYPEC2C, tempSourceGroupCode: 2863253201n },
    ]);

    await service.resolvePttUrl(
      'c2c',
      0,
      { kind: 'ptt', fileToken: 'ptt-tok' },
      { peerUid: 'u_now_friend' },
    );
    const parsed = decode(C2C_SCENE_PROBE, calls[0]!.body) as {
      reqHead?: { scene?: { c2c?: { c2cRoutingHead?: Uint8Array } } };
    };
    expect(parsed.reqHead?.scene?.c2c?.c2cRoutingHead).toBeUndefined();
  });
});
