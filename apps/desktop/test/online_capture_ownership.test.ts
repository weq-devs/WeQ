// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import {
  C2C_PTT_TRANS_CMD,
  CONTENT_HEAD,
  encode,
  GROUP_PTT_TRANS_CMD,
  message,
  PTT_TRANS_PUSH,
  PTT_TRANS_PUSH_MSG_TYPE,
  PTT_TRANS_PUSH_SUB_TYPE,
} from '@weqbot/protocol';
import { OnlineVoiceTranscriber, type QqSyncPushSource } from '../src/main/online_transcribe';

const f = vi.hoisted(() => ({
  prepare: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  read: vi.fn(),
  current: vi.fn(),
  send: vi.fn(),
}));
vi.mock('../src/main/capture_session', () => ({
  prepareCaptureSession: f.prepare,
  startAccountCapture: f.start,
  stopAccountCapture: f.stop,
  takeAccountFrames: f.read,
  isAccountCaptureCurrent: f.current,
}));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({}),
  requirePlatform: () => ({ native: { ntHelper: { sendPacket: f.send } } }),
}));
vi.mock('@weq/service', () => ({ getLogger: () => ({ child: () => ({ info: vi.fn() }) }) }));

const handle = {
  pid: 42,
  sessionId: 'synthetic-online',
  elevated: false,
  hasD2Key: true,
  session: {},
};
const syntheticPushSchema = message([
  {
    name: 'message',
    tag: 1,
    type: message([
      { name: 'contentHead', tag: 2, type: CONTENT_HEAD },
      { name: 'body', tag: 3, type: message([{ name: 'msgContent', tag: 2, type: 'bytes' }]) },
    ]),
  },
]);
function encodeVoicePush(msgId: bigint, text: string): Buffer {
  const msgContent = encode(PTT_TRANS_PUSH, {
    field1: 1,
    item: { msgId, text, senderUin: 10002n, receiverUin: 10001n },
  });
  return Buffer.from(
    encode(syntheticPushSchema, {
      message: {
        contentHead: {
          msgType: PTT_TRANS_PUSH_MSG_TYPE,
          subType: PTT_TRANS_PUSH_SUB_TYPE,
        },
        body: { msgContent },
      },
    }),
  );
}
function createFakeQqSync(): {
  source: QqSyncPushSource;
  emit: (body: Buffer) => void;
  close: () => void;
  listenerCount: () => number;
} {
  let connected = true;
  const listeners = new Set<{ onPush: (body: Buffer) => void; onClosed?: () => void }>();
  return {
    source: {
      isLiveConnected: () => connected,
      addLivePushListener(onPush, onClosed) {
        const entry = { onPush, onClosed };
        listeners.add(entry);
        return () => {
          listeners.delete(entry);
        };
      },
    },
    emit(body) {
      for (const listener of [...listeners]) listener.onPush(body);
    },
    close() {
      connected = false;
      for (const listener of [...listeners]) listener.onClosed?.();
    },
    listenerCount: () => listeners.size,
  };
}
beforeEach(() => {
  f.prepare.mockReset().mockResolvedValue({ pid: 42, d2Key: '22'.repeat(16) });
  f.start.mockReset().mockResolvedValue(handle);
  f.stop.mockReset().mockResolvedValue(null);
  f.read.mockReset().mockResolvedValue({ frames: [], nextCursor: 7, dropped: 0 });
  f.current.mockReset().mockReturnValue(true);
  f.send.mockReset().mockResolvedValue(Buffer.alloc(0));
});

it('有效在线会话复用，失效后重新建立；旧释放和新释放均携带自己的 ID', async () => {
  const transcriber = new OnlineVoiceTranscriber();
  await transcriber.arm('10001');
  expect(f.read).toHaveBeenCalledWith(42, { waitMs: 0, sessionId: handle.sessionId });
  await transcriber.arm('10001');
  expect(f.start).toHaveBeenCalledOnce();
  f.current.mockReturnValue(false);
  f.start.mockResolvedValue({ ...handle, sessionId: 'synthetic-replacement' });
  await transcriber.arm('10001');
  expect(f.stop).toHaveBeenCalledWith(42, handle.sessionId);
  expect(f.start).toHaveBeenCalledTimes(2);
  await transcriber.disarm();
  expect(f.stop).toHaveBeenLastCalledWith(42, 'synthetic-replacement');
  expect(transcriber.isArmed()).toBe(false);
});

it('缺少解密材料只释放本次建立的会话，不无身份停止整个 pid', async () => {
  f.start.mockResolvedValue({ ...handle, hasD2Key: false });
  const transcriber = new OnlineVoiceTranscriber();
  await expect(transcriber.arm('10001')).rejects.toThrow('d2key');
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.stop).toHaveBeenCalledWith(42, handle.sessionId);
  expect(f.read).not.toHaveBeenCalled();
  expect(transcriber.isArmed()).toBe(false);
});

it('转写拉帧始终带原会话 ID，被工具窗口替换后回退而不读取新归属帧', async () => {
  const transcriber = new OnlineVoiceTranscriber();
  await transcriber.arm('10001');
  f.read.mockRejectedValue(new Error('抓包会话已被替换'));
  const result = await transcriber.transcribeFor('10001')(
    [
      {
        fileName: 'synthetic.amr',
        msgId: '1',
        senderUin: '10001',
        peerUin: '10002',
        isGroup: false,
        uuid: 'synthetic',
        md5: '0'.repeat(32),
        duration: 1,
        size: 1,
        format: 1,
        eventType: 1,
        fileId: 1,
      },
    ],
    1,
  );
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledWith(42, C2C_PTT_TRANS_CMD, expect.any(Buffer), false, 3);
  expect(f.read).toHaveBeenLastCalledWith(
    42,
    expect.objectContaining({
      cursor: 7,
      sessionId: handle.sessionId,
    }),
  );
  expect(result).toEqual({ texts: {}, missing: ['synthetic.amr'] });
  await transcriber.disarm();
});

it('QQ 同步代理实时推送在线时直接复用 MsgPush，不启动网卡抓包且兼容早于 ack 到达的推送', async () => {
  const fakeSync = createFakeQqSync();
  const transcriber = new OnlineVoiceTranscriber(async (uin) =>
    uin === '10001' ? fakeSync.source : null,
  );
  f.send.mockImplementationOnce(async () => {
    fakeSync.emit(encodeVoicePush(99001n, '早到推送文本'));
    return Buffer.alloc(0);
  });
  const text1 = await transcriber.transcribeOne(
    '10001',
    {
      fileName: 'early.amr',
      msgId: '99001',
      senderUin: '10002',
      peerUin: '20001',
      isGroup: true,
      uuid: 'synthetic-early',
      md5: 'a'.repeat(32),
      duration: 2,
      size: 1234,
      format: 1,
      eventType: 0,
      fileId: 0,
    },
    () => {},
  );
  expect(text1).toBe('早到推送文本');
  expect(f.prepare).toHaveBeenCalledWith('10001');
  expect(f.start).not.toHaveBeenCalled();
  expect(f.stop).not.toHaveBeenCalled();
  expect(f.send).toHaveBeenCalledWith(42, GROUP_PTT_TRANS_CMD, expect.any(Buffer), false, 3);
  expect(fakeSync.listenerCount()).toBe(0);

  f.send.mockImplementationOnce(async () => {
    queueMicrotask(() => fakeSync.emit(encodeVoicePush(99002n, '异步推送文本')));
    return Buffer.alloc(0);
  });
  const text2 = await transcriber.transcribeOne(
    '10001',
    {
      fileName: 'async.amr',
      msgId: '99002',
      senderUin: '10002',
      peerUin: '20001',
      isGroup: true,
      uuid: 'synthetic-async',
      md5: 'b'.repeat(32),
      duration: 2,
      size: 1234,
      format: 1,
      eventType: 0,
      fileId: 0,
    },
    () => {},
  );
  expect(text2).toBe('异步推送文本');
  expect(fakeSync.listenerCount()).toBe(0);
});

it('QQ 同步代理实时推送中途断开时立即结束等待并标记 missing，不卡满超时', async () => {
  const fakeSync = createFakeQqSync();
  const transcriber = new OnlineVoiceTranscriber(async () => fakeSync.source);
  f.send.mockImplementationOnce(async () => {
    queueMicrotask(() => fakeSync.close());
    return Buffer.alloc(0);
  });
  await transcriber.arm('10001');
  const started = Date.now();
  const result = await transcriber.transcribeFor('10001')(
    [
      {
        fileName: 'dropped.amr',
        msgId: '99003',
        senderUin: '10002',
        peerUin: '20001',
        isGroup: true,
        uuid: 'synthetic-drop',
        md5: 'c'.repeat(32),
        duration: 2,
        size: 1234,
        format: 1,
        eventType: 0,
        fileId: 0,
      },
    ],
    1,
  );
  expect(Date.now() - started).toBeLessThan(2000);
  expect(result).toEqual({ texts: {}, missing: ['dropped.amr'] });
  expect(transcriber.isArmed()).toBe(false);
  expect(fakeSync.listenerCount()).toBe(0);
});
