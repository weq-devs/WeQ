import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CurrentTaskList } from '../src/renderer/src/components/tasks/CurrentTaskList';
import { LongTaskRow, type LongTaskItem } from '../src/renderer/src/components/tasks/LongTaskRow';
import { orderLongTasks } from '../src/renderer/src/components/tasks/LongTaskRow.shared';
import type { UiTask } from '../src/renderer/src/views/export/TaskList';
import { renderToStaticMarkup } from 'react-dom/server';
import { useWorkspaceMenu } from '../src/renderer/src/state/workspaceMenu';
import { dismissCloneTask, getCloneTasks } from '../src/renderer/src/views/agentlab/cloneTaskStore';
import {
  localBackgroundTasks,
  restoreWindowTaskReceipts,
} from '../src/renderer/src/state/backgroundTasks';
import type { BackgroundTask } from '../src/shared/background_task';
import { TaskQuickActions } from '../src/renderer/src/components/tasks/TaskQuickActions';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { useDbRepairWindow } from '../src/renderer/src/state/dbRepairWindow';
import { backgroundTaskNavigation } from '../src/renderer/src/components/tasks/backgroundTaskNavigation';
import { onOpenSettingsRequest } from '../src/renderer/src/lib/callSettingsBridge';
import { bindAccountState } from '../src/renderer/src/lib/clientPreferences';
import { onNotificationNavigation } from '../src/renderer/src/lib/notificationNavigation.shared';
import { TaskResultNavigationContext } from '../src/renderer/src/lib/taskResultNavigation';
import { downloadTaskFile } from '../src/renderer/src/lib/taskDownload';
import {
  exportTaskDisplay,
  roamingTaskDisplay,
  taskDisplayTitle,
  taskNoticeTitle,
} from '@weq/service/task-display';
import { taskTypeLabel } from '../src/renderer/src/views/export/TaskList.shared';
import type { TaskArchive } from '../src/shared/task_archive';
import { summarizeWorkspaceTasks } from '../src/renderer/src/lib/workspaceIndicators';

it('冷启只恢复转发及群相册回执，不提供再次提交；尚未提交 QQ 的上传不会标成未知', () => {
  const scope = { uin: 'fixture-account', configId: 'fixture-source' };
  const list = [
    {
      task: {
        id: 'cold-forward',
        kind: 'forward',
        name: '合成转发',
        scope,
        status: 'running',
        details: ['第 1 条：已开始发送，结果待核对'],
        actions: [{ id: 'send' }],
      },
    },
    {
      task: {
        id: 'cold-upload',
        kind: 'album-upload',
        name: '合成视频',
        scope,
        status: 'running',
        actions: [{ id: 'upload' }],
      },
      upload: { submitted: false, groupCode: '1', albumId: 'album' },
    },
  ];
  const keys = list.map((item) => `weq-window-task-v1:${item.task.id}`);
  const storage = {
    length: 2,
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => JSON.stringify(list[keys.indexOf(key)]),
    removeItem: vi.fn(),
  };
  try {
    restoreWindowTaskReceipts(storage);
    expect(
      localBackgroundTasks.snapshot().find((task) => task.id === 'cold-forward'),
    ).toMatchObject({ status: 'paused', actions: [], details: list[0]?.task.details });
    expect(localBackgroundTasks.snapshot().find((task) => task.id === 'cold-upload')).toMatchObject(
      { status: 'cancelled', actions: [] },
    );
  } finally {
    for (const { task } of list) localBackgroundTasks.remove(task.id);
  }
});

const fixture = vi.hoisted(() => ({
  accountId: 'fixture-account',
  roamingStatus: 'paused',
  plannedSeqs: 100,
  roamingObserved: 0,
  flashStatus: 'pending',
  flashCount: 1,
  flashCanRetry: false,
  retryFlash: vi.fn(async () => true),
  web: false,
  confirm: vi.fn(async () => false),
  archive: {} as TaskArchive,
  changeArchive: vi.fn(
    async (_input: { action: string; tasks: { id: string; result: string }[] }) => ({
      changed: _input.tasks.length,
    }),
  ),
  deleteArchive: vi.fn(async () => true),
  resumeArchive: vi.fn(async (_input: { task: { id: string; result: string } }) => ({
    resumed: true,
  })),
  invalidate: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  background: [] as BackgroundTask[],
  backgroundRefetch: vi.fn(),
  taskAct: vi.fn(async () => true),
  taskRemove: vi.fn(async () => true),
  pauseRoaming: vi.fn(async () => true),
  cancelRoaming: vi.fn(async () => true),
  startRoaming: vi.fn(async () => true),
  removeRoaming: vi.fn(async () => true),
  cancelFlash: vi.fn(async () => true),
  openFlash: vi.fn(async () => ({ ok: true })),
  activeRoaming: null as string | null,
}));
vi.mock('../src/renderer/src/lib/target', () => ({
  get IS_WEB() {
    return fixture.web;
  },
}));
vi.mock('../src/renderer/src/lib/target.shared', () => ({
  get IS_WEB() {
    return fixture.web;
  },
}));
vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: (select: (state: { openedUin: string }) => unknown) =>
    select({ openedUin: fixture.accountId }),
}));
vi.mock('../src/renderer/src/hooks/useQQAutoRefresh', () => ({
  useQQReadActivity: () => ({ enabled: true }),
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  useDialog: (select: (state: unknown) => unknown) =>
    select({
      confirm: fixture.confirm,
      showInfo: fixture.info,
      showError: fixture.error,
    }),
}));
vi.mock('../src/renderer/src/components/Dialog.shared', () => ({
  useDialog: (select: (state: unknown) => unknown) =>
    select({
      confirm: fixture.confirm,
      showInfo: fixture.info,
      showError: fixture.error,
    }),
}));
vi.mock('../src/renderer/src/components/RoamingBackfillPanel', () => ({
  RoamingBackfillPanel: ({ taskId }: { taskId: string }) => h('span', null, `漫游详情 ${taskId}`),
}));
vi.mock('../src/renderer/src/views/agentlab/cloneTaskStore', () => {
  const tasks = [
    {
      personaId: 'same-id',
      accountId: 'fixture-account',
      name: '合成克隆',
      status: 'running',
      phase: '训练中',
      percent: 25,
    },
  ];
  return {
    getCloneTasks: () => tasks,
    subscribeCloneTasks: () => () => {},
    dismissCloneTask: vi.fn(),
  };
});
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    backgroundTasks: { act: { mutate: fixture.taskAct }, remove: { mutate: fixture.taskRemove } },
    taskArchive: {
      change: { mutate: fixture.changeArchive },
      remove: { mutate: fixture.deleteArchive },
      resume: { mutate: fixture.resumeArchive },
    },
    account: {
      roamingBackfill: {
        pause: { mutate: fixture.pauseRoaming },
        cancel: { mutate: fixture.cancelRoaming },
        start: { mutate: fixture.startRoaming },
        remove: { mutate: fixture.removeRoaming },
      },
      flashCancelDownloadTask: { mutate: fixture.cancelFlash },
      flashRetryDownloadTask: { mutate: fixture.retryFlash },
      flashOpenDownloadOutput: { mutate: fixture.openFlash },
    },
  },
  trpc: {
    taskArchive: {
      summaries: { useQuery: () => ({ data: { entries: fixture.archive } }) },
      detail: { useQuery: () => ({ data: null }) },
    },
    dbRepair: { maintenance: { useQuery: () => ({ data: null }) } },
    backgroundTasks: {
      details: { useQuery: () => ({ data: [] }) },
      logs: { useQuery: () => ({ data: [] }) },
      list: {
        useQuery: () => ({
          data: fixture.background,
          isLoading: false,
          refetch: fixture.backgroundRefetch,
        }),
      },
    },
    useUtils: () => ({
      taskArchive: { summaries: { invalidate: fixture.invalidate } },
      account: {
        flashListDownloadTasks: { invalidate: fixture.invalidate },
        listExportTasks: { invalidate: fixture.invalidate },
        getExportOutputReceipt: { invalidate: fixture.invalidate },
        roamingBackfill: { list: { invalidate: fixture.invalidate } },
      },
    }),
    account: {
      flashDownloadTaskLogs: { useQuery: () => ({ data: [] }) },
      getAccountConfig: {
        useQuery: () => ({ data: { uin: fixture.accountId, configId: 'fixture-config' } }),
      },
      roamingBackfill: {
        list: {
          useQuery: () => ({
            data: {
              historyVersion: 2,
              activeId: fixture.activeRoaming,
              jobs: [
                {
                  id: 'same-id',
                  targets: [
                    {
                      kind: 'group',
                      conv: '123',
                      name: '合成漫游',
                      firstObservedSeq: fixture.roamingObserved > 0 ? '22' : undefined,
                    },
                  ],
                  observed: fixture.roamingObserved,
                  status: fixture.roamingStatus,
                  plannedSeqs: fixture.plannedSeqs,
                  remainingSeqs: fixture.plannedSeqs > 0 ? 75 : 0,
                  pendingSeqs:
                    fixture.plannedSeqs > 0 && fixture.roamingStatus !== 'partial' ? 50 : 0,
                  options: { transport: 'sso' },
                },
              ],
            },
          }),
        },
      },
      flashListDownloadTasks: {
        useQuery: () => ({
          data: [
            {
              id: 'same-id',
              name: '合成闪传',
              status: fixture.flashStatus,
              canRetry: fixture.flashCanRetry,
              fileSize: 100,
              downloadedBytes: 0,
              filesetName: '合成集合',
              relativePath: 'fixture.txt',
              targetPath: '/fixture',
              files:
                fixture.flashCount > 1
                  ? Array.from({ length: fixture.flashCount }, (_, index) => ({
                      id: `file-${index}`,
                      relativePath: `file-${index}.txt`,
                      targetPath: `/fixture/file-${index}.txt`,
                      status: fixture.flashStatus,
                      fileSize: 100,
                      downloadedBytes: 100,
                    }))
                  : [{ id: 'same-id', status: fixture.flashStatus }],
            },
          ],
        }),
      },
      flashCancelDownloadTask: { useMutation: () => ({ mutate: vi.fn() }) },
      flashRevealDownloadDir: { useMutation: () => ({ mutate: vi.fn() }) },
    },
  },
}));

afterEach(() => {
  bindAccountState(null);
  useDbRepairWindow.getState().dismiss();
  useToast.setState({ toasts: [], leaving: [] });
  for (const task of localBackgroundTasks.snapshot()) {
    localBackgroundTasks.finish(task.id, 'cancelled');
    localBackgroundTasks.remove(task.id);
  }
  fixture.background = [];
  fixture.archive = {};
  fixture.accountId = 'fixture-account';
  fixture.roamingStatus = 'paused';
  fixture.plannedSeqs = 100;
  fixture.roamingObserved = 0;
  fixture.flashStatus = 'pending';
  fixture.flashCount = 1;
  fixture.flashCanRetry = false;
  fixture.web = false;
  fixture.activeRoaming = null;
  getCloneTasks()[0]!.status = 'running';
  vi.clearAllMocks();
  fixture.confirm.mockResolvedValue(false);
  vi.unstubAllGlobals();
});

function quickButton(row: Element, label: string): HTMLButtonElement | null {
  const direct = row.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  if (direct) return direct;
  const find = () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (button) => button.textContent === label,
    ) ?? null;
  if (find()) return find();
  const more = row.querySelector<HTMLButtonElement>('[aria-label="更多操作"]');
  if (more) act(() => more.click());
  return find();
}

async function clickQuick(row: Element, label: string) {
  const button = quickButton(row, label)!;
  await act(async () => button.click());
}

describe('统一当前任务', () => {
  it.each(['split', 'page'] as const)('归档转发的详情与结果入口（%s）', async (layout) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    bindAccountState(binding);
    const task: BackgroundTask = {
      id: 'merged-forward',
      kind: 'forward',
      name: '转发回执',
      scope: { uin: binding.expectedAccountUin, configId: binding.expectedAccountConfigId },
      forwardTargets: [
        { id: '123', conv: '123', name: '群聊', kind: 'group', seq: '543' },
        { id: 'u_peer', conv: 'u_peer', name: '私聊', kind: 'c2c' },
      ],
      status: 'completed',
      details: ['已转发'],
      actions: [],
      startedAt: 1,
      updatedAt: 2,
    };
    fixture.archive = {
      'background:window:merged-forward': {
        result: 'completed:2',
        archivedAt: 3,
        snapshot: task,
      },
    };
    const navigate = vi.fn();
    const dismiss = vi.fn();
    const off = onNotificationNavigation(navigate);
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = (archived: boolean) =>
      act(() =>
        root.render(
          h(
            TaskResultNavigationContext.Provider,
            { value: { dismiss } },
            h(CurrentTaskList, {
              key: String(archived),
              archived,
              layout,
              cleanupBinding: binding,
              exports: [],
              renderExport: () => null,
            }),
          ),
        ),
      );
    const row = () =>
      [...host.querySelectorAll<HTMLButtonElement>('.weq-long-task')].find((item) =>
        item.textContent?.includes(task.name),
      )!;
    try {
      render(true);
      act(() => row().click());
      expect(host.textContent).toContain('已转发');
      expect(navigate).not.toHaveBeenCalled();
      expect(dismiss).not.toHaveBeenCalled();
      if (layout === 'page') await clickQuick(host, '返回已归档任务');
      await clickQuick(row().parentElement!, '选择转发会话');
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'forwarded-conversations',
          targets: task.forwardTargets?.map((target) => ({ ...target, avatarUrl: '' })),
        }),
      );
      expect(dismiss).toHaveBeenCalledTimes(1);
      expect(fixture.changeArchive).not.toHaveBeenCalled();

      fixture.background = [{ ...task, status: 'failed', statusLabel: '部分完成', updatedAt: 4 }];
      render(false);
      expect(row().parentElement?.querySelector('[aria-label="选择转发会话"]')).toBeNull();
      act(() => row().click());
      expect(host.textContent).toContain('部分完成');
      expect(navigate).toHaveBeenCalledTimes(1);
    } finally {
      off();
      act(() => root.unmount());
    }
  });

  it.each([1, 2])('转发至 %i 个目标时，选择器与实际打开分别处理', async (count) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    bindAccountState(binding);
    const opened = vi.fn();
    const choosing = vi.fn();
    const targets = Array.from({ length: count }, (_, index) => ({
      id: String(index),
      conv: String(index),
      name: `目标 ${index}`,
      kind: 'group' as const,
    }));
    const off = onNotificationNavigation((target) => {
      if (target.kind !== 'forwarded-conversations') return;
      expect(opened).not.toHaveBeenCalled();
      expect(target.onOpened !== undefined).toBe(count === 1);
      target.onOpened?.();
    });
    try {
      const action = backgroundTaskNavigation(
        {
          id: 'forward',
          kind: 'forward',
          name: '转发',
          status: 'completed',
          scope: { uin: binding.expectedAccountUin, configId: binding.expectedAccountConfigId },
          forwardTargets: targets,
          actions: [],
          startedAt: 1,
          updatedAt: 2,
        },
        { opened, choosing },
      );
      expect(await action?.run()).toBe(false);
      expect(opened).toHaveBeenCalledTimes(Number(count === 1));
      expect(choosing).toHaveBeenCalledTimes(Number(count === 2));
    } finally {
      off();
    }
  });

  it('Remote 回报同一次文件保存后才自动归档', async () => {
    fixture.web = true;
    const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('WeQRemote');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    const task = { id: 'flash:test', result: 'done:2' };
    try {
      await downloadTaskFile('/_download/test', binding, task);
      const anchor = click.mock.instances[0]!;
      const id = new URL(anchor.href).searchParams.get('weqTaskDownload');
      expect(id).toBeTruthy();
      window.dispatchEvent(new CustomEvent('weq-remote-task-download-saved', { detail: 'old' }));
      await Promise.resolve();
      expect(fixture.changeArchive.mock.calls.map(([input]) => input.action)).toEqual(['deliver']);
      window.dispatchEvent(new CustomEvent('weq-remote-task-download-saved', { detail: id }));
      await vi.waitFor(() =>
        expect(fixture.changeArchive).toHaveBeenLastCalledWith({
          ...binding,
          action: 'auto-delivery',
          tasks: [task],
        }),
      );
    } finally {
      click.mockRestore();
      userAgent.mockRestore();
    }
  });

  it.each([
    ['completed', 2, true],
    ['completed', 0, false],
    ['partial', 2, false],
  ] as const)(
    '漫游任务 %s、补回 %i 条时按实际结果提供消息快捷操作',
    async (status, observed, opensChat) => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      const binding = {
        expectedAccountUin: fixture.accountId,
        expectedAccountConfigId: 'fixture-config',
      };
      bindAccountState(binding);
      fixture.roamingStatus = status;
      fixture.roamingObserved = observed;
      if (!observed) fixture.plannedSeqs = 0;
      const navigate = vi.fn();
      const off = onNotificationNavigation(navigate);
      const host = document.createElement('div');
      const root = createRoot(host);
      try {
        act(() =>
          root.render(
            h(CurrentTaskList, {
              exports: [],
              renderExport: () => null,
              cleanupBinding: binding,
            }),
          ),
        );
        const row = [...host.querySelectorAll<HTMLButtonElement>('.weq-long-task')].find((item) =>
          item.textContent?.includes('合成漫游'),
        )!;
        act(() => row.click());
        expect(host.textContent).toContain('漫游详情 same-id');
        expect(navigate).not.toHaveBeenCalled();
        if (opensChat) {
          await clickQuick(row.parentElement!, '查看补回的消息');
          expect(navigate).toHaveBeenCalledWith({
            kind: 'conversation',
            conversationKind: 'group',
            conv: '123',
            seq: '22',
            dismissTaskPanel: true,
          });
        } else {
          expect(row.parentElement?.querySelector('[aria-label="查看补回的消息"]')).toBeNull();
        }
      } finally {
        off();
        act(() => root.unmount());
      }
    },
  );
  it('批量标题只读取选区数量，不拼接或读取完整名单', () => {
    const target = {
      get name(): string {
        throw new Error('批量标题不应读取对象名');
      },
    };
    const display = roamingTaskDisplay(Array.from({ length: 1330 }, () => target));
    expect(display.subject).toContain('1,330');
    expect(taskDisplayTitle(display).length).toBeLessThan(40);
    const single = { name: '含 · 分隔符\n的原名' };
    expect(roamingTaskDisplay([single]).subject).toBe(single.name);
    expect(taskDisplayTitle(roamingTaskDisplay([single]))).not.toContain('\n');
    expect(single.name).toContain('\n');
    expect(taskNoticeTitle({ action: display.action, subject: '长'.repeat(1000) })).toBe(
      display.action,
    );
  });
  it('显示分类不采用存储占位类别，也不改写原名或输出定义', () => {
    const task: UiTask = {
      id: 'classification',
      kind: 'c2c',
      name: '原始文件名',
      format: 'json',
      status: 'running',
      progress: 0,
      current: 0,
      total: 0,
    };
    expect(taskTypeLabel({ ...task, kind: 'official' })).not.toBe(taskTypeLabel(task));
    expect(taskTypeLabel({ ...task, kind: 'service' })).not.toBe(taskTypeLabel(task));
    expect(taskTypeLabel({ ...task, resource: { kind: 'composition' } })).not.toBe(
      taskTypeLabel({ ...task, resource: { kind: 'group-files' } }),
    );
    const mixed = {
      ...task,
      resource: { kind: 'group-albums' as const },
      display: { action: '导出相册', subject: '2 个相册', category: '混合来源相册' },
    };
    expect(taskTypeLabel(mixed)).toBe(mixed.display.category);
    expect(exportTaskDisplay({ ...task, resourceOnly: true }).action).not.toBe(
      exportTaskDisplay(task).action,
    );
    const mail = { ...task, resource: { kind: 'mail-messages' as const } };
    expect(exportTaskDisplay(mail).subject).toBeUndefined();
    const file = {
      ...task,
      resource: {
        kind: 'mail-attachment' as const,
        output: { kind: 'file' as const, name: '资料', extension: 'pdf' },
      },
    };
    const before = JSON.stringify(file);
    expect(exportTaskDisplay(file).subject).toBe('资料.pdf');
    expect(JSON.stringify(file)).toBe(before);
  });
  it('取消的导出、漫游和闪传在快捷列表中提供实际重试入口', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fixture.flashStatus = 'cancelled';
    fixture.flashCanRetry = true;
    fixture.roamingStatus = 'cancelled';
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    const task: UiTask = {
      id: 'retry-export',
      name: '取消资源',
      kind: 'c2c',
      format: 'json',
      status: 'cancelled',
      current: 0,
      total: 1,
      progress: 0,
      resource: { kind: 'group-files' },
      canResume: true,
      resumeMode: 'restart',
    };
    const actions = { pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), remove: vi.fn() };
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            cleanupBinding: binding,
            exports: [task],
            exportActions: actions,
            renderExport: () => null,
          }),
        ),
      );
      const row = (name: string) =>
        [...host.querySelectorAll('.weq-long-task-entry')].find((item) =>
          item.textContent?.includes(name),
        )!;
      await clickQuick(row('取消资源'), '重新下载');
      expect(actions.resume).toHaveBeenCalledWith(task);
      await clickQuick(row('合成漫游'), '重试未补区间');
      expect(fixture.startRoaming).toHaveBeenCalledWith({ id: 'same-id', retryRemaining: true });
      await clickQuick(row('合成闪传'), '重试下载');
      expect(fixture.retryFlash).toHaveBeenCalledWith({ ...binding, taskId: 'same-id' });
      expect(fixture.cancelFlash).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });
  it.each([false, true])('增强包下载任务可跳转设置，不依赖账号或下载状态（Web：%s）', (web) => {
    fixture.web = web;
    const open = vi.fn();
    const unsubscribe = onOpenSettingsRequest(open);
    try {
      for (const status of ['running', 'paused', 'completed', 'failed'] as const) {
        const task: BackgroundTask = {
          id: 'enhancement-download',
          kind: 'model',
          name: '本地文字识别',
          status,
          actions: [],
          startedAt: 1,
          updatedAt: 1,
          destination: 'enhancement-packs',
        };
        const navigation = backgroundTaskNavigation(task);
        expect(navigation?.label).toBe('打开增强包设置');
        navigation?.run();
        expect(open).toHaveBeenLastCalledWith('enhancementPacks');
        expect(backgroundTaskNavigation({ ...task, destination: undefined })).toBeNull();
      }
    } finally {
      unsubscribe();
    }
  });
  it('体检跳转只对带明确目标和账号的桌面任务显示，不按名称猜测', () => {
    const task: BackgroundTask = {
      id: 'checkup-task',
      kind: 'database',
      name: '数据库体检 · synthetic.db',
      status: 'running',
      actions: [],
      startedAt: 1,
      updatedAt: 1,
      scope: { uin: fixture.accountId },
    };
    expect(backgroundTaskNavigation(task)).toBeNull();
    task.destination = 'db-checkup';
    expect(backgroundTaskNavigation({ ...task, scope: undefined })).toBeNull();
    expect(backgroundTaskNavigation(task)).not.toBeNull();
    fixture.web = true;
    expect(backgroundTaskNavigation(task)).toBeNull();
  });
  it.each(['running', 'completed', 'failed'] as const)(
    '数据库检查记录在 %s 状态可从快捷列表和详情打开原账号、数据源及报告',
    async (status) => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      fixture.background = [
        {
          id: 'checkup-task',
          kind: 'database',
          name: '数据库体检 · synthetic.db',
          destination: 'db-checkup',
          scope: { uin: fixture.accountId, configId: 'fixture-config' },
          reportId: 'fixture-report',
          status,
          actions: [],
          startedAt: 1,
          updatedAt: 1,
        },
      ];
      const navigation = backgroundTaskNavigation(fixture.background[0]!)!;
      const host = document.createElement('div');
      const root = createRoot(host);
      const expand = vi.fn();
      try {
        for (const layout of ['compact', 'inline'] as const) {
          act(() =>
            root.render(
              h(CurrentTaskList, {
                layout,
                exports: [],
                renderExport: () => null,
                onOpenDetail: expand,
              }),
            ),
          );
          const row = [
            ...host.querySelectorAll(
              layout === 'compact' ? '.weq-long-task-entry' : '.weq-long-task',
            ),
          ].find((item) => item.textContent?.includes('数据库体检'))!;
          if (layout === 'compact') await clickQuick(row, navigation.label);
          else {
            act(() => (row as HTMLButtonElement).click());
            const open = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
              (button) => button.textContent?.trim() === navigation.label,
            );
            expect(open).toBeDefined();
            act(() => open!.click());
          }
          expect(useDbRepairWindow.getState().request).toMatchObject({
            uin: fixture.accountId,
            configId: 'fixture-config',
            reportId: 'fixture-report',
          });
          useDbRepairWindow.getState().dismiss();
        }
        expect(expand).not.toHaveBeenCalled();
        expect(fixture.taskAct).not.toHaveBeenCalled();
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('更多菜单执行中禁止重复提交，错误反馈后可重试，移除组件关闭浮层', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    let reject!: (error: Error) => void;
    const run = vi.fn(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    try {
      act(() =>
        root.render(
          h(TaskQuickActions, { actions: [{ id: 'remove', label: '移除任务', icon: null, run }] }),
        ),
      );
      expect(host.querySelectorAll('button')).toHaveLength(1);
      const item = quickButton(host, '移除任务')!;
      await act(async () => {
        item.click();
        item.click();
      });
      expect(run).toHaveBeenCalledOnce();
      expect(host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.disabled).toBe(true);
      await act(async () => reject(new Error('合成操作失败')));
      expect(fixture.error).toHaveBeenCalledWith('任务操作失败', '合成操作失败');
      expect(host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.disabled).toBe(
        false,
      );
      quickButton(host, '移除任务');
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      expect(document.querySelector('[role="menu"]')).toBeNull();
      host.remove();
    }
  });
  it('成功结果只提供打开、定位和报告，不再重复保存，多文件闪传只打开目录', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fixture.flashStatus = 'done';
    getCloneTasks()[0]!.status = 'done';
    const actions = {
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
      remove: vi.fn(),
      save: vi.fn(),
      openSaved: vi.fn(),
      report: vi.fn(),
      browserDownload: vi.fn(),
    };
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    const task: UiTask = {
      id: 'output',
      name: '结果导出',
      kind: 'c2c',
      format: 'json',
      status: 'completed',
      current: 1,
      total: 1,
      progress: 100,
      save: { status: 'saved', path: '/saved' },
      reportPath: '/report',
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const clone = vi.fn();
    const expand = vi.fn();
    const render = (exportTask = task, config = 'fixture-config') =>
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            exports: [exportTask],
            exportActions: actions,
            renderExport: () => null,
            onOpenClone: clone,
            onOpenDetail: expand,
            cleanupBinding: { ...binding, expectedAccountConfigId: config },
          }),
        ),
      );
    const row = (name: string) =>
      [...host.querySelectorAll('.weq-long-task-entry')].find((item) =>
        item.textContent?.includes(name),
      )!;
    const click = async (name: string, label: string) => {
      const button = quickButton(row(name), label)!;
      await act(async () => button.click());
    };
    try {
      render();
      act(() => row(task.name).querySelector<HTMLButtonElement>('.weq-long-task')!.click());
      expect(expand).toHaveBeenCalledTimes(1);
      expect(actions.openSaved).not.toHaveBeenCalled();
      expect(row(task.name).querySelectorAll('.weq-task-quick-actions > button')).toHaveLength(3);
      await click(task.name, '打开保存结果');
      expect(actions.openSaved).toHaveBeenLastCalledWith(task, false);
      await click(task.name, '在文件夹中显示');
      expect(actions.openSaved).toHaveBeenLastCalledWith(task, true);
      expect(quickButton(row(task.name), '保存')).toBeNull();
      expect(quickButton(row(task.name), '重试保存')).toBeNull();
      expect(host.querySelector('[aria-label="全部保存"]')).toBeNull();
      expect(actions.save).not.toHaveBeenCalled();
      await click(task.name, '完整性报告');
      expect(actions.report).toHaveBeenCalledWith(task);
      await click('合成闪传', '打开文件');
      expect(fixture.openFlash).toHaveBeenLastCalledWith({
        ...binding,
        taskId: 'same-id',
        mode: 'file',
      });
      await click('合成闪传', '在文件夹中显示');
      expect(fixture.openFlash).toHaveBeenLastCalledWith({
        ...binding,
        taskId: 'same-id',
        mode: 'reveal',
      });
      await click('合成克隆', '查看克隆体');
      expect(clone).toHaveBeenCalledWith('same-id');
      fixture.flashCount = 2;
      render();
      expect(row('合成集合').querySelector('[aria-label="打开文件"]')).toBeNull();
      await click('合成集合', '打开下载目录');
      expect(fixture.openFlash).toHaveBeenLastCalledWith({
        ...binding,
        taskId: 'same-id',
        mode: 'directory',
      });
      act(() =>
        row(task.name).querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click(),
      );
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      render(task, 'new-config');
      expect(document.querySelector('[role="menu"]')).toBeNull();
      render({
        ...task,
        status: 'paused',
        canResume: true,
        partialReady: true,
        filePath: '/partial',
        save: undefined,
      });
      await click(task.name, '保存现有进度');
      fixture.web = true;
      render();
      expect(row('合成集合').querySelector('[aria-label="打开下载目录"]')).toBeNull();
      await click(task.name, '下载到浏览器');
      expect(actions.browserDownload).toHaveBeenCalledWith(task);
      expect(expand).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
  it('联系人任务保留总进度、百分比和汇总计数', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localBackgroundTasks.start({
      kind: 'contacts',
      name: '合成联系人刷新',
      progress: 35,
      note: '7/20 个对象，0 项未完成',
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(CurrentTaskList, { exports: [], renderExport: () => null })));
      const row = [...host.querySelectorAll('.weq-long-task')].find((node) =>
        node.textContent?.includes('合成联系人刷新'),
      )!;
      expect(row.querySelector('progress')?.value).toBe(35);
      expect(row.textContent).toContain('35%');
      expect(row.textContent).toContain('7/20');
    } finally {
      act(() => root.unmount());
    }
  });
  it.each([
    'model',
    'update',
    'database',
    'backup',
    'favorite-import',
    'forward',
    'album-upload',
    'resource',
  ] as const)('%s 任务复用已注册的停止控制', async (kind) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const id = localBackgroundTasks.start({ kind, name: `快捷类别 ${kind}` });
    localBackgroundTasks.setActions(id, [
      {
        id: 'stop',
        label: '停止当前任务',
        run: () => {
          localBackgroundTasks.finish(id, 'cancelled');
          localBackgroundTasks.setActions(id, []);
        },
      },
    ]);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            exports: [],
            renderExport: () => null,
          }),
        ),
      );
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[aria-label="停止当前任务"]')!.click(),
      );
      expect(host.querySelector('[aria-label="停止当前任务"]')).toBeNull();
      expect(localBackgroundTasks.snapshot().find((task) => task.id === id)?.status).toBe(
        'cancelled',
      );
    } finally {
      act(() => root.unmount());
    }
  });
  it('小菜单按导出状态显示控制，暂停、保存与收尾时不提供归档，调用同一组导出处理器', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const actions = {
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
      remove: vi.fn(),
      save: vi.fn(),
    };
    const base: UiTask = {
      id: 'quick',
      name: '快捷导出',
      kind: 'c2c',
      format: 'json',
      status: 'running',
      progress: 10,
      current: 1,
      total: 10,
    };
    const host = document.createElement('div');
    const root = createRoot(host);
    const expand = vi.fn();
    const render = (task: UiTask) =>
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            exports: [task],
            exportActions: actions,
            renderExport: () => null,
            onOpenDetail: expand,
          }),
        ),
      );
    const row = () =>
      [...host.querySelectorAll('.weq-long-task-entry, .weq-long-task')].find((item) =>
        item.textContent?.includes(base.name),
      )!;
    const button = (label: string) => quickButton(row(), label);
    try {
      render(base);
      expect(button('彻底删除')).toBeNull();
      await act(async () => button('暂停')!.click());
      await act(async () => button('取消')!.click());
      expect(actions.pause).toHaveBeenCalledWith(base);
      expect(actions.cancel).toHaveBeenCalledWith(base);
      const paused = { ...base, status: 'paused' as const, canResume: true };
      render(paused);
      expect(button('暂停')).toBeNull();
      await act(async () => button('继续导出')!.click());
      expect(actions.resume).toHaveBeenCalledWith(paused);
      expect(button('归档')).toBeNull();
      const download: UiTask = {
        ...paused,
        resource: { kind: 'group-files' },
        resumeMode: 'restart',
        networkPaused: true,
      };
      render(download);
      expect(button('继续导出')).toBeNull();
      await act(async () => button('重新下载')!.click());
      await act(async () => button('取消下载')!.click());
      expect(actions.resume).toHaveBeenLastCalledWith(download);
      expect(actions.cancel).toHaveBeenLastCalledWith(download);
      render({ ...download, status: 'running', canResume: false, networkPaused: false });
      expect(button('暂停')).toBeNull();
      expect(button('重新下载')).toBeNull();
      expect(button('取消下载')).not.toBeNull();
      render({ ...base, status: 'pending' });
      expect(button('取消')?.disabled).toBe(false);
      render({ ...paused, isFinalizing: true });
      expect(button('取消')?.disabled).toBe(true);
      expect(button('继续导出')?.disabled).toBe(true);
      expect(button('归档')).toBeNull();
      render({ ...base, status: 'completed', save: { status: 'saving' } });
      expect(button('归档')).toBeNull();
      expect(button('保存')).toBeNull();
      expect(button('重试保存')).toBeNull();
      expect(button('取消')).toBeNull();
      for (const status of ['failed', 'interrupted'] as const) {
        const failed = { ...base, status: 'completed' as const, save: { status } };
        render(failed);
        await act(async () => button('重试保存')!.click());
        expect(actions.save).toHaveBeenLastCalledWith(failed);
      }
      render({
        ...base,
        status: 'completed',
        save: { status: 'pending', policy: { mode: 'before', directory: '/target' } },
      });
      expect(button('重试保存')).toBeNull();
      expect(button('保存结果')).toBeNull();
      render({ ...base, status: 'completed' });
      expect(button('保存结果')).not.toBeNull();
      render({ ...base, status: 'completed', save: { status: 'pending' } });
      expect(button('保存结果')).not.toBeNull();
      expect(expand).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('小菜单直接控制漫游、闪传和结束的克隆记录', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const expand = vi.fn();
    const render = () =>
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            exports: [],
            renderExport: () => null,
            onOpenDetail: expand,
            cleanupBinding: {
              expectedAccountUin: fixture.accountId,
              expectedAccountConfigId: 'fixture-config',
            },
          }),
        ),
      );
    const row = (name: string) =>
      [...host.querySelectorAll('.weq-long-task-entry')].find((item) =>
        item.textContent?.includes(name),
      )!;
    const click = async (name: string, label: string) => {
      await clickQuick(row(name), label);
    };
    try {
      fixture.roamingStatus = 'running';
      fixture.activeRoaming = 'same-id';
      render();
      await click('合成漫游', '暂停');
      expect(fixture.pauseRoaming).toHaveBeenCalledWith({ id: 'same-id' });
      expect(quickButton(row('合成漫游'), '归档')).toBeNull();
      await click('合成漫游', '取消');
      expect(fixture.cancelRoaming).toHaveBeenCalledWith({ id: 'same-id' });
      fixture.roamingStatus = 'pausing';
      render();
      expect(
        row('合成漫游').querySelector<HTMLButtonElement>('[aria-label="取消"]')?.disabled,
      ).toBe(true);
      fixture.roamingStatus = 'partial';
      fixture.activeRoaming = null;
      render();
      await click('合成漫游', '重试未补区间');
      expect(fixture.startRoaming).toHaveBeenCalledWith({ id: 'same-id', retryRemaining: true });
      await click('合成漫游', '归档');
      expect(fixture.changeArchive.mock.lastCall?.[0].tasks[0]).toMatchObject({
        id: 'roaming:same-id',
      });
      await click('合成闪传', '取消下载');
      expect(fixture.cancelFlash).toHaveBeenCalledWith({ taskId: 'same-id' });
      fixture.flashStatus = 'done';
      getCloneTasks()[0]!.status = 'done';
      render();
      await click('合成闪传', '归档');
      expect(fixture.changeArchive.mock.lastCall?.[0].tasks[0]).toMatchObject({
        id: 'flash:same-id',
      });
      await click('合成克隆', '归档');
      expect(fixture.changeArchive.mock.lastCall?.[0].tasks[0]).toMatchObject({
        id: 'clone:same-id',
      });
      expect(dismissCloneTask).not.toHaveBeenCalled();
      expect(expand).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('宿主任务快捷操作携带来源与账号，等待期间防重复，失败后可重试', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fixture.background = [
      {
        id: 'host-id',
        name: '宿主模型',
        kind: 'model',
        status: 'running',
        actions: [{ id: 'stop', label: '取消模型下载' }],
        startedAt: 1,
        updatedAt: 1,
      },
    ];
    const host = document.createElement('div');
    const root = createRoot(host);
    let reject = (_error: Error) => {};
    fixture.taskAct.mockImplementationOnce(
      () =>
        new Promise<boolean>((_resolve, fail) => {
          reject = fail;
        }),
    );
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            exports: [],
            renderExport: () => null,
          }),
        ),
      );
      const button = () => host.querySelector<HTMLButtonElement>('[aria-label="取消模型下载"]')!;
      act(() => {
        button().click();
        button().click();
      });
      expect(fixture.taskAct).toHaveBeenCalledOnce();
      expect(button().disabled).toBe(true);
      expect(fixture.taskAct).toHaveBeenCalledWith({
        id: 'host-id',
        action: 'stop',
        scope: { uin: fixture.accountId, configId: 'fixture-config' },
      });
      await act(async () => reject(new Error('停止请求失败')));
      expect(fixture.error).toHaveBeenCalledWith('任务操作失败', '停止请求失败');
      expect(button().disabled).toBe(false);
      await act(async () => button().click());
      expect(fixture.taskAct).toHaveBeenCalledTimes(2);
      expect(fixture.backgroundRefetch).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
    }
  });
  it('小菜单直接停止后台任务，不展开详情', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const stop = vi.fn();
    const id = localBackgroundTasks.start({ kind: 'forward', name: '快捷转发' });
    localBackgroundTasks.setActions(id, [{ id: 'stop', label: '停止转发', run: stop }]);
    const expand = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            layout: 'compact',
            exports: [],
            renderExport: () => null,
            onOpenDetail: expand,
          }),
        ),
      );
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[aria-label="停止转发"]')!.click(),
      );
      expect(stop).toHaveBeenCalledOnce();
      expect(expand).not.toHaveBeenCalled();
      expect(host.querySelector('button button')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
  it('新增任务复用同一列表，保留停止操作、账号隔离及完成归档', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const stop = vi.fn();
    const id = localBackgroundTasks.start({
      kind: 'forward',
      name: '合成逐条转发',
      scope: { uin: fixture.accountId, configId: 'fixture-config' },
    });
    localBackgroundTasks.setActions(id, [{ id: 'stop', label: '停止转发', run: stop }]);
    const other = localBackgroundTasks.start({
      kind: 'forward',
      name: '其他账号转发',
      scope: { uin: 'other' },
    });
    localBackgroundTasks.finish(other, 'completed');
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            exports: [],
            renderExport: () => null,
            cleanupBinding: {
              expectedAccountUin: fixture.accountId,
              expectedAccountConfigId: 'fixture-config',
            },
          }),
        ),
      );
      expect(host.textContent).toContain('合成逐条转发');
      expect(host.textContent).not.toContain('旧闪传目录');
      expect(
        host.querySelector('[aria-label="归档已结束任务"]')?.classList.contains('weq-set-btn-soft'),
      ).toBe(true);
      expect(host.textContent).not.toContain('其他账号转发');
      act(() =>
        [...host.querySelectorAll<HTMLButtonElement>('.weq-long-task')]
          .find((button) => button.textContent?.includes('合成逐条转发'))!
          .click(),
      );
      await act(async () =>
        [...host.querySelectorAll<HTMLButtonElement>('button')]
          .find((button) => button.textContent === '停止转发')!
          .click(),
      );
      expect(stop).toHaveBeenCalledOnce();
      act(() => localBackgroundTasks.finish(id, 'completed'));
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[aria-label="归档已结束任务"]')!.click(),
      );
      expect(fixture.changeArchive.mock.lastCall?.[0].tasks[0]).toMatchObject({
        id: `background:window:${id}`,
      });
      expect(localBackgroundTasks.snapshot().some((task) => task.id === id)).toBe(true);
      expect(localBackgroundTasks.snapshot().some((task) => task.id === other)).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });
  it('没有候选缺口时只显示检查结果，不显示缺口已覆盖', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fixture.roamingStatus = 'completed';
    fixture.plannedSeqs = 0;
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(CurrentTaskList, { exports: [], renderExport: () => null })));
      expect(host.textContent).toContain('未发现可补全的缺口');
      expect(host.textContent).not.toContain('候选缺口已覆盖');
    } finally {
      act(() => root.unmount());
    }
  });

  it('批量归档已结束任务，保留保存中和暂停任务，写入失败可重试', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    const pending: UiTask = {
      id: 'pending-save',
      name: '待保存导出',
      kind: 'c2c',
      format: 'json',
      status: 'completed',
      progress: 100,
      current: 1,
      total: 1,
    };
    const render = () =>
      h(CurrentTaskList, {
        cleanupBinding: binding,
        exports: [
          pending,
          { ...pending, id: 'saving', save: { status: 'saving', policy: { mode: 'before' } } },
          { ...pending, id: 'paused', status: 'paused' },
          { ...pending, id: 'failed', status: 'failed' },
          { ...pending, id: 'saved', save: { status: 'saved', policy: { mode: 'before' } } },
        ],
        renderExport: () => null,
      });
    try {
      act(() => root.render(render()));
      const button = () => host.querySelector<HTMLButtonElement>('[aria-label="归档已结束任务"]')!;
      fixture.changeArchive.mockRejectedValueOnce(new Error('写入失败'));
      await act(async () => button().click());
      expect(fixture.error).toHaveBeenCalledWith('归档失败', '写入失败');
      expect(button().disabled).toBe(false);
      await act(async () => button().click());
      expect(fixture.changeArchive.mock.lastCall?.[0]).toMatchObject({
        ...binding,
        action: 'archive',
        tasks: [{ id: 'export:pending-save' }, { id: 'export:failed' }, { id: 'export:saved' }],
      });
      expect(fixture.deleteArchive).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('暂停导出可单独归档，从归档页可取消归档或直接继续', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const task: UiTask = {
      id: 'resume-export',
      name: '可续作导出',
      kind: 'c2c',
      format: 'json',
      status: 'paused',
      canResume: true,
      progress: 10,
      current: 1,
      total: 10,
    };
    const ref = { id: `export:${task.id}`, result: 'paused::' };
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    const render = (archived: boolean) =>
      act(() =>
        root.render(
          h(CurrentTaskList, {
            archived,
            layout: 'compact',
            exports: [task],
            cleanupBinding: binding,
            renderExport: () => null,
          }),
        ),
      );
    const row = () =>
      [...host.querySelectorAll('.weq-long-task')].find((item) =>
        item.textContent?.includes(task.name),
      )!.parentElement!;
    try {
      render(false);
      await clickQuick(row(), '归档');
      expect(fixture.changeArchive).toHaveBeenLastCalledWith({
        ...binding,
        action: 'archive',
        tasks: [ref],
      });
      fixture.archive = { [ref.id]: { result: ref.result, archivedAt: 1 } };
      render(true);
      await clickQuick(row(), '取消归档');
      expect(fixture.changeArchive).toHaveBeenLastCalledWith({
        ...binding,
        action: 'restore',
        tasks: [ref],
      });
      await clickQuick(row(), '继续导出');
      expect(fixture.resumeArchive).toHaveBeenCalledWith({ ...binding, task: ref });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('打开列表保留全部未读，打开一项详情只确认该项结果', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const binding = {
      expectedAccountUin: fixture.accountId,
      expectedAccountConfigId: 'fixture-config',
    };
    const scope = JSON.stringify([binding.expectedAccountUin, binding.expectedAccountConfigId]);
    const one: UiTask = {
      id: 'one',
      name: '合成导出一',
      kind: 'c2c',
      format: 'json',
      status: 'completed',
      progress: 100,
      current: 1,
      total: 1,
    };
    const two = { ...one, id: 'two', name: '合成导出二' };
    const store = useWorkspaceMenu.getState();
    store.syncTasks(scope, summarizeWorkspaceTasks({ exports: [one, two] }).items);
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            exports: [one, two],
            cleanupBinding: binding,
            renderExport: () => h('p', null, '结果详情'),
          }),
        ),
      );
      expect(useWorkspaceMenu.getState().finished).toBe(2);
      act(() =>
        [...host.querySelectorAll<HTMLButtonElement>('.weq-long-task')]
          .find((button) => button.textContent?.includes(one.name))!
          .click(),
      );
      expect(useWorkspaceMenu.getState().finished).toBe(1);
      expect(useWorkspaceMenu.getState().readTaskResults['export:one']).toBe('completed::');
      expect(useWorkspaceMenu.getState().readTaskResults['export:two']).toBeUndefined();
      expect(fixture.changeArchive).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.mocked(document.hasFocus).mockRestore();
    }
  });

  it('菜单只显示列表，点击任务展开同一个选中项，完整面板右侧呈现详情', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const expand = vi.fn();
    const render = (layout: 'compact' | 'split') =>
      root.render(
        h(CurrentTaskList, {
          layout,
          exports: [],
          renderExport: () => null,
          onOpenDetail: expand,
        }),
      );
    try {
      act(() => render('compact'));
      expect(host.querySelector('.weq-long-task-detail')).toBeNull();
      act(() =>
        [...host.querySelectorAll<HTMLButtonElement>('.weq-long-task')]
          .find((button) => button.textContent?.includes('合成漫游'))!
          .click(),
      );
      expect(expand).toHaveBeenCalledOnce();
      act(() => render('split'));
      expect(host.querySelector('.weq-current-task-details')?.textContent).toContain(
        '漫游详情 same-id',
      );
      expect(host.querySelector('.weq-long-task.is-selected')?.textContent).toContain('合成漫游');
    } finally {
      act(() => root.unmount());
    }
  });
  it('跨来源相同 ID 不冲突，按运行状态聚合且详情不串任务', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const task: UiTask = {
      id: 'same-id',
      name: '合成导出',
      kind: 'c2c',
      format: 'json',
      status: 'completed',
      progress: 100,
      current: 1,
      total: 1,
    };
    const render = () =>
      root.render(
        h(CurrentTaskList, {
          exports: [task],
          renderExport: (item) => h('span', null, `导出详情 ${item.name}`),
        }),
      );
    try {
      act(render);
      expect(
        [...host.querySelectorAll('.weq-long-task-name')].map((node) => node.textContent),
      ).toEqual([
        '创建好友克隆 · 合成克隆',
        '下载闪传文件 · 合成闪传',
        '拉取漫游消息 · 合成漫游',
        '导出聊天记录 · 合成导出',
      ]);
      expect(host.querySelector('.weq-long-task-detail')).toBeNull();
      const rows = host.querySelectorAll<HTMLButtonElement>('.weq-long-task');
      act(() => rows[0]!.click());
      expect(host.querySelector('.weq-long-task-detail')?.textContent).toContain('训练中');
      act(() => rows[2]!.click());
      expect(host.querySelector('.weq-long-task-detail')?.textContent).toContain(
        '漫游详情 same-id',
      );
      expect(rows[2]!.querySelector('progress')?.value).toBe(50);
      fixture.roamingStatus = 'partial';
      act(render);
      const completed = [...host.querySelectorAll<HTMLButtonElement>('.weq-long-task')].find(
        (row) => row.textContent?.includes('合成漫游'),
      )!;
      expect(completed.textContent).toContain('已完成 · 仍有缺口');
      expect(completed.querySelector('progress')?.value).toBe(100);
      expect(
        summarizeWorkspaceTasks({ roaming: [{ id: 'same-id', status: 'partial' }] }),
      ).toMatchObject({ finished: 1, running: 0, failed: 0 });
      act(() => rows[3]!.click());
      expect(host.querySelector('.weq-long-task-detail')?.textContent).toBe('导出详情 合成导出');
      fixture.accountId = 'other-account';
      act(render);
      expect(host.textContent).not.toContain('合成克隆');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('排序不修改输入，同状态保持顺序，未知进度不伪装百分比', () => {
    const base: LongTaskItem = {
      id: 'done',
      name: '合成任务',
      kind: '合成',
      status: 'completed',
      icon: null,
      detail: null,
    };
    const input = [
      base,
      { ...base, id: 'running-a', status: 'running' as const },
      { ...base, id: 'running-b', status: 'running' as const },
    ];
    expect(orderLongTasks(input).map((item) => item.id)).toEqual([
      'running-a',
      'running-b',
      'done',
    ]);
    expect(input[0]!.id).toBe('done');
    const markup = renderToStaticMarkup(
      h(LongTaskRow, {
        task: input[1]!,
        active: true,
        onSelect: vi.fn(),
      }),
    );
    expect(markup).toContain('<progress');
    expect(markup).not.toContain('value=');
    expect(markup).not.toContain('NaN');
    expect(markup).not.toContain('%');
  });
});
