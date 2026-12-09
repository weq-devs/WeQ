/**
 * MessageSendService 的纯逻辑单测 + 一次「发出去」的离线集成断言。
 *
 * 覆盖三块最容易静默出错的地方：
 *   1. 目标解析（群号 / QQ 号 / uid 三种写法、媒体必须 uid 的那一档宽松度）；
 *   2. 文本元素拼装（@ 用 pbReserve、引用在最前、@ 与正文之间的空格）；
 *   3. 回执归一化（失败必须 ok=false + hint，不能把「调用了」当「发成功」）。
 *
 * 发消息本身用一个记账 native 打桩：断言真正上 wire 的 `MessageSvc.PbSendMsg`
 * 报文（路由 / 元素），不连任何网络。
 */

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  decode,
  encode,
  GetBuddyRecommendArk,
  GetGroupRecommendArk,
  LOCATION_ARK_CMD,
  LONG_MSG_RESULT,
  message,
  OIDB_GROUP_FILE_UPLOAD_RESP,
  SEND_LONG_MSG_REQ,
  SEND_LONG_MSG_RESP,
  SEND_MESSAGE_REQUEST,
  SEND_MESSAGE_RESPONSE,
  DATALINE_UPLOAD_CMD,
  DATALINE_UPLOAD_REQUEST,
  DATALINE_UPLOAD_RESPONSE,
  makeSolidPng,
  NTV2_UPLOAD_RESP_TOP,
  type SendImageElement,
} from '@weqbot/protocol';
import type { AccountSession } from '@weq/account';
import {
  buildMediaElement,
  buildTextElements,
  decimalCoordinate,
  MessageSendService,
  requireArkJson,
  toOutcome,
  type ResolvedSendTarget,
} from '../src/account/message_send';
import { SentMediaCache } from '../src/account/sent_media_cache';

/** 文件用例用的临时目录（sendFile 需要真实存在的路径）。 */
let dir = '';
beforeAll(async () => {
  dir = await fsp.mkdtemp(path.join(tmpdir(), 'weq-svc-file-'));
});
afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

/**
 * 最小会话替身：只提供本服务用到的 `context.uin` / `uidMap` / `selfUid`。
 *
 * `selfUid` 在真实会话里打开时就解析好了，**不走 uidMap**（uid 目录只存对端，
 * 没有自己那行）。默认给 `u_me`，需要时用 `selfUid` 覆盖成空来测报错分支。
 */
function fakeSession(
  options: {
    uin?: number;
    uidOf?: Record<string, string>;
    uinOf?: Record<string, bigint>;
    selfUid?: string;
    fontSamples?: { senderUin: bigint; senderUid: string; decoration?: { fontId2Raw: number } }[];
  } = {},
): AccountSession {
  const uidOf = options.uidOf ?? { '10001': 'u_me', '20002': 'u_friend' };
  const uinOf = options.uinOf ?? { u_friend: 20002n, u_me: 10001n };
  const fontSamples = options.fontSamples ?? [
    { senderUin: 10001n, senderUid: 'u_me', decoration: { fontId2Raw: 72057 } },
    { senderUin: 10001n, senderUid: 'u_me', decoration: { fontId2Raw: 66173 } },
  ];
  return {
    context: { uin: options.uin ?? 10001 },
    uidMap: {
      uidByUin: (uin: bigint) => uidOf[uin.toString()],
      uinByUid: (uid: string) => uinOf[uid],
      sortNoByUid: () => 1n,
    },
    selfUid: options.selfUid ?? 'u_me',
    c2cMsgs: { listLatest: async () => fontSamples, listRecent: async () => fontSamples },
    groupMsgs: { listLatest: async () => fontSamples, listRecent: async () => fontSamples },
  } as unknown as AccountSession;
}

interface PacketCall {
  pid: number;
  cmd: string;
  body: Uint8Array;
}

/** 记账 native：SSO 回一条成功响应，OIDB 直接抛（纯文本路径不应该用到）。 */
function fakeNative() {
  const calls: PacketCall[] = [];
  return {
    calls,
    sendPacket: async (pid: number, cmd: string, body: Buffer): Promise<Buffer> => {
      calls.push({ pid, cmd, body: new Uint8Array(body) });
      return Buffer.from(
        encode(SEND_MESSAGE_RESPONSE, {
          result: 0,
          groupSequence: 42,
          privateSequence: 43,
          timestamp1: 1700000000,
        }),
      );
    },
    sendOidbPacket: async (): Promise<Buffer> => {
      throw new Error('这条用例不该走 OIDB（媒体上传）');
    },
  };
}

it.each([
  { kind: 'image', type: 'pic', bytes: makeSolidPng(2, 2), name: 'image.png' },
  { kind: 'record', type: 'ptt', bytes: Buffer.of(1, 2, 3), name: 'record.silk' },
  { kind: 'video', type: 'video', bytes: Buffer.of(4, 5, 6), name: 'video.mp4' },
] as const)(
  '本地 $kind 在发送前暂存，接受后才凭指纹和媒体凭据可读',
  async ({ kind, type, bytes, name }) => {
    const digest = createHash('md5').update(bytes).digest('hex');
    const cache = new SentMediaCache(dir, `outgoing-${kind}`);
    const native = fakeNative();
    let accepted = false;
    let retained: unknown;
    native.sendOidbPacket = async () => {
      expect(cache.find(type, 'fixture-token', digest)).toBeNull();
      return Buffer.from(
        encode(NTV2_UPLOAD_RESP_TOP, {
          upload: {
            msgInfo: {
              msgInfoBody: [
                {
                  index: {
                    fileUuid: 'fixture-token',
                    info: { fileName: name, fileSize: bytes.byteLength, fileHash: digest },
                  },
                  fileExist: true,
                },
              ],
            },
          },
        }),
      );
    };
    native.sendPacket = async () =>
      Buffer.from(
        encode(SEND_MESSAGE_RESPONSE, {
          result: accepted ? 0 : 1,
          groupSequence: 17,
          timestamp1: 1700000000,
        }),
      );
    const service = new MessageSendService(
      native,
      fakeSession(),
      () => 1,
      undefined,
      async (message) => {
        retained = message.elements;
      },
      undefined,
      () => false,
      undefined,
      { sentMedia: cache, download: async () => null },
    );
    const send = () =>
      service.sendElements({
        peerType: 'group',
        targetId: '42',
        elements: [{ kind, source: bytes, fileName: name }],
      });
    expect((await send()).ok).toBe(false);
    expect(cache.find(type, 'fixture-token', digest)).toBeNull();
    accepted = true;
    expect((await send()).ok).toBe(true);
    expect(retained).toEqual([
      expect.objectContaining({
        type,
        data: expect.objectContaining({
          [type === 'pic' ? 'md5' : 'md5Bytes']: digest,
          fileToken: 'fixture-token',
        }),
      }),
    ]);
    const reopened = new SentMediaCache(dir, `outgoing-${kind}`);
    const file = reopened.find(type, 'fixture-token');
    expect(file).toBeTruthy();
    expect(reopened.find(type, 'changed-token', digest)).toBe(file);
    expect(await fsp.readFile(file!)).toEqual(Buffer.from(bytes));
    expect(new SentMediaCache(dir, 'other-account').find(type, 'fixture-token', digest)).toBeNull();
  },
);

it('宿主已暂存的附件沿用同一磁盘文件，发布后仍可删除暂存路径', async () => {
  const original = path.join(dir, 'staged-attachment');
  const bytes = Buffer.from('local upload fixture');
  const digest = createHash('md5').update(bytes).digest('hex');
  await fsp.writeFile(original, bytes);
  const cache = new SentMediaCache(dir, 'outgoing-attachment');
  const staged = (await cache.stage(original, true))!;
  const inode = (await fsp.stat(original)).ino;
  expect((await fsp.stat(staged.path)).ino).toBe(inode);
  await staged.publish('file', digest, ['attachment-token'], 'fixture.txt');
  await staged.discard();
  await fsp.unlink(original);
  expect(cache.find('file', 'attachment-token', '', 'another.txt')).toBeNull();
  const found = cache.find('file', 'attachment-token', '', 'fixture.txt');
  expect(found).toBeTruthy();
  expect(path.extname(found!)).toBe('.txt');
  expect((await fsp.stat(found!)).ino).toBe(inode);
  expect(await fsp.readFile(found!)).toEqual(bytes);
});

describe('设备文件发送', () => {
  it.each(['u_Wcc5rknRRqRO8y5gxMD6sA', 'u_rK7NMsbv2ZjEGPdCuOiCfw', 'u_l7jpPIZxQo0mzJwoEt-SKw'])(
    '%s 保留设备身份，上传给本人而非查好友目录',
    async (uid) => {
      const filePath = path.join(dir, 'device.txt');
      await fsp.writeFile(filePath, 'device fixture');
      const native = fakeNative();
      const ordinarySend = native.sendPacket;
      native.sendPacket = async (pid, cmd, body) => {
        if (cmd !== DATALINE_UPLOAD_CMD) return ordinarySend(pid, cmd, body);
        native.calls.push({ pid, cmd, body: new Uint8Array(body) });
        return Buffer.from(
          encode(DATALINE_UPLOAD_RESPONSE, {
            command: 1710,
            upload: { retCode: 0, uuid: '/00000000-0000-0000-0000-000000000001', fileExists: true },
          }),
        );
      };
      const svc = new MessageSendService(
        native as never,
        fakeSession({ uinOf: { [uid]: 20002n } }),
        () => 1,
      );
      const result = await svc.sendFile({ peerType: 'c2c', targetId: uid, path: filePath });
      expect(result).toMatchObject({
        ok: true,
        sent: true,
        targetId: uid,
        uid,
        kind: 'file',
        fastUpload: true,
      });
      const request = decode(DATALINE_UPLOAD_REQUEST, native.calls[0]!.body) as {
        upload: { senderUin: bigint; receiverUin: bigint };
      };
      expect(request.upload).toMatchObject({ senderUin: 10001n, receiverUin: 10001n });
      expect(native.calls.map((call) => call.cmd)).toEqual([
        DATALINE_UPLOAD_CMD,
        'MessageSvc.PbSendMsg',
      ]);
    },
  );
  it('缺少本人 UID 时不读文件或发包', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession({ selfUid: '' }), () => 1);
    await expect(
      svc.sendFile({
        peerType: 'c2c',
        targetId: 'u_Wcc5rknRRqRO8y5gxMD6sA',
        path: '/not-read.bin',
      }),
    ).rejects.toThrow(/真实 UID/);
    expect(native.calls).toHaveLength(0);
  });

  it('sendMedia 给设备发送视频与图片（路径与字节）自动走设备 FTN 文件通道', async () => {
    const videoPath = path.join(dir, 'clip.mp4');
    await fsp.writeFile(videoPath, 'fake-mp4-bytes');
    const native = fakeNative();
    const ordinarySend = native.sendPacket;
    native.sendPacket = async (pid, cmd, body) => {
      if (cmd !== DATALINE_UPLOAD_CMD) return ordinarySend(pid, cmd, body);
      native.calls.push({ pid, cmd, body: new Uint8Array(body) });
      return Buffer.from(
        encode(DATALINE_UPLOAD_RESPONSE, {
          command: 1710,
          upload: { retCode: 0, uuid: '/00000000-0000-0000-0000-000000000002', fileExists: true },
        }),
      );
    };
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const uid = 'u_Wcc5rknRRqRO8y5gxMD6sA';
    const fromPath = await svc.sendMedia({
      peerType: 'c2c',
      targetId: uid,
      kind: 'video',
      source: videoPath,
    });
    expect(fromPath).toMatchObject({
      ok: true,
      targetId: uid,
      uid,
      uploads: [{ kind: 'video', fileName: 'clip.mp4', fastUpload: true }],
    });
    expect(fromPath.hint).toContain('设备文件');

    const fromBytes = await svc.sendMedia({
      peerType: 'c2c',
      targetId: uid,
      kind: 'video',
      source: new Uint8Array([1, 2, 3, 4]),
      fileName: 'buffer.mp4',
    });
    expect(fromBytes).toMatchObject({
      ok: true,
      targetId: uid,
      uploads: [{ kind: 'video', fileName: 'buffer.mp4', fileSize: 4, fastUpload: true }],
    });

    const imagePath = path.join(dir, 'photo.png');
    await fsp.writeFile(imagePath, 'fake-png-bytes');
    const imageOutcome = await svc.sendMedia({
      peerType: 'c2c',
      targetId: uid,
      kind: 'image',
      source: imagePath,
    });
    expect(imageOutcome).toMatchObject({
      ok: true,
      uploads: [{ kind: 'image', fileName: 'photo.png', fastUpload: true }],
    });

    await expect(
      svc.sendMedia({
        peerType: 'c2c',
        targetId: uid,
        kind: 'record',
        source: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow(/语音/);
    await expect(
      svc.sendMedia({
        peerType: 'c2c',
        targetId: uid,
        tempGroupCode: '555',
        kind: 'video',
        source: videoPath,
      }),
    ).rejects.toThrow(/设备会话/);
  });

  it('设备文件与视频发送成功后持久化到本地发送缓存并记录桌面原路径', async () => {
    const videoPath = path.join(dir, 'ipad-video.mp4');
    await fsp.writeFile(videoPath, 'ipad-video-bytes');
    const native = fakeNative();
    const ordinarySend = native.sendPacket;
    native.sendPacket = async (pid, cmd, body) => {
      if (cmd !== DATALINE_UPLOAD_CMD) return ordinarySend(pid, cmd, body);
      native.calls.push({ pid, cmd, body: new Uint8Array(body) });
      return Buffer.from(
        encode(DATALINE_UPLOAD_RESPONSE, {
          command: 1710,
          upload: { retCode: 0, uuid: '/00000000-0000-0000-0000-000000000099', fileExists: true },
        }),
      );
    };
    const retained: Array<Record<string, unknown>> = [];
    const remembered: Array<[string, string, number, string]> = [];
    const padUid = 'u_l7jpPIZxQo0mzJwoEt-SKw';
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async (message) => {
        retained.push(message as unknown as Record<string, unknown>);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (token, name, size, localPath) => {
        remembered.push([token, name, size, localPath]);
      },
    );
    const fromPath = await svc.sendMedia({
      peerType: 'c2c',
      targetId: padUid,
      kind: 'video',
      source: videoPath,
    });
    expect(fromPath.ok).toBe(true);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({
      kind: 'c2c',
      conv: padUid,
      msgSeq: '0',
      senderUid: 'u_rK7NMsbv2ZjEGPdCuOiCfw',
      senderUin: '10001',
      sourceFormat: 'protocol',
      localSent: true,
      ntSeqVerified: true,
      elements: [
        {
          type: 'file',
          data: {
            fileName: 'ipad-video.mp4',
            fileSize: 16,
            fileToken: '/00000000-0000-0000-0000-000000000099',
            isSender: true,
          },
        },
      ],
    });
    expect(remembered).toEqual([
      ['/00000000-0000-0000-0000-000000000099', 'ipad-video.mp4', 16, videoPath],
    ]);

    const fromBytes = await svc.sendMedia({
      peerType: 'c2c',
      targetId: padUid,
      kind: 'video',
      source: new Uint8Array([9, 8, 7]),
      fileName: 'temp.mp4',
    });
    expect(fromBytes.ok).toBe(true);
    expect(retained).toHaveLength(2);
    expect(remembered).toHaveLength(1);
  });

  it('设备文件已发出但本地留存异常时不把已发送结果改报成失败', async () => {
    const filePath = path.join(dir, 'ok.mp4');
    await fsp.writeFile(filePath, 'ok-bytes');
    const native = fakeNative();
    const ordinarySend = native.sendPacket;
    native.sendPacket = async (pid, cmd, body) => {
      if (cmd !== DATALINE_UPLOAD_CMD) return ordinarySend(pid, cmd, body);
      native.calls.push({ pid, cmd, body: new Uint8Array(body) });
      return Buffer.from(
        encode(DATALINE_UPLOAD_RESPONSE, {
          command: 1710,
          upload: { retCode: 0, uuid: '/00000000-0000-0000-0000-000000000098', fileExists: true },
        }),
      );
    };
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async () => {
        throw new Error('disk full');
      },
    );
    const result = await svc.sendFile({
      peerType: 'c2c',
      targetId: 'u_l7jpPIZxQo0mzJwoEt-SKw',
      path: filePath,
    });
    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
    expect(result.hint).toContain('本地保存失败');
  });
});

describe('buildTextElements', () => {
  it('纯文本只有一个 text 元素', () => {
    expect(buildTextElements({ peerType: 'c2c', targetId: '1', text: 'hi' })).toEqual([
      { kind: 'text', textContent: 'hi' },
    ]);
  });

  it('@ QQ 号：at 元素（带 uin）+ 空格 + 正文', () => {
    expect(
      buildTextElements({ peerType: 'group', targetId: '1', text: '晚上好', at: ['123456'] }),
    ).toEqual([
      { kind: 'at', atTargetUin: 123456 },
      { kind: 'text', textContent: ' ' },
      { kind: 'text', textContent: '晚上好' },
    ]);
  });

  it('@ uid 与 @全体成员：非纯数字当 uid，all 也走 uid 槽位', () => {
    expect(
      buildTextElements({ peerType: 'group', targetId: '1', text: 'x', at: ['u_abc', 'all'] }),
    ).toEqual([
      { kind: 'at', atTargetUid: 'u_abc' },
      { kind: 'at', atTargetUid: 'all' },
      { kind: 'text', textContent: ' ' },
      { kind: 'text', textContent: 'x' },
    ]);
  });

  it('引用回复排在最前，且带上发送者与时间（引用不补多余空格）', () => {
    const elements = buildTextElements({
      peerType: 'group',
      targetId: '1',
      text: '好的',
      replyToMsgSeq: 88,
      replyToSenderUin: 20002,
      replyToMsgTime: 1700000000,
    });
    expect(elements).toEqual([
      { kind: 'reply', origMsgSeq: 88, origSenderUin: 20002, origMsgTime: 1700000000 },
      { kind: 'text', textContent: '好的' },
    ]);
  });

  // 私聊引用指针用的是「发送方本地 client sequence」（列 40005），不是会话级 seq
  // （列 40003）：QQ 在私聊里按 client sequence 解析 srcMsg.origSeqs[0]，拿 40003 去
  // 引用只会得到一个定位不到原消息的引用框（真机：群聊正常、私聊定位不到）。
  it('私聊引用优先用 replyToClientSeq 当指针，缺省才退回 replyToMsgSeq', () => {
    expect(
      buildTextElements({
        peerType: 'c2c',
        targetId: '1',
        text: '喵',
        replyToMsgSeq: 821,
        replyToClientSeq: 6851,
      }),
    ).toEqual([
      { kind: 'reply', origMsgSeq: 6851, origMsgIndex: 821 },
      { kind: 'text', textContent: '喵' },
    ]);
    // 群聊（或老调用方）只给 msgSeq：行为与以前一致。
    expect(
      buildTextElements({ peerType: 'group', targetId: '1', text: '喵', replyToMsgSeq: 1862 }),
    ).toEqual([
      { kind: 'reply', origMsgSeq: 1862 },
      { kind: 'text', textContent: '喵' },
    ]);
  });

  it('空的 @ 项被丢掉，不产生空 at 元素', () => {
    expect(buildTextElements({ peerType: 'c2c', targetId: '1', text: 'x', at: ['  '] })).toEqual([
      { kind: 'text', textContent: 'x' },
    ]);
  });
});

describe('buildMediaElement', () => {
  it('图片：只带上调用方给的字段', () => {
    expect(
      buildMediaElement({
        peerType: 'group',
        targetId: '1',
        kind: 'image',
        source: '/tmp/a.png',
        subType: 1,
        summary: '[动画表情]',
        width: 300,
        height: 300,
      }),
    ).toEqual({
      kind: 'image',
      source: '/tmp/a.png',
      subType: 1,
      summary: '[动画表情]',
      width: 300,
      height: 300,
    });
  });

  it('语音：SILK 字节 + 时长 + 波形来源', () => {
    const wav = new Uint8Array([1, 2, 3]);
    expect(
      buildMediaElement({
        peerType: 'c2c',
        targetId: '1',
        kind: 'record',
        source: new Uint8Array([9, 9]),
        durationSec: 3,
        waveform: { wav },
      }),
    ).toEqual({
      kind: 'record',
      source: new Uint8Array([9, 9]),
      duration: 3,
      waveform: { wav },
    });
  });

  it('视频：source + 封面 + 尺寸 + 时长', () => {
    expect(
      buildMediaElement({
        peerType: 'group',
        targetId: '1',
        kind: 'video',
        source: '/tmp/v.mp4',
        thumb: '/tmp/t.jpg',
        width: 640,
        height: 360,
        durationSec: 12,
      }),
    ).toEqual({
      kind: 'video',
      source: '/tmp/v.mp4',
      thumb: '/tmp/t.jpg',
      width: 640,
      height: 360,
      duration: 12,
    });
  });

  it('语音：voiceChanged 只在给定时透传（缺省不带）', () => {
    expect(
      buildMediaElement({
        peerType: 'c2c',
        targetId: '1',
        kind: 'record',
        source: new Uint8Array([9]),
      }),
    ).toEqual({ kind: 'record', source: new Uint8Array([9]) });

    expect(
      buildMediaElement({
        peerType: 'c2c',
        targetId: '1',
        kind: 'record',
        source: new Uint8Array([9]),
        voiceChanged: true,
      }),
    ).toEqual({ kind: 'record', source: new Uint8Array([9]), voiceChanged: true });
  });

  it('未知类型 → 报错（不静默发空元素）', () => {
    expect(() =>
      buildMediaElement({ peerType: 'c2c', targetId: '1', kind: 'audio' as never, source: '/x' }),
    ).toThrow(/不支持的媒体类型/);
  });
});

describe('resolveTarget', () => {
  const svc = new MessageSendService(fakeNative() as never, fakeSession(), () => 1);

  it('群聊：纯数字群号', () => {
    expect(svc.resolveTarget('2863253201', 'group', false)).toEqual({
      peerType: 'group',
      scene: 'group',
      uin: 2863253201,
      uid: '',
      targetId: '2863253201',
    });
  });

  it('群聊：非数字直接报错', () => {
    expect(() => svc.resolveTarget('某群', 'group', false)).toThrow(/群号（纯数字）/);
  });

  it('私聊：给 QQ 号 → 本地目录补上 uid', () => {
    expect(svc.resolveTarget('20002', 'c2c', false)).toEqual({
      peerType: 'c2c',
      scene: 'c2c',
      uin: 20002,
      uid: 'u_friend',
      targetId: '20002',
    });
  });

  it('私聊：给 uid → 反查 QQ 号', () => {
    expect(svc.resolveTarget('u_friend', 'c2c', false)).toEqual({
      peerType: 'c2c',
      scene: 'c2c',
      uin: 20002,
      uid: 'u_friend',
      targetId: '20002',
    });
  });

  it('私聊：目录里没有的 uid → 报错并给出去哪拿 uid', () => {
    expect(() => svc.resolveTarget('u_unknown', 'c2c', false)).toThrow(/find_contact/);
  });

  it('私聊：陌生 QQ 号 + 纯文本 → 放行（uid 留空也能发第一句）', () => {
    const target = svc.resolveTarget('30003', 'c2c', false);
    expect(target).toEqual({
      peerType: 'c2c',
      scene: 'c2c',
      uin: 30003,
      uid: '',
      targetId: '30003',
    });
  });

  it('私聊：陌生 QQ 号 + 媒体 → 拦下并说明为什么（服务端只认 uid）', () => {
    expect(() => svc.resolveTarget('30003', 'c2c', true)).toThrow(/必须带 uid/);
  });
});

describe('toOutcome', () => {
  it('私聊引用序号与会话分页序号独立透出', () => {
    const outcome = toOutcome(
      {
        ok: true,
        scene: 'c2c',
        cmd: 'MessageSvc.PbSendMsg',
        result: 0,
        errMsg: '',
        random: 91,
        groupSequence: 0,
        privateSequence: 800,
        clientSequence: 23,
        timestamp: 100,
        requestBytes: new Uint8Array(),
        responseBytes: new Uint8Array(),
        response: {
          result: 0,
          errMsg: '',
          timestamp1: 100,
          groupSequence: 0,
          privateSequence: 800,
          field10: 0,
          timestamp2: 100,
        },
      },
      { peerType: 'c2c', targetId: '7', scene: 'c2c', uid: 'u_peer', uin: 7 },
    );
    expect(outcome).toMatchObject({ privateSequence: 800, clientSequence: 23 });
  });
  const target: ResolvedSendTarget = {
    peerType: 'group',
    scene: 'group',
    uin: 123,
    uid: '',
    targetId: '123',
  };

  it('媒体上传结果透传：秒传命中写在 uploads 里（没传字节就别让人以为是真上传）', () => {
    const receipt = {
      ok: true,
      scene: 'group' as const,
      cmd: 'MessageSvc.PbSendMsg',
      result: 0,
      errMsg: '',
      groupSequence: 1,
      privateSequence: 0,
      timestamp: 0,
      random: 1,
      clientSequence: 0,
      requestBytes: new Uint8Array(0),
      responseBytes: new Uint8Array(1),
      uploads: [],
      response: {
        result: 0,
        errMsg: '',
        timestamp1: 0,
        groupSequence: 1,
        privateSequence: 0,
        field10: 0,
        timestamp2: 0,
      },
    };
    const report = {
      kind: 'image' as const,
      fileName: 'a.jpg',
      fileSize: 673,
      md5Hex: '2614635c52fe8057eef5d405440547a1',
      fastUpload: true,
    };
    expect(toOutcome(receipt, target).uploads).toBeUndefined();
    expect(toOutcome(receipt, target, [report]).uploads).toEqual([report]);
  });

  it('成功：ok=true 且不带 hint', () => {
    const outcome = toOutcome(
      {
        ok: true,
        scene: 'group',
        cmd: 'MessageSvc.PbSendMsg',
        result: 0,
        errMsg: '',
        groupSequence: 7,
        privateSequence: 0,
        timestamp: 1700000000,
        random: 111,
        clientSequence: 0,
        requestBytes: new Uint8Array(0),
        responseBytes: new Uint8Array(1),
        uploads: [],
        response: {
          result: 0,
          errMsg: '',
          timestamp1: 0,
          groupSequence: 7,
          privateSequence: 0,
          field10: 0,
          timestamp2: 0,
        },
      },
      target,
    );
    expect(outcome.ok).toBe(true);
    expect(outcome.groupSequence).toBe(7);
    // 对账主键是客户端 random（服务端原样回显、也写进本地库 40002）——msgId 那条
    // 推导路径已删，绝不能再冒出来当对账依据（见 send-message.md 第六节）。
    expect(outcome.random).toBe(111);
    expect(outcome).not.toHaveProperty('messageId');
    expect(outcome.hint).toBeUndefined();
    // JSON 安全：没有 bigint / bytes 混进来。
    expect(() => JSON.stringify(outcome)).not.toThrow();
  });

  it('被拒：ok=false 且 hint 解释 result', () => {
    const outcome = toOutcome(
      {
        ok: false,
        scene: 'group',
        cmd: 'MessageSvc.PbSendMsg',
        result: 79,
        errMsg: 'invalid',
        groupSequence: 0,
        privateSequence: 0,
        timestamp: 1,
        random: 2,
        clientSequence: 0,
        requestBytes: new Uint8Array(0),
        responseBytes: new Uint8Array(0),
        uploads: [],
        response: {
          result: 79,
          errMsg: 'invalid',
          timestamp1: 0,
          groupSequence: 0,
          privateSequence: 0,
          field10: 0,
          timestamp2: 0,
        },
      },
      target,
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.hint).toMatch(/result=79/);
  });
});

describe('MessageSendService.sendText（离线集成）', () => {
  // 与 protocol 的真机字节夹具一致；不调用生产构造器生成预期，保留完整报文断言。
  const fontWireFields = {
    fontId1: 0,
    fontId2: 0x10000,
    flag25: 0,
    flag30: 0,
    flag31: 0,
    flag34: 0,
    flag41: 0,
    flag51: 2,
    flag52: 8,
    flag54: 0,
    flag55: 0,
    flag71: 2,
    flag72: 0,
    nested73: { flag1: 0, flag2: 0, flag3: 0, flag4: 0, flag7: 0 },
    flag96: 0,
  };
  const defaultDress = [
    { generalFlags: { bubbleDiyTextId: 0, flag16: 0, widgetId: 0, font: fontWireFields } },
    { bubble: { id: 0 } },
  ];

  it('手机伪 UID 不查好友目录，装扮准备和发送使用设备身份', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const target = { peerType: 'c2c' as const, targetId: 'u_Wcc5rknRRqRO8y5gxMD6sA' };
    expect(await svc.prepareChatDecoration({ ...target, hasText: true })).toEqual({
      bubbleId: 0,
      font: null,
    });
    const outcome = await svc.sendText({ ...target, text: '发到手机' });
    expect(outcome).toMatchObject({ ok: true, targetId: target.targetId, uid: target.targetId });
    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: Record<string, unknown>;
      messageBody?: Record<string, unknown>;
    };
    expect(body.routingHead).toEqual({
      trans0x211: { toUin: 10001n, ccCmd: 7, uid: 'u_me' },
    });
    expect(body.messageBody?.msgContent).toBeInstanceOf(Uint8Array);
    expect(body.messageBody?.richText).toBeUndefined();
  });

  it.each([
    ['u_Wcc5rknRRqRO8y5gxMD6sA', 2],
    ['u_rK7NMsbv2ZjEGPdCuOiCfw', 1],
    ['u_l7jpPIZxQo0mzJwoEt-SKw', 3],
  ])('设备 %s 即使目录指向本人也只走设备报文，使用终端 %s', async (uid, terminal) => {
    const native = fakeNative();
    let saved = 0;
    const svc = new MessageSendService(
      native as never,
      fakeSession({ uinOf: { [uid]: 10001n } }),
      () => 1,
      undefined,
      async () => {
        saved++;
      },
    );
    expect(await svc.prepareChatFont({ peerType: 'c2c', targetId: uid })).toBeNull();
    await svc.sendElements({
      peerType: 'c2c',
      targetId: uid,
      elements: [{ kind: 'text', textContent: '设备文本' }],
    });
    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: Record<string, unknown>;
      messageBody: { msgContent: Uint8Array };
    };
    expect(body.routingHead).toEqual({ trans0x211: { toUin: 10001n, ccCmd: 7, uid: 'u_me' } });
    // header field 10 是目的终端类型，generic 文本不会带这对字节。
    expect(Buffer.from(body.messageBody.msgContent).includes(Buffer.from([0x50, terminal]))).toBe(
      true,
    );
    expect(saved).toBe(0);
  });

  it('设备发送缺少本人真实 UID 时不发包，不用设备伪 UID 代替', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession({ selfUid: '' }), () => 1);
    await expect(
      svc.sendText({ peerType: 'c2c', targetId: 'u_Wcc5rknRRqRO8y5gxMD6sA', text: '手机' }),
    ).rejects.toThrow(/本人.*UID/);
    expect(native.calls).toHaveLength(0);
  });

  it('设备媒体和群临时路由在网络前拒绝，不转成给本人发普通消息', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const target = { peerType: 'c2c' as const, targetId: 'u_Wcc5rknRRqRO8y5gxMD6sA' };
    await expect(
      svc.sendElements({
        ...target,
        elements: [{ kind: 'image', source: '/not-uploaded.png' }],
      }),
    ).rejects.toThrow(/仅支持文本/);
    await expect(
      svc.sendText({ ...target, tempGroupCode: '12345', text: '不发送' }),
    ).rejects.toThrow(/设备会话/);
    expect(native.calls).toHaveLength(0);
  });

  it.each(['c2c', 'group'] as const)(
    '%s 回读前采用账号气泡，不把本地预览气泡写进请求',
    async (peerType) => {
      const native = fakeNative();
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      const svc = new MessageSendService(
        native as never,
        fakeSession(),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        () => 31001,
        () => true,
        () => 2116371,
      );
      const target = { peerType, targetId: peerType === 'group' ? '12345' : 'u_friend' };
      const preview = await svc.prepareChatDecoration({ ...target, hasText: true });
      expect(preview).toEqual({ bubbleId: 2116371, font: { fontId: 31001, fontId2Raw: 72057 } });
      await svc.sendElements({
        ...target,
        elements: [{ kind: 'text', textContent: '账号气泡' }],
        preparedChatFont: preview.font,
      });
      expect(elemsOf(native.calls[0]!.body).filter((elem) => 'bubble' in elem)).toEqual([
        { bubble: { id: 0 } },
      ]);
      expect(saved[0]).toMatchObject({
        localSent: true,
        decoration: { bubbleId: 2116371, fontId: 31001 },
      });
      expect(await svc.prepareChatDecoration({ ...target, hasText: false })).toEqual({
        bubbleId: 2116371,
        font: null,
      });
    },
  );

  it('关闭字体发送或没有可靠字体原值时，气泡预览仍独立生效', async () => {
    const svc = new MessageSendService(
      fakeNative() as never,
      fakeSession({ fontSamples: [] }),
      () => 1,
      undefined,
      undefined,
      () => 31001,
      () => false,
      () => 2116371,
    );
    expect(
      await svc.prepareChatDecoration({ peerType: 'c2c', targetId: 'u_friend', hasText: true }),
    ).toEqual({ bubbleId: 2116371, font: null });
  });

  it.each(['c2c', 'group'] as const)(
    '%s 关闭后不查字体、不带字体款式，保留无字体骨架与其他装扮',
    async (peerType) => {
      const native = fakeNative();
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      let reads = 0;
      const svc = new MessageSendService(
        native as never,
        fakeSession(),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        () => {
          reads++;
          return 31001;
        },
        () => false,
      );
      const targetId = peerType === 'group' ? '12345' : 'u_friend';
      expect(await svc.prepareChatFont({ peerType, targetId })).toBeNull();
      await svc.sendText({
        peerType,
        targetId,
        text: '普通字体',
        dress: {
          fontId: 12,
          fontId2: 34,
          fontId1Raw: 56,
          fontId2Raw: 72057,
          bubbleId: 11,
          widgetId: 22,
        },
      });
      expect(reads).toBe(0);
      expect(elemsOf(native.calls[0]!.body)).toEqual([
        {
          generalFlags: {
            bubbleDiyTextId: 0,
            flag16: 0,
            widgetId: 22,
            font: fontWireFields,
          },
        },
        { bubble: { id: 11 } },
        { text: { str: '普通字体' } },
      ]);
      expect(saved[0]!.decoration).toEqual({ fontId: 0, bubbleId: 11, widgetId: 22 });
    },
  );

  it('准备后的同一字体原值用于请求与本地回显，不随账号字体快照变化漂移', async () => {
    const native = fakeNative();
    const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
    let current = 31001;
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
      () => current,
    );
    const target = { peerType: 'group' as const, targetId: '12345' };
    const preparedChatFont = await svc.prepareChatFont(target);
    expect(preparedChatFont).toEqual({ fontId: 31001, fontId2Raw: 72057 });
    current = 32002;
    await svc.sendElements({
      ...target,
      elements: [{ kind: 'text', textContent: '固定本次字体' }],
      preparedChatFont,
    });
    expect(elemsOf(native.calls[0]!.body)[0]).toEqual({
      generalFlags: {
        bubbleDiyTextId: 0,
        flag16: 0,
        widgetId: 0,
        font: { ...fontWireFields, fontId2: 72057 },
      },
    });
    expect(saved[0]!.decoration?.fontId).toBe(31001);
    await svc.sendElements({
      ...target,
      elements: [{ kind: 'text', textContent: '明确不带字体' }],
      preparedChatFont: null,
    });
    expect(elemsOf(native.calls[1]!.body)).toEqual([
      ...defaultDress,
      { text: { str: '明确不带字体' } },
    ]);
    expect(saved[1]!.decoration).toBeUndefined();
  });

  it('准备阶段缺少可靠字体原值返回 null，QQ 切换时中止', async () => {
    let pid = 1;
    const session = fakeSession({ fontSamples: [] });
    const svc = new MessageSendService(
      fakeNative() as never,
      session,
      () => pid,
      undefined,
      undefined,
      () => 31001,
    );
    expect(await svc.prepareChatFont({ peerType: 'c2c', targetId: 'u_friend' })).toBeNull();
    const other = new MessageSendService(
      fakeNative() as never,
      session,
      () => pid++,
      undefined,
      undefined,
      () => 31001,
    );
    await expect(other.prepareChatFont({ peerType: 'c2c', targetId: 'u_friend' })).rejects.toThrow(
      'QQ 会话已变化',
    );
  });

  it.each(['c2c', 'group'] as const)(
    '%s 请求显式携带当前字体原值，并随当前选择更新，不增加联网查询',
    async (peerType) => {
      const native = fakeNative();
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      let currentFont = 31001;
      const svc = new MessageSendService(
        native as never,
        fakeSession(),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        () => currentFont,
      );
      const targetId = peerType === 'group' ? '12345' : 'u_friend';
      await svc.sendText({ peerType, targetId, text: '第一条' });
      currentFont = 32002;
      await svc.sendText({ peerType, targetId, text: '第二条' });
      expect(saved.map((row) => row.decoration?.fontId)).toEqual([31001, 32002]);
      expect(native.calls).toHaveLength(2);
      for (const [index, call] of native.calls.entries()) {
        expect(call.cmd).toBe('MessageSvc.PbSendMsg');
        const body = decode(SEND_MESSAGE_REQUEST, call.body) as {
          messageBody: { richText: { elems: Record<string, unknown>[] } };
        };
        expect(body.messageBody.richText.elems).toEqual([
          {
            generalFlags: {
              bubbleDiyTextId: 0,
              flag16: 0,
              widgetId: 0,
              font: { ...fontWireFields, fontId2: [72057, 66173][index] },
            },
          },
          { bubble: { id: 0 } },
          { text: { str: ['第一条', '第二条'][index] } },
        ]);
      }
    },
  );

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000])(
    '当前字体快照无有效款式时正常发送，不伪造字体：%s',
    async (fontId) => {
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      const svc = new MessageSendService(
        fakeNative() as never,
        fakeSession(),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        () => fontId,
      );
      const result = await svc.sendText({
        peerType: 'c2c',
        targetId: 'u_friend',
        text: '照常发送',
      });
      expect(result.ok).toBe(true);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.decoration).toBeUndefined();
    },
  );

  it('字体快照读取失败不阻断发送或成功消息持久化', async () => {
    const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
    const svc = new MessageSendService(
      fakeNative() as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
      () => {
        throw new Error('字体快照暂不可用');
      },
    );
    const result = await svc.sendText({ peerType: 'c2c', targetId: 'u_friend', text: '照常发送' });
    expect(result.ok).toBe(true);
    expect(result.hint).toBeUndefined();
    expect(saved).toHaveLength(1);
  });

  it('补本地字体回显时保留原有气泡和挂件信息', async () => {
    const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
    const svc = new MessageSendService(
      fakeNative() as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
      () => 31001,
    );
    await svc.sendText({
      peerType: 'c2c',
      targetId: 'u_friend',
      text: '保留其他装扮',
      dress: { bubbleId: 11, widgetId: 22 },
    });
    expect(saved[0]!.decoration).toEqual({ bubbleId: 11, widgetId: 22, fontId: 31001 });
  });

  it('纯表情消息不读取或附加文本字体快照', async () => {
    const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
    let reads = 0;
    const svc = new MessageSendService(
      fakeNative() as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
      () => {
        reads++;
        return 31001;
      },
    );
    await svc.sendElements({
      peerType: 'c2c',
      targetId: 'u_friend',
      elements: [{ kind: 'face', faceId: 14 }],
    });
    expect(reads).toBe(0);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.decoration).toBeUndefined();
  });

  it('不保留本地回显时仍在真实请求中携带字体，保留类型和魔法字体高位', async () => {
    const native = fakeNative();
    const session = fakeSession({
      fontSamples: [
        { senderUin: 10001n, senderUid: 'u_me', decoration: { fontId2Raw: 0x01017684 } },
      ],
    });
    const svc = new MessageSendService(
      native as never,
      session,
      () => 1,
      undefined,
      undefined,
      () => 33910,
    );
    await svc.sendText({ peerType: 'c2c', targetId: 'u_friend', text: '带原始字体' });
    const request = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      messageBody: { richText: { elems: Record<string, unknown>[] } };
    };
    expect(request.messageBody.richText.elems[0]).toEqual({
      generalFlags: {
        bubbleDiyTextId: 0,
        flag16: 0,
        widgetId: 0,
        font: { ...fontWireFields, fontId2: 0x01017684 },
      },
    });
  });

  it('不把其他人的同款字体或本人旧款作为当前字体；无原值时明确降级', async () => {
    const native = fakeNative();
    const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
    const svc = new MessageSendService(
      native as never,
      fakeSession({
        fontSamples: [
          { senderUin: 20002n, senderUid: 'u_friend', decoration: { fontId2Raw: 72057 } },
          { senderUin: 10001n, senderUid: 'u_me', decoration: { fontId2Raw: 66173 } },
        ],
      }),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
      () => 31001,
    );
    const outcome = await svc.sendText({
      peerType: 'c2c',
      targetId: 'u_friend',
      text: '缺少当前原值',
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.hint).toContain('本次按普通字体发送');
    expect(saved[0]!.decoration).toBeUndefined();
    const request = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      messageBody: { richText: { elems: Record<string, unknown>[] } };
    };
    expect(request.messageBody.richText.elems).toEqual([
      ...defaultDress,
      { text: { str: '缺少当前原值' } },
    ]);
  });

  it('同款并发发送合并历史原值查询', async () => {
    const session = fakeSession();
    let reads = 0;
    const latest = session.c2cMsgs.listLatest.bind(session.c2cMsgs);
    session.c2cMsgs.listLatest = async (...args) => {
      reads++;
      return latest(...args);
    };
    const native = fakeNative();
    const svc = new MessageSendService(
      native as never,
      session,
      () => 1,
      undefined,
      undefined,
      () => 31001,
    );
    await Promise.all([
      svc.sendText({ peerType: 'c2c', targetId: 'u_friend', text: '并发一' }),
      svc.sendText({ peerType: 'c2c', targetId: 'u_friend', text: '并发二' }),
    ]);
    expect(reads).toBe(1);
    expect(native.calls).toHaveLength(2);
  });

  it('字体读取期间会话 PID 改变时不发送到旧会话', async () => {
    const native = fakeNative();
    let reads = 0;
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => ++reads,
      undefined,
      undefined,
      () => 31001,
    );
    await expect(
      svc.sendText({ peerType: 'c2c', targetId: 'u_friend', text: '不应发送' }),
    ).rejects.toThrow('QQ 会话已变化');
    expect(native.calls).toHaveLength(0);
  });

  describe('装扮字体发送', () => {
    const group = { peerType: 'group' as const, targetId: '12345' };
    const direct = { peerType: 'c2c' as const, targetId: 'u_friend' };
    function withDressFont(
      options: {
        activeFontId?: number | undefined;
        enabled?: boolean;
        useAccountFont?: boolean;
        currentFontId?: number;
        fontSamples?: {
          senderUin: bigint;
          senderUid: string;
          decoration?: { fontId2Raw: number };
        }[];
      } = {},
    ) {
      const native = fakeNative();
      const svc = new MessageSendService(
        native as never,
        fakeSession(options.fontSamples ? { fontSamples: options.fontSamples } : undefined),
        () => 1,
        undefined, // marketFaceKey
        undefined, // retainSent
        () => options.currentFontId ?? 31001,
        () => options.useAccountFont ?? true,
        undefined, // currentChatBubbleId
        undefined, // mediaDownload
        undefined, // authorizeGroup
        () => options.activeFontId,
        () => options.enabled ?? true,
      );
      return { native, svc };
    }

    it('开启后用装扮里选用的字体发送，不带 QQ 账号字体', async () => {
      // 历史里没有这款的原值 → 走 0x10000 | swap16 兜底编码。
      const { native, svc } = withDressFont({ activeFontId: 22045, fontSamples: [] });
      await svc.sendText({ ...group, text: '装扮字体' });
      expect(elemsOf(native.calls[0]!.body)[0]).toEqual({
        generalFlags: {
          bubbleDiyTextId: 0,
          flag16: 0,
          widgetId: 0,
          font: { ...fontWireFields, fontId2: 0x10000 | 0x11d56 },
        },
      });
    });

    it('群聊原选款缺失时，使用默认的账号字体', async () => {
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      const native = fakeNative();
      const svc = new MessageSendService(
        native as never,
        fakeSession(),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        () => 31001,
        undefined,
        undefined,
        undefined,
        undefined,
        () => 0,
        () => true,
      );
      await svc.sendText({ ...group, text: '默认字体' });
      expect(elemsOf(native.calls[0]!.body)[0]).toMatchObject({
        generalFlags: { font: { fontId2: 72057 } },
      });
      expect(saved[0]!.decoration?.fontId).toBe(31001);
    });

    it('关闭时回到 QQ 账号字体，装扮选择不参与发送', async () => {
      const { native, svc } = withDressFont({ activeFontId: 22045, enabled: false });
      await svc.sendText({ ...group, text: '账号字体' });
      expect(elemsOf(native.calls[0]!.body)[0]).toEqual({
        generalFlags: {
          bubbleDiyTextId: 0,
          flag16: 0,
          widgetId: 0,
          font: { ...fontWireFields, fontId2: 72057 },
        },
      });
    });

    it('不查历史原值，统一发 feeType=1 形态，不随历史高位变化', async () => {
      // 历史里同款带的是 0x01017684（feeType=0、带类型高位）；装扮字体仍发 0x10000|swap16。
      const { native, svc } = withDressFont({
        activeFontId: 33910,
        fontSamples: [
          { senderUin: 10001n, senderUid: 'u_me', decoration: { fontId2Raw: 0x01017684 } },
        ],
      });
      await svc.sendText({ ...group, text: '统一形态' });
      expect(elemsOf(native.calls[0]!.body)[0]).toEqual({
        generalFlags: {
          bubbleDiyTextId: 0,
          flag16: 0,
          widgetId: 0,
          font: { ...fontWireFields, fontId2: 0x10000 | 0x7684 },
        },
      });
    });

    it('选用的 itemId 超出 16 位时不发送，避免截断成另一款', async () => {
      const { native, svc } = withDressFont({ activeFontId: 0x10000, useAccountFont: false });
      await svc.sendText({ ...group, text: '超范围' });
      expect(elemsOf(native.calls[0]!.body)).toEqual([
        ...defaultDress,
        { text: { str: '超范围' } },
      ]);
    });

    it('准备阶段与真实请求使用同一份装扮字体，本地回显跟着写', async () => {
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      const native = fakeNative();
      const svc = new MessageSendService(
        native as never,
        fakeSession({ fontSamples: [] }),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        () => 31001,
        undefined,
        undefined,
        undefined,
        undefined,
        () => 22045,
        () => true,
      );
      expect(await svc.prepareChatFont(group)).toEqual({
        fontId: 22045,
        fontId2Raw: 0x10000 | 0x11d56,
      });
      await svc.sendElements({
        ...group,
        elements: [{ kind: 'text', textContent: '预设字体' }],
        preparedChatFont: await svc.prepareChatFont(group),
      });
      expect(saved[0]!.decoration?.fontId).toBe(22045);
    });

    it.each([
      { size: 'mixed', itemId: undefined, tag15: 16842752, tag34: 0 },
      { size: 'mixed', itemId: 52490, tag15: 16911053, tag34: 0 },
      { size: 'huge', itemId: undefined, tag15: 65536, tag34: 2000 },
      { size: 'huge', itemId: 52490, tag15: 133837, tag34: 2000 },
    ] as const)('字号 $size 与字体 $itemId 独立编码并保留到本地回显', async (sample) => {
      const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
      const native = fakeNative();
      let size: 'none' | 'mixed' | 'huge' = sample.size;
      const svc = new MessageSendService(
        native as never,
        fakeSession(),
        () => 1,
        undefined,
        async (row) => {
          saved.push(row);
        },
        undefined,
        () => false,
        undefined,
        undefined,
        undefined,
        () => sample.itemId,
        () => sample.itemId !== undefined,
        undefined,
        undefined,
        () => size,
      );
      const prepared = await svc.prepareChatFont(group);
      expect(prepared).toMatchObject({ fontId: sample.itemId ?? 0, fontId2Raw: sample.tag15 });
      expect(await svc.prepareChatFont(direct)).toBeNull();
      const elements = [{ kind: 'text' as const, textContent: '字号特效' }];
      await svc.sendElements({ ...group, elements });
      size = 'none';
      await svc.sendElements({ ...group, elements, preparedChatFont: prepared });
      for (const call of native.calls) {
        expect(elemsOf(call.body)[0]).toMatchObject({
          generalFlags: { font: { fontId2: sample.tag15, flag34: sample.tag34 } },
        });
      }
      expect(saved).toHaveLength(2);
      for (const row of saved) {
        expect(row.decoration).toMatchObject({
          fontId: sample.itemId ?? 0,
          fontId2Raw: sample.tag15,
          ...(sample.tag34 ? { fontSizeRaw: sample.tag34 } : {}),
        });
      }
      await svc.sendElements({ ...group, elements });
      expect(elemsOf(native.calls[2]!.body)[0]).toMatchObject({
        generalFlags: { font: { fontId2: sample.itemId ? 0x10acd : 0x10000, flag34: 0 } },
      });
    });

    it.each([
      ['私聊', undefined],
      ['群临时会话', '12345'],
    ])('%s 使用 QQ 同款原值，群聊选款和旧客户端提交的字体都不能覆盖', async (_, tempGroupCode) => {
      const { native, svc } = withDressFont({ activeFontId: 22045 });
      const target = { ...direct, tempGroupCode };
      expect(await svc.prepareChatFont(target)).toEqual({ fontId: 31001, fontId2Raw: 72057 });
      await svc.sendElements({
        ...target,
        elements: [{ kind: 'text', textContent: '账号字体' }],
        preparedChatFont: await svc.prepareChatFont(group),
        dress: { fontId: 22045, fontId2Raw: 0x11d56, widgetId: 22 },
      });
      expect(elemsOf(native.calls[0]!.body)[0]).toMatchObject({
        generalFlags: { widgetId: 22, font: { fontId1: 0, fontId2: 72057 } },
      });
    });

    it.each([{ useAccountFont: false }, { fontSamples: [] }])(
      '默认设为普通字体或账号原值缺失时私聊发普通字体，群聊选款仍优先',
      async (options) => {
        const { native, svc } = withDressFont({ activeFontId: 22045, ...options });
        expect(await svc.prepareChatFont(direct)).toBeNull();
        await svc.sendElements({
          ...direct,
          elements: [{ kind: 'text', textContent: '普通字体' }],
          preparedChatFont: { fontId: 22045, fontId2Raw: 0x11d56 },
          dress: { fontId2Raw: 0x11d56 },
        });
        expect(elemsOf(native.calls[0]!.body)).toEqual([
          ...defaultDress,
          { text: { str: '普通字体' } },
        ]);
        await svc.sendText({ ...group, text: '装扮字体' });
        expect(elemsOf(native.calls[1]!.body)[0]).toMatchObject({
          generalFlags: { font: { fontId2: 0x11d56 } },
        });
      },
    );

    it('纯表情消息不读取装扮字体', async () => {
      let reads = 0;
      const native = fakeNative();
      const svc = new MessageSendService(
        native as never,
        fakeSession(),
        () => 1,
        undefined,
        undefined,
        () => 31001,
        undefined,
        undefined,
        undefined,
        undefined,
        () => {
          reads++;
          return 22045;
        },
        () => true,
      );
      await svc.sendElements({
        ...group,
        elements: [{ kind: 'face', faceId: 14 }],
      });
      expect(reads).toBe(0);
    });
  });

  it('发送成功后用实际协议正文持久保留文字和表情弹射', async () => {
    const saved: unknown[] = [];
    const svc = new MessageSendService(
      fakeNative() as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
    );
    await svc.sendElements({
      peerType: 'group',
      targetId: '12345',
      elements: [
        { kind: 'text', textContent: '正文' },
        { kind: 'emojiBounce', faceId: 182, count: 10, name: '笑哭' },
      ],
    });
    expect(saved).toMatchObject([
      {
        localSent: true,
        elements: [
          { type: 'text', data: { textContent: '正文' } },
          {
            type: 'emojiBounce',
            data: { emojiBounceId: 182, emojiBounceTextSummary: '弹射了10个[笑哭]' },
          },
        ],
      },
    ]);
  });
  it.each([
    { result: 79, groupSequence: 42 },
    { result: 0, groupSequence: 0 },
  ])('拒绝或无有效序号的回执不写入成功消息缓存：%j', async (response) => {
    const saved: unknown[] = [];
    const native = {
      ...fakeNative(),
      sendPacket: async () => Buffer.from(encode(SEND_MESSAGE_RESPONSE, response)),
    };
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
    );
    await svc.sendText({ peerType: 'group', targetId: '12345', text: '不应保存' });
    expect(saved).toEqual([]);
  });
  it('发送成功后等待持久化，并保留真实 wire 内容与回执编号', async () => {
    const saved: import('../src/account/gap_history').GapFetchedMessage[] = [];
    const native = fakeNative();
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
    );
    const outcome = await svc.sendElements({
      peerType: 'c2c',
      targetId: 'u_friend',
      elements: [{ kind: 'text', textContent: '持久消息' }],
      random: 12345,
    });
    expect(decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body)).toMatchObject({ random: 12345 });
    expect(outcome.random).toBe(12345);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      kind: 'c2c',
      conv: 'u_friend',
      msgSeq: String(outcome.privateSequence),
      msgRandom: String(outcome.random),
      senderUid: 'u_me',
      ntSeqVerified: true,
      elements: [{ type: 'text', data: { textContent: '持久消息' } }],
    });
    expect(Number(saved[0]!.clientSeq)).toBeGreaterThan(0);
  });
  it('持久化失败不把已发出的消息变成失败重发', async () => {
    const svc = new MessageSendService(
      fakeNative() as never,
      fakeSession(),
      () => 1,
      undefined,
      async () => {
        throw Error('磁盘写入失败');
      },
    );
    const result = await svc.sendText({ peerType: 'group', targetId: '12345', text: '已发送' });
    expect(result.ok).toBe(true);
    expect(result.hint).toContain('本地保存失败');
  });
  it('群聊文本：报文路由与元素正确，回执归一化', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 4242);
    const outcome = await svc.sendText({
      peerType: 'group',
      targetId: '2863253201',
      text: '你好',
      at: ['20002'],
      replyToMsgSeq: 88,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.peerType).toBe('group');
    expect(outcome.groupSequence).toBe(42);
    expect(native.calls).toHaveLength(1);
    expect(native.calls[0]!.cmd).toBe('MessageSvc.PbSendMsg');
    expect(native.calls[0]!.pid).toBe(4242);

    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: { grp?: { groupCode?: bigint } };
      messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
    };
    expect(Number(body.routingHead?.grp?.groupCode)).toBe(2863253201);
    const elems = body.messageBody?.richText?.elems ?? [];
    expect(elems).toHaveLength(6);
    expect(elems.slice(0, 2)).toEqual(defaultDress);
    expect(elems[2]).toHaveProperty('replyElement');
    expect(elems[3]).toHaveProperty('text');
    expect(elems[5]).toEqual({ text: { str: '你好' } });
  });

  it('私聊纯文本：按解析出的 UID 路由并携带同步时间戳', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendText({ peerType: 'c2c', targetId: 'u_friend', text: 'hi' });
    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body);
    expect(body.routingHead.c2c).toEqual({ uid: 'u_friend' });
    expect(body.contentHead).toEqual({ type: 1, subType: 0, c2cCmd: 0 });
    expect(body.syncCookie.msgFlag).toBeGreaterThan(0);
    expect(body.ctrl).toBeUndefined();
  });

  it('拥有当前账号目录或随包名称的表情在发送快照中保留名称', async () => {
    const native = fakeNative();
    const saved: unknown[] = [];
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async (row) => {
        saved.push(row);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => [{ id: 1234, desc: '/当前目录表情' }],
    );
    await svc.sendElements({
      peerType: 'group',
      targetId: '12345',
      elements: [
        { kind: 'face', faceId: 1234, smallFace: true, faceText: '[表情1234]' },
        { kind: 'face', faceId: 324, smallFace: true },
        { kind: 'face', faceId: 324, smallFace: true, faceText: '/自带名称' },
        { kind: 'face', faceId: 1235, smallFace: true, faceText: '[表情1235]' },
      ],
    });
    expect(saved).toMatchObject([
      {
        localSent: true,
        elements: [
          { type: 'face', data: { faceId: 1234, subType: 2, faceText: '/当前目录表情' } },
          { type: 'face', data: { faceId: 324, subType: 2, faceText: '/吃糖' } },
          { type: 'face', data: { faceId: 324, subType: 2, faceText: '/自带名称' } },
          { type: 'face', data: { faceId: 1235, subType: 2, faceText: undefined } },
        ],
      },
    ]);
  });

  it('私聊文本：目录里没有 uid 的陌生人也发得出去（不带 uid 字段）', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendText({ peerType: 'c2c', targetId: '30003', text: 'hi' });
    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: { c2c?: { uin?: number; uid?: string } };
    };
    expect(body.routingHead?.c2c?.uin).toBe(30003);
    expect(body.routingHead?.c2c?.uid).toBeUndefined();
  });

  it('群临时会话：给来源群号就走 grpTmp（不是 c2c），toUid 取对方 uid', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendText({
      peerType: 'c2c',
      targetId: 'u_friend',
      tempGroupCode: '2863253201',
      text: 'hi',
    });
    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: { grpTmp?: { groupUin?: bigint; toUid?: string }; c2c?: unknown };
    };
    // uint64 解出来是 bigint（保精度）；toUid 就是对方 uid，不是 QQ 号。
    expect(body.routingHead?.grpTmp).toEqual({ groupUin: 2863253201n, toUid: 'u_friend' });
    expect(body.routingHead?.c2c).toBeUndefined();
    // 场景按 wire 路由如实上报（group-temp），peerType 仍是调用方给的那档 ——
    // 前端拿 peerType 选对账序号（c2c 那一套 privateSequence）。
    expect(outcome.scene).toBe('group-temp');
    expect(outcome.peerType).toBe('c2c');
    expect(outcome.privateSequence).toBe(43);
    expect(outcome.uid).toBe('u_friend');
  });

  it('群临时会话：QQ 号换不到 uid 就在联网前报错（grpTmp 只认 uid）', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendText({ peerType: 'c2c', targetId: '30003', tempGroupCode: '555', text: 'hi' }),
    ).rejects.toThrow(/uid/);
    await expect(
      svc.sendText({ peerType: 'c2c', targetId: 'u_friend', tempGroupCode: '群号', text: 'hi' }),
    ).rejects.toThrow(/纯数字/);
    // 两条都在拼包之前就拒了，一个字节都没发。
    expect(native.calls).toHaveLength(0);
  });

  it('默认戳一戳互动表情保留私聊路由及 commonElem(serviceType=2, businessType=1)', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendElements({
      peerType: 'c2c',
      targetId: 'u_friend',
      elements: [{ kind: 'pokeEmoji', pokeId: 1 }],
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.peerType).toBe('c2c');
    expect(native.calls).toHaveLength(1);

    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: { c2c?: { uin?: number; uid?: string }; grp?: unknown };
      messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
    };
    // 私聊目标仍补齐 QQ 号和 UID。
    expect(body.routingHead?.c2c?.uin).toBe(20002);
    expect(body.routingHead?.c2c?.uid).toBe('u_friend');
    expect(body.routingHead?.grp).toBeUndefined();

    const elems = body.messageBody?.richText?.elems ?? [];
    // 单枚互动表情不附加其他正文元素。
    expect(elems).toHaveLength(1);
    const common = elems[0]!.commonElem as {
      serviceType: number;
      businessType: number;
      pbElem: Uint8Array;
    };
    expect(common.serviceType).toBe(2);
    expect(common.businessType).toBe(1);
    expect(Array.from(common.pbElem)).toEqual([0x08, 0x01]);
  });

  it('空文本当场报错，不发包', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(svc.sendText({ peerType: 'c2c', targetId: '20002', text: '' })).rejects.toThrow(
      /文本不能为空/,
    );
    expect(native.calls).toHaveLength(0);
  });

  it.each(['c2c', 'group'] as const)(
    '%s 文本原样编码空白，只有引用自动补空格',
    async (peerType) => {
      const native = fakeNative();
      const svc = new MessageSendService(native as never, fakeSession(), () => 1);
      for (const text of [' ', '\n', '\n\n', ' \t\r\n ', '\n 正文 \n']) {
        await svc.sendText({ peerType, targetId: '20002', text });
        const body = decode(SEND_MESSAGE_REQUEST, native.calls.at(-1)!.body);
        expect(body.messageBody.richText.elems).toEqual([...defaultDress, { text: { str: text } }]);
      }
      await svc.sendText({ peerType, targetId: '20002', text: '', replyToMsgSeq: 7 });
      const body = decode(SEND_MESSAGE_REQUEST, native.calls.at(-1)!.body);
      expect(body.messageBody.richText.elems).toMatchObject([
        ...(peerType === 'group' ? defaultDress : []),
        { replyElement: { origMsgSeq: [7] } },
        { text: { str: ' ' } },
      ]);
    },
  );

  it('元素接口仅引用补空格，不修改入参；引用加表情不补空格', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const elements = [{ kind: 'reply' as const, origMsgSeq: 7 }];
    await svc.sendElements({ peerType: 'c2c', targetId: '20002', elements });
    expect(elements).toEqual([{ kind: 'reply', origMsgSeq: 7 }]);
    expect(
      decode(SEND_MESSAGE_REQUEST, native.calls.at(-1)!.body).messageBody.richText.elems,
    ).toMatchObject([{ replyElement: { origMsgSeq: [7] } }, { text: { str: ' ' } }]);
    await svc.sendElements({
      peerType: 'c2c',
      targetId: '20002',
      elements: [...elements, { kind: 'face', faceId: 14 }],
    });
    expect(
      decode(SEND_MESSAGE_REQUEST, native.calls.at(-1)!.body).messageBody.richText.elems,
    ).toHaveLength(2);
  });

  // ⚠️ 装扮是服务端不收的实验开关（真机实测落库全 0，见 @weqbot/protocol 的 SendDress）：
  // 这些用例只断言「报文里带了什么」，不代表收端会看到这些装扮。
  it('带装扮：三个 id 随报文发出（装扮 elem 在正文之前）', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendText({
      peerType: 'group',
      targetId: '2863253201',
      text: '你好',
      dress: { bubbleId: 2116371, fontId: 54981, widgetId: 104228 },
    });

    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
    };
    const elems = body.messageBody?.richText?.elems ?? [];
    expect(elems).toEqual([
      {
        generalFlags: {
          bubbleDiyTextId: 0,
          flag16: 0,
          widgetId: 104228,
          font: { ...fontWireFields, fontId1: 54981 },
        },
      },
      { bubble: { id: 2116371 } },
      { text: { str: '你好' } },
    ]);
  });

  it('群聊未指定装扮时保留默认气泡和字体骨架', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendText({ peerType: 'group', targetId: '2863253201', text: '你好' });

    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
    };
    const elems = body.messageBody?.richText?.elems ?? [];
    expect(elems).toEqual([...defaultDress, { text: { str: '你好' } }]);
  });

  it('非法装扮 id：联网之前就拦下', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendText({
        peerType: 'group',
        targetId: '2863253201',
        text: '你好',
        dress: { fontId: -5 },
      }),
    ).rejects.toThrow(/fontId/);
    expect(native.calls).toHaveLength(0);
  });

  it('媒体但 uid 缺失：联网之前就拦下', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendMedia({
        peerType: 'c2c',
        targetId: '30003',
        kind: 'image',
        source: '/tmp/a.png',
      }),
    ).rejects.toThrow(/必须带 uid/);
    expect(native.calls).toHaveLength(0);
  });

  it('元素为空当场报错', async () => {
    const svc = new MessageSendService(fakeNative() as never, fakeSession(), () => 1);
    await expect(
      svc.sendElements({ peerType: 'group', targetId: '1', elements: [] }),
    ).rejects.toThrow(/至少需要一个元素/);
  });
});

describe('sendFile（群文件 / 私聊文件）', () => {
  it('私聊文件透传发送前身份检查，失效时不进入网络请求', async () => {
    const filePath = path.join(dir, 'private-guard.txt');
    await fsp.writeFile(filePath, 'synthetic');
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendFile({
        peerType: 'c2c',
        targetId: 'u_friend',
        path: filePath,
        beforeSend: () => {
          throw new Error('合成账号已切换');
        },
      }),
    ).rejects.toThrow('合成账号已切换');
  });
  /** 群文件管线用的记账 native：0x6D6_0 回「秒传命中 + fileId」，0x6D9_4 回空。 */
  function groupFileNative() {
    const calls: { command: number; subCommand: number }[] = [];
    return {
      calls,
      sendPacket: async (): Promise<Buffer> => {
        throw new Error('群文件不走 PbSendMsg（发布是 0x6D9_4）');
      },
      sendOidbPacket: async (
        _pid: number,
        command: number,
        subCommand: number,
      ): Promise<Buffer> => {
        calls.push({ command, subCommand });
        if (command === 0x6d6 && subCommand === 0) {
          return Buffer.from(
            encode(OIDB_GROUP_FILE_UPLOAD_RESP, {
              upload: { retCode: 0, fileId: 'fileid-1', boolFileExist: true },
            }),
          );
        }
        if (command === 0x6d9 && subCommand === 4) return Buffer.from(new Uint8Array(0));
        throw new Error(`未预期的 OIDB ${command.toString(16)}_${subCommand}`);
      },
    };
  }

  it('群文件：上传 + 发布，回执带上 fileId / md5 / fastUpload 并登记发送文件来源', async () => {
    const filePath = path.join(dir, 'sent.txt');
    const body = 'hello 群文件\n';
    await fsp.writeFile(filePath, body);
    const native = groupFileNative();
    const retainedFiles: unknown[] = [];
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (entry) => {
        retainedFiles.push(entry);
      },
    );

    const outcome = await svc.sendFile({ peerType: 'group', targetId: '555', path: filePath });

    expect(outcome.ok).toBe(true);
    expect(outcome.sent).toBe(true);
    expect(outcome.kind).toBe('file');
    expect(outcome.scene).toBe('group');
    expect(outcome.fileId).toBe('fileid-1');
    expect(outcome.fileName).toBe('sent.txt');
    expect(outcome.fileSize).toBe(Buffer.byteLength(body));
    expect(outcome.fastUpload).toBe(true);
    expect(outcome.md5Hex).toMatch(/^[0-9a-f]{32}$/);
    expect(native.calls.map((c) => `${c.command.toString(16)}_${c.subCommand}`)).toEqual([
      '6d6_0',
      '6d9_4',
    ]);
    expect(retainedFiles).toEqual([
      { kind: 'group', conv: '555', fileToken: 'fileid-1', senderUid: 'u_me' },
    ]);
  });

  it('私聊文件但 uid 缺失：联网之前就拦下', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendFile({ peerType: 'c2c', targetId: '30003', path: '/tmp/x.bin' }),
    ).rejects.toThrow(/必须带 uid/);
    expect(native.calls).toHaveLength(0);
  });

  it('路径为空当场报错', async () => {
    const svc = new MessageSendService(fakeNative() as never, fakeSession(), () => 1);
    await expect(svc.sendFile({ peerType: 'group', targetId: '1', path: '  ' })).rejects.toThrow(
      /路径不能为空/,
    );
  });

  it('群临时会话发文件：非法群号 / 缺 uid / 设备会话在联网前报错', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendFile({
        peerType: 'c2c',
        targetId: '30003',
        tempGroupCode: '555',
        path: '/tmp/x.bin',
      }),
    ).rejects.toThrow(/uid/);
    await expect(
      svc.sendFile({
        peerType: 'c2c',
        targetId: 'u_friend',
        tempGroupCode: '群号',
        path: '/tmp/x.bin',
      }),
    ).rejects.toThrow(/纯数字/);
    await expect(
      svc.sendFile({
        peerType: 'c2c',
        targetId: 'u_Wcc5rknRRqRO8y5gxMD6sA',
        tempGroupCode: '555',
        path: '/tmp/x.bin',
      }),
    ).rejects.toThrow(/设备会话/);
    expect(native.calls).toHaveLength(0);
  });

  it('群临时会话发文件：走私聊文件上传管线并返回 scene=group-temp', async () => {
    const filePath = path.join(dir, 'temp-file.txt');
    await fsp.writeFile(filePath, 'hello temp file');
    const oidbCalls: string[] = [];
    const ssoCalls: Array<{ cmd: string; body: Uint8Array }> = [];
    const uploadResp = message([
      {
        name: 'upload',
        tag: 19,
        type: message([
          { name: 'retCode', tag: 10, type: 'int32' },
          { name: 'uuid', tag: 90, type: 'string' },
          { name: 'boolFileExist', tag: 110, type: 'bool' },
          { name: 'fileAddon', tag: 200, type: 'string' },
        ]),
      },
    ]);
    const finalizeResp = message([
      {
        name: 'setStatus',
        tag: 10,
        type: message([{ name: 'retCode', tag: 10, type: 'int32' }]),
      },
    ]);
    const native = {
      sendOidbPacket: async (_pid: number, cmd: number, sub: number) => {
        oidbCalls.push(`${cmd.toString(16)}_${sub}`);
        if (cmd === 0xe37 && sub === 1700) {
          return Buffer.from(
            encode(uploadResp, {
              upload: {
                retCode: 0,
                uuid: 'temp-uuid-1',
                fileAddon: 'temp-hash-1',
                boolFileExist: true,
              },
            }),
          );
        }
        if (cmd === 0xe37 && sub === 800) {
          return Buffer.from(encode(finalizeResp, { setStatus: { retCode: 0 } }));
        }
        throw new Error(`未预期的 OIDB ${cmd.toString(16)}_${sub}`);
      },
      sendPacket: async (_pid: number, cmd: string, body: Buffer) => {
        ssoCalls.push({ cmd, body: new Uint8Array(body) });
        return Buffer.from(
          encode(SEND_MESSAGE_RESPONSE, { result: 0, privateSequence: 88, timestamp1: 1700000000 }),
        );
      },
    };
    const retainedMessages: unknown[] = [];
    const retainedFiles: unknown[] = [];
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      undefined,
      async (message) => {
        retainedMessages.push(message);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (entry) => {
        retainedFiles.push(entry);
      },
    );
    const outcome = await svc.sendFile({
      peerType: 'c2c',
      targetId: 'u_friend',
      tempGroupCode: 2863253201,
      path: filePath,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.scene).toBe('group-temp');
    expect(outcome.peerType).toBe('c2c');
    expect(outcome.uid).toBe('u_friend');
    expect(outcome.fileId).toBe('temp-uuid-1');
    expect(retainedFiles).toEqual([
      { kind: 'c2c', conv: 'u_friend', fileToken: 'temp-uuid-1', senderUid: 'u_me' },
    ]);
    expect(retainedMessages).toHaveLength(1);
    expect(retainedMessages[0]).toMatchObject({
      kind: 'c2c',
      conv: 'u_friend',
      msgSeq: '88',
      senderUid: 'u_me',
      sourceFormat: 'protocol',
      localSent: true,
      ntSeqVerified: true,
      elements: [
        {
          type: 'file',
          data: {
            fileName: 'temp-file.txt',
            fileToken: 'temp-uuid-1',
            fileHash: 'temp-hash-1',
          },
        },
      ],
    });
    expect(oidbCalls).toEqual(['e37_1700', 'e37_800']);
    expect(ssoCalls.map((c) => c.cmd)).toEqual(['MessageSvc.PbSendMsg']);
    const sent = decode(SEND_MESSAGE_REQUEST, ssoCalls[0]!.body) as {
      routingHead?: {
        trans0x211?: {
          ccCmd?: number;
          c2cType?: number;
          serviceType?: number;
          uid?: string;
          groupCode?: bigint;
        };
      };
    };
    expect(sent.routingHead?.trans0x211).toEqual({
      ccCmd: 4,
      c2cType: 2,
      serviceType: 0,
      uid: 'u_friend',
      groupCode: 2863253201n,
    });
  });
});

describe('sendForward（合并转发，离线）', () => {
  /** 记账 native：长消息回 SendLongMsgResp，普通消息回 SendMessageResp。 */
  function forwardNative(resId = 'res-forward') {
    const calls: PacketCall[] = [];
    return {
      calls,
      sendPacket: async (pid: number, cmd: string, body: Buffer): Promise<Buffer> => {
        calls.push({ pid, cmd, body: new Uint8Array(body) });
        if (cmd.includes('SsoSendLongMsg')) {
          return Buffer.from(encode(SEND_LONG_MSG_RESP, { result: { resId } }));
        }
        return Buffer.from(
          encode(SEND_MESSAGE_RESPONSE, { result: 0, groupSequence: 42, timestamp1: 1700000000 }),
        );
      },
      sendOidbPacket: async (): Promise<Buffer> => {
        throw new Error('这条用例不该走 OIDB');
      },
    };
  }

  it.each(['direct', 'merged', 'nested'] as const)(
    '%s 图片秒传失败后复用媒体下载服务',
    async (mode) => {
      const native = forwardNative();
      let attempts = 0;
      let downloads = 0;
      const file = path.join(dir, `forward-${mode}.png`);
      await fsp.writeFile(file, makeSolidPng(2, 2));
      native.sendOidbPacket = async () => {
        attempts++;
        return Buffer.from(
          encode(NTV2_UPLOAD_RESP_TOP, {
            upload: {
              ...(attempts === 1 ? { uKey: 'need-bytes' } : {}),
              msgInfo: { msgInfoBody: [{ fileExist: true }] },
            },
          }),
        );
      };
      const svc = new MessageSendService(
        native,
        fakeSession(),
        () => 1,
        undefined,
        undefined,
        undefined,
        () => false,
        undefined,
        {
          download: async (token, opts) => {
            downloads++;
            expect(token).toBe('image-token');
            expect(opts?.originalUrl).toBe('/original');
            return file;
          },
        },
      );
      const image: SendImageElement = {
        kind: 'image',
        source: '',
        fingerprint: {
          md5Hex: '0f343b0931126a20f133d67c2b018a3b',
          sha1Hex: '5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8',
          fileSize: 1234,
        },
        download: { fileToken: 'image-token', originalUrl: '/original' },
      };
      const outcome =
        mode === 'direct'
          ? await svc.sendElements({ peerType: 'group', targetId: '42', elements: [image] })
          : await svc.sendForward({
              peerType: 'group',
              targetId: '42',
              nodes:
                mode === 'merged'
                  ? [{ elements: [image] }]
                  : [{ elements: [], innerForward: [{ elements: [image] }] }],
            });
      expect(outcome.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(downloads).toBe(1);
      expect(image.resolveSource).toBeUndefined();
      expect(native.calls.filter((call) => call.cmd === 'MessageSvc.PbSendMsg')).toHaveLength(1);
    },
  );

  it.each(['unavailable', 'failed'])('原图下载 %s 时不发出卡片', async (mode) => {
    const native = forwardNative();
    native.sendOidbPacket = async () =>
      Buffer.from(
        encode(NTV2_UPLOAD_RESP_TOP, {
          upload: { uKey: 'need-bytes', msgInfo: { msgInfoBody: [{ fileExist: false }] } },
        }),
      );
    const svc = new MessageSendService(
      native,
      fakeSession(),
      () => 1,
      undefined,
      undefined,
      undefined,
      () => false,
      undefined,
      {
        download: async () => {
          if (mode === 'failed') throw new Error('下载原图失败');
          return null;
        },
      },
    );
    await expect(
      svc.sendForward({
        peerType: 'group',
        targetId: '42',
        nodes: [
          {
            elements: [
              {
                kind: 'image',
                source: '',
                download: { fileToken: 'image-token' },
                fingerprint: {
                  md5Hex: '0f343b0931126a20f133d67c2b018a3b',
                  sha1Hex: '5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8',
                  fileSize: 1234,
                },
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(mode === 'failed' ? '下载原图失败' : '无法取回原图');
    expect(native.calls).toHaveLength(0);
  });

  it('长消息上传后账号失效时不继续发送卡片', async () => {
    const native = forwardNative();
    const service = new MessageSendService(native, fakeSession(), () => 1);
    await expect(
      service.sendForward({
        peerType: 'group',
        targetId: '42',
        nodes: [{ elements: [{ kind: 'text', textContent: '合成节点' }] }],
        beforeSend: () => {
          if (native.calls.length) throw Error('账号已切换');
        },
      }),
    ).rejects.toThrow('切换');
    expect(native.calls.map((call) => call.cmd)).toEqual([
      'trpc.group.long_msg_interface.MsgService.SsoSendLongMsg',
    ]);
  });

  it('群聊：先传长消息（SsoSendLongMsg）再发卡片（PbSendMsg）', async () => {
    const native = forwardNative('res-g');
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendForward({
      peerType: 'group',
      targetId: '2863253201',
      nodes: [
        { userUin: 20002, nickname: '小明', elements: [{ kind: 'text', textContent: '你好' }] },
      ],
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.resId).toBe('res-g');
    expect(outcome.scene).toBe('group');
    expect(outcome.levels).toBe(1);
    expect(native.calls.map((c) => c.cmd)).toEqual([
      'trpc.group.long_msg_interface.MsgService.SsoSendLongMsg',
      'MessageSvc.PbSendMsg',
    ]);

    // 第一步：长消息请求里是群聊形状（type=3、uid.uid=群号）。
    const longReq = decode(SEND_LONG_MSG_REQ, native.calls[0]!.body) as {
      info?: { type?: number; uid?: { uid?: string }; groupUin?: number };
    };
    expect(longReq.info?.type).toBe(3);
    expect(longReq.info?.uid?.uid).toBe('2863253201');
    expect(longReq.info?.groupUin).toBe(2863253201);

    // 第二步：卡片里带 resId。
    const cardReq = decode(SEND_MESSAGE_REQUEST, native.calls[1]!.body) as {
      routingHead?: { grp?: { groupCode?: number } };
      messageBody?: { richText?: { elems?: { lightApp?: { data: Uint8Array } }[] } };
    };
    expect(cardReq.routingHead?.grp?.groupCode).toBe(2863253201n); // uint64 → bigint
    const card = cardReq.messageBody?.richText?.elems?.find((elem) => elem.lightApp)?.lightApp;
    expect(card).toBeTruthy();
    const cardJson = JSON.parse(
      inflateSync(Buffer.from(card!.data).subarray(1)).toString('utf8'),
    ) as {
      meta?: {
        detail?: { resid?: string; source?: string; summary?: string; news?: { text?: string }[] };
      };
    };
    expect(cardJson.meta?.detail?.resid).toBe('res-g');
    // 卡片封面要有预览内容：source / summary / news（少一样收端就只剩一个标题）。
    expect(cardJson.meta?.detail?.source).toBe('小明的聊天记录');
    expect(cardJson.meta?.detail?.summary).toBe('查看1条转发消息');
    expect(cardJson.meta?.detail?.news).toEqual([{ text: '小明: 你好' }]);
  });

  it.each(['group', 'c2c'] as const)('群记录转发到 %s 时保留群聊标题', async (peerType) => {
    const native = forwardNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendForward({
      peerType,
      targetId: peerType === 'group' ? '42' : '20002',
      title: '群聊的聊天记录',
      nodes: [{ nickname: '小明', elements: [{ kind: 'text', textContent: '你好' }] }],
    });
    const request = decode(SEND_MESSAGE_REQUEST, native.calls[1]!.body) as {
      messageBody: { richText: { elems: { lightApp?: { data: Uint8Array } }[] } };
    };
    const elem = request.messageBody.richText.elems.find((entry) => entry.lightApp)!;
    const card = JSON.parse(arkDataOf(elem));
    expect(card.meta.detail.source).toBe('群聊的聊天记录');
    expect(card.meta.detail.news).toEqual([{ text: '小明: 你好' }]);
  });

  it('私聊：长消息用自己 uid 的槽位，卡片走 c2c 路由', async () => {
    const native = forwardNative('res-c');
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendForward({
      peerType: 'c2c',
      targetId: '20002',
      nodes: [{ elements: [{ kind: 'text', textContent: 'hi' }] }],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.uid).toBe('u_friend');
    expect(outcome.scene).toBe('c2c');
    const longReq = decode(SEND_LONG_MSG_REQ, native.calls[0]!.body) as {
      info?: { type?: number; uid?: { uid?: string }; groupUin?: number };
    };
    expect(longReq.info?.type).toBe(1);
    expect(longReq.info?.uid?.uid).toBe('u_me'); // 自己 uid
    expect(longReq.info?.groupUin).toBeUndefined();

    const cardReq = decode(SEND_MESSAGE_REQUEST, native.calls[1]!.body) as {
      routingHead?: { c2c?: { uin?: number } };
    };
    expect(cardReq.routingHead?.c2c?.uin).toBe(20002);
  });

  it('嵌套转发：内层 + 外层各一次长消息上传，卡片用最外层 resId', async () => {
    const calls: PacketCall[] = [];
    let resSeq = 0;
    const native = {
      calls,
      sendPacket: async (pid: number, cmd: string, body: Buffer): Promise<Buffer> => {
        calls.push({ pid, cmd, body: new Uint8Array(body) });
        if (cmd.includes('SsoSendLongMsg')) {
          resSeq += 1;
          return Buffer.from(encode(SEND_LONG_MSG_RESP, { result: { resId: `res-${resSeq}` } }));
        }
        return Buffer.from(
          encode(SEND_MESSAGE_RESPONSE, { result: 0, groupSequence: 1, timestamp1: 1 }),
        );
      },
      sendOidbPacket: async (): Promise<Buffer> => {
        throw new Error('这条用例不该走 OIDB');
      },
    };
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendForward({
      peerType: 'group',
      targetId: '1',
      nodes: [
        {
          elements: [{ kind: 'text', textContent: '外层' }],
          innerForward: [{ elements: [{ kind: 'text', textContent: '内层' }] }],
        },
      ],
    });
    expect(outcome.resId).toBe('res-2'); // 最外层
    expect(outcome.levels).toBe(2);
    expect(calls.filter((c) => c.cmd.includes('SsoSendLongMsg'))).toHaveLength(2);

    // 外层 payload 里应有 MultiMsg + 一条 uuid piggyback。
    const outer = decode(SEND_LONG_MSG_REQ, calls[1]!.body) as { info?: { payload?: Uint8Array } };
    const actions = decode(
      LONG_MSG_RESULT,
      new Uint8Array(gunzipSync(Buffer.from(outer.info!.payload!))),
    ) as { action?: { actionCommand?: string }[] };
    expect(actions.action).toHaveLength(2);
    expect(actions.action![0]!.actionCommand).toBe('MultiMsg');
  });

  it('空 nodes 在联网前就拦下', async () => {
    const native = forwardNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(svc.sendForward({ peerType: 'group', targetId: '1', nodes: [] })).rejects.toThrow(
      /不能为空/,
    );
    expect(native.calls).toHaveLength(0);
  });

  it('私聊含媒体但 uid 缺失：上传前就拦下', async () => {
    const native = forwardNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendForward({
        peerType: 'c2c',
        targetId: '30003', // fakeSession 里没有这个 uin → uid 解析不到
        nodes: [{ elements: [{ kind: 'image', source: new Uint8Array([1, 2, 3]) }] }],
      }),
    ).rejects.toThrow(/必须带 uid/);
    expect(native.calls).toHaveLength(0);
  });

  it('自己的 uid 来自 session.selfUid，不依赖 uid 目录', async () => {
    const native = forwardNative('res-nodir');
    // uidMap 里根本没有自己（真实环境就是这样：nt_uid_mapping_table 只存对端）。
    const svc = new MessageSendService(
      native as never,
      fakeSession({ selfUid: 'u_self_from_profile', uidOf: { '20002': 'u_friend' } }),
      () => 1,
    );
    const outcome = await svc.sendForward({
      peerType: 'c2c',
      targetId: '20002',
      nodes: [{ elements: [{ kind: 'text', textContent: 'hi' }] }],
    });
    expect(outcome.ok).toBe(true);
    const longReq = decode(SEND_LONG_MSG_REQ, native.calls[0]!.body) as {
      info?: { uid?: { uid?: string } };
    };
    expect(longReq.info?.uid?.uid).toBe('u_self_from_profile');
  });

  it('私聊：拿不到自己的 uid 时如实报错（不再提「重新登录」）', async () => {
    const native = forwardNative();
    const svc = new MessageSendService(native as never, fakeSession({ selfUid: '' }), () => 1);
    await expect(
      svc.sendForward({
        peerType: 'c2c',
        targetId: '20002',
        nodes: [{ elements: [{ kind: 'text', textContent: 'hi' }] }],
      }),
    ).rejects.toThrow(/profile_info_v6/);
    expect(native.calls).toHaveLength(0);
  });

  it('群聊：拿不到自己的 uid 也要能发（上传用群号，不用自己 uid）', async () => {
    const native = forwardNative('res-g-nouid');
    const svc = new MessageSendService(native as never, fakeSession({ selfUid: '' }), () => 1);
    const outcome = await svc.sendForward({
      peerType: 'group',
      targetId: '2863253201',
      nodes: [{ elements: [{ kind: 'text', textContent: '你好' }] }],
    });
    expect(outcome.ok).toBe(true);
    const longReq = decode(SEND_LONG_MSG_REQ, native.calls[0]!.body) as {
      info?: { type?: number; uid?: { uid?: string }; groupUin?: number };
    };
    expect(longReq.info?.type).toBe(3);
    expect(longReq.info?.uid?.uid).toBe('2863253201');
  });

  it('卡片那一步失败：ok=false 但 resId 仍返回（内容已在服务端）', async () => {
    const calls: PacketCall[] = [];
    const native = {
      calls,
      sendPacket: async (pid: number, cmd: string, body: Buffer): Promise<Buffer> => {
        calls.push({ pid, cmd, body: new Uint8Array(body) });
        if (cmd.includes('SsoSendLongMsg')) {
          return Buffer.from(encode(SEND_LONG_MSG_RESP, { result: { resId: 'res-x' } }));
        }
        return Buffer.from(
          encode(SEND_MESSAGE_RESPONSE, { result: 79, errMsg: 'rejected', timestamp1: 1 }),
        );
      },
      sendOidbPacket: async (): Promise<Buffer> => {
        throw new Error('这条用例不该走 OIDB');
      },
    };
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendForward({
      peerType: 'group',
      targetId: '1',
      nodes: [{ elements: [{ kind: 'text', textContent: 'x' }] }],
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.resId).toBe('res-x');
    expect(outcome.hint).toMatch(/卡片没发出去|重发/);
  });

  it('群临时会话合并转发：非法群号 / 缺 uid / 设备会话在联网前报错', async () => {
    const native = forwardNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const nodes = [{ elements: [{ kind: 'text' as const, textContent: 'hi' }] }];
    await expect(
      svc.sendForward({ peerType: 'c2c', targetId: '30003', tempGroupCode: '555', nodes }),
    ).rejects.toThrow(/uid/);
    await expect(
      svc.sendForward({ peerType: 'c2c', targetId: 'u_friend', tempGroupCode: '群号', nodes }),
    ).rejects.toThrow(/纯数字/);
    await expect(
      svc.sendForward({
        peerType: 'c2c',
        targetId: 'u_Wcc5rknRRqRO8y5gxMD6sA',
        tempGroupCode: '555',
        nodes,
      }),
    ).rejects.toThrow(/设备会话/);
    expect(native.calls).toHaveLength(0);
  });

  it('群临时会话合并转发：SsoSendLongMsg 走私聊上传，卡片走 grpTmp 路由', async () => {
    const native = forwardNative('res-temp-forward');
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const outcome = await svc.sendForward({
      peerType: 'c2c',
      targetId: 'u_friend',
      tempGroupCode: '555666',
      title: '群临时转发',
      nodes: [{ elements: [{ kind: 'text', textContent: 'temp hello' }] }],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.scene).toBe('group-temp');
    expect(outcome.resId).toBe('res-temp-forward');
    expect(native.calls).toHaveLength(2);
    expect(native.calls[0].cmd).toBe('trpc.group.long_msg_interface.MsgService.SsoSendLongMsg');
    expect(native.calls[1].cmd).toBe('MessageSvc.PbSendMsg');
    const cardReq = decode(SEND_MESSAGE_REQUEST, native.calls[1].body) as {
      routingHead?: { grpTmp?: { groupUin?: bigint; toUid?: string } };
    };
    expect(cardReq.routingHead?.grpTmp).toEqual({
      groupUin: 555666n,
      toUid: 'u_friend',
    });
  });
});

// ─────────────────────── Ark 卡片：图文 / 推荐 / 位置 ───────────────────────

/** 位置卡片请求 body 的字段布局（与 protocol 的实现对齐，这里只用于解码断言）。 */
const LOCATION_ARK_REQ = message([
  { name: 'targetUin', tag: 1, type: 'uint64' },
  { name: 'peerType', tag: 2, type: 'uint32' },
  { name: 'address', tag: 3, type: 'string' },
  { name: 'region', tag: 4, type: 'string' },
  { name: 'latitude', tag: 5, type: 'string' },
  { name: 'longitude', tag: 6, type: 'string' },
]);

interface OidbCall {
  pid: number;
  command: number;
  subCommand: number;
  body: Uint8Array;
  isUid: boolean;
}

/** 从解码后的 ELEM 里取出 ark 的 `lightApp.data`，还原成 JSON 字符串。 */
function arkDataOf(elem: unknown): string {
  const data = (elem as { lightApp?: { data?: Uint8Array } }).lightApp?.data;
  if (!data) return '';
  // 首个字节是标志位，之后是 deflate 流（与 protocol 的 deflatePayload / inflate 对应）。
  return inflateSync(Buffer.from(data.subarray(1))).toString('utf8');
}

/** 解出 PbSendMsg 里的元素数组。 */
function elemsOf(body: Uint8Array): Record<string, unknown>[] {
  const decoded = decode(SEND_MESSAGE_REQUEST, body) as {
    messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
  };
  return decoded.messageBody?.richText?.elems ?? [];
}

describe('MessageSendService.sendAiVoice 参数校验（纯函数）', () => {
  it('非数字群号：明确报「只支持群聊 / 群号」', async () => {
    const svc = new MessageSendService(fakeNative() as never, fakeSession(), () => 1);
    await expect(
      svc.sendAiVoice({ groupId: '某群', voiceId: 'lucy-voice-1', text: 'hi' }),
    ).rejects.toThrow(/只支持群聊/);
  });

  it('声线 id 为空 / 合成文字为空：在校验阶段就报错（不进 OIDB）', async () => {
    const svc = new MessageSendService(fakeNative() as never, fakeSession(), () => 1);
    await expect(svc.sendAiVoice({ groupId: '123', voiceId: '  ', text: 'hi' })).rejects.toThrow(
      /声线 id/,
    );
    await expect(svc.sendAiVoice({ groupId: '123', voiceId: 'v', text: '   ' })).rejects.toThrow(
      /合成文字/,
    );
  });
});

describe('Ark 卡片参数校验（纯函数）', () => {
  it('requireArkJson：空 / 非法 JSON 报错，合法 JSON 去掉首尾空白', () => {
    expect(requireArkJson('  {"a":1}  ')).toBe('{"a":1}');
    expect(() => requireArkJson('   ')).toThrow(/不能为空/);
    expect(() => requireArkJson('{oops}')).toThrow(/合法的 JSON/);
  });

  it('decimalCoordinate：非数字 / 越界报错，合法值原样（去空白）返回', () => {
    expect(decimalCoordinate(' 31.763573 ', 'latitude', 90)).toBe('31.763573');
    expect(() => decimalCoordinate('', 'latitude', 90)).toThrow(/十进制度数字符串/);
    expect(() => decimalCoordinate('abc', 'latitude', 90)).toThrow(/十进制度数字符串/);
    expect(() => decimalCoordinate('91', 'latitude', 90)).toThrow(/超出范围/);
    expect(decimalCoordinate('180', 'longitude', 180)).toBe('180');
  });
});

describe('MessageSendService.sendArkCard（离线集成）', () => {
  it('ark JSON 编成 lightApp 元素发到群聊', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 7);
    const ark = JSON.stringify({ app: 'com.tencent.tuwen.lua', view: 'news' });

    const outcome = await svc.sendArkCard({ peerType: 'group', targetId: '123', arkData: ark });

    expect(outcome.ok).toBe(true);
    expect(native.calls).toHaveLength(1);
    expect(native.calls[0]!.cmd).toBe('MessageSvc.PbSendMsg');
    const elems = elemsOf(native.calls[0]!.body);
    expect(elems).toHaveLength(3);
    expect(arkDataOf(elems[2])).toBe(ark);
  });

  it('非法 JSON：一个字节都不发', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await expect(
      svc.sendArkCard({ peerType: 'group', targetId: '1', arkData: 'not json' }),
    ).rejects.toThrow(/合法的 JSON/);
    expect(native.calls).toHaveLength(0);
  });

  it('群临时会话：传 tempGroupCode 走 grpTmp 路由', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 7);
    const ark = JSON.stringify({ app: 'com.tencent.tuwen.lua', view: 'news' });

    const outcome = await svc.sendArkCard({
      peerType: 'c2c',
      targetId: 'u_friend',
      tempGroupCode: 2863253201,
      arkData: ark,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.scene).toBe('group-temp');
    const body = decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
      routingHead?: { grpTmp?: { groupUin?: bigint; toUid?: string }; c2c?: unknown };
    };
    expect(body.routingHead?.grpTmp).toEqual({ groupUin: 2863253201n, toUid: 'u_friend' });
    expect(body.routingHead?.c2c).toBeUndefined();
  });
});

describe('MessageSendService.sendLocationCard（离线集成）', () => {
  it('群聊：走 trpc 位置卡片命令字，peerType=1，六个字段齐全', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 99);

    const outcome = await svc.sendLocationCard({
      peerType: 'group',
      targetId: '2863253201',
      address: ' XX路2号 ',
      region: '四川省成都市武侯区',
      latitude: '30.572815',
      longitude: '104.066801',
    });

    expect(native.calls).toHaveLength(1);
    expect(native.calls[0]!.cmd).toBe(LOCATION_ARK_CMD);
    expect(native.calls[0]!.pid).toBe(99);
    const body = decode(LOCATION_ARK_REQ, native.calls[0]!.body) as Record<string, unknown>;
    expect(Number(body.targetUin)).toBe(2863253201);
    expect(body.peerType).toBe(1);
    expect(body.address).toBe('XX路2号');
    expect(body.region).toBe('四川省成都市武侯区');
    expect(body.latitude).toBe('30.572815');
    expect(body.longitude).toBe('104.066801');

    // 回包解析不出业务结果：必须如实说「无法确认」，不能当成「已送达」。
    expect(outcome.ok).toBe(true);
    expect(outcome.hint).toMatch(/无法从回包确认/);
    expect(outcome.address).toBe('XX路2号');
  });

  it('私聊：peerType=0 也必须上 wire', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendLocationCard({
      peerType: 'c2c',
      targetId: '20002',
      address: 'A',
      region: 'B',
      latitude: '1.5',
      longitude: '2.5',
    });
    const body = decode(LOCATION_ARK_REQ, native.calls[0]!.body) as Record<string, unknown>;
    expect(body.peerType).toBe(0);
    expect(body.targetUin).toBeDefined();
  });

  it('地址为空 / 经纬度越界：直接报错，不发包', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    const base = {
      peerType: 'group' as const,
      targetId: '1',
      address: 'A',
      region: 'B',
      latitude: '1',
      longitude: '2',
    };
    await expect(svc.sendLocationCard({ ...base, region: '  ' })).rejects.toThrow(/省市区/);
    await expect(svc.sendLocationCard({ ...base, address: ' ' })).rejects.toThrow(/详细地址/);
    await expect(svc.sendLocationCard({ ...base, latitude: '999' })).rejects.toThrow(/超出范围/);
    expect(native.calls).toHaveLength(0);
  });
});

describe('MessageSendService.sendContactCard（离线集成）', () => {
  /** 记账 native：OIDB 回一张指定 ark 的取卡响应，SSO 回一条成功的 PbSendMsg 回执。 */
  function contactNative(arkJson: string): { oidb: OidbCall[]; sso: PacketCall[]; native: never } {
    const oidb: OidbCall[] = [];
    const sso: PacketCall[] = [];
    const native = {
      sendOidbPacket: async (
        pid: number,
        command: number,
        subCommand: number,
        body: Buffer,
        isUid = false,
      ): Promise<Buffer> => {
        oidb.push({ pid, command, subCommand, body: new Uint8Array(body), isUid });
        // 两条取卡协议的响应字段名不同（好友 ark / 群 arkJson），按命令字给对应的。
        return Buffer.from(
          command === GetBuddyRecommendArk.command
            ? encode(GetBuddyRecommendArk.respSchema, { ark: arkJson })
            : encode(GetGroupRecommendArk.respSchema, { errCode: 0, arkJson }),
        );
      },
      sendPacket: async (pid: number, cmd: string, body: Buffer): Promise<Buffer> => {
        sso.push({ pid, cmd, body: new Uint8Array(body) });
        return Buffer.from(encode(SEND_MESSAGE_RESPONSE, { result: 0, groupSequence: 5 }));
      },
    };
    return { oidb, sso, native: native as never };
  }

  it('推荐群：先 0x8b7_5 取卡（uin-form），再把卡当 lightApp 元素发出去', async () => {
    const ark = JSON.stringify({ app: 'com.tencent.troopsharecard', view: 'group' });
    const { oidb, sso, native } = contactNative(ark);
    const svc = new MessageSendService(native, fakeSession(), () => 11);

    const outcome = await svc.sendContactCard({
      peerType: 'group',
      targetId: '123',
      kind: 'group',
      contactId: 456789,
    });

    expect(oidb).toHaveLength(1);
    expect(oidb[0]!.command).toBe(0x8b7);
    expect(oidb[0]!.subCommand).toBe(5);
    expect(oidb[0]!.isUid).toBe(true);
    expect(oidb[0]!.pid).toBe(11);

    expect(sso).toHaveLength(1);
    expect(sso[0]!.cmd).toBe('MessageSvc.PbSendMsg');
    const elems = elemsOf(sso[0]!.body);
    expect(elems).toHaveLength(3);
    expect(arkDataOf(elems[2])).toBe(ark);

    expect(outcome.ok).toBe(true);
    expect(outcome.kind).toBe('group');
    expect(outcome.contactId).toBe(456789);
    expect(outcome.arkJson).toBe(ark);
    // 回执的 random 是前端对账主键：推荐卡片也必须带上（协议层发送前生成、服务端回显）。
    expect(outcome.random).toBeGreaterThan(0);
    expect(outcome).not.toHaveProperty('messageId');
  });

  it('推荐好友：0x12b6_0（非 uin-form）+ 手机号占位符', async () => {
    const ark = JSON.stringify({ app: 'com.tencent.troopsharecard' });
    const { oidb, sso, native } = contactNative(ark);
    const svc = new MessageSendService(native, fakeSession(), () => 1);

    const outcome = await svc.sendContactCard({
      peerType: 'c2c',
      targetId: 'u_friend',
      kind: 'qq',
      contactId: 20002,
    });

    expect(oidb[0]!.command).toBe(0x12b6);
    expect(oidb[0]!.subCommand).toBe(0);
    expect(oidb[0]!.isUid).toBe(false);
    expect(sso[0]!.cmd).toBe('MessageSvc.PbSendMsg');
    expect(outcome.ok).toBe(true);
    expect(outcome.kind).toBe('qq');
  });

  it('服务端没给卡（空 ark）：抛错，不发元素', async () => {
    const { sso, native } = contactNative('');
    const svc = new MessageSendService(native, fakeSession(), () => 1);
    await expect(
      svc.sendContactCard({ peerType: 'group', targetId: '1', kind: 'group', contactId: 2 }),
    ).rejects.toThrow(/没有生成推荐卡片|空的/);
    expect(sso).toHaveLength(0);
  });

  it('群临时会话推荐卡片：先取卡，再经 grpTmp 路由发出', async () => {
    const ark = JSON.stringify({ app: 'com.tencent.troopsharecard', view: 'group' });
    const { oidb, sso, native } = contactNative(ark);
    const svc = new MessageSendService(native, fakeSession(), () => 11);

    const outcome = await svc.sendContactCard({
      peerType: 'c2c',
      targetId: 'u_friend',
      tempGroupCode: '2863253201',
      kind: 'group',
      contactId: 456789,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.scene).toBe('group-temp');
    expect(outcome.arkJson).toBe(ark);
    expect(oidb).toHaveLength(1);
    expect(sso).toHaveLength(1);
    const body = decode(SEND_MESSAGE_REQUEST, sso[0]!.body) as {
      routingHead?: { grpTmp?: { groupUin?: bigint; toUid?: string }; c2c?: unknown };
    };
    expect(body.routingHead?.grpTmp).toEqual({ groupUin: 2863253201n, toUid: 'u_friend' });
    expect(body.routingHead?.c2c).toBeUndefined();
  });
});

/**
 * 商城表情的 `encryptKey` 回填。
 *
 * 真机实测（2026-09-27）：QQ 发商城表情一定带 16 字符密钥；**空密钥会被服务端
 * 挂住不回包**（`reply timeout for request N`，实测三轮都超时），带上就 `result=0`。
 * 这里断言回填真的写进了上 wire 的报文。
 */
describe('MessageSendService：商城表情 encryptKey 回填', () => {
  const MFACE = {
    kind: 'mface',
    marketEmoticonId: 'a32a7d86b4742dc78697883fe9dd68f1',
    emojiPackId: 243630,
    faceName: '[笑对人生]',
  } as const;

  /** 取报文里第一个 marketFace 元素。 */
  function marketFaceOf(body: Uint8Array): Record<string, unknown> {
    const decoded = decode(SEND_MESSAGE_REQUEST, body) as {
      messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
    };
    const elems = decoded.messageBody?.richText?.elems ?? [];
    const found = elems.find((e) => e.marketFace)?.marketFace;
    if (!found) throw new Error('报文里没有 marketFace 元素');
    return found as Record<string, unknown>;
  }

  it('空密钥 → 用包解析器补上（真机密钥，写进报文）', async () => {
    const native = fakeNative();
    const asked: string[] = [];
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      async (packId) => {
        asked.push(packId);
        return '145fb68a7df26c50';
      },
    );
    await svc.sendElements({ peerType: 'c2c', targetId: '20002', elements: [MFACE] });

    expect(asked).toEqual(['243630']);
    expect(marketFaceOf(native.calls[0]!.body).encryptKey).toBe('145fb68a7df26c50');
    // previewWidth/Height 与 mediaType 也是抓包对齐的固定值。
    expect(marketFaceOf(native.calls[0]!.body).previewWidth).toBe(200);
    expect(marketFaceOf(native.calls[0]!.body).mediaType).toBe(0);
  });

  it('已带密钥 → 不查解析器，原样发出', async () => {
    const native = fakeNative();
    let calls = 0;
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      async () => {
        calls += 1;
        return 'other-key-000000';
      },
    );
    await svc.sendElements({
      peerType: 'c2c',
      targetId: '20002',
      elements: [{ ...MFACE, encryptKey: 'already-key-0000' }],
    });
    expect(calls).toBe(0);
    expect(marketFaceOf(native.calls[0]!.body).encryptKey).toBe('already-key-0000');
  });

  it('同一个包在一条消息里只查一次（两个包查两次）', async () => {
    const native = fakeNative();
    const asked: string[] = [];
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      async (packId) => {
        asked.push(packId);
        return '145fb68a7df26c50';
      },
    );
    await svc.sendElements({
      peerType: 'c2c',
      targetId: '20002',
      elements: [
        MFACE,
        { ...MFACE },
        { ...MFACE, emojiPackId: 7, marketEmoticonId: 'b'.repeat(32) },
      ],
    });
    expect(asked).toEqual(['243630', '7']);
    const elems = (
      decode(SEND_MESSAGE_REQUEST, native.calls[0]!.body) as {
        messageBody?: { richText?: { elems?: Record<string, unknown>[] } };
      }
    ).messageBody?.richText?.elems as Record<string, unknown>[];
    for (const elem of elems) {
      expect((elem.marketFace as Record<string, unknown>).encryptKey).toBe('145fb68a7df26c50');
    }
  });

  it('解析失败 → 保持空密钥（不阻塞发送，也不编一个假密钥）', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(
      native as never,
      fakeSession(),
      () => 1,
      async () => {
        throw new Error('CDN 不可达');
      },
    );
    await svc.sendElements({ peerType: 'c2c', targetId: '20002', elements: [MFACE] });
    // 空密钥按 proto3 缺省不上 wire（不是显式空串），与旧行为逐字节一致。
    expect(marketFaceOf(native.calls[0]!.body).encryptKey).toBeUndefined();
  });

  it('没注入解析器 → 字节与旧行为一致（不带密钥）', async () => {
    const native = fakeNative();
    const svc = new MessageSendService(native as never, fakeSession(), () => 1);
    await svc.sendElements({ peerType: 'c2c', targetId: '20002', elements: [MFACE] });
    expect(marketFaceOf(native.calls[0]!.body).encryptKey).toBeUndefined();
  });
});

describe('私聊引用 pbReserve 与 clientSequence 水位', () => {
  it('私聊引用发送时自动补齐 pbReserve(origMsgIndex / origMsgId / origSenderUid / origReceiverUid)', async () => {
    const nt = fakeNative();
    const svc = new MessageSendService(nt as never, fakeSession(), () => 1234);
    const outcome = await svc.sendElements({
      peerType: 'c2c',
      targetId: 'u_friend',
      elements: [
        {
          kind: 'reply',
          origMsgSeq: 117,
          origMsgIndex: 19377,
          origSenderUin: 10001,
          origMsgTime: 1796234930,
          origMsgRandom: 456789,
          origElements: [{ kind: 'text', textContent: '原文' }],
        } as never,
        { kind: 'text', textContent: '然而' },
      ],
    });
    expect(outcome.ok).toBe(true);
    const req = decode(SEND_MESSAGE_REQUEST, nt.calls[0]!.body) as {
      clientSequence?: number;
      messageBody?: { richText?: { elems?: Array<{ replyElement?: { pbReserve?: Uint8Array } }> } };
    };
    expect(req.clientSequence).toBeGreaterThan(10_000);
    const pbReserve = req.messageBody?.richText?.elems?.find((e) => e.replyElement)?.replyElement
      ?.pbReserve;
    expect(pbReserve).toBeInstanceOf(Uint8Array);
    const decodedReserve = decode(
      message([
        { name: 'origMsgId', tag: 3, type: 'uint64' },
        { name: 'origSenderUid', tag: 6, type: 'string' },
        { name: 'origReceiverUid', tag: 7, type: 'string' },
        { name: 'origMsgIndex', tag: 8, type: 'uint32' },
      ]),
      pbReserve!,
    );
    expect(decodedReserve).toEqual({
      origMsgId: (0x0100_0000n << 32n) | 456789n,
      origSenderUid: 'u_me',
      origReceiverUid: 'u_friend',
      origMsgIndex: 19377,
    });
  });

  it('私聊连续发送时 clientSequence 接续本地已用最大值之上并单调递增，不退回低段重号', async () => {
    const nt = fakeNative();
    const session = fakeSession({
      fontSamples: [
        { senderUin: 10001n, senderUid: 'u_me', clientSeq: 500_000_000n } as never,
        { senderUin: 20002n, senderUid: 'u_friend', clientSeq: 900_000_000n } as never,
      ],
    });
    const svc = new MessageSendService(nt as never, session, () => 1234);
    const first = await svc.sendElements({
      peerType: 'c2c',
      targetId: 'u_friend',
      elements: [{ kind: 'text', textContent: '第一条' }],
    });
    const second = await svc.sendElements({
      peerType: 'c2c',
      targetId: 'u_friend',
      elements: [{ kind: 'text', textContent: '第二条' }],
    });
    expect(first.clientSequence).toBe(500_000_001);
    expect(second.clientSequence).toBe(500_000_002);
  });
});
