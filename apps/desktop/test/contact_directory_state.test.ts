import { act, createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { useContactDirectoryOrder } from '../src/renderer/src/hooks/useContactDirectoryOrder';
import { ContactDirectoryOrder } from '../src/renderer/src/components/ContactDirectoryOrder';
import type { DirectoryPreferences } from '../src/renderer/src/lib/contactListOrder';

const state = vi.hoisted(() => ({
  uin: '99999',
  config: { uin: '99999', configId: 'synthetic' } as { uin: string; configId: string } | undefined,
  progress: { status: 'running', done: 2, total: 6, failed: 0, phase: '' },
  timeQuery: vi.fn(),
  groupTimeQuery: vi.fn(),
  profileQuery: vi.fn(),
  joinQuery: vi.fn(),
  maxSeqQuery: vi.fn(),
  contactOrder: {} as Record<string, unknown>,
}));
vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: (select: (value: { openedUin: string }) => unknown) =>
    select({ openedUin: state.uin }),
}));
// 排序偏好是应用级共享设置，本用例只验证目录 hook 的读写时机；
// 共享设置的落库与同步由 client_preferences_sync.test.ts 覆盖。
vi.mock('../src/renderer/src/lib/clientPreferences', () => ({
  PREFERENCES_CHANGED: 'weq-shared-preferences',
  preferenceValue: (key: string) => (key === 'contactOrder' ? state.contactOrder : undefined),
  changePreference: async (key: string, value: Record<string, unknown>) => {
    if (key === 'contactOrder') state.contactOrder = value;
    window.dispatchEvent(new Event('weq-shared-preferences'));
    return true;
  },
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    useQueries: (factory: (rpc: unknown) => unknown) =>
      factory({ account: { contactMetrics: { localGroupTimes: state.groupTimeQuery } } }),
    account: {
      getAccountConfig: { useQuery: () => ({ data: state.config }) },
      contactMetrics: {
        snapshot: { useQuery: () => ({ data: { rows: {}, progress: state.progress } }) },
        localTimes: {
          useQuery: (...args: unknown[]) => {
            state.timeQuery(...args);
            return { data: undefined };
          },
        },
        cachedProfiles: {
          useQuery: (...args: unknown[]) => {
            state.profileQuery(...args);
            return { data: undefined };
          },
        },
        localJoins: {
          useQuery: (...args: unknown[]) => {
            state.joinQuery(...args);
            return { data: undefined };
          },
        },
        localMaxSeqs: {
          useQuery: (...args: unknown[]) => state.maxSeqQuery(...args),
        },
        changed: { useSubscription: () => {} },
      },
      qqWrite: { profileRegions: { useQuery: () => ({}) } },
      listAllGroups: { useQuery: () => ({}) },
    },
  },
}));
vi.mock('../src/renderer/src/components/ContactRefreshButton', () => ({
  ContactCacheRefreshDialog: () => null,
}));

const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  localStorage.clear();
  state.uin = '99999';
  state.config = { uin: state.uin, configId: 'synthetic' };
  state.progress.status = 'running';
  state.timeQuery.mockClear();
  state.groupTimeQuery.mockReset().mockReturnValue({});
  state.profileQuery.mockClear();
  state.joinQuery.mockClear();
  state.maxSeqQuery.mockReset().mockReturnValue({});
  preferences({});
});
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** 排序偏好是应用级共享值：所有账号与数据源共用同一份，不再按 configId 存 localStorage。 */
function preferences(contactOrder: Record<string, unknown>) {
  state.contactOrder = contactOrder;
}
function mount(kind: 'friends' | 'groups', entities: string[][] = [], freeze = false) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const commits: DirectoryPreferences[] = [];
  let order!: ReturnType<typeof useContactDirectoryOrder>;
  function Harness({ kind }: { kind: 'friends' | 'groups' }) {
    order = useContactDirectoryOrder(kind, freeze, entities);
    useLayoutEffect(() => {
      commits.push(order.preferences);
    });
    return createElement(ContactDirectoryOrder, { kind, order });
  }
  const render = (kind: 'friends' | 'groups', key = kind) =>
    act(() => root.render(createElement(Harness, { kind, key })));
  render(kind);
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return {
    host,
    commits,
    render,
    change: (patch: Partial<DirectoryPreferences>) => act(() => order.change(patch)),
    order: () => order,
  };
}

it('新增读取只在所选依据启用，画像仅请求批量缓存摘要，多选不启动时间续读', () => {
  const f = mount('friends');
  expect(state.timeQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  expect(state.profileQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  f.change({ sort: 'lastMessageAt' });
  expect(state.timeQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: true });
  expect(state.profileQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  f.change({ sort: 'affinity' });
  expect(state.timeQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  expect(state.profileQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: true });
  preferences({ groups: { grouping: 'none', sort: 'lastSpokeAt', descending: true } });
  mount('groups', [['group:12345']], true);
  expect(state.timeQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  expect(state.groupTimeQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
});

it('群时间排序直接使用已知值，并区分本人时间待查和已确认无消息', () => {
  state.groupTimeQuery.mockReturnValue({
    data: {
      rows: { '12345': { time: 160 }, '67890': { time: null, mine: null } },
      done: false,
      failed: [],
    },
  });
  const groups = mount('groups', [['group:12345'], ['group:67890']]);
  groups.change({ sort: 'lastMessageAt' });
  expect(state.groupTimeQuery.mock.calls.at(-1)).toMatchObject([
    { groupCodes: ['12345', '67890'] },
    { enabled: true },
  ]);
  expect(groups.order().rows['group:12345']?.lastMessageAt).toMatchObject({
    value: 160,
    partial: false,
  });
  expect(groups.order().rows['group:12345']?.lastSpokeAt).toMatchObject({ partial: true });
  expect(groups.order().rows['group:67890']?.lastMessageAt).toMatchObject({ state: 'ready' });
});

it.each([
  ['friends', 'u_peer', 'friend:u_peer', 'friend:u_missing'],
  ['groups', '12345', 'group:12345', 'group:67890'],
] as const)('%s 只在选择最大 seq 时读取对应来源，并区分无本地序号', (kind, id, key, missing) => {
  const entities = [kind === 'friends' ? ['friend:12345', key] : [key], [missing]];
  const directory = mount(kind, entities);
  expect(state.maxSeqQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  state.maxSeqQuery.mockReturnValue({ data: { [id]: '9007199254740993' } });
  directory.change({ sort: 'maxSeq' });
  expect(state.maxSeqQuery.mock.calls.at(-1)).toMatchObject([
    { kind, expectedAccountUin: state.uin, expectedAccountConfigId: state.config?.configId },
    { enabled: true },
  ]);
  expect(state.timeQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  expect(directory.order().rows[key]?.maxSeq?.value).toBe('9007199254740993');
  expect(directory.order().rows[missing]?.maxSeq).toMatchObject({ state: 'ready' });
  expect(directory.order().rows[missing]?.maxSeq?.value).toBeUndefined();
  mount(kind, entities, true);
  expect(state.maxSeqQuery.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
});

it.each(['running', 'paused'])(
  '任务 %s 时切换缺失缓存的分组与排序只更新偏好，不请求弹窗',
  (status) => {
    state.progress.status = status;
    const f = mount('friends', [['friend:missing']]);
    f.change({ grouping: 'direction' });
    expect(f.order().preferences.grouping).toBe('direction');
    expect(f.order().refreshRequest).toBeNull();
    f.change({ sort: 'level' });
    expect(f.order().preferences.sort).toBe('level');
    expect(f.order().refreshRequest).toBeNull();
  },
);

it('没有在途任务时切换缺失缓存的依据仍询问更新', () => {
  state.progress.status = 'completed';
  const f = mount('friends', [['friend:missing']]);
  f.change({ sort: 'level' });
  expect(f.order().refreshRequest?.fields).toEqual(['level']);
});

it('好友与群聊首次挂载及反复切换时，每次提交都直接使用各自保存的分组、排序和方向', () => {
  const friends = { grouping: 'birthYear', sort: 'age', descending: true };
  const groups = { grouping: 'capacity', sort: 'memberCount', descending: false };
  preferences({ friends, groups });
  const f = mount('friends');
  expect(f.commits).toEqual([friends]);
  f.commits.length = 0;
  f.render('groups');
  expect(f.commits).toEqual([groups]);
  f.commits.length = 0;
  f.render('friends');
  expect(f.commits).toEqual([friends]);
  f.change({ descending: false });
  f.render('groups');
  f.commits.length = 0;
  f.render('friends');
  expect(f.commits).toEqual([{ ...friends, descending: false }]);
});

it('账号配置延迟就绪或切换配置时，使用共享偏好且不因切换数据源而丢失', () => {
  const saved = { grouping: 'birthYear', sort: 'age', descending: true };
  preferences({ friends: saved });
  state.config = undefined;
  const f = mount('friends');
  // 数据源未就绪时按默认值渲染，不提前提交任何已保存偏好。
  expect(f.commits.every((value) => value.grouping === 'qq' && value.sort === 'remark')).toBe(true);
  f.commits.length = 0;
  state.config = { uin: state.uin, configId: 'synthetic' };
  f.render('friends');
  expect(f.commits).toEqual([saved]);
  f.commits.length = 0;
  state.config = { uin: state.uin, configId: 'other' };
  f.render('friends');
  // 偏好属于应用级设置，换数据源沿用同一份值。
  expect(f.commits).toEqual([saved]);
});

it.each(['friends', 'groups'] as const)(
  '%s 默认依据也显示更新进度与暂停提示，完成后隐藏',
  (kind) => {
    const f = mount(kind);
    expect(f.host.querySelector('[role="status"]')?.textContent).toBe('好友/群信息缓存更新中 2/6');
    state.progress.status = 'paused';
    f.render(kind);
    expect(f.host.querySelector('[role="status"]')?.textContent).toContain('更新已暂停');
    state.progress.status = 'completed';
    f.render(kind);
    expect(f.host.querySelector('[role="status"]')).toBeNull();
  },
);

it.each([
  ['缓存不可读（缺少 contactOrder）', {}],
  ['不适用的分组与排序值', { friends: { grouping: 'invalid', sort: 'remark', descending: false } }],
] as const)('损坏或不适用的偏好回退默认值：%s', (_label, contactOrder) => {
  preferences(contactOrder);
  const f = mount('friends');
  expect(f.commits.every((value) => value.grouping === 'qq' && value.sort === 'remark')).toBe(true);
});
