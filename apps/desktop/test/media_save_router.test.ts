// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExportTaskManager, type MediaElement, type MsgService } from '@weq/service';
import { makeSolidPng } from '@weqbot/protocol';
import { mediaSaveRouter } from '../src/main/ipc/routers/media_save';
import { qzoneRouter } from '../src/main/ipc/routers/qzone';
import { mediaResourceRouter } from '../src/main/ipc/routers/media_resource';
import { boundClientState } from '../src/main/ipc/routers/client_state';
import {
  observeUpload,
  transferProgressRouter,
  updateFlashUpload,
} from '../src/main/ipc/routers/transfer_progress';
import {
  flashFilesetTransferTarget,
  mediaTransferTarget,
  type ActiveTransfer,
} from '../src/shared/transfer_progress';
import { messageMediaLocations } from '../src/main/message_media_local';
import { runResumableExport } from '../src/main/resumable_exports';
import { summarizeWorkspaceTasks } from '../src/renderer/src/lib/workspaceIndicators';
import type { AccountServices } from '../src/main/context/app_context';
const state = vi.hoisted(() => ({
  configId: 'source-a',
  services: {} as object,
  picked: null as string | null,
  exportRoot: undefined as string | undefined,
  afterPick: null as (() => void) | null,
  local: null as { fileName: string; localPath: string } | null,
  response: (_request?: Request): Response =>
    new Response('fixture', { headers: { 'content-type': 'text/plain' } }),
  media: vi.fn(async (request: Request): Promise<Response> => state.response(request)),
  asset: vi.fn(async (_request: Request): Promise<Response> => state.response()),
  fetch: vi.fn(
    async (_url: string, _opts?: { signal?: AbortSignal }): Promise<Response> => state.response(),
  ),
  fileInfo: vi.fn(async (_id: bigint) => state.local),
  open: vi.fn(async (_path: string) => {}),
  find: vi.fn(
    async (
      _id: string,
      _kind: string,
      _token: string,
      _sub?: string,
      _scene?: string,
    ): Promise<{ element: MediaElement; conv: 'group' | 'c2c' | null } | null> => null,
  ),
  groupUrl: vi.fn(
    async (_group: number, _id: string, _bus: number, _name: string) =>
      'https://synthetic.invalid/group-file',
  ),
  fileUrl: vi.fn(
    async (_scene: string, _group: number, _element: MediaElement, _name: string) =>
      'https://synthetic.invalid/chat-file',
  ),
  unknownUrl: vi.fn(
    async (_group: number, _element: MediaElement, _name: string) =>
      'https://synthetic.invalid/forward-file',
  ),
}));
vi.mock('../src/main/context/app_context', () => ({
  accountEventBus: new EventEmitter(),
  getAppContext: () => ({ account: { context: { uin: '10001' } }, services: state.services }),
  requirePlatform: () => ({ appDataRoot: () => root }),
}));
vi.mock('../src/main/media_protocol', () => ({
  handleMediaRequest: state.media,
  findMediaElement: state.find,
}));
vi.mock('../src/main/resource_protocol', () => ({ handleResourceRequest: state.asset }));
vi.mock('@weq/service', async (original) => ({
  ...(await original<typeof import('@weq/service')>()),
  getHost: () => ({
    canReveal: true,
    exportRoot: state.exportRoot,
    registerDownload: state.exportRoot ? () => ({ url: '/_download/fixture' }) : undefined,
    revealPath: state.open,
    fetchMedia: state.fetch,
    pickSaveTarget: async () => {
      state.afterPick?.();
      return state.picked ? { path: state.picked, downloadId: null } : null;
    },
    pickDirectory: async () => null,
  }),
}));
let root: string, manager: ExportTaskManager;
const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
const png = makeSolidPng(2, 2, [30, 120, 90]);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'weq-media-save-'));
  state.configId = 'source-a';
  state.picked = null;
  state.exportRoot = undefined;
  state.afterPick = null;
  state.local = null;
  state.response = () =>
    new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } });
  state.media.mockClear();
  state.asset.mockClear();
  state.fetch.mockClear();
  state.fileInfo.mockClear();
  state.open.mockReset();
  state.groupUrl.mockClear();
  state.fileUrl.mockClear();
  state.unknownUrl.mockClear();
  state.find.mockReset().mockResolvedValue(null);
  manager = new ExportTaskManager({} as MsgService, join(root, 'tasks'));
  state.services = {
    accountConfig: { getRecord: () => ({ configId: state.configId }) },
    exportManager: manager,
    flashTransferFiles: {
      downloads: Object.assign(new EventEmitter(), { activeDownloadBatches: () => [] }),
    },
    fileAssistant: { getFileInfoByMsgId: state.fileInfo },
    fileResource: { resolveSentFile: async () => null },
    mediaUrl: {
      getGroupFileUrl: state.groupUrl,
      resolveFileUrl: state.fileUrl,
      resolveFileUrlUnknownScene: state.unknownUrl,
    },
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const api = () => mediaSaveRouter.createCaller({});
const transferApi = () => transferProgressRouter.createCaller({});
const image = {
  kind: 'url' as const,
  url: 'weq-media://pic?t=1&name=original.jpg',
  name: '合成图片.jpg',
};
async function completed(id: string | null) {
  await vi.waitFor(() => expect(manager.getTask(id!)?.status).toBe('completed'));
  return manager.getTask(id!)!;
}

const video = { id: 'video', name: '合成视频', url: 'https://cdn.video.qq.com/a' };
const cover = { id: 'cover', name: video.name, url: 'https://p.qpic.cn/cover' };
const mp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

it('空间多选只导出选中的媒体，保留重名视频和封面的原始格式并报告单项失败', async () => {
  state.response = (request) => {
    const url = new URL(request!.url);
    expect(url.hostname).toBe('album');
    const src = url.searchParams.get('src');
    if (src === video.url)
      return new Response(new Uint8Array(mp4), { headers: { 'content-type': 'video/mp4' } });
    if (src === cover.url)
      return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } });
    return new Response(null, { status: 404 });
  };
  const task = await completed(
    await qzoneRouter.createCaller({}).exportVideos({
      ...binding,
      hostUin: '10002',
      items: [
        video,
        video,
        cover,
        { id: 'second', name: video.name, url: video.url },
        {
          id: 'expired',
          name: '已过期',
          url: 'https://cdn.video.qq.com/expired',
        },
      ],
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(task.total).toBe(4);
  expect(task.resource?.failed).toBe(1);
  expect(task.bundleDir).toBeTruthy();
  const files = join(task.bundleDir!, 'files');
  expect(readFileSync(join(files, '合成视频.mp4'))).toEqual(mp4);
  expect(readFileSync(join(files, '合成视频-2.mp4'))).toEqual(mp4);
  expect(readFileSync(join(files, '合成视频.png'))).toEqual(Buffer.from(png));
});

it('空间单项用真实封面后缀选择文件，取消保存或切换数据源时不下载', async () => {
  const exportCover = () =>
    qzoneRouter.createCaller({}).exportVideos({
      ...binding,
      hostUin: '10002',
      items: [cover],
      savePolicy: { mode: 'before' },
    });
  expect(await exportCover()).toBeNull();
  expect(state.media).toHaveBeenCalledTimes(1);
  state.picked = join(root, '封面.png');
  state.afterPick = () => {
    state.configId = 'source-b';
  };
  await expect(exportCover()).rejects.toThrow('账号或数据源已切换');
  expect(state.media).toHaveBeenCalledTimes(2);
  state.configId = 'source-a';
  state.afterPick = null;
  const task = await completed(await exportCover());
  expect(task.resource?.output?.extension).toBe('png');
  expect(readFileSync(task.filePath!)).toEqual(Buffer.from(png));
});

it('图片复用原协议，按真实 PNG 类型保存，不把所有图片当 JPEG', async () => {
  state.response = () =>
    new Response(new Uint8Array(png), { headers: { 'content-type': 'image/jpeg' } });
  const id = await api().save({
    ...binding,
    source: image,
    savePolicy: { mode: 'before', directory: root },
  });
  const task = await completed(id);
  expect(task.resource?.output).toEqual({ kind: 'file', name: '合成图片', extension: 'png' });
  expect(readFileSync(task.filePath!)).toEqual(Buffer.from(png));
  expect(state.fetch).not.toHaveBeenCalled();
});
it('语音沿用播放协议返回的 WAV，不给解码后的字节套 AMR 后缀', async () => {
  state.response = () =>
    new Response(new Uint8Array(80).fill(1), { headers: { 'content-type': 'audio/wav' } });
  const task = await completed(
    await api().save({
      ...binding,
      source: { kind: 'url', url: '/_media/ptt?name=voice.amr', name: 'voice.amr' },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(task.resource?.output?.extension).toBe('wav');
  expect(task.display).toMatchObject({ action: '保存语音', category: '语音消息' });
  expect(state.media.mock.calls[0]![0].url).toBe('weq-media://ptt?name=voice.amr');
});
it.each([
  ['audio/webm', '保存音频'],
  ['video/webm', '保存视频'],
])('同为 WebM 的链接根据返回的 %s 显示任务类型', async (mime, action) => {
  state.response = () =>
    new Response(new Uint8Array(80).fill(1), { headers: { 'content-type': mime } });
  const task = await completed(
    await api().save({
      ...binding,
      source: { kind: 'url', url: 'https://synthetic.invalid/media.webm', name: 'media.webm' },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(task.resource?.output?.extension).toBe('webm');
  expect(task.display?.action).toBe(action);
});
it('视频按流复制，元数据探测不读完整视频，不调用 arrayBuffer', async () => {
  const pulls: number[] = [],
    cancelled: boolean[] = [];
  const chunks = 32,
    bytes = 64 * 1024;
  state.response = () => {
    const index = pulls.length;
    pulls.push(0);
    cancelled.push(false);
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls[index]! >= chunks) {
            controller.close();
            return;
          }
          pulls[index] = pulls[index]! + 1;
          controller.enqueue(new Uint8Array(bytes));
        },
        cancel() {
          cancelled[index] = true;
        },
      }),
      { headers: { 'content-type': 'video/mp4' } },
    );
    vi.spyOn(response, 'arrayBuffer').mockRejectedValue(new Error('不得整段缓冲视频'));
    return response;
  };
  const task = await completed(
    await api().save({
      ...binding,
      source: { kind: 'url', url: 'weq-media://video?t=1&name=video.mp4' },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(cancelled[0]).toBe(true);
  expect(pulls[0]).toBeLessThan(chunks);
  expect(statSync(task.filePath!).size).toBe(chunks * bytes);
});
it('群文件取消位置不换链或建任务，实际下载固定 fileId 与 busId', async () => {
  const source = {
    kind: 'group-file' as const,
    groupCode: '123',
    fileId: 'selected-id',
    fileName: 'music.flac',
    busId: 7,
  };
  expect(await api().save({ ...binding, source, savePolicy: { mode: 'before' } })).toBeNull();
  expect(manager.listTasks()).toEqual([]);
  expect(state.groupUrl).not.toHaveBeenCalled();
  state.response = () => new Response('raw-file', { headers: { 'content-type': 'text/plain' } });
  const task = await completed(
    await api().save({ ...binding, source, savePolicy: { mode: 'before', directory: root } }),
  );
  expect(state.groupUrl).toHaveBeenCalledWith(123, 'selected-id', 7, 'music.flac');
  expect(task.display).toMatchObject({ action: '保存群文件', subject: source.fileName });
  expect(readFileSync(task.filePath!, 'utf8')).toBe('raw-file');
});
it('单件媒体只在交接后进入当前任务，交接不重复下载且位置偏好保留', async () => {
  let release!: (response: Response) => void;
  state.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const caller = api();
  const source = {
    kind: 'group-file' as const,
    groupCode: '123',
    fileId: 'foreground',
    fileName: 'report.txt',
    busId: 7,
  };
  const taskId = (await caller.save({
    ...binding,
    foreground: true,
    source,
    savePolicy: { mode: 'before', directory: root },
  }))!;
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(manager.listTasks(true)).toEqual([]);
    expect(manager.getTask(taskId)?.foreground).toBe(true);
    expect(await caller.background({ ...binding, taskId })).toBe(true);
    expect(manager.listTasks(true)).toMatchObject([
      { id: taskId, foreground: false, autoOpenTaskList: false },
    ]);
  } finally {
    release?.(new Response('report'));
    await completed(taskId);
  }
  expect(state.groupUrl).toHaveBeenCalledOnce();
  expect(state.fetch).toHaveBeenCalledOnce();
  const restored = new ExportTaskManager({} as MsgService, join(root, 'tasks'));
  expect(restored.listTasks(true)).toMatchObject([
    { id: taskId, status: 'completed', save: { status: 'saved' } },
  ]);
});
it('当前设备下载只生成任务缓存，重启后仍能取回未交付的文件', async () => {
  state.exportRoot = join(root, 'export');
  mkdirSync(state.exportRoot);
  const task = await completed(
    await api().save({
      ...binding,
      source: image,
      foreground: true,
      browserOutput: true,
    }),
  );
  expect(task.save).toBeUndefined();
  expect(readFileSync(task.filePath!)).toEqual(Buffer.from(png));
  expect(readdirSync(state.exportRoot)).toEqual([]);
  const cache = join(root, 'tasks');
  expect(manager.listTasks(true)).toEqual([]);
  const interrupted = new ExportTaskManager({} as MsgService, cache);
  expect(interrupted.listTasks(true)).toMatchObject([{ id: task.id, status: 'completed' }]);
  manager.browserOutputTaken(task.id);
  expect(new ExportTaskManager({} as MsgService, cache).listTasks(true)).toEqual([]);
});
it('中断的媒体保存继续使用原媒体和已选文件名', async () => {
  const fileName = 'resume.png';
  const source = { ...image, url: 'weq-media://pic?token=fixture&name=original.jpg' };
  const result = await runResumableExport(
    { ...state.services, groupFile: {} } as AccountServices,
    { type: 'media-file', source, fileName },
    { directory: root, signal: new AbortController().signal, progress() {} },
    () => {},
  );
  expect(result).toMatchObject({ ok: 1, failed: [], fileName });
  expect(readFileSync(join(root, fileName))).toEqual(Buffer.from(png));
});
it.each([
  ['README', ''],
  ['music', 'flac'],
  ['photo', 'jpg'],
  ['clip', 'mp4'],
])('聊天文件 %s（扩展名 %s）保留原名和文件类型，不要求在线换链', async (name, extension) => {
  const fileName = extension ? `${name}.${extension}` : name;
  const sourcePath = join(root, fileName);
  writeFileSync(sourcePath, 'personal-cache');
  state.local = { fileName, localPath: `::NTOSFull::${sourcePath}` };
  const task = await completed(
    await api().save({
      ...binding,
      source: { kind: 'chat-file', msgId: '42', name: fileName },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(task.resource?.output).toEqual({ kind: 'file', name, extension });
  expect(task.display).toMatchObject({
    action: '保存文件',
    subject: fileName,
    category: '聊天文件',
  });
  expect(readFileSync(task.filePath!, 'utf8')).toBe('personal-cache');
  expect(readFileSync(sourcePath, 'utf8')).toBe('personal-cache');
  expect(state.fileUrl).not.toHaveBeenCalled();
  expect(state.fetch).not.toHaveBeenCalled();
});
it('旧单文件任务按存下的来源恢复标题，不按扩展名猜测', () => {
  const oldTask = {
    kind: 'c2c',
    name: 'song',
    status: 'completed',
    display: { action: '保存语音', subject: 'song.flac', fileName: true },
  };
  const cacheDir = join(root, 'legacy-tasks');
  mkdirSync(cacheDir);
  writeFileSync(
    join(cacheDir, 'export_tasks.json'),
    JSON.stringify([
      {
        ...oldTask,
        id: 'legacy-file',
        resource: { kind: 'media', sourceKey: '["chat-file","0","","group","fwd-res"]' },
      },
      {
        ...oldTask,
        id: 'legacy-voice',
        resource: {
          kind: 'media',
          resume: {
            type: 'media-file',
            source: { kind: 'url', url: 'weq-media://ptt?msgId=42' },
            fileName: 'voice.wav',
          },
        },
      },
      {
        ...oldTask,
        id: 'legacy-url',
        resource: { kind: 'media', sourceKey: 'media-url:synthetic' },
      },
    ]),
  );
  const restored = new ExportTaskManager({} as MsgService, cacheDir);
  expect(restored.listTasks().map(({ id, display }) => [id, display?.category])).toEqual([
    ['legacy-file', '聊天文件'],
    ['legacy-voice', '语音消息'],
    ['legacy-url', '文件'],
  ]);
});
it.each([
  { headers: { 'content-length': '8' }, size: undefined, total: 8 },
  { headers: undefined, size: 8, total: 8 },
  { headers: undefined, size: undefined, total: undefined },
])('聊天文件下载从实际分块报告字节（总大小 $total）', async ({ headers, size, total }) => {
  const source = { kind: 'chat-file' as const, msgId: '42', token: 'token-a', name: 'report.txt' };
  const input = { ...binding, source };
  state.find.mockResolvedValue({
    element: { kind: 'file', fileToken: source.token, fileName: source.name, fileSize: size },
    conv: 'c2c',
  });
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  state.response = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          stream = controller;
        },
      }),
      { headers },
    );
  const caller = api();
  let latest: ActiveTransfer[] = [];
  const sub = (await transferApi().watch(binding)).subscribe({
    next: (snapshot) => {
      latest = snapshot;
    },
  });
  const messageSource = {
    kind: 'conversation' as const,
    conversationKind: 'c2c' as const,
    conv: 'u_fixture',
    msgId: source.msgId,
  };
  const id = await caller.save({
    ...input,
    messageSource,
    savePolicy: { mode: 'before', directory: root },
  });
  expect(manager.listTasks().find((task) => task.id === id)?.resource?.source).toEqual(
    messageSource,
  );
  await vi.waitFor(() => expect(stream).toBeDefined());
  try {
    stream.enqueue(new Uint8Array(3));
    await vi.waitFor(async () =>
      expect(latest).toEqual([
        expect.objectContaining({ id, target: mediaTransferTarget(source), received: 3, total }),
      ]),
    );
    await expect(
      transferApi().watch({ ...binding, expectedAccountConfigId: 'source-b' }),
    ).rejects.toThrow('数据源已切换');
  } finally {
    stream.enqueue(new Uint8Array(5));
    stream.close();
    await completed(id);
    try {
      await vi.waitFor(() => expect(latest).toEqual([]));
    } finally {
      sub.unsubscribe();
    }
  }
});
it('发送进度不创建任务；闪传卡片发出后仍按文件集更新，切来源后不继续投递', async () => {
  const services = state.services as unknown as AccountServices;
  let latest: ActiveTransfer[] = [];
  let closed = false;
  const sub = (await transferApi().watch(binding)).subscribe({
    next: (snapshot) => {
      latest = snapshot;
    },
    complete: () => {
      closed = true;
    },
  });
  try {
    await observeUpload(services, 'message-1', async (report) => {
      report({ phase: 'upload', received: 17, total: 40 });
      await vi.waitFor(() =>
        expect(latest).toEqual([
          expect.objectContaining({
            id: 'message-1',
            direction: 'upload',
            received: 17,
            total: 40,
          }),
        ]),
      );
    });
    updateFlashUpload(services, 'fileset', 'upload', 10, 30);
    await vi.waitFor(() =>
      expect(latest).toEqual([
        expect.objectContaining({
          target: flashFilesetTransferTarget('fileset', 'upload'),
          received: 10,
          total: 30,
        }),
      ]),
    );
    expect(manager.listTasks()).toEqual([]);
    state.configId = 'source-b';
    updateFlashUpload(services, 'fileset', 'done');
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(latest[0]?.received).toBe(10);
  } finally {
    sub.unsubscribe();
  }
});
it('重启后按原消息打开下载文件，只将成功打开的任务标为已读', async () => {
  state.find.mockResolvedValue({
    element: { kind: 'file', fileToken: 'token-a', fileName: 'report.txt' },
    conv: 'group',
  });
  state.response = () => new Response('downloaded-file');
  const source = { kind: 'chat-file' as const, msgId: '42', token: 'token-a', name: 'report.txt' };
  const task = await completed(
    await api().save({
      ...binding,
      source: { ...source, conv: '123' },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  const other = await completed(
    await api().save({
      ...binding,
      source: { ...source, msgId: '43', conv: '124' },
      savePolicy: { mode: 'before', filePath: join(root, 'same-name-other-conversation.txt') },
    }),
  );
  manager = new ExportTaskManager({} as MsgService, join(root, 'tasks'));
  const services = {
    ...state.services,
    exportManager: manager,
    fileSearch: { findFile: vi.fn(async () => ({ source: null, thumb: null })) },
    mediaDownload: { cachedFile: vi.fn(() => null) },
  } as AccountServices;
  state.services = services;
  const target = {
    kind: 'file' as const,
    t: 1,
    name: 'report.txt',
    token: 'token-a',
    msgId: '42',
    conv: '123',
    md5: '',
    pack: '',
    hash: '',
    label: 'report.txt',
  };
  expect(services.exportManager.getTask(task.id)?.save?.savedAt).toBe(task.save?.savedAt);
  const locations = await messageMediaLocations(services, target);
  expect(locations).toEqual([
    expect.objectContaining({ kind: 'saved', path: task.save?.path, available: true }),
  ]);
  expect(await messageMediaLocations(services, { ...target, token: 'another-token' })).toEqual([]);
  expect(await messageMediaLocations(services, { ...target, conv: '125' })).toEqual([]);
  expect(await messageMediaLocations(services, { ...target, msgId: '43' })).toEqual([
    expect.objectContaining({ kind: 'saved', path: task.save?.path, available: true }),
  ]);
  const media = mediaResourceRouter.createCaller({});
  const fileInput = { ...binding, target, location: locations[0]! };
  const account = boundClientState(binding);
  expect(account.snapshot().records.tasks ?? {}).toEqual({});
  state.open.mockRejectedValueOnce(new Error('no handler'));
  await expect(media.openMessageFile(fileInput)).rejects.toThrow('no handler');
  expect(account.snapshot().records.tasks ?? {}).toEqual({});
  const exports = services.exportManager.listTasks();
  const taskItems = summarizeWorkspaceTasks({ exports }).items;
  await expect(media.openMessageFile(fileInput)).resolves.toBe(true);
  expect(state.open).toHaveBeenLastCalledWith(task.save?.path);
  const read = account.snapshot().records.tasks;
  expect(taskItems.filter(({ id, result }) => read?.[id] !== result).map(({ id }) => id)).toEqual([
    `export:${other.id}`,
  ]);
  rmSync(task.save!.path!);
  expect(await messageMediaLocations(services, target)).toEqual([
    { ...locations[0], available: false },
  ]);
});
it('转发文件沿用携带消息／子消息与未知场景换链，不误用外层消息', async () => {
  const unrelated = join(root, 'report.txt');
  writeFileSync(unrelated, 'same-id file from a different conversation');
  state.local = { fileName: 'report.txt', localPath: unrelated };
  const element = { kind: 'file', fileToken: 'token-a', fileName: 'report.txt' };
  state.find.mockResolvedValue({ element, conv: null });
  state.response = () => new Response('forward-file');
  const task = await completed(
    await api().save({
      ...binding,
      source: {
        kind: 'chat-file',
        msgId: '41',
        fwdMsgId: '42',
        fwdKind: 'group',
        fwdResId: 'sample-record',
        token: 'token-a',
        conv: '123',
        name: 'report.txt',
      },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(state.fileInfo).not.toHaveBeenCalled();
  expect(state.find).toHaveBeenCalledWith('41', 'file', 'token-a', '42', 'group', 'sample-record');
  expect(state.unknownUrl).toHaveBeenCalledWith(123, element, 'report.txt');
  expect(state.fileUrl).not.toHaveBeenCalled();
  expect(readFileSync(task.filePath!, 'utf8')).toBe('forward-file');
});
it('找不到所选 token 时不回退成另一个文件，也不因同名本地记录绕过定位', async () => {
  const path = join(root, 'report.txt');
  writeFileSync(path, 'personal');
  state.local = { fileName: 'report.txt', localPath: path };
  state.find.mockResolvedValue({
    element: { kind: 'file', fileToken: 'different', fileName: 'report.txt' },
    conv: 'group',
  });
  await expect(
    api().save({
      ...binding,
      source: { kind: 'chat-file', msgId: '41', token: 'wanted', name: 'report.txt' },
      savePolicy: { mode: 'before', directory: root },
    }),
  ).rejects.toThrow('未找到所选文件');
  expect(manager.listTasks()).toEqual([]);
  expect(readFileSync(path, 'utf8')).toBe('personal');
});
it('选择器取消及来源变化不启动保存，已有文件不覆盖', async () => {
  expect(
    await api().save({ ...binding, source: image, savePolicy: { mode: 'before' } }),
  ).toBeNull();
  state.picked = join(root, 'existing.png');
  writeFileSync(state.picked, 'personal');
  const id = await api().save({ ...binding, source: image, savePolicy: { mode: 'before' } });
  await vi.waitFor(() => expect(manager.getTask(id!)?.status).toBe('failed'));
  expect(readFileSync(state.picked, 'utf8')).toBe('personal');
  expect(manager.getTask(id!)?.filePath).toBeUndefined();
  state.afterPick = () => {
    state.configId = 'source-b';
  };
  await expect(
    api().save({ ...binding, source: image, savePolicy: { mode: 'before' } }),
  ).rejects.toThrow('数据源已切换');
});
it('探测后资源类型变化，不把 GIF 当作原先选择的 PNG 发布', async () => {
  let calls = 0;
  state.response = () =>
    ++calls === 1
      ? new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } })
      : new Response(Buffer.from('GIF89a\x01\0\x01\0synthetic'), {
          headers: { 'content-type': 'image/gif' },
        });
  const id = await api().save({
    ...binding,
    source: image,
    savePolicy: { mode: 'before', directory: root },
  });
  await vi.waitFor(() => expect(manager.getTask(id!)?.status).toBe('failed'));
  expect(manager.getTask(id!)?.error).toContain('媒体类型');
  expect(manager.getTask(id!)?.filePath).toBeUndefined();
});
it.each([404, 206])('不可用或部分资源 HTTP %s 不建有效任务', async (status) => {
  state.response = () => new Response('partial-or-missing', { status });
  await expect(
    api().save({ ...binding, source: image, savePolicy: { mode: 'before', directory: root } }),
  ).rejects.toThrow('媒体不可用');
  expect(manager.listTasks()).toEqual([]);
});
it('已完成媒体不被停止操作改成取消，完整结果保持可保存', async () => {
  const task = await completed(
    await api().save({
      ...binding,
      source: image,
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(await api().cancel({ ...binding, taskId: task.id })).toBe(false);
  expect(manager.cancelTask(task.id)).toBe(false);
  expect(task.status).toBe('completed');
  expect(readFileSync(task.filePath!)).toEqual(Buffer.from(png));
});

it('群文件列表与群聊消息互认已保存副本，且再次保存直接复用本地文件不联网', async () => {
  const payload = 'group-file-shared-bytes';
  state.response = () => new Response(payload, { headers: { 'content-type': 'text/plain' } });
  const groupSource = {
    kind: 'group-file' as const,
    groupCode: '123',
    fileId: '/group-uuid-1',
    fileName: 'deck.pdf',
    busId: 102,
  };
  const savedTask = await completed(
    await api().save({
      ...binding,
      source: groupSource,
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(state.groupUrl).toHaveBeenCalledTimes(1);
  expect(state.fetch).toHaveBeenCalledTimes(1);

  manager = new ExportTaskManager({} as MsgService, join(root, 'tasks'));
  const services = {
    ...state.services,
    exportManager: manager,
    fileSearch: { findFile: vi.fn(async () => ({ source: null, thumb: null })) },
    mediaDownload: { cachedFile: vi.fn(() => null) },
  } as AccountServices;
  state.services = services;

  // 1. 群聊里同一 fileId 的消息直接定位到群文件列表保存的副本
  const chatTarget = {
    kind: 'file' as const,
    t: 1,
    name: 'deck.pdf',
    token: '/group-uuid-1',
    md5: '',
    fileSize: payload.length,
    msgId: '88',
    conv: '123',
    pack: '',
    hash: '',
    label: 'deck.pdf',
  };
  expect(await messageMediaLocations(services, chatTarget, true)).toEqual([
    expect.objectContaining({ kind: 'saved', path: savedTask.save?.path, available: true }),
  ]);

  // 2. 重启后群文件列表批量查询也能直接查到并打开
  const media = mediaResourceRouter.createCaller({});
  const groupLocs = await media.groupFileLocations({
    ...binding,
    groupCode: '123',
    files: [{ fileId: '/group-uuid-1', fileName: 'deck.pdf', fileSize: payload.length }],
  });
  expect(groupLocs).toEqual([
    expect.objectContaining({ fileId: '/group-uuid-1', available: true }),
  ]);
  await expect(
    media.openGroupFile({
      ...binding,
      groupCode: '123',
      fileId: '/group-uuid-1',
      fileName: 'deck.pdf',
      fileSize: payload.length,
      key: groupLocs[0]!.key,
    }),
  ).resolves.toBe(true);
  expect(state.open).toHaveBeenLastCalledWith(savedTask.save?.path);

  // 3. 在群聊或群文件列表再次另存到新位置，直接从本地副本复制，不重新向 QQ 下载
  state.find.mockResolvedValue({
    element: {
      kind: 'file',
      fileToken: '/group-uuid-1',
      fileName: 'deck.pdf',
      fileSize: payload.length,
    },
    conv: 'group',
  });
  const copyPath = join(root, 'deck-copy.pdf');
  const copyTask = await completed(
    await api().save({
      ...binding,
      source: {
        kind: 'chat-file',
        msgId: '88',
        conv: '123',
        token: '/group-uuid-1',
        name: 'deck.pdf',
      },
      savePolicy: { mode: 'before', filePath: copyPath },
    }),
  );
  expect(readFileSync(copyTask.save!.path!, 'utf8')).toBe(payload);
  expect(state.fileUrl).not.toHaveBeenCalled();
  expect(state.groupUrl).toHaveBeenCalledTimes(1);
  expect(state.fetch).toHaveBeenCalledTimes(1);
});

it('私聊右键菜单与文件卡片 conv 口径一致，跨会话同内容按 MD5+大小复用且防篡改', async () => {
  const { createHash } = await import('node:crypto');
  const payload = 'private-shared-content-12345';
  const md5 = createHash('md5').update(payload).digest('hex');
  state.response = () => new Response(payload, { headers: { 'content-type': 'text/plain' } });
  state.find.mockResolvedValue({
    element: {
      kind: 'file',
      fileToken: 'c2c-token-1',
      fileName: 'notes.txt',
      fileSize: payload.length,
      md5,
    },
    conv: 'c2c',
  });

  // 从右键菜单保存（带私聊对方 uid 作为 conv）
  const savedTask = await completed(
    await api().save({
      ...binding,
      source: {
        kind: 'chat-file',
        msgId: '101',
        conv: 'u_peer_1',
        token: 'c2c-token-1',
        name: 'notes.txt',
      },
      savePolicy: { mode: 'before', directory: root },
    }),
  );
  expect(state.fetch).toHaveBeenCalledTimes(1);

  const services = {
    ...state.services,
    fileSearch: { findFile: vi.fn(async () => ({ source: null, thumb: null })) },
    mediaDownload: { cachedFile: vi.fn(() => null) },
  } as AccountServices;
  state.services = services;

  // 文件卡片查同一消息（私聊 ConvContext 为空字符串）应命中同一份已保存文件
  expect(
    await messageMediaLocations(
      services,
      {
        kind: 'file',
        t: 1,
        name: 'notes.txt',
        token: 'c2c-token-1',
        md5: '',
        msgId: '101',
        conv: '',
        pack: '',
        hash: '',
        label: 'notes.txt',
      },
      true,
    ),
  ).toEqual([
    expect.objectContaining({ kind: 'saved', path: savedTask.save?.path, available: true }),
  ]);

  // 另一个群／另一条消息里拥有不同 token 但相同 MD5 + 大小的文件也直接命中并免重下
  expect(
    await messageMediaLocations(
      services,
      {
        kind: 'file',
        t: 2,
        name: 'renamed.txt',
        token: '/other-group-file-id',
        md5,
        fileSize: payload.length,
        msgId: '202',
        conv: '999',
        pack: '',
        hash: '',
        label: 'renamed.txt',
      },
      true,
    ),
  ).toEqual([
    expect.objectContaining({ kind: 'saved', path: savedTask.save?.path, available: true }),
  ]);

  state.find.mockResolvedValue({
    element: {
      kind: 'file',
      fileToken: '/other-group-file-id',
      fileName: 'renamed.txt',
      fileSize: payload.length,
      md5,
    },
    conv: 'group',
  });
  const secondCopy = join(root, 'renamed.txt');
  await completed(
    await api().save({
      ...binding,
      source: {
        kind: 'chat-file',
        msgId: '202',
        conv: '999',
        token: '/other-group-file-id',
        name: 'renamed.txt',
      },
      savePolicy: { mode: 'before', filePath: secondCopy },
    }),
  );
  expect(readFileSync(secondCopy, 'utf8')).toBe(payload);
  expect(state.fetch).toHaveBeenCalledTimes(1);

  // 如果已保存文件被用户改写致大小变化，跨入口不再把它当作原文件复用
  writeFileSync(savedTask.save!.path!, 'modified');
  writeFileSync(secondCopy, 'modified');
  expect(
    await messageMediaLocations(
      services,
      {
        kind: 'file',
        t: 3,
        name: 'third.txt',
        token: '/third-token',
        md5,
        fileSize: payload.length,
        msgId: '303',
        conv: '888',
        pack: '',
        hash: '',
        label: 'third.txt',
      },
      true,
    ),
  ).toEqual([]);
});
