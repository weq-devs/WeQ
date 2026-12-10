import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeElement, ElementType, encodeElement, ProtoMsg, type Element } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { MessageDetails } from '../src/renderer/src/components/MessageDetails';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';
import { createTemplateDemoData } from './support/templateDemoData';
import type { RepeatElement } from '../src/renderer/src/lib/messageRepeat';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { applyReplyMedia, needsReplyMedia } from '../src/renderer/src/lib/replyMedia';
import { toRenderElements } from '@weq/service';

const copied = vi.hoisted(() => vi.fn(async (_value: { text: string; html: string }) => true));
const useRecord = vi.hoisted(() => vi.fn());
const readRecord = vi.hoisted(() => vi.fn());
const writeRecord = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/src/lib/mentionClipboard', async (original) => ({
  ...(await original<object>()),
  writeMentionClipboard: copied,
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) => {
        if (key === 'messageRecordDetails')
          return { useQuery: () => ({ data: useRecord(), refetch: readRecord }) };
        if (key === 'editMessageRecord') return { mutate: writeRecord };
        if (key === 'useQuery') return () => ({ data: undefined });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  copied.mockClear();
  useRecord.mockReset();
  readRecord.mockReset();
  writeRecord.mockReset();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
});

it('消息详情显示发送者头像，二进制字段打开只读 Hex 和 Protobuf', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { user } = createTemplateDemoData();
  useRecord.mockReturnValue({
    kind: 'local',
    table: 'c2c_msg_table',
    columns: { '40800': { encoding: 'hex', data: '0801', bytes: 2 } },
    elements: [],
    cache: [],
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string, scope: ParentNode = document) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent?.trim() === label,
    )!;
  try {
    act(() =>
      root.render(
        h(MessageDetails, {
          onClose: vi.fn(),
          selection: {
            cardElements: [],
            message: {
              id: '23',
              conversationId: 'u_peer',
              senderId: user.id,
              sender: { ...user, avatarUrl: 'https://example.test/avatar.png' },
              body: '原文',
              createdAt: '2026-10-21T01:00:00Z',
            },
          },
        }),
      ),
    );
    expect(
      document.querySelector('.weq-message-detail-sender .avatar img')?.getAttribute('src'),
    ).toBe('weq-avatar://fetch?src=https%3A%2F%2Fexample.test%2Favatar.png');
    expect(document.querySelector('.weq-message-detail-sender time')).toBeTruthy();
    act(() => button('元数据').click());
    expect(document.querySelector('.weq-blob-dialog')).toBeNull();
    act(() => button('2 字节 · 查看 Hex').click());
    const viewer = document.querySelector('.weq-blob-dialog')!;
    expect(viewer.textContent).toContain('二进制数据 · 消息正文');
    expect(viewer.textContent).toContain('只读');
    expect(
      [...viewer.querySelectorAll('.weq-blob-byte:not(.is-pad)')].map((byte) => byte.textContent),
    ).toEqual(['08', '01']);
    expect(viewer.querySelector('input, textarea')).toBeNull();
    act(() => button('Protobuf', viewer).click());
    expect(viewer.classList.contains('is-proto')).toBe(true);
    act(() => viewer.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
    expect(document.querySelector('.weq-blob-dialog')).toBeNull();
    expect(button('2 字节 · 查看 Hex')).toBeTruthy();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('从正文编辑本地记录，保留原始元素，保存失败后保留草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { user } = createTemplateDemoData();
  const target = {
    kind: 'c2c' as const,
    conv: 'u_peer',
    msgId: '23',
    expectedAccountUin: user.identityValue,
    expectedAccountConfigId: 'fixture-source',
  };
  const original = { kind: 'text', textContent: '原文', elementId: '42', textReserve: 1 };
  const opaque = { kind: 'unknown', raw: { elementType: 999, elementId: '43' } };
  const edited = { ...original, textContent: '新正文' };
  const result = [{ type: 'text', data: { textContent: '新正文' } }];
  const onEdited = vi.fn();
  readRecord.mockResolvedValue({
    data: { kind: 'local', revision: 'a'.repeat(64), elements: [original, opaque] },
  });
  writeRecord.mockRejectedValueOnce(new Error('保存暂时失败')).mockResolvedValueOnce(result);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.weq-message-detail button')].find(
      (item) => item.textContent?.trim() === label,
    )!;
  try {
    act(() =>
      root.render(
        h(MessageDetails, {
          user,
          target,
          onEdited,
          onClose: vi.fn(),
          selection: {
            cardElements: [],
            message: {
              id: target.msgId,
              conversationId: target.conv,
              senderId: target.conv,
              body: original.textContent,
              createdAt: '2026-10-21T01:00:00Z',
            },
          },
        }),
      ),
    );
    expect(readRecord).not.toHaveBeenCalled();
    await act(async () => button('编辑本地记录').click());
    await act(async () => vi.dynamicImportSettled());
    const text = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="文本内容"]')!;
    expect(text.value).toBe(original.textContent);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        text,
        edited.textContent,
      );
      text.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const moveUp = [
      ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="上移"]'),
    ].find((item) => !item.disabled);
    act(() => moveUp!.click());
    await act(async () => button('保存本地记录').click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('保存暂时失败');
    expect(text.value).toBe(edited.textContent);
    expect(onEdited).not.toHaveBeenCalled();
    await act(async () => button('保存本地记录').click());
    expect(writeRecord).toHaveBeenLastCalledWith({
      ...target,
      revision: 'a'.repeat(64),
      elements: [opaque, edited],
    });
    expect(onEdited).toHaveBeenCalledWith(target.msgId, result);
    expect(document.querySelector('.weq-message-detail-body')?.textContent).toContain(
      edited.textContent,
    );
    expect(button('编辑本地记录')).toBeDefined();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(['c2c', 'group'] as const)('在 %s 本地记录中添加分段并保存引用', async (kind) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { user } = createTemplateDemoData();
  const target = {
    kind,
    conv: kind === 'group' ? '12345' : 'u_peer',
    msgId: '23',
    expectedAccountUin: user.identityValue,
    expectedAccountConfigId: 'fixture-source',
  };
  const original = { kind: 'text', textContent: '原文' };
  const quote = {
    kind: 'reply',
    origMsgSeq: 13,
    origMsgIndex: kind === 'group' ? undefined : 29,
    origSenderUin: 12345,
    replyOrigSenderNick: '原作者',
    replyTextSummary: '[图片]',
    origElements: [{ elementId: 7n, elementType: ElementType.TEXT, textContent: '[图片]' }],
  };
  const revision = 'a'.repeat(64);
  const record = (elements: unknown[]) => ({ data: { kind: 'local', revision, elements } });
  let saved: ReturnType<ProtoMsg<typeof MsgBody>['decode']>['elements'] | undefined;
  const codec = new ProtoMsg(MsgBody);
  readRecord.mockResolvedValue(record(kind === 'group' ? [original] : [quote, original]));
  writeRecord.mockImplementation(({ elements }: { elements: Element[] }) => {
    saved = codec.decode(codec.encode({ elements: elements.map(encodeElement) })).elements;
    return toRenderElements((saved ?? []).map(decodeElement));
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string, scope: ParentNode = document) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent?.trim() === label,
    );
  const change = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = field instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
    act(() => {
      Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  try {
    act(() =>
      root.render(
        h(MessageDetails, {
          user,
          target,
          onEdited: vi.fn(),
          onClose: vi.fn(),
          selection: {
            cardElements: [],
            message: {
              id: target.msgId,
              conversationId: target.conv,
              senderId: target.conv,
              body: original.textContent,
              createdAt: '2026-10-21T01:00:00Z',
            },
          },
        }),
      ),
    );
    await act(async () => button('编辑本地记录')!.click());
    await act(async () => vi.dynamicImportSettled());
    act(() => button('添加段')!.click());
    const menu = document.querySelector('[role="menu"]')!;
    if (kind === 'group') {
      act(() => button('引用', menu)!.click());
    } else {
      expect(button('引用', menu)).toBeUndefined();
      act(() => button('添加段')!.click());
    }

    const seq = document.querySelector<HTMLInputElement>('input[placeholder="如 12345"]')!;
    const summary = document.querySelector<HTMLTextAreaElement>('.weq-mf-reply textarea')!;
    if (kind === 'c2c') {
      expect(seq.value).toBe('29');
      expect(summary.value).toBe('[图片]');
      expect(document.querySelector<HTMLInputElement>('input[placeholder^="显示名"]')?.value).toBe(
        '原作者',
      );
    }
    change(seq, '53');
    change(summary, '改过的引用正文');
    await act(async () => button('保存本地记录')!.click());
    const savedQuote = saved?.find((element) => element.elementType === ElementType.REPLY);
    expect(savedQuote?.origMsgSeq).toBe(kind === 'group' ? 53 : undefined);
    expect(savedQuote?.origMsgIndex).toBe(kind === 'c2c' ? 53 : undefined);
    expect(savedQuote).toMatchObject({
      origElements: [{ elementType: ElementType.TEXT, textContent: '改过的引用正文' }],
    });
    expect(document.querySelector('.qq-reply-quote-body')?.textContent).toBe('改过的引用正文');

    const row = {
      msgId: target.msgId,
      elements: toRenderElements((saved ?? []).map(decodeElement)),
    };
    const rows = [row];
    expect(needsReplyMedia(row)).toBe(false);
    expect(
      applyReplyMedia(rows, new Map([[row.msgId, row]]), [
        { msgId: row.msgId, elements: [{ type: 'pic', data: { elementId: 7n } }] },
      ]),
    ).toBe(rows);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

function mount(pureFace = false, override?: RepeatElement[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const elements =
    override ??
    (pureFace
      ? [{ type: 'face', data: { faceId: 14, faceText: '[微笑]', subType: 1 } }]
      : [
          {
            type: 'reply',
            data: {
              origText: '原话',
              origElements: [{ type: 'text', data: { textContent: '原话' } }],
              origSenderDisplayName: '原作者',
            },
          },
          { type: 'text', data: { textContent: '前' } },
          { type: 'face', data: { faceId: 14, faceText: '[微笑]', subType: 1 } },
          { type: 'text', data: { textContent: '后' } },
        ]);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      h(ChatPane, {
        draft: '',
        onDraftChange: vi.fn(),
        onDraftClear: vi.fn(),
        user: demo.user,
        conversation,
        messages: [
          {
            id: 'copy-fixture',
            conversationId: conversation.id,
            senderId: conversation.otherUser.id,
            body: '',
            qqElements: elements,
            createdAt: '2026-10-21T01:00:00Z',
          },
        ],
        loading: false,
        onBack: vi.fn(),
        messageRenderers: [
          {
            id: 'qq-fixture',
            match: () => true,
            render: () => h(QqMessageContent, { elements, sendTimeMs: 0, msgId: 'copy-fixture' }),
          },
        ],
      }),
    ),
  );
  return {
    host,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}
function openMenu(target: Element) {
  act(() =>
    target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }),
    ),
  );
  return document.querySelector('.message-context-menu')!;
}
async function copyMenu(target: Element, label = '复制') {
  const copy = [...openMenu(target).querySelectorAll('button')].find(
    (button) => button.getAttribute('aria-label') === label,
  );
  expect(copy).toBeDefined();
  await act(async () => copy!.click());
}
describe('聊天内容复制交互', () => {
  const ark = '{"app":"example.unknown","meta":{"original":"kept"}}';
  const forward = { type: 'multiMsg', data: { resId: 'fixture-record', title: '聊天记录' } };
  it.each([
    ['未知 ARK', { type: 'ark', data: { arkData: ark } }, JSON.parse(ark)],
    ['聊天记录', forward, forward],
  ] as const)('从消息详情复制 %s 的卡片 JSON，不经过摘要', async (_title, element, expected) => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const f = mount(false, [element]);
    try {
      await copyMenu(f.host.querySelector('.message-bubble')!, '查看详情');
      await act(async () => vi.dynamicImportSettled());
      const window = document.querySelector('.weq-message-detail')!;
      expect(window).not.toBeNull();
      const button = (label: string) =>
        [...window.querySelectorAll<HTMLButtonElement>('button')].find(
          (item) => item.textContent?.trim() === label,
        )!;
      const currentSection = () => window.querySelector('nav [aria-current="true"]');
      await act(async () => button('结构化数据').click());
      expect(currentSection()).toBe(button('消息元素'));
      await act(async () => button('卡片载荷').click());
      await act(async () => button('复制卡片 JSON').click());
      expect(write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(write.mock.calls[0]![0])).toEqual(expected);
      expect(copied).not.toHaveBeenCalled();
      await act(async () => button('正文').click());
      await act(async () => button('结构化数据').click());
      expect(currentSection()).toBe(button('消息元素'));
    } finally {
      f.close();
    }
  });

  it('普通消息不显示卡片 JSON 操作', () => {
    const f = mount();
    try {
      expect(
        openMenu(f.host.querySelector('.message-bubble')!).querySelector(
          '[aria-label="复制 JSON"]',
        ),
      ).toBeNull();
    } finally {
      f.close();
    }
  });

  it('表情弹射与文字同发时，两者都显示在气泡里', () => {
    const f = mount(false, [
      { type: 'text', data: { textContent: '一起发送的文字' } },
      {
        type: 'emojiBounce',
        data: {
          emojiBounceId: 182,
          emojiBounceName: '笑哭',
          emojiBounceTextSummary: '弹射了10个[笑哭]',
        },
      },
    ]);
    try {
      expect(f.host.textContent).toContain('一起发送的文字');
      expect(f.host.textContent).toContain('×10');
    } finally {
      f.close();
    }
  });

  it('右键复制卡片包含类型、标题、描述和链接，不是旧的卡片占位文字', async () => {
    const f = mount(false, [
      {
        type: 'ark',
        data: {
          arkData: {
            app: 'com.tencent.structmsg',
            meta: {
              news: {
                title: '合成分享标题',
                desc: '合成摘要',
                jumpUrl: 'https://example.invalid/shared',
              },
            },
          },
        },
      },
    ]);
    try {
      await copyMenu(f.host.querySelector('.message-bubble')!);
      expect(copied).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('[链接卡片]') }),
      );
      const value = copied.mock.calls[0]![0] as { text: string; html: string };
      expect(value.text).toContain('合成分享标题');
      expect(value.text).toContain('合成摘要');
      expect(value.text).toContain('https://example.invalid/shared');
      expect(useToast.getState().toasts.at(-1)).toMatchObject({
        tone: 'success',
        title: '已复制',
      });
    } finally {
      f.close();
    }
  });
  it('复制失败只提示失败，不显示已复制', async () => {
    const f = mount();
    copied.mockResolvedValueOnce(false);
    try {
      await copyMenu(f.host.querySelector('.message-bubble')!);
      expect(useToast.getState().toasts.at(-1)).toMatchObject({ tone: 'error', title: '复制失败' });
      expect(useToast.getState().toasts.some((toast) => toast.title === '已复制')).toBe(false);
    } finally {
      f.close();
    }
  });
  it('右键前的混合选区在菜单打开后仍按选中范围复制', async () => {
    const f = mount();
    try {
      const body = f.host.querySelector('.qq-reply-body')!;
      const range = document.createRange();
      range.selectNodeContents(body);
      // 进入会话会自动聚焦输入框，选区里已有一条 collapsed range；happy-dom 的
      // Selection 只保留单条 range，不清空的话 addRange 会被静默丢弃（真实浏览器不会）。
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      await copyMenu(body);
      expect(copied).toHaveBeenCalledWith(expect.objectContaining({ text: '前[微笑]后' }));
    } finally {
      f.close();
    }
  });
  it('右键引用只复制引用，复制事件也保留块与表情内容', async () => {
    const f = mount();
    try {
      await copyMenu(f.host.querySelector('.qq-reply-quote')!);
      expect(copied).toHaveBeenCalledWith(expect.objectContaining({ text: '> 原作者\n> 原话' }));
      const content = f.host.querySelector('.qq-has-reply')!;
      const range = document.createRange();
      range.selectNodeContents(content);
      window.getSelection()!.addRange(range);
      const setData = vi.fn();
      const event = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { setData } });
      act(() => content.dispatchEvent(event));
      expect(setData).toHaveBeenCalledWith('text/plain', expect.stringContaining('前[微笑]后'));
      expect(setData).toHaveBeenCalledWith('text/html', expect.stringContaining('blockquote'));
      expect(event.defaultPrevented).toBe(true);
    } finally {
      f.close();
    }
  });
  it('纯表情长按后可复制非空替代文字', () => {
    vi.useFakeTimers();
    const f = mount(true);
    try {
      const bubble = f.host.querySelector('.message-bubble')!;
      act(() =>
        bubble.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', button: 0 }),
        ),
      );
      act(() => vi.advanceTimersByTime(500));
      expect(window.getSelection()?.rangeCount).toBe(1);
      const setData = vi.fn();
      const event = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { setData } });
      act(() => bubble.dispatchEvent(event));
      expect(setData).toHaveBeenCalledWith('text/plain', '[微笑]');
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });
});
