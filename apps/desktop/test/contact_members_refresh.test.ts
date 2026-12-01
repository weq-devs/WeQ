import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import type { DbWatchService } from '@weq/service';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountServices } from '../src/main/context/app_context';
import { ContactDirectoryRuntime } from '../src/main/context/contact_metrics';
import { backgroundTasks } from '../src/main/background_tasks';
import { taskArchiveStore } from '../src/main/task_archive';
import { watchTaskPage } from '../src/main/task_page';
import { createContactMetricsRouter } from '../src/main/ipc/routers/contact_metrics';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function setup(existingRoot?: string) {
  const root = existingRoot ?? (await mkdtemp(join(tmpdir(), 'weq-member-refresh-')));
  let online = true;
  const services = {
    profile: { listBuddies: vi.fn(async () => []), profilesByUids: vi.fn() },
    accountWrite: { commonRelationships: vi.fn() },
    peerStats: { getQqLevel: vi.fn(), getLikeCount: vi.fn() },
    groupInfo: {
      setMemberRosterCache: vi.fn(),
      setGroupProfileCache: vi.fn(),
      disposeGroupProfiles: vi.fn(),
      listGroupDirectory: vi.fn(async () => [
        { groupCode: '10001', memberCount: 2 },
        { groupCode: '20002', memberCount: 2 },
      ]),
      refreshGroupMembers: vi.fn(async (_code: string) => 2),
      getRelationGraphSummary: vi.fn(async () => ({})),
      listExportMembers: vi.fn(),
      listAllGroups: vi.fn(),
      listAllGroupsExt: vi.fn(),
    },
  };
  const runtime = new ContactDirectoryRuntime(
    services as unknown as AccountServices,
    {
      context: { uin: '99999' },
      profileInfo: { dbPath: '/synthetic/profile.db' },
      groupMembers: { dbPath: '/synthetic/groups.db' },
      groupMsgs: { sourcePath: '/synthetic/group-msg.db' },
    } as unknown as AccountSession,
    root,
    { mount: () => ({ unmount() {} }) } as unknown as DbWatchService,
    () => online,
    () => true,
    'synthetic',
    60_000,
    undefined,
    root,
  );
  await Promise.resolve();
  services.profile.listBuddies.mockClear();
  cleanup.push(async () => {
    await runtime.dispose();
    if (!existingRoot) await rm(root, { recursive: true, force: true });
  });
  return { root, runtime, services, setOnline: (value: boolean) => (online = value) };
}

it('群成员刷新先重算群交集，完整结果写入后归档', async () => {
  const { root, runtime, services } = await setup();
  const graph = Promise.withResolvers<object>();
  services.groupInfo.getRelationGraphSummary.mockReturnValueOnce(graph.promise);
  const changed = vi.fn();
  runtime.cache.on('relationGraphChanged', changed);
  const caller = createContactMetricsRouter(() => runtime).createCaller({});
  const input = {
    expectedAccountUin: '99999',
    expectedAccountConfigId: 'synthetic',
    target: 'groupMembers' as const,
  };
  const notify = vi.fn();
  const subscription = (await caller.changed(input)).subscribe({ next: notify });
  cleanup.push(async () => subscription.unsubscribe());
  const id = await caller.rebuild(input);
  const archives = taskArchiveStore(root, 'synthetic');
  const key = `background:host:${id}`;
  await vi.waitFor(() => expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledOnce());
  expect(archives.get(key)).toBeUndefined();
  graph.resolve({});
  await vi.waitFor(() => expect(archives.get(key)?.archivedAt).toEqual(expect.any(Number)));
  expect(runtime.cache.progress.status).toBe('completed');
  expect(services.groupInfo.refreshGroupMembers.mock.calls).toEqual([['10001'], ['20002']]);
  expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledTimes(1);
  expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledWith({ force: true });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith({ base: false, relationGraph: true });
  expect(services.groupInfo.listExportMembers).not.toHaveBeenCalled();
  expect(services.groupInfo.listAllGroups).not.toHaveBeenCalled();
  expect(services.groupInfo.listAllGroupsExt).not.toHaveBeenCalled();
  expect(services.profile.listBuddies).not.toHaveBeenCalled();
  expect(services.profile.profilesByUids).not.toHaveBeenCalled();
  expect(services.accountWrite.commonRelationships).not.toHaveBeenCalled();
  expect(backgroundTasks.snapshot().find((task) => task.id === id)).toMatchObject({
    status: 'completed',
    progress: 100,
    name: '更新全部群成员并重算群交集',
  });
});

it('个别群失败继续更新其余群并重算，任务可只重试失败群', async () => {
  const { runtime, services } = await setup();
  services.groupInfo.refreshGroupMembers.mockRejectedValueOnce(new Error('合成网络错误'));
  const id = await runtime.rebuild(false, undefined, 'all', 'groupMembers');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('failed'));
  expect(services.groupInfo.refreshGroupMembers).toHaveBeenCalledTimes(2);
  expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledTimes(1);
  await backgroundTasks.act(id!, 'retry');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('completed'));
  expect(services.groupInfo.refreshGroupMembers.mock.calls).toEqual([
    ['10001'],
    ['20002'],
    ['10001'],
  ]);
  expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledTimes(2);
});

it('离线沿用任务暂停和继续，不以本地名单假冒在线更新，也不误复用另一范围任务', async () => {
  const { runtime, services, setOnline } = await setup();
  setOnline(false);
  const id = await runtime.rebuild(false, undefined, 'all', 'groupMembers');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('paused'));
  expect(services.groupInfo.refreshGroupMembers).not.toHaveBeenCalled();
  expect(services.groupInfo.getRelationGraphSummary).not.toHaveBeenCalled();
  expect(await runtime.rebuild(false, undefined, 'all', 'groupMembers')).toBe(id);
  await expect(runtime.rebuild()).rejects.toThrow('另一范围');
  setOnline(true);
  await backgroundTasks.act(id!, 'resume');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('completed'));
  expect(services.groupInfo.refreshGroupMembers).toHaveBeenCalledTimes(2);
});

it('手动暂停收尾后重开，从原名单的剩余群继续，不重复查询或纳入新群', async () => {
  const { root, runtime, services } = await setup();
  const first = Promise.withResolvers<number>();
  services.groupInfo.refreshGroupMembers.mockReturnValueOnce(first.promise);
  const id = (await runtime.rebuild(false, undefined, 'all', 'groupMembers'))!;
  await vi.waitFor(() => expect(services.groupInfo.refreshGroupMembers).toHaveBeenCalledOnce());
  await backgroundTasks.act(id, 'pause');
  expect(backgroundTasks.snapshot().find((task) => task.id === id)?.statusLabel).toBe('暂停收尾中');
  first.resolve(2);
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('paused'));
  expect(services.groupInfo.refreshGroupMembers.mock.calls).toEqual([['10001']]);
  expect(services.groupInfo.getRelationGraphSummary).not.toHaveBeenCalled();
  await runtime.dispose();

  const reopened = await setup(root);
  try {
    reopened.services.groupInfo.listGroupDirectory.mockResolvedValue([
      { groupCode: '10001', memberCount: 2 },
      { groupCode: '20002', memberCount: 2 },
      { groupCode: '30003', memberCount: 2 },
    ]);
    expect(reopened.runtime.status()).toMatchObject({
      taskId: id,
      progress: { status: 'paused', done: 1, total: 2 },
    });
    expect(reopened.services.groupInfo.refreshGroupMembers).not.toHaveBeenCalled();
    await backgroundTasks.act(id, 'resume');
    await vi.waitFor(() => expect(reopened.runtime.cache.progress.status).toBe('completed'));
    expect(reopened.services.groupInfo.refreshGroupMembers.mock.calls).toEqual([['20002']]);
    expect(reopened.services.groupInfo.getRelationGraphSummary).toHaveBeenCalledOnce();
  } finally {
    await reopened.runtime.dispose();
  }
});

it('取消后不再启动下一个群，继续仍复用原任务并在最后重算', async () => {
  const { runtime, services } = await setup();
  let release!: () => void;
  services.groupInfo.refreshGroupMembers.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(2);
      }),
  );
  const id = await runtime.rebuild(false, undefined, 'all', 'groupMembers');
  await vi.waitFor(() => expect(release).toBeDefined());
  await backgroundTasks.act(id!, 'stop');
  release();
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('cancelled'));
  expect(services.groupInfo.refreshGroupMembers.mock.calls).toEqual([['10001']]);
  expect(services.groupInfo.getRelationGraphSummary).not.toHaveBeenCalled();
  await backgroundTasks.act(id!, 'retry');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('completed'));
  expect(services.groupInfo.refreshGroupMembers.mock.calls).toEqual([['10001'], ['20002']]);
  expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledTimes(1);
});

it('本地资料准备阶段取消后仍可重新准备，不误用尚未创建的在线队列', async () => {
  const { runtime, services } = await setup();
  let release!: () => void;
  services.groupInfo.listGroupDirectory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve([]);
      }),
  );
  const id = await runtime.rebuild(false, undefined, 'all', 'groupMembers');
  await vi.waitFor(() => expect(release).toBeDefined());
  await backgroundTasks.act(id!, 'stop');
  release();
  await vi.waitFor(() =>
    expect(backgroundTasks.snapshot().find((task) => task.id === id)?.actions).toContainEqual({
      id: 'retry',
      label: '重新准备',
    }),
  );
  await backgroundTasks.act(id!, 'retry');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('completed'));
  expect(services.groupInfo.listGroupDirectory).toHaveBeenCalledTimes(2);
  expect(services.groupInfo.refreshGroupMembers).toHaveBeenCalledTimes(2);
});

it('重算失败不标为完成，重试只重算而不重复拉取已成功名单', async () => {
  const { runtime, services } = await setup();
  services.groupInfo.getRelationGraphSummary.mockRejectedValueOnce(new Error('合成重算失败'));
  const id = await runtime.rebuild(false, undefined, 'all', 'groupMembers');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('failed'));
  expect(backgroundTasks.snapshot().find((task) => task.id === id)?.statusLabel).toBe('部分完成');
  expect(runtime.status().relationGraphRevision).toBe(0);
  await backgroundTasks.act(id!, 'retry');
  await vi.waitFor(() => expect(runtime.cache.progress.status).toBe('completed'));
  expect(services.groupInfo.refreshGroupMembers).toHaveBeenCalledTimes(2);
  expect(services.groupInfo.getRelationGraphSummary).toHaveBeenCalledTimes(2);
  expect(runtime.status().relationGraphRevision).toBe(1);
});

it.each([false, true])('群交集在重算期间仍保留原位进度（中途离开：%s）', async (leavesEarly) => {
  const { runtime, services } = await setup();
  let release!: () => void;
  services.groupInfo.getRelationGraphSummary.mockImplementationOnce(
    () => new Promise((resolve) => (release = () => resolve({}))),
  );
  const caller = createContactMetricsRouter(() => runtime).createCaller({});
  const binding = { expectedAccountUin: '99999', expectedAccountConfigId: 'synthetic' };
  let pageId: string | undefined;
  const page = watchTaskPage().subscribe({
    next: (id) => {
      pageId = id;
    },
  });
  cleanup.push(async () => page.unsubscribe());
  const id = await caller.rebuild({ ...binding, target: 'groupMembers', pageId });
  await vi.waitFor(() => expect(release).toBeDefined());
  const snapshot = vi.spyOn(runtime.cache, 'snapshot');
  expect(await caller.status(binding)).toMatchObject({
    taskId: id,
    target: 'groupMembers',
    foreground: true,
    relationGraphRevision: 0,
    progress: { status: 'running', done: 2, total: 2, phase: '重新计算群交集' },
  });
  expect(snapshot).not.toHaveBeenCalled();
  expect(backgroundTasks.snapshot().find((task) => task.id === id)?.status).toBe('running');
  if (leavesEarly) {
    page.unsubscribe();
    expect(await caller.status(binding)).toMatchObject({ taskId: id, foreground: false });
  }
  release();
  await vi.waitFor(() => expect(runtime.status().progress.status).toBe('completed'));
  page.unsubscribe();
  expect(await caller.status(binding)).toMatchObject({
    relationGraphRevision: 1,
    foreground: !leavesEarly,
  });
});
