import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubNarrowViewport } from './support/narrowViewport';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
// 发送生命周期使用离线持久化边界替身；真实素材往返由 composer_draft_media 单测与 Electron 验证。
vi.mock('../src/renderer/src/lib/composerDraftMedia', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../src/renderer/src/lib/composerDraftMedia')>();
  return {
    ...original,
    preserveReeditImages: async (_account: string, _conversation: string, body: string) => ({
      body,
      images: [],
    }),
    preserveComposerImages: async (
      _account: string,
      _conversation: string,
      images: import('../src/renderer/src/im-template/template/composerMedia').ComposerAttachment[],
    ) => {
      for (const image of images) image.draftAssetId = image.id;
    },
  };
});
import { createTemplateDemoData } from './support/templateDemoData';
import {
  focusComposerEnd,
  insertComposerNode,
  restoreComposer,
  serializeComposer,
} from '../src/renderer/src/im-template/template/composer.shared';
import {
  canSendSingleMediaInBubble,
  composerSubmission,
} from '../src/renderer/src/im-template/template/composerSubmission';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import {
  buildComposerSendPlan,
  buildOptimisticRender,
  type LocalMediaRef,
} from '../src/renderer/src/im-template/template/composerSend';
import {
  composerTextToElements,
  elementsToComposerText,
} from '../src/renderer/src/im-template/template/draftElements';
import { buildSendElems, type SendElement } from '@weqbot/protocol';
import { voiceClipToken } from '../src/renderer/src/im-template/template/composerMedia';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import type { StickerClickMode } from '@weq/service/client-preferences';

it('TTS 语音发送计划带上合成原文，普通录音沿用已有发送参数', () => {
  const clip = {
    id: 'voice',
    source: 'tts' as const,
    blob: null,
    url: null,
    durationMs: 1000,
    levels: [],
    transcript: '合成原文',
  };
  const fileName = 'voice-voice.silk';
  const locals = [{ key: fileName, name: fileName, bytes: new Uint8Array([1]) }];
  const build = (body: string) => buildComposerSendPlan({ body, locals, superStickers: new Map() });
  expect(build(voiceClipToken(clip))).toMatchObject({ kind: 'voice', voiceTranscript: '合成原文' });
  expect(build(voiceClipToken({ ...clip, source: 'record' }))).not.toHaveProperty(
    'voiceTranscript',
  );
});

it('设备文件计划保留 File 句柄，不要求整个文件预读成字节', () => {
  const file = new File(['fixture'], 'fixture.bin');
  const body = elementsToComposerText([{ kind: 'file', fileName: file.name, fileSize: file.size }]);
  const locals: LocalMediaRef[] = [{ key: `${file.name}:${file.size}`, name: file.name, file }];
  expect(buildComposerSendPlan({ body, locals, superStickers: new Map() })).toEqual({
    kind: 'file',
    fileName: file.name,
    file,
  });
});

it('独立大号表情使用当前目录中的贴纸字段和外显文字', () => {
  expect(
    buildComposerSendPlan({
      body: '[[chat:face:324:big]]',
      locals: [],
      superStickers: new Map([
        ['324', { packId: '1', stickerId: '12', stickerType: 1, desc: '/吃糖' }],
      ]),
    }),
  ).toEqual({
    kind: 'elements',
    elements: [
      {
        kind: 'face',
        faceId: 324,
        faceText: '/吃糖',
        superSticker: { packId: '1', stickerId: '12', stickerType: 1, text: '/吃糖' },
      },
    ],
  });
});

it('旧格式的新版小表情草稿从目录恢复外显文字后发出', () => {
  const input = {
    body: '正文[[chat:face:324]]',
    locals: [],
    superStickers: new Map(),
  };
  expect(buildComposerSendPlan(input)).toMatchObject({
    kind: 'elements',
    elements: [
      { kind: 'text', textContent: '正文' },
      { kind: 'face', faceId: 324, smallFace: true, faceText: '/吃糖' },
    ],
  });
  expect(buildOptimisticRender(input).elements[1]).toEqual({
    type: 'face',
    data: { faceId: 324, faceText: '/吃糖', subType: 2 },
  });
});

it.each([
  ['<div><br></div><div><br></div>', '\n'],
  ['<div><br></div><div><br></div><div><br></div>', '\n\n'],
  ['前文<div>正文</div><div><br></div>', '前文\n正文\n'],
  ['<div>前文<br></div><div>后文</div>', '前文\n后文'],
  ['<br><br>', '\n'],
])('原生行结构 %s 保留换行而不发送末尾占位', (html, body) => {
  const editor = document.createElement('div');
  editor.innerHTML = html;
  expect(serializeComposer(editor)).toBe(body);
});

it('乐观文件元素保留本机路径或浏览器预览地址', () => {
  const body = elementsToComposerText([
    { kind: 'file', fileName: 'report.pdf', fileSize: 2048, localAttachmentId: 'att-1' },
  ]);
  const desktop = buildOptimisticRender({
    body,
    locals: [{ key: 'att-1', name: 'report.pdf', path: '/tmp/report.pdf' }],
    superStickers: new Map(),
  });
  expect(desktop.elements[0]).toEqual({
    type: 'file',
    data: { fileName: 'report.pdf', fileSize: 2048, localPath: '/tmp/report.pdf' },
  });
  const web = buildOptimisticRender({
    body,
    locals: [{ key: 'att-1', name: 'report.pdf', previewUrl: 'blob:http://weq.local/file-1' }],
    superStickers: new Map(),
  });
  expect(web.elements[0]).toEqual({
    type: 'file',
    data: {
      fileName: 'report.pdf',
      fileSize: 2048,
      localPreviewUrl: 'blob:http://weq.local/file-1',
    },
  });
});

it('重发与重新编辑的表情图保留子类型和表情摘要，不变成普通大图', () => {
  for (const subType of [0, 1]) {
    const body = elementsToComposerText([
      {
        kind: 'pic',
        subType,
        summary: [subType ? '[表情]' : '[图片]'],
        width: 600,
        height: 600,
        localPreviewUrl: 'blob:fixture',
      },
    ]);
    const rendered = buildOptimisticRender({ body, locals: [], superStickers: new Map() });
    expect(rendered.elements[0]).toMatchObject({ type: 'pic', data: { subType } });
    expect(rendered.body).toBe(subType ? '[表情]' : '[图片]');
  }
});

const readingSettings = vi.hoisted(() => ({
  jumpToLatestAfterSend: undefined as boolean | undefined,
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const queryData = (name: string | undefined) => {
    if (name === 'getSettings') return readingSettings;
    if (name === 'favorites')
      return [
        {
          id: 'fav-1',
          hash: 'aabbccddeeff',
          scope: 'personal',
          bucket: '',
          oriFile: 'aabbccddeeff.png',
          thumbFile: 'aabbccddeeff-thumb.png',
          original: { scope: 'personal', bucket: '', file: 'aabbccddeeff.png' },
        },
      ];
    if (name === 'marketPackages') return [{ packId: '100', name: '测试包', coverHash: '112233' }];
    if (name === 'marketPackDetail')
      return {
        name: '测试包',
        source: 'local',
        count: 1,
        items: [{ hash: '112233', name: '[测试贴纸]' }],
      };
    return undefined;
  };
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: queryData(path.at(-1)) })
          : key === 'useMutation'
            ? () => ({ mutate: vi.fn(), isLoading: false })
            : proxy([...path, String(key)]),
    });
  return { trpc: proxy(), client: proxy() };
});
let prefRevision = 0;
const setClientPreferences = (values: Partial<Record<string, unknown>>) =>
  acceptPreferences({ revision: ++prefRevision, values, records: {} });

afterEach(() => {
  readingSettings.jumpToLatestAfterSend = undefined;
  setClientPreferences({});
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const demo = createTemplateDemoData();
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const onSend = vi.fn(
    (_body: string, _locals?: LocalMediaRef[]) =>
      new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  const onDraftChange = vi.fn(),
    onDraftClear = vi.fn();
  const props = {
    user: demo.user,
    conversation,
    messages: [],
    loading: false,
    sendAvailable: true,
    draft: '第一条',
    onSend,
    onDraftChange,
    onDraftClear,
    onBack: vi.fn(),
  };
  const render = (next = {}) => act(() => root.render(h(ChatPane, { ...props, ...next })));
  render();
  const editor = () => host.querySelector<HTMLElement>('.composer-editor')!;
  act(() => focusComposerEnd(editor()));
  return {
    host,
    props,
    editor,
    render,
    onSend,
    onDraftChange,
    onDraftClear,
    finish: () => finish(),
    fail: () => fail(new Error('合成发送失败')),
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}
function type(editor: HTMLElement, text: string) {
  act(() => {
    restoreComposer(editor, text);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
}

describe('输入区发送交接', () => {
  it.each(['click', 'enter'] as const)('%s 发送原样保留纯空白与首尾空行', async (trigger) => {
    const f = mount();
    try {
      for (const body of [' ', '\n', '\n\n', ' \t\n ', '\n 正文 \n']) {
        type(f.editor(), body);
        expect(f.host.querySelector<HTMLButtonElement>('.composer-send')!.disabled).toBe(false);
        act(() => {
          if (trigger === 'click')
            f.host.querySelector<HTMLButtonElement>('.composer-send')!.click();
          else
            f.editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        expect(f.onSend).toHaveBeenLastCalledWith(body, undefined);
        await act(async () => f.finish());
      }
    } finally {
      f.close();
    }
  });

  it('空编辑器占位不算换行，用户输入的换行仍可发送', async () => {
    const f = mount();
    try {
      for (const html of ['', '<br>', '<div><br></div>']) {
        act(() => {
          f.editor().innerHTML = html;
          f.editor().dispatchEvent(new InputEvent('input', { bubbles: true }));
        });
        expect(serializeComposer(f.editor())).toBe('');
        expect(f.host.querySelector<HTMLButtonElement>('.composer-send')!.disabled).toBe(true);
        act(() =>
          f.editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
        );
        expect(serializeComposer(f.editor())).toBe('');
        expect(f.host.querySelector('.composer [role="status"]')?.textContent).toBe('请输入消息');
      }
      expect(f.onSend).not.toHaveBeenCalled();
      type(f.editor(), '');
      act(() =>
        f
          .editor()
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
          ),
      );
      expect(serializeComposer(f.editor())).toBe('\n');
      expect(f.host.querySelector<HTMLButtonElement>('.composer-send')!.disabled).toBe(false);
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      expect(f.onSend).toHaveBeenCalledWith('\n', undefined);
      await act(async () => f.finish());
    } finally {
      f.close();
    }
  });

  it('在线能力受限时回车提示发送原因，明确换行仍可编辑草稿', () => {
    const f = mount();
    try {
      const reason = '请先在 QQ 登录当前账号';
      f.render({ sendAvailable: false, sendBlockedReason: reason });
      const pressEnter = (options?: KeyboardEventInit) => {
        const event = new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
          ...options,
        });
        act(() => f.editor().dispatchEvent(event));
        return event;
      };
      expect(f.host.querySelector<HTMLButtonElement>('.composer-send')!.disabled).toBe(true);
      expect(pressEnter().defaultPrevented).toBe(true);
      expect(f.host.querySelector('.composer [role="status"]')?.textContent).toBe(reason);
      expect(serializeComposer(f.editor())).toBe('第一条');
      expect(f.onSend).not.toHaveBeenCalled();
      expect(f.onDraftChange).not.toHaveBeenCalled();
      pressEnter({ shiftKey: true });
      expect(serializeComposer(f.editor())).toBe('第一条\n');
    } finally {
      f.close();
    }
  });

  it.each(['click', 'enter'] as const)('%s 仅引用补空格，引用带空白则保留原文', async (trigger) => {
    const f = mount();
    try {
      for (const body of ['', ' \n']) {
        f.render({
          messages: [
            {
              id: 'quoted-space',
              conversationId: f.props.conversation.id,
              senderId: f.props.user.id,
              body: '被引用正文',
              msgSeq: '120',
              clientSeq: '7',
              createdAt: '2026-10-18T12:00:00Z',
            },
          ],
        });
        type(f.editor(), body);
        act(() =>
          f.host
            .querySelector('[data-message-id="quoted-space"] .message-bubble')!
            .dispatchEvent(
              new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }),
            ),
        );
        act(() => document.querySelector<HTMLButtonElement>('[aria-label="引用"]')!.click());
        expect(serializeComposer(f.editor())).toBe(body);
        act(() => {
          if (trigger === 'click')
            f.host.querySelector<HTMLButtonElement>('.composer-send')!.click();
          else
            f.editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        const plan = buildComposerSendPlan({
          body: f.onSend.mock.calls.at(-1)![0],
          locals: [],
          superStickers: new Map(),
        });
        expect(plan.kind).toBe('elements');
        if (plan.kind !== 'elements') throw new Error('应按混排消息发送');
        expect(plan.elements).toContainEqual({ kind: 'text', textContent: body || ' ' });
        expect(plan.elements).toHaveLength(2);
        await act(async () => f.finish());
      }
    } finally {
      f.close();
    }
  });

  it('上一条仍在等回执时可继续提交下一条', async () => {
    const f = mount();
    try {
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      type(f.editor(), '第二条');
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      expect(f.onSend.mock.calls.map(([body]) => body)).toEqual(['第一条', '第二条']);
      expect(serializeComposer(f.editor())).toBe('');
      await act(async () => f.finish());
    } finally {
      f.close();
    }
  });

  it.each(['queued', 'failed'])('%s 悬停提示动作，单击立即发送而不改草稿', async (status) => {
    const f = mount();
    const start = vi.fn();
    try {
      const message = {
        id: 'optimistic-test',
        conversationId: f.props.conversation.id,
        senderId: f.props.user.id,
        body: '待发内容',
        createdAt: '2026-10-25T01:00:00Z',
        optimistic: status,
      };
      f.render({ messages: [message], onStartOutgoingMessage: start });
      const action = status === 'queued' ? '立即发送' : '重试发送';
      const marker = f.host.querySelector<HTMLButtonElement>(`button[aria-label="${action}"]`)!;
      expect(marker.textContent).toContain(status === 'queued' ? '排队中' : '发送失败');
      expect(marker.closest('.message-bubble')).not.toBeNull();
      expect(marker.classList.contains('weq-msg-optimistic-tag')).toBe(true);
      expect(f.host.querySelector('.message-line > .weq-outgoing-start')).toBeNull();
      act(() => marker.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
      expect(marker.textContent).toContain(action);
      act(() => marker.click());
      expect(start).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledWith(message);
      expect(serializeComposer(f.editor())).toBe('第一条');
      expect(f.onSend).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it.each([true, false])(
    '已经加载最新窗口但在阅读上方历史时，发送后按设置滚到底部：%s',
    async (enabled) => {
      readingSettings.jumpToLatestAfterSend = enabled;
      const f = mount();
      try {
        f.render({ initialReadingPosition: { scrollTop: 120 }, atLatest: true });
        const scroll = f.host.querySelector<HTMLElement>('.message-scroll')!;
        Object.defineProperties(scroll, {
          scrollHeight: { configurable: true, value: 1600 },
          clientHeight: { configurable: true, value: 400 },
        });
        scroll.scrollTop = 120;
        await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
        await act(async () => f.finish());
        expect(scroll.scrollTop).toBe(enabled ? 1600 : 120);
      } finally {
        f.close();
      }
    },
  );

  it.each([undefined, true, false])('发送成功按设置定位最新历史窗口：%s', async (enabled) => {
    readingSettings.jumpToLatestAfterSend = enabled;
    const f = mount();
    const jump = vi.fn().mockResolvedValue(true);
    try {
      f.render({ atLatest: false, onJumpToLatest: jump });
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      expect(jump).toHaveBeenCalledTimes(enabled === false ? 0 : 1);
      await act(async () => f.finish());
      expect(jump).toHaveBeenCalledTimes(enabled === false ? 0 : 1);
    } finally {
      f.close();
    }
  });

  it('发送失败或回执前切走会话时不再次定位', async () => {
    for (const switchConversation of [false, true]) {
      const f = mount();
      const jump = vi.fn().mockResolvedValue(true);
      try {
        f.render({ atLatest: false, onJumpToLatest: jump });
        await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
        if (switchConversation) {
          f.render({ conversation: { ...f.props.conversation, id: 'other-conversation' } });
          await act(async () => f.finish());
        } else await act(async () => f.fail());
        expect(jump).toHaveBeenCalledTimes(1);
      } finally {
        f.close();
      }
    }
  });

  it('连续图片发送失败后移除消息，释放遗留 Blob 资源而不是持续增长', async () => {
    const live = new Map<string, number>();
    let seq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:memory-${++seq}`;
      live.set(url, (blob as Blob).size);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      live.delete(url);
    });
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 1;
        naturalHeight = 1;
        onload: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    const f = mount();
    try {
      type(f.editor(), '');
      for (let i = 0; i < 8; i++) {
        const file = new File([new Uint8Array(256 * 1024)], `memory-${i}.png`, {
          type: 'image/png',
        });
        const input = f.host.querySelector<HTMLInputElement>(
          'input[type="file"][accept="image/*"]',
        )!;
        await act(async () => {
          Object.defineProperty(input, 'files', { configurable: true, value: [file] });
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
        await act(async () => f.fail());
        f.render({ messages: [] });
      }
      expect([...live.values()].reduce((sum, bytes) => sum + bytes, 0)).toBe(0);
    } finally {
      f.close();
    }
  });

  it('成功回执先于消息同步时保留图片预览，真实消息接管后再释放', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pending-sync');
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 1;
        naturalHeight = 1;
        onload: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    const f = mount();
    try {
      type(f.editor(), '');
      const input = f.host.querySelector<HTMLInputElement>('input[type="file"][accept="image/*"]')!;
      await act(async () => {
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['fixture'], 'image.png', { type: 'image/png' })],
        });
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      const [body, locals] = f.onSend.mock.calls[0]!;
      f.render({
        messages: [
          {
            id: 'optimistic-pending-image',
            conversationId: f.props.conversation.id,
            senderId: f.props.user.id,
            body: '[图片]',
            createdAt: '2026-10-25T01:00:00Z',
            optimistic: 'sent',
            composerDraft: { body, locals },
            qqElements: buildOptimisticRender({ body, locals: locals!, superStickers: new Map() })
              .elements,
          },
        ],
      });
      await act(async () => f.finish());
      expect(revoke).not.toHaveBeenCalledWith('blob:pending-sync');
      f.render({ messages: [] });
      expect(revoke.mock.calls).toEqual([['blob:pending-sync']]);
    } finally {
      f.close();
    }
  });
  it('撤回的图文消息恢复图片资源和前后顺序，可再次生成图片发送计划', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
    const f = mount();
    try {
      type(f.editor(), '');
      f.render({
        messages: [
          {
            id: 'recalled-picture',
            conversationId: f.props.conversation.id,
            senderId: f.props.user.id,
            body: '显示摘要',
            createdAt: '2026-10-21T01:00:00Z',
            recall: { revokeUid: f.props.user.id, sameSender: true, recallTs: 1 },
            qqElements: [
              { type: 'text', data: { textContent: '前文' } },
              {
                type: 'pic',
                data: {
                  fileName: 'original.gif',
                  localPath: '/fixture/nt_data/Pic/original.gif',
                  subType: 1,
                },
              },
              { type: 'text', data: { textContent: '后文' } },
            ],
          },
        ],
      });
      const marker = f.host.querySelector<HTMLButtonElement>('button.weq-msg-reedit-trigger')!;
      act(() => marker.click());
      await act(async () => marker.click());
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      const [body, locals] = f.onSend.mock.calls[0]! as unknown as [
        string,
        import('../src/renderer/src/im-template/template/composerSend').LocalMediaRef[],
      ];
      expect(buildComposerSendPlan({ body, locals, superStickers: new Map() })).toEqual({
        kind: 'elements',
        elements: [
          { kind: 'text', textContent: '前文' },
          {
            kind: 'image',
            source: new Uint8Array([1, 2, 3]),
            fileName: 'original.gif',
            subType: 1,
          },
          { kind: 'text', textContent: '后文' },
        ],
      });
      await act(async () => f.finish());
    } finally {
      f.close();
    }
  });

  it('图片准备中切换会话或输入新稿，不覆盖；资源不可用时保留原稿', async () => {
    const f = mount();
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    vi.stubGlobal('fetch', fetcher);
    const message = {
      id: 'pending-picture',
      conversationId: f.props.conversation.id,
      senderId: f.props.user.id,
      body: '',
      createdAt: '2026-10-21T01:00:00Z',
      recall: { revokeUid: f.props.user.id, sameSender: true, recallTs: 1 },
      qqElements: [{ type: 'pic', data: { fileName: 'fixture.png' } }],
    };
    try {
      type(f.editor(), '');
      f.render({ messages: [message] });
      const marker = f.host.querySelector<HTMLButtonElement>('button.weq-msg-reedit-trigger')!;
      act(() => marker.click());
      act(() => marker.click());
      type(f.editor(), '新写的草稿');
      await act(async () => resolve(new Response(new Uint8Array([1]))));
      expect(serializeComposer(f.editor())).toBe('新写的草稿');
      type(f.editor(), '');
      act(() => marker.click());
      f.render({
        conversation: { ...f.props.conversation, id: 'another-conversation' },
        draft: '别的会话',
        messages: [],
      });
      await act(async () => resolve(new Response(new Uint8Array([1]))));
      expect(serializeComposer(f.editor())).toBe('别的会话');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 404 })),
      );
      f.render({ messages: [message], draft: '' });
      type(f.editor(), '');
      const failedMarker = f.host.querySelector<HTMLButtonElement>(
        'button.weq-msg-reedit-trigger',
      )!;
      act(() => failedMarker.click());
      await act(async () => failedMarker.click());
      expect(serializeComposer(f.editor())).toBe('');
      expect(f.onSend).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it('失败占位提供独立移除入口，不重发也不覆盖输入草稿', async () => {
    const confirm = vi.spyOn(useDialog.getState(), 'confirm').mockResolvedValue(true);
    const f = mount();
    const remove = vi.fn();
    const message = {
      id: 'optimistic-delete-me',
      conversationId: f.props.conversation.id,
      senderId: f.props.user.id,
      body: '失败原文',
      createdAt: '2026-10-21T01:00:00Z',
      optimistic: 'failed' as const,
    };
    try {
      f.render({ messages: [message], onDeleteMessage: remove });
      act(() =>
        f.host
          .querySelector('[data-message-id="optimistic-delete-me"] .message-bubble')!
          .dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }),
          ),
      );
      const button = [
        ...document.querySelectorAll<HTMLButtonElement>('.message-context-menu button'),
      ].find((button) => button.textContent === '移除失败消息');
      expect(button).toBeDefined();
      await act(async () => button!.click());
      expect(confirm).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith(message, f.props.conversation, false);
      expect(serializeComposer(f.editor())).toBe('第一条');
      expect(f.onSend).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it('失败占位放回时间线中间时，不遮掉真实序号缺口', async () => {
    const f = mount();
    const openGap = vi.fn();
    const base = {
      conversationId: f.props.conversation.id,
      senderId: f.props.user.id,
      createdAt: '2026-10-21T01:00:00Z',
      body: '合成消息',
    };
    try {
      f.render({
        messages: [
          { ...base, id: 'real-a', msgSeq: '10' },
          { ...base, id: 'optimistic-failed-gap', optimistic: 'failed' },
          { ...base, id: 'real-b', msgSeq: '14' },
        ],
        onOpenGapMessages: openGap,
      });
      const gap = f.host.querySelector<HTMLButtonElement>('.weq-gap-band-button');
      expect(gap).not.toBeNull();
      await act(async () => gap!.click());
      expect(openGap).toHaveBeenCalledWith(
        {
          conversation: f.props.conversation,
          previousSeq: '10',
          currentSeq: '14',
          count: 3,
        },
        false,
      );
      expect(f.onSend).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it.each(['sending', 'sent', 'acknowledged-failure'] as const)(
    '%s 不提供失败移除入口',
    (state) => {
      const f = mount();
      const remove = vi.fn();
      try {
        f.render({
          messages: [
            {
              id: 'optimistic-protected',
              conversationId: f.props.conversation.id,
              senderId: f.props.user.id,
              body: '不能当失败删除',
              createdAt: '2026-10-21T01:00:00Z',
              optimistic: state === 'acknowledged-failure' ? 'failed' : state,
              ...(state === 'acknowledged-failure' ? { msgSeq: '42', msgRandom: '99' } : {}),
            },
          ],
          onDeleteMessage: remove,
        });
        act(() =>
          f.host
            .querySelector('[data-message-id="optimistic-protected"] .message-bubble')!
            .dispatchEvent(
              new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }),
            ),
        );
        expect(
          document.querySelector('.message-context-menu button[aria-label="移除失败消息"]'),
        ).toBeNull();
        expect(
          document.querySelector('.message-context-menu button[aria-label="删除"]'),
        ).toBeNull();
        expect(remove).not.toHaveBeenCalled();
        expect(f.onSend).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    },
  );
  it('混合多选删除先确认，仅移除支持的失败占位，保留发送成功条目', async () => {
    const confirm = vi.spyOn(useDialog.getState(), 'confirm').mockResolvedValue(true);
    const f = mount();
    const remove = vi.fn();
    const base = {
      conversationId: f.props.conversation.id,
      senderId: f.props.user.id,
      createdAt: '2026-10-21T01:00:00Z',
      body: '合成占位',
      optimistic: 'failed',
    };
    try {
      f.render({
        messages: [
          { ...base, id: 'optimistic-one' },
          { ...base, id: 'optimistic-two' },
          { ...base, id: 'optimistic-confirmed', optimistic: 'sent', msgSeq: '42' },
        ],
        onDeleteMessage: remove,
      });
      act(() =>
        f.host
          .querySelector('[data-message-id="optimistic-one"] .message-bubble')!
          .dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }),
          ),
      );
      act(() =>
        [...document.querySelectorAll<HTMLButtonElement>('.message-context-menu button')]
          .find((button) => button.textContent === '多选')!
          .click(),
      );
      act(() => f.host.querySelector<HTMLElement>('[data-message-id="optimistic-two"]')!.click());
      const deletion = () =>
        f.host.querySelector<HTMLButtonElement>('button.selection-action[aria-label="删除"]')!;
      expect(deletion().disabled).toBe(false);
      act(() =>
        f.host.querySelector<HTMLElement>('[data-message-id="optimistic-confirmed"]')!.click(),
      );
      expect(deletion().disabled).toBe(false);
      await act(async () => deletion().click());
      expect(remove).not.toHaveBeenCalled();
      const confirmation = () => document.querySelector<HTMLElement>('.weq-message-batch-dialog')!;
      const confirmButton = (label: string) =>
        [...confirmation().querySelectorAll('button')].find(
          (button) => button.textContent === label,
        )!;
      expect(confirmation().textContent).toContain('发送失败的消息（2 条）');
      expect(confirmation().textContent).toContain('已发送、等待同步的消息（1 条）无法删除');
      act(() => confirmButton('取消').click());
      expect(remove).not.toHaveBeenCalled();
      expect(confirmation()).toBeNull();
      await act(async () => deletion().click());
      expect(remove).not.toHaveBeenCalled();
      await act(async () => confirmButton('继续（2 条）').click());
      expect(confirm).toHaveBeenCalledOnce();
      expect(remove.mock.calls.map(([message]) => message.id)).toEqual([
        'optimistic-one',
        'optimistic-two',
      ]);
      expect(f.host.querySelectorAll('.message-line.is-selected')).toHaveLength(1);
      expect(
        f.host.querySelector('.message-line.is-selected')?.getAttribute('data-message-id'),
      ).toBe('optimistic-confirmed');
      await act(async () => deletion().click());
      expect(confirmation().textContent).toContain('以下消息无法删除');
      expect(confirmation().querySelector('[data-weq-dialog-confirm]')?.textContent).toBe('关闭');
      act(() => confirmButton('关闭').click());
      expect(confirmation()).toBeNull();
      expect(remove).toHaveBeenCalledTimes(2);
      expect(f.onSend).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it.each(['click', 'enter'])(
    '%s 提交立即清空并保持输入焦点，回执不清除下一条草稿',
    async (trigger) => {
      const f = mount();
      try {
        act(() => {
          if (trigger === 'click')
            f.host.querySelector<HTMLButtonElement>('.composer-send')!.click();
          else
            f.editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        expect(f.onSend).toHaveBeenCalledWith('第一条', undefined);
        expect(serializeComposer(f.editor())).toBe('');
        expect(f.editor().getAttribute('contenteditable')).toBe('true');
        expect(document.activeElement).toBe(f.editor());
        type(f.editor(), '第二条草稿');
        expect(f.onSend).toHaveBeenCalledOnce();
        await act(async () => f.finish());
        expect(serializeComposer(f.editor())).toBe('第二条草稿');
        expect(document.activeElement).toBe(f.editor());
      } finally {
        f.close();
      }
    },
  );

  it('失败不恢复原文，也不改动等待期间输入的下一条', async () => {
    const f = mount();
    try {
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      type(f.editor(), '第二条草稿');
      await act(async () => f.fail());
      expect(serializeComposer(f.editor())).toBe('第二条草稿');
      expect(f.onDraftChange).toHaveBeenLastCalledWith(f.props.conversation.id, '第二条草稿');
    } finally {
      f.close();
    }
  });

  it.each(['recalled', 'deleted'])(
    '%s 消息标志可单击重新编辑，将原文填回输入框并且不自动发送',
    async (status) => {
      const f = mount();
      try {
        type(f.editor(), '');
        f.render({
          messages: [
            {
              id: 'source',
              conversationId: f.props.conversation.id,
              senderId: f.props.user.id,
              body: '重新编辑的原文',
              createdAt: '2026-10-18T12:00:00Z',
              ...(status === 'recalled'
                ? { recall: { revokeUid: f.props.user.id, sameSender: true, recallTs: 1 } }
                : { deletedKind: 'qq' }),
            },
          ],
        });
        const marker = f.host.querySelector<HTMLButtonElement>('button.weq-msg-reedit-trigger')!;
        expect(marker).not.toBeNull();
        if (status === 'deleted') {
          act(() => marker.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
          expect(marker.textContent).toContain('重新编辑');
        }
        expect(serializeComposer(f.editor())).toBe('');
        await act(async () => marker.click());
        expect(serializeComposer(f.editor())).toBe('重新编辑的原文');
        expect(f.onSend).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    },
  );

  it('普通自撤灰条只在有原稿时提供重新编辑，并按原顺序恢复图文，不发送', async () => {
    const f = mount();
    try {
      const { user, conversation } = f.props;
      const draftElements = [
        { type: 'text', data: { textContent: '原稿开头' } },
        { type: 'pic', data: { fileName: 'fixture.png', filePath: '/fixture.png' } },
        { type: 'text', data: { textContent: '原稿结尾' } },
      ];
      function tip(id: string, sender: string, revoker: string, draft = draftElements) {
        return {
          id,
          conversationId: conversation.id,
          senderId: '',
          body: '撤回提示不是原文',
          createdAt: '2026-10-18T12:00:00Z',
          qqElements: [
            {
              type: 'grayTipRevoke',
              data: {
                recallSenderUid: sender,
                recallRevokeUid: revoker,
                recallDraftElements: draft,
              },
            },
          ],
        };
      }
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
      );
      type(f.editor(), '现有草稿');
      f.render({
        messages: [
          tip('mine', user.id, user.id),
          tip('empty', user.id, user.id, []),
          tip('admin-removed', user.id, 'u_admin'),
          tip('peer', 'u_peer', 'u_peer'),
        ],
      });
      const buttons = [...f.host.querySelectorAll('button')].filter(
        (button) => button.textContent === '重新编辑',
      );
      expect(buttons).toHaveLength(1);
      const confirm = vi.spyOn(useDialog.getState(), 'confirm').mockResolvedValueOnce(false);
      await act(async () => buttons[0]!.click());
      expect(serializeComposer(f.editor())).toBe('现有草稿');
      confirm.mockResolvedValueOnce(true);
      await act(async () => buttons[0]!.click());
      expect(composerTextToElements(serializeComposer(f.editor()))).toMatchObject([
        { kind: 'text', textContent: '原稿开头' },
        { kind: 'pic', fileName: 'fixture.png' },
        { kind: 'text', textContent: '原稿结尾' },
      ]);
      expect(f.onSend).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('已有非空草稿时确认替换，取消保留；确认期间切会话不会覆盖新草稿', async () => {
    const f = mount();
    const confirm = vi.spyOn(useDialog.getState(), 'confirm').mockResolvedValue(false);
    try {
      const messages = [
        {
          id: 'failed',
          conversationId: f.props.conversation.id,
          senderId: f.props.user.id,
          body: '未发原文',
          createdAt: '2026-10-18T12:00:00Z',
          recall: { revokeUid: f.props.user.id, sameSender: true, recallTs: 1 },
        },
      ];
      f.render({ messages });
      const marker = f.host.querySelector<HTMLButtonElement>('button.weq-msg-reedit-trigger')!;
      await act(async () => marker.click());
      expect(confirm).toHaveBeenCalledOnce();
      expect(serializeComposer(f.editor())).toBe('第一条');
      confirm.mockResolvedValueOnce(true);
      await act(async () => marker.click());
      expect(serializeComposer(f.editor())).toBe('未发原文');
      let answer!: (value: boolean) => void;
      confirm.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      act(() => marker.click());
      f.render({
        conversation: { ...f.props.conversation, id: 'u_other' },
        draft: '新会话草稿',
        messages: [],
      });
      await act(async () => answer(true));
      expect(serializeComposer(f.editor())).toBe('新会话草稿');
    } finally {
      f.close();
    }
  });

  it('重新编辑保留提及身份和本地媒体句柄，不从显示摘要拼回正文', async () => {
    const f = mount();
    try {
      type(f.editor(), '');
      const { elementsToComposerText } = await import(
        '../src/renderer/src/im-template/template/draftElements'
      );
      const draft = elementsToComposerText([
        { kind: 'at', atTargetUid: 'u_exact', textContent: '@准确身份' },
        { kind: 'pic', localPreviewUrl: 'blob:fixture-image' },
      ]);
      const locals = [
        { key: 'blob:fixture-image', name: 'fixture.png', bytes: new Uint8Array([1, 2, 3]) },
      ];
      f.render({
        messages: [
          {
            id: 'rich-failed',
            conversationId: f.props.conversation.id,
            senderId: f.props.user.id,
            body: '摘要不能重发',
            createdAt: '2026-10-18T12:00:00Z',
            recall: { revokeUid: f.props.user.id, sameSender: true, recallTs: 1 },
            composerDraft: { body: draft, locals },
          },
        ],
      });
      const marker = f.host.querySelector<HTMLButtonElement>('button.weq-msg-reedit-trigger')!;
      await act(async () => marker.click());
      const restored = serializeComposer(f.editor());
      const { composerTextToElements } = await import(
        '../src/renderer/src/im-template/template/draftElements'
      );
      const restoredElements = composerTextToElements(restored) as Array<Record<string, unknown>>;
      expect(restoredElements[0]).toEqual({
        kind: 'at',
        atTargetUid: 'u_exact',
        textContent: '@准确身份',
      });
      expect(restoredElements[1]?.localPreviewUrl).toMatch(/^blob:/);
      expect(restoredElements[1]?.localPreviewUrl).not.toBe('blob:fixture-image');
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      const sentLocals = f.onSend.mock
        .calls[0]?.[1] as unknown as import('../src/renderer/src/im-template/template/composerSend').LocalMediaRef[];
      expect(f.onSend.mock.calls[0]?.[0]).toBe(restored);
      expect(sentLocals[0]?.key).toBe(restoredElements[1]?.localPreviewUrl);
      expect(sentLocals[0]?.bytes).toEqual(locals[0]!.bytes);
      expect(locals[0]!.key).toBe('blob:fixture-image');
      await act(async () => f.finish());
    } finally {
      f.close();
    }
  });

  it.each(['direct', 'group'])('含引用的 %s 消息撤回重新编辑后可编码发送', async (kind) => {
    const f = mount();
    try {
      type(f.editor(), '');
      const conversation = {
        ...createTemplateDemoData().conversations.find((row) => row.type === kind)!,
        id: f.props.conversation.id,
      };
      const origMsgSeq = kind === 'direct' ? 7 : 120;
      f.render({
        conversation,
        messages: [
          {
            id: 'recalled-reply',
            conversationId: conversation.id,
            senderId: f.props.user.id,
            body: '[引用]待修改正文',
            createdAt: '2026-10-18T12:00:00Z',
            recall: { revokeUid: f.props.user.id, sameSender: true, recallTs: 1 },
            qqElements: [
              {
                type: 'reply',
                data: {
                  origMsgSeq,
                  origMsgIndex: 120,
                  origSenderUin: 20002,
                  origMsgTime: 1700000000,
                  origElements: [
                    { type: 'text', data: { textContent: '被引用正文' } },
                    { type: 'at', data: { textContent: '@测试成员', atTargetUid: 'u_peer' } },
                    { type: 'face', data: { faceId: 14, faceText: '[微笑]' } },
                  ],
                },
              },
              { type: 'text', data: { textContent: '待修改正文' } },
            ],
          },
        ],
      });
      await act(async () =>
        f.host.querySelector<HTMLButtonElement>('button.weq-msg-reedit-trigger')!.click(),
      );
      expect(f.onSend).not.toHaveBeenCalled();
      await act(async () => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      expect(f.onSend).toHaveBeenCalledOnce();
      const plan = buildComposerSendPlan({
        body: f.onSend.mock.calls[0]![0],
        locals: [],
        superStickers: new Map(),
      });
      expect(plan.kind).toBe('elements');
      if (plan.kind !== 'elements') throw new Error('应按混排消息发送');
      expect(() => buildSendElems(plan.elements as SendElement[])).not.toThrow();
      expect(plan.elements).toEqual([
        {
          kind: 'reply',
          origMsgSeq,
          origMsgIndex: 120,
          origSenderUin: 20002,
          origMsgTime: 1700000000,
          origElements: [
            { kind: 'text', textContent: '被引用正文' },
            { kind: 'text', textContent: '@测试成员' },
            { kind: 'face', faceId: 14, faceText: '[微笑]' },
          ],
        },
        { kind: 'text', textContent: '待修改正文' },
      ]);
      await act(async () => f.finish());
    } finally {
      f.close();
    }
  });

  it('移动端展开输入发送后回到可继续输入的紧凑框', async () => {
    stubNarrowViewport();
    const f = mount();
    try {
      act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="展开输入"]')!.click());
      const expanded = f.host.querySelector<HTMLElement>('.mobile-composer-expanded-editor')!;
      act(() => focusComposerEnd(expanded));
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-send-expanded')!.click());
      expect(serializeComposer(f.editor())).toBe('');
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(document.activeElement).toBe(f.editor());
      type(f.editor(), '移动端下一条');
      await act(async () => f.finish());
      expect(serializeComposer(f.editor())).toBe('移动端下一条');
    } finally {
      f.close();
    }
  });

  it('切换会话后，旧回执不能清空新会话草稿或抢走焦点', async () => {
    const f = mount();
    try {
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-send')!.click());
      f.render({ conversation: { ...f.props.conversation, id: 'u_other' }, draft: '另一个会话' });
      const outside = document.createElement('button');
      f.host.append(outside);
      act(() => outside.focus());
      await act(async () => f.finish());
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(serializeComposer(f.editor())).toBe('另一个会话');
      expect(document.activeElement).toBe(outside);
      expect(f.onDraftClear).not.toHaveBeenCalledWith('u_other');
    } finally {
      f.close();
    }
  });

  it('单图与单收藏表情允许套气泡发送，文本、多图与引用不重复加换行', () => {
    const pic = elementsToComposerText([
      { kind: 'pic', fileName: 'a.png', fileSize: 12, width: 10, height: 10 },
    ]);
    const fav = '[[chat:fav:personal::ori:aaaaaa.png]]';
    const mface = '[[chat:mface:100:abcdef]]';
    expect(canSendSingleMediaInBubble({ body: pic })).toBe(true);
    expect(canSendSingleMediaInBubble({ body: fav })).toBe(true);
    expect(canSendSingleMediaInBubble({ body: '纯文本' })).toBe(false);
    expect(canSendSingleMediaInBubble({ body: `${pic}配文` })).toBe(false);
    expect(canSendSingleMediaInBubble({ body: `${pic}${pic}` })).toBe(false);
    expect(canSendSingleMediaInBubble({ body: mface })).toBe(false);
    expect(canSendSingleMediaInBubble({ body: pic, hasQuote: true })).toBe(false);
    expect(
      composerSubmission({
        body: fav,
        singleToken: null,
        quoteToken: null,
        options: { wrapInBubble: true },
      }).payloadBody,
    ).toBe(`${fav}\n`);
    expect(
      composerSubmission({
        body: '纯文本',
        singleToken: null,
        quoteToken: null,
        options: { wrapInBubble: true },
      }).payloadBody,
    ).toBe('纯文本');
  });

  it('往含占位换行的空编辑器插入图片节点时，不携带多余换行符', () => {
    const pic = elementsToComposerText([
      { kind: 'pic', fileName: 'clean.png', fileSize: 12, width: 10, height: 10 },
    ]);
    for (const placeholder of ['<br>', '<div><br></div>']) {
      const editor = document.createElement('div');
      editor.contentEditable = 'true';
      editor.innerHTML = placeholder;
      const image = document.createElement('img');
      image.dataset.chatToken = pic;
      insertComposerNode(editor, image, null, false);
      expect(serializeComposer(editor)).toBe(pic);
    }
  });

  it('发送按钮右键与键盘菜单在单图/单表情时支持在气泡中发送，普通正文不弹菜单', async () => {
    const fav = '[[chat:fav:personal::ori:aaaaaa.png]]';
    const f = mount();
    try {
      type(f.editor(), fav);
      const send = () => f.host.querySelector<HTMLButtonElement>('.composer-send')!;
      expect(send().getAttribute('aria-haspopup')).toBe('menu');
      act(() => {
        send().dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }),
        );
      });
      const bubbleItem = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((item) => item.textContent === '在气泡中发送');
      expect(bubbleItem).toBeDefined();
      act(() => bubbleItem!.click());
      expect(f.onSend).toHaveBeenLastCalledWith(`${fav}\n`, undefined);
      await act(async () => f.finish());

      type(f.editor(), '普通文本');
      expect(send().getAttribute('aria-haspopup')).toBeNull();
      act(() => {
        send().dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }),
        );
      });
      expect(document.querySelector('[role="menu"]')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('非展开输入框在软键盘 beforeinput(insertParagraph) 时直接发送且不附带换行，竖屏随内容切换发送键状态', async () => {
    stubNarrowViewport();
    const fav = '[[chat:fav:personal::ori:aaaaaa.png]]';
    const f = mount();
    try {
      type(f.editor(), '');
      const composer = () => f.host.querySelector('.composer')!;
      expect(composer().classList.contains('has-mobile-send')).toBe(false);
      type(f.editor(), fav);
      expect(composer().classList.contains('has-mobile-send')).toBe(true);
      const beforeInput = new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertParagraph',
      });
      act(() => {
        f.editor().dispatchEvent(beforeInput);
      });
      expect(beforeInput.defaultPrevented).toBe(true);
      expect(f.onSend).toHaveBeenLastCalledWith(fav, undefined);
      expect(composer().classList.contains('has-mobile-send')).toBe(false);
      await act(async () => f.finish());
    } finally {
      f.close();
    }
  });

  it('收藏与商城表情在智能模式下空草稿单击直发，有草稿时插入输入框，右键菜单可强制入框或套气泡直发', async () => {
    setClientPreferences({ stickerClickModeWide: 'smart' });
    const favToken = '[[chat:fav:personal::ori:aabbccddeeff.png]]';
    const marketToken = '[[chat:mface:100:112233]]';
    const f = mount();
    try {
      type(f.editor(), '');
      const openEmoji = () =>
        act(() =>
          f.host.querySelector<HTMLButtonElement>('.composer-tools button[title="表情"]')!.click(),
        );
      openEmoji();
      act(() =>
        f.host.querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!.click(),
      );
      act(() => f.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(f.onSend).toHaveBeenLastCalledWith(favToken, undefined);
      expect(serializeComposer(f.editor())).toBe('');
      await act(async () => f.finish());

      // 桌面端直发后收起面板；再次打开用右键菜单强制插入输入框（即使草稿为空）
      openEmoji();
      act(() => {
        f.host
          .querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!
          .dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 16, clientY: 16 }),
          );
      });
      const insertItem = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((item) => item.textContent === '插入输入框');
      expect(insertItem).toBeDefined();
      act(() => insertItem!.click());
      expect(serializeComposer(f.editor())).toBe(favToken);
      expect(f.onSend).toHaveBeenCalledTimes(1);

      // 草稿已有内容时，单击收藏表情自动插入输入框混排而不是直接发送
      openEmoji();
      act(() => f.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(serializeComposer(f.editor())).toBe(`${favToken}${favToken}`);
      expect(f.onSend).toHaveBeenCalledTimes(1);

      // 右键「在气泡中发送」直接发送带换行的单表情，不清空已有草稿
      openEmoji();
      act(() => {
        f.host
          .querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!
          .dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 16, clientY: 16 }),
          );
      });
      const bubbleItem = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((item) => item.textContent === '在气泡中发送');
      expect(bubbleItem).toBeDefined();
      act(() => bubbleItem!.click());
      expect(f.onSend).toHaveBeenLastCalledWith(`${favToken}\n`, undefined);
      expect(serializeComposer(f.editor())).toBe(`${favToken}${favToken}`);
      await act(async () => f.finish());

      // 商城表情：空草稿单击直发，右键菜单可插入输入框
      type(f.editor(), '');
      openEmoji();
      act(() =>
        f.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="商城表情"]')!
          .click(),
      );
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-preview-card')!.click());
      act(() => f.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(f.onSend).toHaveBeenLastCalledWith(marketToken, undefined);
      await act(async () => f.finish());

      openEmoji();
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-preview-card')!.click());
      act(() => {
        f.host
          .querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!
          .dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 16, clientY: 16 }),
          );
      });
      const marketInsert = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((item) => item.textContent === '插入输入框');
      expect(marketInsert).toBeDefined();
      act(() => marketInsert!.click());
      expect(serializeComposer(f.editor())).toBe(marketToken);
    } finally {
      f.close();
    }
  });

  it('智能模式下输入框仅挂着引用消息或外部附件时，单击收藏与商城表情插入输入框而不直接发送', async () => {
    setClientPreferences({ stickerClickModeWide: 'smart' });
    const favToken = '[[chat:fav:personal::ori:aabbccddeeff.png]]';
    const marketToken = '[[chat:mface:100:112233]]';
    const f = mount();
    try {
      f.render({
        messages: [
          {
            id: 'quoted-emoji',
            conversationId: f.props.conversation.id,
            senderId: f.props.user.id,
            body: '被引用消息',
            msgSeq: '201',
            clientSeq: '9',
            createdAt: '2026-10-18T12:00:00Z',
          },
        ],
      });
      type(f.editor(), '');
      act(() =>
        f.host
          .querySelector('[data-message-id="quoted-emoji"] .message-bubble')!
          .dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }),
          ),
      );
      act(() => document.querySelector<HTMLButtonElement>('[aria-label="引用"]')!.click());
      expect(f.host.querySelector('.composer-quote-slot')).not.toBeNull();

      const openEmoji = () =>
        act(() =>
          f.host.querySelector<HTMLButtonElement>('.composer-tools button[title="表情"]')!.click(),
        );
      openEmoji();
      act(() =>
        f.host.querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!.click(),
      );
      act(() => f.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(f.onSend).not.toHaveBeenCalled();
      expect(serializeComposer(f.editor())).toBe(favToken);
      expect(f.host.querySelector('.composer-quote-slot')).not.toBeNull();

      // 清空正文仍保留引用时，单击商城表情同样插入输入框而不直发
      type(f.editor(), '');
      openEmoji();
      act(() =>
        f.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="商城表情"]')!
          .click(),
      );
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-preview-card')!.click());
      act(() => f.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(f.onSend).not.toHaveBeenCalled();
      expect(serializeComposer(f.editor())).toBe(marketToken);
      expect(f.host.querySelector('.composer-quote-slot')).not.toBeNull();

      // 移除引用并存在外部附件时，单击收藏表情同样只插入输入框
      act(() => f.host.querySelector<HTMLButtonElement>('.composer-quote-slot button')!.click());
      type(f.editor(), '');
      f.render({ hasExternalAttachments: true });
      openEmoji();
      act(() =>
        f.host.querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!.click(),
      );
      act(() => f.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(f.onSend).not.toHaveBeenCalled();
      expect(serializeComposer(f.editor())).toBe(favToken);
    } finally {
      f.close();
    }
  });

  it('收藏与商城表情点击行为按宽屏与窄屏布局分别遵循各自设置', async () => {
    const favToken = '[[chat:fav:personal::ori:aabbccddeeff.png]]';
    const marketToken = '[[chat:mface:100:112233]]';
    const setModes = (modes: {
      stickerClickModeWide?: StickerClickMode;
      stickerClickModeNarrow?: StickerClickMode;
    }) => setClientPreferences(modes);

    // 宽屏默认（insert）：空草稿单击收藏与商城表情均插入输入框而不直接发送
    const wide = mount();
    try {
      const openEmoji = () =>
        act(() =>
          wide.host
            .querySelector<HTMLButtonElement>('.composer-tools button[title="表情"]')!
            .click(),
        );
      type(wide.editor(), '');
      openEmoji();
      act(() =>
        wide.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!
          .click(),
      );
      act(() => wide.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(wide.onSend).not.toHaveBeenCalled();
      expect(serializeComposer(wide.editor())).toBe(favToken);

      type(wide.editor(), '');
      openEmoji();
      act(() =>
        wide.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="商城表情"]')!
          .click(),
      );
      act(() => wide.host.querySelector<HTMLButtonElement>('.composer-preview-card')!.click());
      act(() => wide.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(wide.onSend).not.toHaveBeenCalled();
      expect(serializeComposer(wide.editor())).toBe(marketToken);

      // 宽屏改为直接发送：有文字草稿时仍直接发送并保留草稿正文
      setModes({ stickerClickModeWide: 'send' });
      type(wide.editor(), '保留草稿');
      openEmoji();
      act(() =>
        wide.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!
          .click(),
      );
      act(() => wide.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(wide.onSend).toHaveBeenLastCalledWith(favToken, undefined);
      expect(serializeComposer(wide.editor())).toBe('保留草稿');
      await act(async () => wide.finish());
    } finally {
      wide.close();
    }

    // 窄屏默认（send）：即使输入框已有草稿，单击收藏与商城表情均直接发送且保留草稿
    setClientPreferences({});
    stubNarrowViewport();
    const narrow = mount();
    try {
      const openEmoji = () =>
        act(() =>
          narrow.host
            .querySelector<HTMLButtonElement>('.composer-tools button[title="表情"]')!
            .click(),
        );
      type(narrow.editor(), '手机草稿');
      openEmoji();
      act(() =>
        narrow.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!
          .click(),
      );
      act(() => narrow.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(narrow.onSend).toHaveBeenLastCalledWith(favToken, undefined);
      expect(serializeComposer(narrow.editor())).toBe('手机草稿');
      await act(async () => narrow.finish());

      act(() =>
        narrow.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="商城表情"]')!
          .click(),
      );
      act(() => narrow.host.querySelector<HTMLButtonElement>('.composer-preview-card')!.click());
      act(() => narrow.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(narrow.onSend).toHaveBeenLastCalledWith(marketToken, undefined);
      expect(serializeComposer(narrow.editor())).toBe('手机草稿');
      await act(async () => narrow.finish());

      // 窄屏改为插入输入框：空草稿单击也只插入不发送
      setModes({ stickerClickModeNarrow: 'insert' });
      type(narrow.editor(), '');
      act(() =>
        narrow.host
          .querySelector<HTMLButtonElement>('.emoji-tabs button[aria-label="收藏"]')!
          .click(),
      );
      const callsBefore = narrow.onSend.mock.calls.length;
      act(() => narrow.host.querySelector<HTMLButtonElement>('.emoji-panel .emoji-cell')!.click());
      expect(narrow.onSend).toHaveBeenCalledTimes(callsBefore);
      expect(serializeComposer(narrow.editor())).toBe(favToken);
    } finally {
      narrow.close();
    }
  });
});
