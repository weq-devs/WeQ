import { afterEach, expect, it, vi } from 'vitest';
import { buildSendElems, type SendElement } from '@weqbot/protocol';
import {
  canRepeatMessage,
  forwardUnsupportedReason,
  repeatImageSources,
  repeatSendPlan,
  repeatTarget,
} from '../src/renderer/src/lib/messageRepeat';

afterEach(() => vi.unstubAllGlobals());

it('转发过滤空文本占位，保留实际文本及空格，预检与发送使用同一份有效内容', () => {
  const elements = [
    { type: 'text', data: { textContent: '' } },
    { type: 'text', data: {} },
    { type: 'text', data: { textContent: '正文' } },
    { type: 'text', data: { textContent: ' ' } },
  ];
  expect(forwardUnsupportedReason(elements)).toBeNull();
  const plan = repeatSendPlan(elements, new Map(), false);
  expect(plan).toEqual({
    kind: 'elements',
    elements: [
      { kind: 'text', textContent: '正文' },
      { kind: 'text', textContent: ' ' },
    ],
  });
  if (plan.kind !== 'elements') throw new Error('缺少元素发送计划');
  expect(() => buildSendElems(plan.elements as SendElement[])).not.toThrow();

  expect(() => repeatSendPlan(elements.slice(0, 2), new Map(), false)).toThrow('没有可重发');
  expect(forwardUnsupportedReason(elements.slice(0, 2))).toContain('没有可重发');
});

it('文件旁的空文本占位不再被误判为混合文件发送', () => {
  const elements = [
    { type: 'text', data: { textContent: '' } },
    { type: 'file', data: { localPath: '/fixture/archive.zip', fileName: 'archive.zip' } },
  ];
  expect(forwardUnsupportedReason(elements)).toBeNull();
  expect(repeatSendPlan(elements, new Map(), false)).toEqual({
    kind: 'file',
    path: '/fixture/archive.zip',
    fileName: 'archive.zip',
  });
});

it('私聊重发引用保留 clientSeq 作为 origMsgSeq 并透传 origMsgIndex，同时过滤被引消息中的空文本占位', () => {
  const plan = repeatSendPlan(
    [
      {
        type: 'reply',
        data: {
          origMsgSeq: 11,
          origMsgIndex: 22,
          origSenderUid: 'u_sender',
          origMsgId: '72057594037927945',
          origElements: [
            { type: 'text', data: { textContent: '' } },
            { type: 'text', data: { textContent: '被引正文' } },
          ],
        },
      },
      { type: 'text', data: { textContent: '回复正文' } },
    ],
    new Map(),
    false,
  );
  expect(plan).toMatchObject({
    kind: 'elements',
    elements: [
      {
        kind: 'reply',
        origMsgSeq: 11,
        origMsgIndex: 22,
        origSenderUid: 'u_sender',
        origMsgId: '72057594037927945',
        origElements: [{ kind: 'text', textContent: '被引正文' }],
      },
      { kind: 'text', textContent: '回复正文' },
    ],
  });
  if (plan.kind !== 'elements') throw new Error('缺少引用发送计划');
  expect(() => buildSendElems(plan.elements as SendElement[])).not.toThrow();
});

it('手动重发图片不要求用于自动比对的 MD5，但实际发送必须先拿到完整字节', async () => {
  const picture = {
    type: 'pic',
    data: { fileName: 'fixture.png', originalUrl: 'https://fixture.invalid/image' },
  };
  const retained = { id: 'retained', recall: {}, qqElements: [picture] };
  expect(canRepeatMessage(retained)).toBe(true);
  expect(repeatTarget([retained, retained], true)).toBeNull();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
  );
  const images = await repeatImageSources([picture], 1);
  expect(repeatSendPlan([picture], new Map(), false, images)).toMatchObject({
    kind: 'elements',
    elements: [{ kind: 'image', source: new Uint8Array([1, 2, 3]) }],
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  await expect(repeatImageSources([picture], 1)).rejects.toThrow('原文件不可用');
});

it('媒体和未知元素不能降级成正文占位重发', () => {
  expect(
    canRepeatMessage({
      id: 'missing-file',
      body: '[文件]',
      qqElements: [{ type: 'file', data: { md5: 'a'.repeat(32), fileName: 'missing.zip' } }],
    }),
  ).toBe(false);
  expect(
    canRepeatMessage({
      id: 'unknown',
      body: '可见摘要',
      qqElements: [{ type: 'unknown', data: {} }],
    }),
  ).toBe(false);
});

it('转发单条本地视频或图片到设备会话时改为文件发送，未落盘视频给出明确提示', () => {
  const localVideo = {
    type: 'video',
    data: { fileName: 'clip.mp4', localPath: '/tmp/clip.mp4' },
  };
  expect(repeatSendPlan([localVideo], new Map(), false, new Map(), true)).toEqual({
    kind: 'file',
    path: '/tmp/clip.mp4',
    fileName: 'clip.mp4',
  });

  const picture = { type: 'pic', data: { fileName: 'photo.png' } };
  const bytes = new Uint8Array([1, 2, 3]);
  expect(repeatSendPlan([picture], new Map(), false, new Map([[picture, bytes]]), true)).toEqual({
    kind: 'file',
    bytes,
    fileName: 'photo.png',
  });

  const remoteOnlyVideo = {
    type: 'video',
    data: {
      fileName: 'remote.mp4',
      md5: 'a'.repeat(32),
      contentHash: 'b'.repeat(40),
      fileSize: 123,
    },
  };
  expect(() => repeatSendPlan([remoteOnlyVideo], new Map(), false, new Map(), true)).toThrow(
    /尚未下载到本地/,
  );
});
