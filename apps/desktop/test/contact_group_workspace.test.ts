import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContactGroupWorkspace } from '../src/renderer/src/components/contactProfile/ContactGroupWorkspace';
import { GroupSenderNameHistory } from '../src/renderer/src/components/contactProfile/GroupSenderNameHistory';
import { useDraftProtection } from '../src/renderer/src/lib/draftClose';
import type { Contact } from '../src/renderer/src/im-template/template/types';
import { GroupHistoryNavigationContext } from '../src/renderer/src/lib/chatNavigation';
import { ContactWorkspaceNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import type { GroupProfileSurfaceProps } from '../src/renderer/src/components/groupProfile/GroupProfileSurface';

const rpc = vi.hoisted(() => ({
  config: 'source-a',
  busy: false,
  groups: vi.fn(),
  detail: vi.fn(),
  senderNames: vi.fn(),
}));
vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: rpc.config },
  }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      listUserGroups: { query: rpc.groups },
      getGroupDetail: { query: rpc.detail },
      groupSenderNames: { query: rpc.senderNames },
    },
  },
}));
vi.mock('../src/renderer/src/components/contactProfile/ContactContent', () => ({
  ContactGroupContent: ({ person }: { person: Contact }) => {
    useDraftProtection(null, rpc.busy);
    return h(
      'p',
      { 'data-member': true },
      `${person.profileContext?.groupCode}:${person.profileContext?.member?.card}`,
    );
  },
}));
vi.mock('../src/renderer/src/components/contactProfile/ContactActions', () => ({
  ContactActions: ({ person }: { person: Contact }) =>
    h('p', { 'data-actions': true }, person.profileContext?.groupCode),
}));
vi.mock('../src/renderer/src/components/groupProfile/GroupProfileSurface', () => ({
  GroupProfileSurface: ({ conversation, anchor, embedded, onClose }: GroupProfileSurfaceProps) =>
    h('button', {
      'data-group-card': conversation?.id,
      'data-anchored': anchor?.getAttribute('aria-label'),
      'data-embedded': Boolean(embedded),
      onClick: onClose,
    }),
}));
const contact: Contact = {
  id: 'u_group_test',
  uid: 'u_group_test',
  identityLabel: 'QQ',
  identityValue: '10002',
  displayName: '测试',
  username: 'test',
  avatarUrl: null,
  createdAt: '',
  profileContext: { groupCode: '99999', groupName: '来源群', member: { card: '来源群昵称' } },
};
const roots: Array<{ root: ReturnType<typeof createRoot>; cache: QueryClient }> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rpc.config = 'source-a';
  rpc.busy = false;
  vi.clearAllMocks();
  rpc.groups.mockResolvedValue([
    { groupCode: '10003', uid: contact.id, card: '另一个群昵称', joinTime: 1725120000 },
  ]);
  rpc.detail.mockImplementation(async ({ groupCode }) => ({
    groupCode,
    groupName: `群${groupCode}`,
    ownerUid: 'u_owner',
  }));
});
afterEach(() => {
  for (const { root, cache } of roots) {
    act(() => root.unmount());
    cache.clear();
  }
  roots.length = 0;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
function fixture(navigate = vi.fn(), content?: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log() {}, warn() {}, error() {} },
  });
  roots.push({ root, cache });
  const render = async () => {
    await act(async () => {
      root.render(
        h(
          QueryClientProvider,
          { client: cache },
          h(
            ContactWorkspaceNavigationContext.Provider,
            { value: navigate },
            content ?? h(ContactGroupWorkspace, { contact }),
          ),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  };
  return { cache, host, render };
}

it('QQ 昵称同一天的两个日期分别跳到这段的首条和末条消息', async () => {
  const first = {
    groupCode: '99999',
    groupName: '首条所在群',
    msgId: '1',
    msgSeq: '11',
    sendTime: 1783425600,
  };
  const last = {
    groupCode: '10003',
    groupName: '末条所在群',
    msgId: '2',
    msgSeq: '22',
    sendTime: first.sendTime,
  };
  rpc.senderNames.mockResolvedValue({
    rows: [{ kind: 'nickname', groupCode: null, name: '旧昵称', first, last }],
    indexPending: false,
  });
  const jump = vi.fn();
  const { host, render } = fixture(
    vi.fn(),
    h(
      GroupHistoryNavigationContext.Provider,
      { value: jump },
      h(GroupSenderNameHistory, { person: contact }),
    ),
  );
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
  );
  const start = () => host.querySelector<HTMLButtonElement>('button[aria-label$="首条消息"]');
  const end = () => host.querySelector<HTMLButtonElement>('button[aria-label$="末条消息"]');
  await act(async () => vi.waitFor(() => expect(end()).not.toBeNull()));
  expect(start()?.querySelector('time')?.dateTime).toBe(end()?.querySelector('time')?.dateTime);
  await act(async () => {
    start()!.click();
    end()!.click();
  });
  expect(jump.mock.calls).toEqual([
    [{ code: first.groupCode, name: first.groupName }, first],
    [{ code: last.groupCode, name: last.groupName }, last],
  ]);
});

it('历史称呼在索引刷新期间仍随列表滚动逐页加载', async () => {
  const intersections: Array<(visible: boolean) => void> = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        intersections.push((isIntersecting) =>
          callback(
            [{ isIntersecting } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      observe() {}
      disconnect() {}
    },
  );
  rpc.senderNames.mockImplementation(async ({ offset }) => {
    const point = { groupCode: '99999', msgId: String(offset + 1), sendTime: 1783425600 };
    return {
      rows: [
        { kind: 'nickname', groupCode: null, name: `称呼 ${offset}`, first: point, last: point },
      ],
      nextOffset: offset < 100 ? offset + 50 : undefined,
      indexPending: true,
    };
  });
  const { host, render } = fixture(vi.fn(), h(GroupSenderNameHistory, { person: contact }));
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
  );
  await act(async () => vi.waitFor(() => expect(intersections).toHaveLength(1)));
  const offsets = () => rpc.senderNames.mock.calls.map(([input]) => input.offset);
  act(() => intersections[0]!(false));
  expect(offsets()).toEqual([0]);

  await act(async () => intersections[0]!(true));
  await act(async () => vi.waitFor(() => expect(intersections).toHaveLength(2)));
  expect(offsets()).toEqual([0, 50]);
  expect(host.textContent).toContain('称呼 0');
  expect(host.textContent).toContain('称呼 50');

  await act(async () => intersections[1]!(true));
  await act(async () => vi.waitFor(() => expect(host.textContent).toContain('称呼 100')));
  expect(offsets()).toEqual([0, 50, 100]);
  expect(intersections).toHaveLength(2);
});

it('历史称呼先取一次首末摘要，展开时只请求选中称呼的连续时段', async () => {
  const first = { groupCode: '99999', msgId: '1', sendTime: 1783425600 };
  const last = { groupCode: '10003', msgId: '3', sendTime: 1783425800 };
  const name = { kind: 'nickname', groupCode: null, name: '重复称呼' };
  rpc.senderNames.mockImplementation(async ({ historyName }) => ({
    indexPending: false,
    rows: historyName
      ? [
          { ...name, first: last, last },
          { ...name, first, last: first },
        ]
      : [{ ...name, first, last }],
  }));
  const { host, render } = fixture(vi.fn(), h(GroupSenderNameHistory, { person: contact }));
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
  );
  const expand = () =>
    [...host.querySelectorAll('button')].find((button) => button.textContent === '查看使用时段');
  await act(async () => vi.waitFor(() => expect(expand()).toBeDefined()));
  expect(rpc.senderNames.mock.calls.map(([input]) => [input.summary, input.historyName])).toEqual([
    [true, undefined],
  ]);
  await act(async () => expand()!.click());
  await act(async () =>
    vi.waitFor(() => expect(host.querySelectorAll('[aria-label="使用时段"] time')).toHaveLength(2)),
  );
  expect(rpc.senderNames.mock.calls.map(([input]) => [input.summary, input.historyName])).toEqual([
    [true, undefined],
    [false, '重复称呼'],
  ]);
});

it('查看群名片在按钮旁打开所选群的快速名片，不跳转完整资料页', async () => {
  const navigate = vi.fn();
  const { host, render } = fixture(navigate);
  await render();
  await render();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="查看群名片"]')!.click(),
  );
  expect(host.querySelector('[data-group-card="99999"]')).not.toBeNull();
  await select(host, '10003');
  expect(host.querySelector('[data-group-card]')).toBeNull();
  const button = host.querySelector<HTMLButtonElement>('[aria-label="查看群名片"]');
  expect(button).not.toBeNull();
  await act(async () => button!.click());
  const card = host.querySelector<HTMLButtonElement>('[data-group-card="10003"]');
  expect(card?.dataset.anchored).toBe('查看群名片');
  expect(card?.dataset.embedded).toBe('false');
  expect(navigate).not.toHaveBeenCalled();
  expect(host.querySelector('select')?.value).toBe('10003');
  await act(async () => card!.click());
  expect(host.querySelector('[data-group-card]')).toBeNull();
});
async function select(host: HTMLElement, value: string) {
  await act(async () => {
    const input = host.querySelector('select')!;
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}
it('一次填满群聊选择器，保留来源群并按选择读取群详情', async () => {
  rpc.groups.mockResolvedValue(
    Array.from({ length: 305 }, (_, index) => ({
      groupCode: String(10003 + index),
      uid: contact.id,
      card: `群昵称${index}`,
      joinTime: 1725120000,
    })),
  );
  const { host, render } = fixture();
  await render();
  await act(async () =>
    vi.waitFor(() => expect(host.querySelectorAll('option')).toHaveLength(306)),
  );
  expect(host.querySelector('[data-member]')?.textContent).toBe('99999:来源群昵称');
  expect(rpc.detail.mock.calls.map(([input]) => input.groupCode)).toEqual(['99999']);
  await select(host, '10307');
  expect(host.querySelector('[data-member]')?.textContent).toBe('10307:群昵称304');
  expect(host.querySelector('[data-actions]')?.textContent).toBe('10307');
  expect(document.activeElement).toBe(host.querySelector('select'));
  expect(contact.profileContext?.groupCode).toBe('99999');
  expect(rpc.detail.mock.calls.map(([input]) => input.groupCode)).toEqual(['99999', '10307']);
  expect(rpc.groups).toHaveBeenCalledTimes(1);
  expect(rpc.groups).toHaveBeenCalledWith(
    expect.objectContaining({ expectedAccountConfigId: 'source-a', uid: contact.id, limit: 'all' }),
  );
});
it('保存进行中不会切群或丢掉当前编辑上下文', async () => {
  rpc.busy = true;
  const { host, render } = fixture();
  await render();
  await render();
  await select(host, '10003');
  expect(host.querySelector('[data-member]')?.textContent).toBe('99999:来源群昵称');
});
it('切换数据源后迟到的群列表不进入新页面', async () => {
  const oldGroups = Promise.withResolvers<unknown>();
  rpc.groups.mockReturnValueOnce(oldGroups.promise);
  const { cache, host, render } = fixture();
  await render();
  expect(rpc.groups).toHaveBeenCalledWith(
    expect.objectContaining({ expectedAccountConfigId: 'source-a' }),
  );
  rpc.config = 'source-b';
  rpc.groups.mockResolvedValue([
    { groupCode: '20003', uid: contact.id, card: '新来源昵称', joinTime: 1725120000 },
  ]);
  await render();
  const groupCodes = () => [...host.querySelectorAll('option')].map((node) => node.value);
  await act(async () => vi.waitFor(() => expect(groupCodes()).toEqual(['99999', '20003'])));
  await act(async () => {
    oldGroups.resolve([
      { groupCode: '10003', uid: contact.id, card: '旧来源昵称', joinTime: 1725120000 },
    ]);
    await vi.waitFor(() => expect(cache.isFetching()).toBe(0));
  });
  expect(groupCodes()).toEqual(['99999', '20003']);
  await select(host, '20003');
  expect(host.querySelector('[data-member]')?.textContent).toBe('20003:新来源昵称');
});
