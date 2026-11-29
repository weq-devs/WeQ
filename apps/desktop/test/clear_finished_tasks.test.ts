// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { archiveCompletedTask, backgroundTasks } from '../src/main/background_tasks';
import { taskArchiveRouter } from '../src/main/ipc/routers/task_archive';
import { TaskArchiveStore } from '../src/main/task_archive';
import type { BackgroundTask } from '../src/shared/background_task';
import { exportTaskResult } from '../src/shared/export_task_result';
import { backgroundResult, isTaskArchived } from '../src/shared/task_archive';

const fixture = vi.hoisted(() => ({
  root: '',
  configId: 'source',
  exports: new Map<
    string,
    {
      id: string;
      updatedAt: number;
      status: string;
      save?: { status: string };
      resource?: { kind: string };
    }
  >(),
  finalizing: new Set<string>(),
  remove: vi.fn((id: string) => fixture.exports.delete(id)),
  resume: vi.fn((id: string) => {
    const task = fixture.exports.get(id);
    if (task?.status !== 'paused') return false;
    task.status = 'pending';
    return true;
  }),
  roaming: [{ id: 'check', status: 'paused', updatedAt: 2, targets: [] as object[], observed: 0 }],
  startRoaming: vi.fn(),
  flash: [{ id: 'download', status: 'failed', interrupted: true, canRetry: true, finishedAt: 2 }],
  retryFlash: vi.fn((_id: string, _options?: { background?: boolean }) => Promise.resolve(true)),
}));
vi.mock('../src/main/context/app_context', () => {
  const services = {
    accountConfig: { getRecord: () => ({ configId: fixture.configId }) },
    exportManager: {
      getTask: (id: string) => fixture.exports.get(id),
      isTaskFinalizing: (id: string) => fixture.finalizing.has(id),
      deleteTask: fixture.remove,
      resumeTask: fixture.resume,
    },
    roamingBackfill: { list: () => fixture.roaming, start: fixture.startRoaming },
    flashTransferFiles: {
      downloads: { load: async () => {}, list: () => fixture.flash, retry: fixture.retryFlash },
    },
  };
  return {
    getAppContext: () => ({ account: { context: { uin: '10001' } }, services }),
    requirePlatform: () => ({ appDataRoot: () => fixture.root }),
  };
});
vi.mock('../src/main/ipc/routers/background_tasks', () => ({ removeHostBackgroundTask: vi.fn() }));
vi.mock('../src/main/ipc/routers/client_state', async () => {
  const { z } = await import('zod/v3');
  return {
    clientAccountBinding: z.object({
      expectedAccountUin: z.string(),
      expectedAccountConfigId: z.string(),
    }),
  };
});
const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source' };
const caller = taskArchiveRouter.createCaller({});
const ref = (id: string, result = 'completed:saved:1') => ({ id: `export:${id}`, result });
const change = (
  action: Parameters<typeof caller.change>[0]['action'],
  ...tasks: Parameters<typeof caller.change>[0]['tasks']
) => caller.change({ ...binding, action, tasks });

beforeEach(() => {
  fixture.root = mkdtempSync(join(tmpdir(), 'weq-task-archive-'));
  fixture.configId = 'source';
  fixture.exports.clear();
  fixture.finalizing.clear();
  vi.clearAllMocks();
});
afterEach(() => rmSync(fixture.root, { recursive: true, force: true }));

it('迁移旧归档后，活动订阅只发变更摘要，明细仍可按结果版本取回', async () => {
  const directory = join(fixture.root, 'config', 'accounts', 'source');
  mkdirSync(directory, { recursive: true });
  const legacyId = 'background:window:old';
  const legacy = {
    result: 'completed:1',
    archivedAt: 1,
    snapshot: {
      id: 'old',
      kind: 'forward',
      name: '旧转发',
      status: 'completed',
      startedAt: 0,
      updatedAt: 1,
      actions: [],
      details: ['详细内容'],
      logs: [{ seq: 1, at: 1, text: '日志' }],
    },
  };
  const legacyPath = join(directory, 'task-archive.json');
  writeFileSync(legacyPath, JSON.stringify({ [legacyId]: legacy }));
  const before = await caller.summaries(binding);
  expect(before.entries[legacyId]?.snapshot).toMatchObject({ progress: 100 });
  expect(before.entries[legacyId]?.snapshot?.details).toBeUndefined();
  expect(await caller.detail({ ...binding, id: legacyId, result: legacy.result })).toEqual({
    ...legacy.snapshot,
    progress: 100,
  });
  expect(await caller.detail({ ...binding, id: legacyId, result: 'completed:2' })).toBeNull();

  const next = vi.fn();
  const subscription = (await caller.changes(binding)).subscribe({ next });
  try {
    fixture.exports.set('file', {
      id: 'file',
      status: 'completed',
      updatedAt: 1,
      save: { status: 'saved' },
    });
    expect((await change('archive', ref('file'))).changed).toBe(1);
    expect(next.mock.calls).toEqual([
      [{ generation: before.generation, revision: before.revision }],
      [
        {
          generation: before.generation,
          revision: before.revision + 1,
          patch: {
            'export:file': { result: 'completed:saved:1', archivedAt: expect.any(Number) },
          },
        },
      ],
    ]);
    const reopened = new TaskArchiveStore(legacyPath);
    expect(reopened.get(legacyId)?.snapshot?.details).toEqual(['详细内容']);
    expect(reopened.get('export:file')?.result).toBe('completed:saved:1');
  } finally {
    subscription.unsubscribe();
  }
});

it('完成后立即归档的应用回执跨数据源共享，账号回执只在原数据源显示', async () => {
  const model = backgroundTasks.start({ kind: 'model', name: '模型', foreground: true });
  const original = backgroundTasks.start({
    kind: 'resource',
    name: '原图',
    scope: { uin: binding.expectedAccountUin, configId: binding.expectedAccountConfigId },
  });
  const next = vi.fn();
  const before = await caller.summaries(binding);
  const subscription = (await caller.changes(binding)).subscribe({ next });
  try {
    archiveCompletedTask(fixture.root, model);
    expect(await caller.list(binding)).toEqual({});
    backgroundTasks.finish(model, 'completed', { details: ['模型已可用'] });
    backgroundTasks.finish(original, 'completed');
    archiveCompletedTask(fixture.root, model);
    archiveCompletedTask(fixture.root, original);
    const modelRow = backgroundTasks.snapshot().find((task) => task.id === model)!;
    const modelRef = { id: `background:host:${model}`, result: backgroundResult(modelRow) };
    const originalKey = `background:host:${original}`;
    expect(next.mock.calls.map(([event]) => event.revision)).toEqual([
      before.revision,
      before.revision + 1,
      before.revision + 2,
    ]);
    expect((await caller.list(binding))[originalKey]?.archivedAt).toEqual(expect.any(Number));
    fixture.configId = 'other-source';
    const other = { ...binding, expectedAccountConfigId: fixture.configId };
    const otherEntries = await caller.list(other);
    expect(Object.keys(otherEntries)).toEqual([modelRef.id]);
    expect(isTaskArchived(otherEntries[modelRef.id], modelRef.result)).toBe(true);
    expect((await caller.change({ ...other, action: 'restore', tasks: [modelRef] })).changed).toBe(
      1,
    );
    fixture.configId = binding.expectedAccountConfigId;
    archiveCompletedTask(fixture.root, model);
    expect((await caller.list(binding))[modelRef.id]).toMatchObject({ restored: true });
    expect((await change('archive', modelRef)).changed).toBe(1);
    backgroundTasks.remove(model);
    expect(await caller.detail({ ...binding, ...modelRef })).toMatchObject({
      details: ['模型已可用'],
    });
    expect(await caller.remove({ ...binding, task: modelRef })).toBe(true);
    expect((await caller.list(binding))[modelRef.id]).toMatchObject({ deleted: true });
  } finally {
    subscription.unsubscribe();
    backgroundTasks.remove(model);
    backgroundTasks.remove(original);
  }
});

it('仅完整且有结果的任务接受已读自动归档', async () => {
  const tasks = [
    { kind: 'album-upload', groupAlbum: { groupCode: '123', albumId: 'album' } },
    { kind: 'favorite-import' },
    { kind: 'calendar' },
    { kind: 'resource', destination: 'resource-cleanup' },
    { kind: 'resource' },
    { kind: 'album-upload' },
    { kind: 'favorite-import', needsConfirmation: true },
    { kind: 'calendar', subtasks: [{ label: '日期', done: 1, total: 2, failed: 1 }] },
    { kind: 'update' },
  ] satisfies Pick<
    BackgroundTask,
    'kind' | 'groupAlbum' | 'needsConfirmation' | 'subtasks' | 'destination'
  >[];
  const ids = tasks.map((task) => backgroundTasks.start({ ...task, name: task.kind }));
  const jobs = [
    { id: 'single', status: 'completed', targets: [{}], observed: 1, updatedAt: 1 },
    { id: 'empty', status: 'completed', targets: [{}], plannedSeqs: 0, observed: 0, updatedAt: 1 },
    { id: 'batch', status: 'completed', targets: [{}, {}], observed: 2, updatedAt: 1 },
    { id: 'unknown', status: 'completed', targets: [{}], observed: 0, updatedAt: 1 },
    {
      id: 'unparsed',
      status: 'completed',
      targets: [{}],
      observed: 1,
      unparsedOrEmpty: 1,
      updatedAt: 1,
    },
    { id: 'partial', status: 'partial', targets: [{}], observed: 1, updatedAt: 1 },
  ];
  fixture.roaming.push(...jobs);
  try {
    for (const id of ids) backgroundTasks.finish(id, 'completed');
    const refs = ids.map((id) => ({
      id: `background:host:${id}`,
      result: backgroundResult(backgroundTasks.snapshot().find((task) => task.id === id)!),
    }));
    const roaming = jobs.map(({ id, status }) => ({ id: `roaming:${id}`, result: `${status}:1` }));
    expect(await caller.list(binding)).toEqual({});
    expect((await change('auto', ...refs, ...roaming)).changed).toBe(7);
    expect(Object.keys(await caller.list(binding))).toEqual([
      ...refs.slice(0, 4).map(({ id }) => id),
      ...roaming.slice(0, 3).map(({ id }) => id),
    ]);
  } finally {
    for (const id of ids) backgroundTasks.remove(id);
    fixture.roaming.splice(1);
  }
});

it.each([
  ['failed', 35, 'record'],
  ['cancelled', 0, 'record'],
  ['completed', 100, 'auto'],
] as const)('保存 %s 转发回执时保留实际进度 %i%%', async (status, progress, action) => {
  const id = 'background:window:forward';
  const result = `${status}:2`;
  const ref = {
    id,
    result,
    receipt: {
      id: 'forward',
      kind: 'forward' as const,
      name: '转发任务',
      status,
      progress,
      forwardTargets: [{ id: 'group', name: '转发群', kind: 'group' as const, conv: '123' }],
      startedAt: 1,
      updatedAt: 2,
      finishedAt: 2,
    },
  };
  expect((await change(action, ref)).changed).toBe(1);
  const entry = (await caller.summaries(binding)).entries[id];
  expect(isTaskArchived(entry, result)).toBe(action === 'auto');
  expect(entry?.snapshot).toMatchObject({
    status,
    progress,
  });
  expect(await caller.detail({ ...binding, id, result })).toMatchObject({
    status,
    progress,
    forwardTargets: ref.receipt.forwardTargets,
  });
});

it('归档完整保存结果但不清理产物，恢复抑制当前结果的自动归档，仅归档后才删除', async () => {
  fixture.exports.set('file', {
    id: 'file',
    status: 'completed',
    updatedAt: 1,
    save: { status: 'saved' },
    resource: { kind: 'media' },
  });
  const task = ref('file');
  expect(await caller.remove({ ...binding, task })).toBe(false);
  expect((await change('auto', task)).changed).toBe(1);
  expect(fixture.remove).not.toHaveBeenCalled();
  const reopened = new TaskArchiveStore(
    join(fixture.root, 'config', 'accounts', 'source', 'task-archive.json'),
  );
  expect(reopened.snapshot()[task.id]).toMatchObject({
    result: task.result,
    seen: true,
    archivedAt: expect.any(Number),
  });
  expect((await change('restore', task)).changed).toBe(1);
  expect((await caller.list(binding))[task.id]).toMatchObject({ restored: true, seen: true });
  expect((await change('auto', task)).changed).toBe(0);
  expect(await caller.remove({ ...binding, task })).toBe(false);
  expect((await change('archive', task)).changed).toBe(1);
  expect(await caller.remove({ ...binding, task })).toBe(true);
  expect(fixture.remove.mock.calls).toEqual([['file']]);
  expect(await caller.list(binding)).toEqual({});
});

it('手动归档涵盖暂停和待保存，排队、运行、保存和收尾期间不可归档', async () => {
  for (const [id, status, save] of [
    ['waiting', 'completed', undefined],
    ['waiting-save', 'completed', 'pending'],
    ['queued', 'pending', undefined],
    ['running', 'running', undefined],
    ['saving', 'completed', 'saving'],
    ['paused', 'paused', undefined],
    ['finalizing', 'paused', undefined],
    ['formal', 'completed', 'saved'],
    ['failed', 'failed', undefined],
  ] as const)
    fixture.exports.set(id, {
      id,
      status,
      updatedAt: 1,
      save: save ? { status: save } : undefined,
    });
  fixture.finalizing.add('finalizing');
  const selected = [...fixture.exports.values()].map((task) =>
    exportTaskResult(task as Parameters<typeof exportTaskResult>[0]),
  );
  expect((await change('auto', ...selected)).changed).toBe(0);
  expect((await change('archive', ref('formal', 'completed:saved:0'))).changed).toBe(0);
  expect((await change('archive', ...selected)).changed).toBe(5);
  expect(Object.keys(await caller.list(binding))).toEqual([
    'export:waiting',
    'export:waiting-save',
    'export:paused',
    'export:formal',
    'export:failed',
  ]);
  const paused = ref('paused', 'paused::1');
  expect((await change('restore', paused)).changed).toBe(1);
  expect(fixture.exports.get('paused')?.status).toBe('paused');
  expect(fixture.resume).not.toHaveBeenCalled();
  fixture.exports.get('formal')!.updatedAt = 2;
  expect(await caller.remove({ ...binding, task: ref('formal') })).toBe(false);
  fixture.configId = 'backup';
  await expect(caller.list(binding)).rejects.toThrow('数据源已切换');
  expect(await caller.list({ ...binding, expectedAccountConfigId: 'backup' })).toEqual({});
});

it('浏览器发起下载后仍需确认，恢复记录不会被原生回执再次归档', async () => {
  const browser = taskArchiveRouter.createCaller({ authorize: () => {} });
  fixture.exports.set('web', {
    id: 'web',
    status: 'completed',
    updatedAt: 2,
    resource: { kind: 'media' },
  });
  const task = ref('web', 'completed::2');
  const apply = (action: Parameters<typeof caller.change>[0]['action']) =>
    browser.change({ ...binding, action, tasks: [task] });
  expect((await apply('auto')).changed).toBe(0);
  expect((await apply('confirm-delivery')).changed).toBe(0);
  expect((await apply('auto-delivery')).changed).toBe(0);
  expect((await apply('archive')).changed).toBe(1);
  expect((await apply('restore')).changed).toBe(1);
  expect((await apply('deliver')).changed).toBe(1);
  expect((await apply('auto')).changed).toBe(0);
  expect((await apply('auto-delivery')).changed).toBe(0);
  expect((await apply('confirm-delivery')).changed).toBe(1);
});

it('原生保存回执只归档同次完整的轻量结果', async () => {
  const browser = taskArchiveRouter.createCaller({ authorize: () => {} });
  for (const [id, resource] of [
    ['complete', { kind: 'group-files', saveSelection: true }],
    ['partial', { kind: 'group-files', saveSelection: true, failed: 1 }],
    ['formal', { kind: 'group-files' }],
  ] as const) {
    fixture.exports.set(id, { id, status: 'completed', updatedAt: 2, resource });
    const task = ref(id, 'completed::2');
    const apply = (action: Parameters<typeof caller.change>[0]['action']) =>
      browser.change({ ...binding, action, tasks: [task] });
    await apply('deliver');
    expect((await apply('auto-delivery')).changed).toBe(id === 'complete' ? 1 : 0);
  }
});

it('已归档的暂停导出直接续作，拒绝或版本过期时保留归档', async () => {
  fixture.exports.set('file', { id: 'file', status: 'paused', updatedAt: 1 });
  const task = ref('file', 'paused::1');
  expect((await change('archive', task)).changed).toBe(1);
  expect(fixture.exports.get('file')?.status).toBe('paused');
  expect(await caller.resume({ ...binding, task: ref('file', 'paused::0') })).toEqual({
    resumed: false,
  });
  expect(fixture.resume).not.toHaveBeenCalled();
  fixture.resume.mockReturnValueOnce(false);
  expect(await caller.resume({ ...binding, task })).toEqual({ resumed: false });
  expect((await caller.list(binding))[task.id]?.archivedAt).toEqual(expect.any(Number));
  expect(await caller.resume({ ...binding, task })).toMatchObject({
    resumed: true,
    delta: { patch: { [task.id]: null } },
  });
  expect(fixture.exports.get('file')?.status).toBe('pending');
  expect(await caller.list(binding)).toEqual({});
});

it('等待核对的暂停回执可以归档和取消归档', async () => {
  const task = {
    id: 'background:window:forward',
    result: 'paused:2',
    receipt: {
      id: 'forward',
      name: '合成转发',
      kind: 'forward',
      status: 'paused',
      needsConfirmation: true,
      startedAt: 1,
      updatedAt: 2,
    },
  } as const;
  expect((await change('archive', task)).changed).toBe(1);
  expect(await caller.resume({ ...binding, task })).toEqual({ resumed: false });
  expect((await change('restore', task)).changed).toBe(1);
  expect((await caller.list(binding))[task.id]).toMatchObject({
    restored: true,
    snapshot: { status: 'paused', needsConfirmation: true },
  });
});

it('闪传接受续作前保留归档并避免同一记录被重复操作', async () => {
  const task = { id: 'flash:download', result: 'failed:2' };
  expect((await change('archive', task)).changed).toBe(1);
  const accepted = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  fixture.retryFlash.mockImplementationOnce(() => {
    started.resolve();
    return accepted.promise;
  });
  const resuming = caller.resume({ ...binding, task });
  await started.promise;
  try {
    expect(fixture.retryFlash).toHaveBeenCalledWith('download', { background: true });
    expect(await caller.resume({ ...binding, task })).toEqual({ resumed: false });
    expect((await change('restore', task)).changed).toBe(0);
    expect(await caller.remove({ ...binding, task })).toBe(false);
    expect((await caller.list(binding))[task.id]?.archivedAt).toEqual(expect.any(Number));
  } finally {
    accepted.resolve(true);
  }
  expect(await resuming).toMatchObject({ resumed: true });
  expect(await caller.list(binding)).toEqual({});
});

it('暂停的漫游和后台任务沿用原续作操作', async () => {
  const id = backgroundTasks.start({ kind: 'model', name: '合成模型' });
  backgroundTasks.finish(id, 'paused');
  backgroundTasks.setActions(id, [
    { id: 'continue', label: '继续下载', run: () => backgroundTasks.resume(id) },
  ]);
  const model = backgroundTasks.snapshot().find((task) => task.id === id)!;
  const roaming = { id: 'roaming:check', result: 'paused:2' };
  const download = { id: `background:host:${id}`, result: `paused:${model.updatedAt}` };
  try {
    expect((await change('archive', roaming, download)).changed).toBe(2);
    expect(await caller.resume({ ...binding, task: roaming })).toMatchObject({ resumed: true });
    expect(fixture.startRoaming).toHaveBeenCalledWith('check');
    expect(await caller.resume({ ...binding, task: download })).toMatchObject({ resumed: true });
    expect(backgroundTasks.snapshot().find((task) => task.id === id)?.status).toBe('running');
    expect(await caller.list(binding)).toEqual({});
  } finally {
    backgroundTasks.finish(id, 'cancelled');
    backgroundTasks.remove(id);
  }
});
