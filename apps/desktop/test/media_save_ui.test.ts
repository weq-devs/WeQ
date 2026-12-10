import { act, createElement as h, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeElement, ElementType } from '@weq/codec';
import { toRenderElements, type ExportSavePolicy } from '@weq/service';
import { MediaSourceSave } from '../src/renderer/src/components/MediaSaveControls';
import { useMediaSave } from '../src/renderer/src/components/MediaSaveControls.shared';
import { TransferActivityProvider } from '../src/renderer/src/components/TransferActivityProvider';
import { mediaTransferTarget, type ActiveTransfer } from '../src/shared/transfer_progress';
import { QqFile, QqVoice } from '../src/renderer/src/components/QqMedia';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';
import { GroupFileDialog } from '../src/renderer/src/components/GroupFileDialog';
import { MediaPreviewHost } from '../src/renderer/src/components/mediaPreviewStore';
import { openMediaPreview } from '../src/renderer/src/components/mediaPreviewStore.shared';

import {
  FlatMediaExplorer,
  MonthMediaExplorer,
} from '../src/renderer/src/views/cache/MediaResourceExplorers';
import { localMediaUrl } from '../src/renderer/src/lib/resourceUrl';
import { MessageContextMenu } from '../src/renderer/src/im-template/template/messageContextMenu';
import { createTemplateDemoData } from './support/templateDemoData';
import { useViewState } from '../src/renderer/src/state/view';
import { makeSolidPng } from '@weqbot/protocol';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const state = vi.hoisted(() => ({
  web: false,
  remote: false,
  configId: 'source-a',
  model: '',
  prepare: vi.fn(
    async (_intent?: ExportSavePolicy, _output?: unknown): Promise<ExportSavePolicy | null> => ({
      mode: 'before',
      directory: 'selected',
    }),
  ),
  save: vi.fn(async (_input: unknown): Promise<string | null> => 'media-task'),
  exportFiles: vi.fn(async (_input: unknown) => 'group-files-task'),
  receipt: vi.fn(
    async (_input: unknown): Promise<{ id?: string; status: string; error?: string }> => ({
      status: 'completed',
    }),
  ),
  archive: vi.fn(async (_input: unknown) => ({ changed: 1 })),
  download: vi.fn(
    async (_input: unknown): Promise<{ url: string } | null> => ({ url: '/_download/fixture' }),
  ),
  cancel: vi.fn(async (_input: unknown) => true),
  resume: vi.fn(async (_input: unknown) => true),
  background: vi.fn(async (_input: unknown) => true),
  openSaved: vi.fn(async (_input: unknown) => true),
  toast: vi.fn(),
  accepted: vi.fn(),
  open: vi.fn(),
  locations: [] as { kind: 'local' | 'cache'; key: string; available: boolean }[],
  groupFileLocations: [] as { fileId: string; key: string; available: boolean }[],
  locationsFetching: false,
  localMessageId: '',
  refetchLocations: vi.fn(async () => {}),
  refetchGroupLocations: vi.fn(async () => {}),
  transferListeners: new Set<(value: ActiveTransfer[]) => void>(),
  openMessageFile: vi.fn(async (_input: unknown) => false),
  openGroupFile: vi.fn(async (_input: unknown) => true),
  transcribe: vi.fn(),
  cacheEntries: [] as unknown[],
  files: vi.fn(async (_input: unknown) => ({
    targetDirectory: '/',
    folders: [],
    files: [
      {
        fileId: 'file-a',
        fileName: 'report.txt',
        fileSize: 1,
        uploadedTime: 0,
        uploaderName: '',
        busId: 7,
      },
    ],
  })),
}));
vi.mock('../src/renderer/src/lib/taskNotifications', () => ({
  rememberTaskCreated: state.accepted,
}));
// 只替换缓存分页的数据边界，卡片、灯箱与公共保存控件走真实组件。
vi.mock('../src/renderer/src/views/cache/CacheShared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/views/cache/CacheShared')>()),
  useCursorPaged: () => ({
    entries: state.cacheEntries,
    loading: false,
    error: null,
    done: true,
    sentinelRef: { current: null },
  }),
}));
vi.mock('../src/renderer/src/views/cache/CacheShared.shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/views/cache/CacheShared.shared')>()),
  useCursorPaged: () => ({
    entries: state.cacheEntries,
    loading: false,
    error: null,
    done: true,
    sentinelRef: { current: null },
  }),
}));
vi.mock('../src/renderer/src/lib/target', () => ({
  get IS_WEB() {
    return state.web;
  },
  get IS_ELECTRON() {
    return !state.web;
  },
}));
vi.mock('../src/renderer/src/lib/target.shared', () => ({
  get IS_WEB() {
    return state.web;
  },
  get IS_ELECTRON() {
    return !state.web;
  },
}));
vi.mock('../src/renderer/src/lib/remoteClient', () => ({
  useRemoteClient: () => state.remote,
  isRemoteClient: () => state.remote,
}));
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => {
    const configId = state.configId;
    return {
      binding: { expectedAccountUin: '10001', expectedAccountConfigId: configId },
      settings: { isLoading: false },
      policy: { mode: 'preset', directory: '/saved' },
      prepareSave: state.prepare,
      isCurrent: () => configId === state.configId,
    };
  },
}));
vi.mock('../src/renderer/src/components/Toast', () => ({
  useToast: () => state.toast,
  useToastApi: () => ({ push: state.toast }),
}));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToast: () => state.toast,
  useToastApi: () => ({ push: state.toast }),
}));
vi.mock('../src/renderer/src/hooks/useVoiceTranscription', () => ({
  useVoiceTranscription: () => ({
    available: Boolean(state.model),
    busy: false,
    run: state.transcribe,
  }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    taskArchive: { change: { mutate: state.archive } },
    account: {
      listGroupFiles: { query: state.files },
      startGroupFileExport: { mutate: state.exportFiles },
      mediaSave: {
        resume: { mutate: state.resume },
        save: { mutate: state.save },
        cancel: { mutate: state.cancel },
        background: { mutate: state.background },
      },
      openSavedExportOutput: { mutate: state.openSaved },
      transfers: {
        watch: {
          subscribe: (_: unknown, handlers: { onData: (value: ActiveTransfer[]) => void }) => {
            state.transferListeners.add(handlers.onData);
            return { unsubscribe: () => state.transferListeners.delete(handlers.onData) };
          },
        },
      },
      getExportOutputReceipt: { query: state.receipt },
      exportTaskDownload: { mutate: state.download },
      mediaResource: {
        openMessageFile: { mutate: state.openMessageFile },
        openGroupFile: { mutate: state.openGroupFile },
      },
      fileResource: { download: { open: { mutate: state.open } } },
    },
  },
  trpc: {
    useUtils: () => ({}),
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { voiceTranscribe: { modelId: state.model } } }) },
    },
    account: {
      getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: state.configId } }) },
      getGroupAlbumAccessState: {
        useQuery: () => ({
          data: {
            qqOnline: true,
            attachEnabled: true,
            hasA2: true,
            hasD2: true,
            hasD2Key: true,
            hasGuid: true,
            ssoReady: true,
            source: {
              expectedAccountUin: '10001',
              expectedAccountConfigId: state.configId,
            },
          },
        }),
      },
      qqActions: {
        fileSummary: { useQuery: () => ({ data: undefined }) },
        folders: { useQuery: () => ({ data: undefined }) },
        groupPermissions: { useQuery: () => ({ data: { canManage: true, selfUin: '10001' } }) },
      },
      listGroupFiles: {
        useQuery: (input: {
          groupCode: string;
          folderId: string;
          expectedAccountConfigId?: string;
        }) => {
          const [data, setData] = useState<Awaited<ReturnType<typeof state.files>>>();
          const key = JSON.stringify(input);
          useEffect(() => {
            let current = true;
            void state.files(JSON.parse(key)).then((value) => {
              if (current) setData(value);
            });
            return () => {
              current = false;
            };
          }, [key]);
          return {
            data,
            isFetching: !data,
            refetch: async () => ({ data: await state.files(input), error: null }),
          };
        },
      },
      ocrCacheLookup: { useQuery: () => ({ data: undefined }) },
      ocrChatImage: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      fileResource: { download: { open: { useMutation: () => ({ mutate: state.open }) } } },
      mediaResource: {
        groupFileLocations: {
          useQuery: () => ({
            data: state.groupFileLocations,
            isFetched: true,
            refetch: state.refetchGroupLocations,
          }),
        },
        messageLocations: {
          useQuery: ({ target }: { target: { msgId: string } }) => ({
            data:
              !state.localMessageId || target.msgId === state.localMessageId ? state.locations : [],
            isFetched: true,
            isFetching: state.locationsFetching,
            refetch: state.refetchLocations,
          }),
        },
      },
      transcribeVoice: { useMutation: () => ({ mutateAsync: state.transcribe, isLoading: false }) },
    },
  },
}));
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useViewState.setState({ openedUin: '10001' });
  state.web = false;
  state.remote = false;
  state.configId = 'source-a';
  state.model = '';
  state.cacheEntries = [];
  state.prepare.mockReset().mockResolvedValue({ mode: 'before', directory: 'selected' });
  state.save.mockReset().mockResolvedValue('media-task');
  state.exportFiles.mockClear();
  state.receipt.mockReset().mockResolvedValue({ status: 'completed', error: undefined });
  state.archive.mockClear();
  state.download.mockClear();
  state.cancel.mockClear();
  state.resume.mockClear();
  state.background.mockClear();
  state.openSaved.mockClear();
  state.toast.mockClear();
  state.accepted.mockClear();
  state.open.mockClear();
  state.locations = [];
  state.groupFileLocations = [];
  state.locationsFetching = false;
  state.localMessageId = '';
  state.refetchLocations.mockReset();
  state.refetchGroupLocations.mockReset();
  state.transferListeners.clear();
  state.openMessageFile.mockReset().mockResolvedValue(false);
  state.openGroupFile.mockReset().mockResolvedValue(true);
  state.transcribe.mockClear();
});
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'electron');
  useViewState.setState({ openedUin: null });
});
async function mount(
  element: ReactNode = h(MediaSourceSave, {
    source: { kind: 'url', url: 'weq-media://pic?name=photo.jpg', name: 'photo.jpg' },
    className: 'fixture-save',
    label: '保存图片',
  }),
) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (next = element) =>
    act(async () =>
      root.render(
        h(
          TransferActivityProvider,
          {
            binding: { expectedAccountUin: '10001', expectedAccountConfigId: state.configId },
          },
          next,
        ),
      ),
    );
  await render();
  const close = () => {
    act(() => root.unmount());
    host.remove();
  };
  cleanup.push(close);
  return {
    host,
    render,
    close: () => {
      cleanup.splice(cleanup.indexOf(close), 1);
      close();
    },
  };
}
async function click(host: HTMLElement, label: string) {
  await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
}
function BrowserDownloadHarness() {
  const save = useMediaSave();
  return h(
    'div',
    null,
    h('button', {
      'aria-label': '保存图片到浏览器',
      onClick: () =>
        void save.run({ kind: 'url', url: 'weq-media://pic?name=photo.jpg', name: 'photo.jpg' }),
    }),
    h('button', { 'aria-label': '停止本次下载', onClick: () => void save.cancel() }),
  );
}
function capture(node: HTMLElement, name: string) {
  const directory = process.env.WEQ_MEDIA_SAVE_LAYOUT;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  const clone = node.cloneNode(true) as HTMLElement;
  for (const image of clone.querySelectorAll<HTMLImageElement>('img')) {
    const url = new URL(image.getAttribute('src') || '/', 'https://synthetic.invalid');
    image.src =
      url.protocol === 'weq-asset:' && url.hostname === 'fileicon'
        ? `/@fs${resolve('../../resources/fileicon', decodeURIComponent(url.pathname.slice(1)))}`
        : `data:image/png;base64,${Buffer.from(makeSolidPng(320, 180, [25, 125, 145])).toString('base64')}`;
  }
  const styles = [
    'styles/index.css',
    'styles/group-media.css',
    'styles/workspace-surfaces.css',
    'styles/page-chrome.css',
    'im-template/styles/chat.css',
    'im-template/styles/emoji.css',
    'styles/lightbox-actions.css',
    'styles/conversation-actions.css',
    'styles/export-save-actions.css',
    'styles/media-save.css',
    'styles/transfer-progress.css',
  ]
    .map((file) => `<link rel="stylesheet" href="/@fs${resolve('src/renderer/src', file)}">`)
    .join('');
  writeFileSync(
    resolve(directory, name),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${styles}<style>html,body{margin:0;height:100%;font-family:system-ui;background:var(--background);color:var(--foreground)}*,*::before,*::after{box-sizing:border-box}.qa-chat{display:grid;gap:24px;padding:16px;max-width:380px}.qa-chat .weq-lightbox-actions{width:max-content}</style><body>${clone.outerHTML}</body></html>`,
  );
}
it('预览保存沿用公共偏好，在原页展示成品而不创建全局提示', async () => {
  const view = await mount();
  await click(view.host, '保存图片');
  expect(state.save).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    source: { kind: 'url', url: 'weq-media://pic?name=photo.jpg', name: 'photo.jpg' },
    savePolicy: { mode: 'preset', directory: '/saved' },
    foreground: true,
  });
  expect(state.prepare).not.toHaveBeenCalled();
  expect(state.download).not.toHaveBeenCalled();
  expect(state.accepted).not.toHaveBeenCalled();
  await click(view.host, '打开已保存文件');
  expect(state.openSaved).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    taskId: 'media-task',
  });
  expect(state.toast).not.toHaveBeenCalled();
});
it('关闭预览时自动将同一个未完成文件交给任务列表', async () => {
  state.receipt.mockResolvedValueOnce({ status: 'running', error: undefined });
  const view = await mount();
  await click(view.host, '保存图片');
  expect(state.accepted).not.toHaveBeenCalled();
  view.close();
  await vi.waitFor(() => {
    expect(state.background).toHaveBeenCalledOnce();
    expect(state.background).toHaveBeenCalledWith({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      taskId: 'media-task',
      unfinishedOnly: true,
    });
  });
  expect(state.save).toHaveBeenCalledOnce();
});
it.each([false, true])('Web 和 Remote 原位另存直接交给当前设备（remote=%s）', async (remote) => {
  state.web = true;
  state.remote = remote;
  state.receipt.mockResolvedValue({ id: 'media-task', status: 'completed' });
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const view = await mount();
  expect(view.host.querySelectorAll('button')).toHaveLength(1);
  await click(view.host, '保存图片');
  expect(state.prepare).not.toHaveBeenCalled();
  expect(state.save).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    source: { kind: 'url', url: 'weq-media://pic?name=photo.jpg', name: 'photo.jpg' },
    foreground: true,
    browserOutput: true,
  });
  expect(state.download).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    taskId: 'media-task',
  });
  expect(anchor).toHaveBeenCalledOnce();
  expect(state.archive).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    action: 'deliver',
    tasks: [{ id: 'export:media-task', result: 'completed::' }],
  });
});

it.each([false, true])('网页文件卡可把电脑缓存下载到当前设备（remote=%s）', async (remote) => {
  state.web = true;
  state.remote = remote;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const view = await mount(
    h(QqFile, {
      data: { fileName: 'report.txt', localPath: '/cached/report.txt' },
      sendTimeMs: 1,
      msgId: '',
      conv: '123',
    }),
  );
  await act(async () => view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')!.click());
  expect(state.open).not.toHaveBeenCalled();
  expect(state.save.mock.calls[0]![0]).toMatchObject({
    source: { kind: 'url', name: 'report.txt' },
  });
  expect(state.download).toHaveBeenCalledOnce();
});

it('QQ 传输失败的文件显示原文，并保留保存入口', async () => {
  state.web = true;
  const transferErrorText = '对方取消了文件传输';
  const elements = toRenderElements([
    decodeElement({
      elementType: ElementType.FILE,
      fileName: 'report.mov',
      fileSize: 1024,
      transferErrorText,
    }),
  ]);
  const view = await mount(h(QqMessageContent, { elements, sendTimeMs: 1, msgId: '123' }));
  expect(view.host.textContent).toContain(transferErrorText);
  expect(view.host.querySelector<HTMLButtonElement>('[aria-label="保存文件"]')?.disabled).toBe(
    false,
  );
});
it('单按钮保存取消，不修改偏好、不退出控件或清理原资源', async () => {
  const view = await mount();
  state.save.mockResolvedValueOnce(null);
  expect(view.host.querySelectorAll('button')).toHaveLength(1);
  await click(view.host, '保存图片');
  expect(state.save.mock.calls[0]![0]).toMatchObject({
    savePolicy: { mode: 'preset', directory: '/saved' },
  });
  expect(view.host.querySelector('[aria-label="保存图片"]')).not.toBeNull();
  expect(state.toast).not.toHaveBeenCalled();
});
it('Web 成品还没交给浏览器时关预览，任务列表仍可取回', async () => {
  state.web = true;
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const link = Promise.withResolvers<{ url: string }>();
  state.download.mockReturnValueOnce(link.promise);
  const view = await mount();
  await click(view.host, '保存图片');
  expect(state.download).toHaveBeenCalledOnce();
  view.close();
  await act(async () => link.resolve({ url: '/_download/fixture' }));
  expect(anchor).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(state.background).toHaveBeenCalledWith({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      taskId: 'media-task',
      unfinishedOnly: false,
    }),
  );
});
it('浏览器下载等待可停止，不再触发下载链接，已生成结果不删除', async () => {
  state.web = true;
  state.receipt.mockResolvedValueOnce({ status: 'running', error: undefined });
  const view = await mount(h(BrowserDownloadHarness));
  await click(view.host, '保存图片到浏览器');
  await vi.waitFor(() => expect(state.receipt).toHaveBeenCalledOnce());
  await click(view.host, '停止本次下载');
  expect(state.cancel).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    taskId: 'media-task',
  });
  expect(state.download).not.toHaveBeenCalled();
});
it('任务创建期间关闭界面，不让迟到回执触发浏览器下载，也不删除任务结果', async () => {
  state.web = true;
  let release!: (id: string) => void;
  state.save.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const view = await mount(h(BrowserDownloadHarness));
  await click(view.host, '保存图片到浏览器');
  view.close();
  await act(async () => release('late-task'));
  expect(state.download).not.toHaveBeenCalled();
  expect(state.cancel).not.toHaveBeenCalled();
});
it('同号来源变化后不把旧保存回执反馈给新来源', async () => {
  const view = await mount();
  state.save.mockImplementationOnce(async () => {
    state.configId = 'source-b';
    return 'old-task';
  });
  await click(view.host, '保存图片');
  expect(state.toast).not.toHaveBeenCalled();
  expect(state.download).not.toHaveBeenCalled();
});
it('发送中的桌面文件携带非数字乐观 msgId 时，点击直接打开本地原文件', async () => {
  state.open.mockResolvedValueOnce({ ok: true });
  const view = await mount(
    h(QqFile, {
      data: { fileName: 'report.pdf', fileSize: 2048, localPath: '/tmp/report.pdf' },
      sendTimeMs: 1,
      msgId: 'optimistic-msg-1',
      conv: '123',
    }),
  );
  const button = view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')!;
  expect(button.title).toBe('打开文件（本机）');
  expect(view.host.querySelector('[aria-label="保存文件"]')).toBeNull();
  await act(async () => button.click());
  expect(state.open).toHaveBeenCalledWith({ path: '/tmp/report.pdf' });
  expect(state.openMessageFile).not.toHaveBeenCalled();
  expect(state.save).not.toHaveBeenCalled();
  expect(view.host.textContent).not.toContain('文件定位信息不足');
});
it('已入库文件消息即使带有 localPath，仍按消息定位打开而不直读任意路径', async () => {
  state.locations = [{ kind: 'local', key: 'output', available: true }];
  state.openMessageFile.mockResolvedValueOnce(true);
  const view = await mount(
    h(QqFile, {
      data: { fileName: 'report.txt', fileToken: 'token', localPath: '/tmp/untrusted.txt' },
      sendTimeMs: 1,
      msgId: '41',
      conv: '123',
    }),
  );
  await act(async () => view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')!.click());
  expect(state.open).not.toHaveBeenCalled();
  expect(state.openMessageFile).toHaveBeenCalledOnce();
});
it.each([false, true])(
  '发送中的网页文件直接下载本地 Blob，不依赖已入库 msgId（remote=%s）',
  async (remote) => {
    state.web = true;
    state.remote = remote;
    let clicked: { href: string; download: string } | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked = { href: this.getAttribute('href') ?? '', download: this.download };
    });
    const view = await mount(
      h(QqFile, {
        data: {
          fileName: 'report.pdf',
          fileSize: 2048,
          localPreviewUrl: 'blob:http://weq.local/file-1',
        },
        sendTimeMs: 1,
        msgId: 'optimistic-msg-2',
        conv: '123',
      }),
    );
    await act(async () =>
      view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')!.click(),
    );
    expect(clicked).toEqual({ href: 'blob:http://weq.local/file-1', download: 'report.pdf' });
    expect(state.open).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
    expect(view.host.textContent).not.toContain('文件定位信息不足');
  },
);
it('转发中的文件卡片沿用来源消息定位，发送期间即可打开', async () => {
  state.locations = [{ kind: 'local', key: 'source', available: true }];
  state.openMessageFile.mockResolvedValueOnce(true);
  const view = await mount(
    h(QqFile, {
      data: {
        fileName: 'report.txt',
        fileSize: 1024,
        fileToken: 'token',
        chatFile: {
          kind: 'chat-file',
          msgId: '41',
          conv: 'source-conv',
          name: 'report.txt',
          token: 'token',
        },
      },
      sendTimeMs: 1,
      msgId: 'optimistic-file-1',
      conv: 'target-conv',
    }),
  );
  await act(async () => view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')!.click());
  expect(state.openMessageFile).toHaveBeenCalledWith(
    expect.objectContaining({
      target: expect.objectContaining({ msgId: '41', conv: 'source-conv', token: 'token' }),
      location: state.locations[0],
    }),
  );
  expect(state.save).not.toHaveBeenCalled();
});
it('有本地记录时文件卡片直接打开，不显示下载按钮', async () => {
  state.locations = [{ kind: 'local', key: 'output', available: true }];
  state.openMessageFile.mockResolvedValue(true);
  const view = await mount(
    h(QqFile, {
      data: { fileName: 'report.txt', fileToken: 'token' },
      sendTimeMs: 1,
      msgId: '41',
      conv: '123',
    }),
  );
  expect(view.host.querySelector('[aria-label="保存文件"]')).toBeNull();
  await act(async () => view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')!.click());
  expect(state.openMessageFile).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedAccountConfigId: 'source-a',
      target: expect.objectContaining({ msgId: '41', token: 'token' }),
      location: state.locations[0],
    }),
  );
  expect(state.save).not.toHaveBeenCalled();
});
it('没有本地记录的文件卡片仍走公共保存策略', async () => {
  const view = await mount(
    h(QqFile, {
      data: { fileName: 'report.txt', fileToken: 'token' },
      sendTimeMs: 1,
      msgId: '41',
      conv: '123',
    }),
  );
  await click(view.host, '保存文件');
  expect(state.save.mock.calls[0]![0]).toMatchObject({
    source: { kind: 'chat-file', msgId: '41', token: 'token', conv: '123', name: 'report.txt' },
    foreground: true,
  });
  expect(view.host.querySelector('.qq-media-file-open button')).toBeNull();
  expect(view.host.querySelector('.qq-media-file-name')?.getAttribute('title')).toBe('report.txt');
});
it('聊天文件下载暂停后在原卡片继续，完成后保留任务回执', async () => {
  state.receipt.mockResolvedValueOnce({ status: 'paused', error: undefined });
  const view = await mount(
    h(QqFile, {
      data: { fileName: 'report.txt', fileToken: 'token' },
      sendTimeMs: 1,
      msgId: '41',
      conv: '123',
    }),
  );
  await click(view.host, '保存文件');
  expect(view.host.textContent).toContain('下载已暂停');
  await click(view.host, '继续下载');
  expect(state.resume).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    taskId: 'media-task',
  });
  view.close();
  expect(state.accepted).not.toHaveBeenCalled();
  expect(state.background.mock.calls).toEqual([
    [
      {
        expectedAccountUin: '10001',
        expectedAccountConfigId: 'source-a',
        taskId: 'media-task',
      },
    ],
  ]);
});
it('文件任务受理及进度结束后保持原位反馈，相邻同名文件不受进度或位置刷新影响', async () => {
  const receipt = Promise.withResolvers<Awaited<ReturnType<typeof state.receipt>>>();
  const location = Promise.withResolvers<void>();
  state.receipt.mockReturnValueOnce(receipt.promise);
  state.refetchLocations.mockReturnValueOnce(location.promise);
  const name = '同名文件用于验证相邻卡片尺寸不受影响.txt';
  const view = await mount(
    h(
      'section',
      { className: 'qa-chat' },
      ['41', '42'].map((msgId) =>
        h(
          'div',
          { key: msgId, 'data-message': msgId },
          h(QqFile, {
            data: { fileName: name, fileToken: 'token', fileSize: 200 },
            sendTimeMs: 1,
            msgId,
            conv: '123',
          }),
        ),
      ),
    ),
  );
  const card = view.host.querySelector<HTMLElement>('[data-message="41"]')!;
  const neighbor = view.host.querySelector<HTMLElement>('[data-message="42"]')!;
  const progress = () => card.querySelector('[role="progressbar"]');
  const neighborSave = neighbor.querySelector<HTMLButtonElement>('[aria-label="保存文件"]');
  expect(neighborSave?.disabled).toBe(false);
  capture(view.host, 'file-download-idle.html');

  await click(card, '保存文件');
  expect(state.accepted).not.toHaveBeenCalled();
  expect(progress()).not.toBeNull();
  capture(view.host, 'file-download-accepted.html');
  const target = mediaTransferTarget({
    kind: 'chat-file',
    msgId: '41',
    conv: '123',
    token: 'token',
    name,
  });
  const publish = (entries: ActiveTransfer[]) =>
    act(() => {
      for (const listener of state.transferListeners) listener(entries);
    });
  publish([
    {
      id: 'media-task',
      target,
      direction: 'download',
      phase: 'download',
      received: 50,
      total: 200,
    },
  ]);
  expect(progress()?.getAttribute('aria-valuenow')).toBe('25');
  expect(neighbor.querySelector('[role="progressbar"]')).toBeNull();
  capture(view.host, 'file-download-progress.html');

  state.locationsFetching = true;
  await view.render();
  expect(neighborSave?.isConnected && !neighborSave.disabled).toBe(true);
  publish([]);
  expect(progress()).not.toBeNull();
  await act(async () => receipt.resolve({ status: 'completed', error: undefined }));
  expect(state.refetchLocations).toHaveBeenCalledOnce();
  expect(progress()).not.toBeNull();
  capture(view.host, 'file-download-refresh.html');

  state.localMessageId = '41';
  state.locations = [{ kind: 'cache', key: 'output', available: true }];
  await act(async () => location.resolve());
  expect(progress()).toBeNull();
  expect(card.querySelector('[aria-label="保存文件"]')).toBeNull();
  expect(neighborSave?.isConnected && !neighborSave.disabled).toBe(true);
  capture(view.host, 'file-download-completed.html');
});
it.each([200, undefined])(
  '活动下载在文件卡片显示圆环，已知总大小 %s 才显示百分比',
  async (total) => {
    const view = await mount(
      h(QqFile, {
        data: { fileName: 'report.txt', fileToken: 'token' },
        sendTimeMs: 1,
        msgId: '41',
        conv: '123',
      }),
    );
    const target = mediaTransferTarget({
      kind: 'chat-file',
      msgId: '41',
      conv: '123',
      token: 'token',
      name: 'report.txt',
    });
    act(() => {
      for (const publish of state.transferListeners)
        publish([
          { id: 'download', target, direction: 'download', phase: 'download', received: 50, total },
        ]);
    });
    const ring = view.host.querySelector('[role="progressbar"]');
    expect(ring).not.toBeNull();
    expect(ring?.getAttribute('aria-valuenow')).toBe(total ? '25' : null);
    expect(view.host.querySelector('[aria-label="保存文件"]')).toBeNull();
    expect(view.host.querySelector<HTMLButtonElement>('.qq-media-file-open')?.disabled).toBe(true);
    act(() => {
      for (const publish of state.transferListeners) publish([]);
    });
    expect(view.host.querySelector('[role="progressbar"]')).toBeNull();
  },
);
it('语音消息不显示保存按钮，也不自动保存、播放或转写', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const view = await mount(
    h(QqVoice, {
      data: { fileName: 'voice.amr', fileToken: 'token' },
      sendTimeMs: 1,
      msgId: '42',
      mediaMsgId: '41',
      conv: '123',
      fwd: { fwdMsgId: '42', fwdKind: 'group' },
    }),
  );
  expect(view.host.querySelector('[aria-label="保存语音"]')).toBeNull();
  expect(view.host.querySelector('[aria-label="播放语音"]')).not.toBeNull();
  expect(state.save).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  expect(state.transcribe).not.toHaveBeenCalled();
});
it('群文件列表对已保存过的文件直接提供打开入口，不重复触发下载', async () => {
  state.groupFileLocations = [{ fileId: 'file-a', key: 'saved-key-a', available: true }];
  const view = await mount(
    h(GroupFileDialog, { groupCode: '123', groupName: '合成群', onClose: vi.fn() }),
  );
  await click(view.host, '打开已保存文件');
  expect(state.openGroupFile).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedAccountConfigId: 'source-a',
      groupCode: '123',
      fileId: 'file-a',
      fileName: 'report.txt',
      key: 'saved-key-a',
    }),
  );
  expect(state.save).not.toHaveBeenCalled();
});
it('群文件列表单个保存固定文件身份，不交给未经保存策略的直接链接', async () => {
  const view = await mount(
    h(GroupFileDialog, { groupCode: '123', groupName: '合成群', onClose: vi.fn() }),
  );
  await click(view.host, '保存 report.txt');
  expect(state.save.mock.calls[0]![0]).toMatchObject({
    source: {
      kind: 'group-file',
      groupCode: '123',
      fileId: 'file-a',
      fileName: 'report.txt',
      busId: 7,
    },
    savePolicy: { mode: 'preset', directory: '/saved' },
  });
});
it('群文件只勾选一个文件时仍走原位单件保存，批量导出保持独立', async () => {
  const view = await mount(
    h(GroupFileDialog, { groupCode: '123', groupName: '合成群', onClose: vi.fn() }),
  );
  act(() => view.host.querySelector<HTMLInputElement>('[aria-label="选择当前可见项目"]')!.click());
  await click(view.host, '保存所选项目');
  expect(state.save).toHaveBeenCalledWith(
    expect.objectContaining({
      foreground: true,
      source: expect.objectContaining({ fileId: 'file-a' }),
    }),
  );
  expect(state.exportFiles).not.toHaveBeenCalled();
  expect(view.host.querySelector('[aria-label="打开已保存文件"]')).not.toBeNull();
});
it('独立 Web 窗口的同源绝对媒体地址还原成已有挂载路径', async () => {
  state.web = true;
  const url = new URL('/_media/pic?name=photo.jpg', window.location.href).href;
  const view = await mount(
    h(MediaSourceSave, {
      source: { kind: 'url', url },
      className: 'fixture-save',
      label: '保存图片',
    }),
  );
  await click(view.host, '保存图片');
  expect(state.save.mock.calls[0]![0]).toMatchObject({
    source: { kind: 'url', url: '/_media/pic?name=photo.jpg' },
  });
});
it.each([false, true])('图片菜单用同一个另存为动作并保留消息身份（web=%s）', async (web) => {
  state.web = web;
  const message = createTemplateDemoData().messages[0]!,
    download = vi.fn();
  await mount(
    h(MessageContextMenu, {
      state: { message, x: 10, y: 10, downloadUrl: 'weq-media://pic?name=photo.jpg' },
      onCopy: vi.fn(),
      onDownloadImage: download,
    }),
  );
  const action = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.message-context-menu button')].find(
      (button) => button.textContent === name,
    )!;
  act(() => action('另存为').click());
  expect(action('另存到…')).toBeUndefined();
  expect(action('先生成，稍后保存')).toBeUndefined();
  expect(download.mock.calls).toEqual([['weq-media://pic?name=photo.jpg', message]]);
});
it('图片灯箱选择器取消后仍保留原图和缩放状态，不关闭浏览', async () => {
  state.save.mockResolvedValueOnce(null);
  await mount(h(MediaPreviewHost));
  await act(async () =>
    openMediaPreview({
      items: [
        {
          key: 'weq-media://pic?name=photo.jpg',
          kind: 'image',
          src: 'weq-media://pic?name=photo.jpg',
          title: 'photo.jpg',
        },
      ],
    }),
  );
  try {
    await vi.waitFor(async () => {
      await act(async () => Promise.resolve());
      expect(document.querySelector('.weq-lightbox-frame')).not.toBeNull();
    });
    const frame = document.querySelector<HTMLElement>('.weq-lightbox-frame')!;
    act(() =>
      frame.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -120,
          clientX: 10,
          clientY: 10,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const transform = frame.style.transform;
    const button = document.querySelector<HTMLButtonElement>('[aria-label="保存图片"]')!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      button.click();
    });
    expect(document.querySelector('.weq-lightbox-frame')).toBe(frame);
    expect(frame.style.transform).toBe(transform);
    expect(document.querySelector<HTMLImageElement>('.weq-lightbox-image')?.src).toBe(
      'weq-media://pic?name=photo.jpg&intent=interactive',
    );
    expect(state.toast).not.toHaveBeenCalled();
  } finally {
    act(() => document.querySelector<HTMLButtonElement>('.weq-lightbox-close')?.click());
  }
});

it('群文件与文件夹所选范围复用保存偏好，取消不创建任务，确认后保留目录结构', async () => {
  const original = state.files.getMockImplementation()!;
  const common = {
    fileName: '资料.txt',
    fileSize: 1,
    busId: 102,
    uploadedTime: 0,
    uploaderName: '',
  };
  state.files.mockImplementation(async (input) => {
    const directory = (input as { folderId?: string }).folderId ?? '/';
    return {
      targetDirectory: directory,
      files: [{ ...common, fileId: directory === '/' ? 'root-file' : 'nested-file' }],
      folders:
        directory === '/'
          ? [
              {
                folderId: 'folder-a',
                folderName: '目录甲',
                parentDirectoryId: '/',
                totalFileCount: 1,
                creatorUin: 10001,
                creatorName: '自己',
                createTime: 0,
                modifiedTime: 0,
              },
            ]
          : [],
    };
  });
  try {
    const f = await mount(
      h(GroupFileDialog, { groupCode: '123', groupName: '合成群', onClose: vi.fn() }),
    );
    await act(async () => {});
    act(() => f.host.querySelector<HTMLInputElement>('[aria-label="选择当前可见项目"]')!.click());
    const save = () => f.host.querySelector<HTMLButtonElement>('[aria-label="保存所选项目"]')!;
    state.prepare.mockResolvedValueOnce(null);
    await act(async () => save().click());
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '.weq-export-report-actions .weq-export-report-button.is-primary',
        )!
        .click(),
    );
    expect(state.exportFiles).not.toHaveBeenCalled();
    expect(f.host.querySelector<HTMLInputElement>('[aria-label="选择当前可见项目"]')!.checked).toBe(
      true,
    );
    await act(async () => save().click());
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '.weq-export-report-actions .weq-export-report-button.is-primary',
        )!
        .click(),
    );
    expect(state.exportFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedAccountUin: '10001',
        expectedAccountConfigId: 'source-a',
        groupCode: '123',
        files: expect.arrayContaining([
          expect.objectContaining({ fileId: 'root-file', path: [] }),
          expect.objectContaining({ fileId: 'nested-file', path: ['目录甲'] }),
        ]),
      }),
    );
    expect(state.exportFiles).toHaveBeenCalledTimes(1);
  } finally {
    state.files.mockImplementation(original);
  }
});
it.each(['photoWall', 'qzone'] as const)('%s 缓存原有灯箱保存复用公共策略', async (kind) => {
  state.cacheEntries = [{ rel: 'ab/photo', name: 'photo', size: 1024 }];
  const view = await mount(h(FlatMediaExplorer, { kind }));
  await mount(h(MediaPreviewHost));
  act(() => view.host.querySelector<HTMLButtonElement>('.weq-cache-media-open')!.click());
  try {
    await click(document.body, '保存图片');
    expect(state.save).toHaveBeenCalledWith({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      source: {
        kind: 'url',
        url: localMediaUrl(kind, 'ab/photo'),
        name: 'photo',
        mediaKind: 'image',
      },
      savePolicy: { mode: 'preset', directory: '/saved' },
      foreground: true,
    });
    expect(view.host.querySelector('.weq-media-save-controls')).toBeNull();
  } finally {
    act(() => document.querySelector<HTMLButtonElement>('.weq-lightbox-close')?.click());
  }
});
it.each([true, false])('图片缓存保存保留原图优先及缩略图回退，原图=%s', async (hasOri) => {
  const oriRel = '2026-01/Ori/photo';
  const thumbRel = '2026-01/Thumb/photo';
  state.cacheEntries = [
    {
      month: '2026-01',
      hash: 'photo',
      hasOri,
      hasThumb: true,
      oriRel: hasOri ? oriRel : null,
      thumbRel,
      oriBytes: hasOri ? 1024 : 0,
      thumbBytes: 64,
    },
  ];
  const view = await mount(h(MonthMediaExplorer, { kind: 'pic' }));
  await mount(h(MediaPreviewHost));
  act(() => view.host.querySelector<HTMLButtonElement>('.weq-cache-media-open')!.click());
  try {
    await click(document.body, '保存图片');
    expect(state.save.mock.calls[0]![0]).toMatchObject({
      source: { kind: 'url', url: localMediaUrl('pic', hasOri ? oriRel : thumbRel), name: 'photo' },
    });
  } finally {
    act(() => document.querySelector<HTMLButtonElement>('.weq-lightbox-close')?.click());
  }
});
it.each([true, false])(
  '视频缓存只保存可播放原视频，不把封面新增为导出，原视频=%s',
  async (hasOri) => {
    const oriRel = '2026-01/Ori/clip.mp4';
    state.cacheEntries = [
      {
        month: '2026-01',
        hash: 'clip',
        hasOri,
        hasThumb: true,
        oriRel: hasOri ? oriRel : null,
        thumbRel: '2026-01/Thumb/clip.jpg',
        oriBytes: hasOri ? 1024 : 0,
        thumbBytes: 64,
      },
    ];
    const view = await mount(h(MonthMediaExplorer, { kind: 'video' }));
    await mount(h(MediaPreviewHost));
    const button = view.host.querySelector<HTMLButtonElement>('.weq-cache-media-open')!;
    expect(button.disabled).toBe(!hasOri);
    act(() => button.click());
    try {
      if (hasOri) {
        await click(document.body, '保存视频');
        expect(state.save.mock.calls[0]![0]).toMatchObject({
          source: { kind: 'url', url: localMediaUrl('video', oriRel), name: 'clip.mp4' },
        });
      } else {
        expect(document.querySelector('.weq-lightbox-layer')).toBeNull();
        expect(state.save).not.toHaveBeenCalled();
      }
    } finally {
      act(() => document.querySelector<HTMLButtonElement>('.weq-lightbox-close')?.click());
    }
  },
);
it.each([false, true])('保存控件合成布局，Web=%s', async (web) => {
  state.web = web;
  state.model = 'synthetic';
  const longName = '这是一份用于检查长文件名不会挤压保存按钮的合成文件.txt';
  const chat = await mount(
    h(
      'section',
      { className: 'qa-chat' },
      h(QqFile, {
        data: { fileName: longName, fileSize: 1024, fileToken: 'token' },
        sendTimeMs: 1,
        msgId: '41',
        conv: '123',
      }),
      h(QqVoice, {
        data: { fileName: 'voice.amr', fileToken: 'token', pttDuration: 6 },
        sendTimeMs: 1,
        msgId: '42',
        conv: '123',
      }),
    ),
  );
  capture(chat.host, web ? 'media-chat-web.html' : 'media-chat-desktop.html');
  expect(chat.host.querySelectorAll('[aria-label="保存文件"]')).toHaveLength(1);
  state.files.mockResolvedValueOnce({
    targetDirectory: '/',
    folders: [],
    files: [
      {
        fileId: 'file-a',
        fileName: longName,
        fileSize: 1024,
        uploadedTime: 0,
        uploaderName: '',
        busId: 7,
      },
    ],
  });
  const group = await mount(
    h(GroupFileDialog, { groupCode: '123', groupName: '合成群', onClose: vi.fn() }),
  );
  capture(group.host, web ? 'media-group-web.html' : 'media-group-desktop.html');
  expect(group.host.querySelector('.weq-media-save-controls')).not.toBeNull();
  await mount(h(MediaPreviewHost));
  act(() =>
    openMediaPreview({
      items: [
        {
          key: 'weq-media://pic?name=photo.png',
          kind: 'image',
          src: 'weq-media://pic?name=photo.png',
          title: '合成图片.png',
        },
      ],
    }),
  );
  try {
    capture(
      document.querySelector<HTMLElement>('.weq-lightbox-layer')!,
      web ? 'media-lightbox-web.html' : 'media-lightbox-desktop.html',
    );
  } finally {
    act(() => document.querySelector<HTMLButtonElement>('.weq-lightbox-close')?.click());
  }
});

it.each([false, true])(
  '发送中的文件条与发送成功后保持相同卡片宽度与操作槽位，Web=%s',
  async (web) => {
    state.web = web;
    const optimistic = await mount(
      h(QqFile, {
        data: {
          fileName: '雨与你_Zhelan_v202_Master_320.mp3',
          fileSize: 7_235_174,
          localPath: web ? undefined : '/tmp/demo.mp3',
          localPreviewUrl: web ? 'blob:demo' : undefined,
        },
        sendTimeMs: 1,
        msgId: 'optimistic-file-1',
        conv: '123',
      }),
    );
    const confirmed = await mount(
      h(QqFile, {
        data: {
          fileName: '雨与你_Zhelan_v202_Master_320.mp3',
          fileSize: 7_235_174,
          fileToken: '/file-token-1',
        },
        sendTimeMs: 1,
        msgId: '13353',
        conv: '123',
      }),
    );
    expect(optimistic.host.querySelector('.qq-media-file')?.className).toBe(
      confirmed.host.querySelector('.qq-media-file')?.className,
    );
    expect(
      optimistic.host.querySelector('.qq-media-file.qq-media-file-downloadable'),
    ).not.toBeNull();
    expect(optimistic.host.querySelector('.qq-file-action')).not.toBeNull();
    expect(confirmed.host.querySelector('.qq-file-action')).not.toBeNull();
  },
);
