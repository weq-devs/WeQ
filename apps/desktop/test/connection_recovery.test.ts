import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { createTRPCUntypedClient, wsLink } from '@trpc/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createWorkspaceQueryRecovery,
  subscribeWorkspaceRecovery,
} from '../src/renderer/src/lib/connectionRecovery';
import { setRemoteWorkspaceCheckPending } from '../src/renderer/src/lib/remoteWorkspaceCheck';
import { watchRemoteForeground } from '../src/renderer/src/lib/remoteForegroundRecovery';
import { useWebConnection } from '../src/renderer/src/state/webConnection';
import { createRemoteSubscriptionClient } from '../src/renderer/src/trpc/remoteSubscriptionClient';

let visibility: DocumentVisibilityState;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  useWebConnection.setState({
    status: 'reconnecting',
    connectedBefore: true,
    recovery: 0,
    foregroundRevision: 0,
  });
});
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  Reflect.deleteProperty(document, 'visibilityState');
  delete window.weqRemoteConnection;
  setRemoteWorkspaceCheckPending(false);
  vi.useRealTimers();
});

function show(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

it('工作区验证未完成时等后台恢复，同一轮的 socket 与鉴权只交付一次', async () => {
  const callback = vi.fn();
  setRemoteWorkspaceCheckPending(true);
  show('hidden');
  cleanup.push(subscribeWorkspaceRecovery(callback));
  useWebConnection.getState().connected();
  await Promise.resolve();
  expect(callback).not.toHaveBeenCalled();
  show('visible');
  await Promise.resolve();
  expect(callback).not.toHaveBeenCalled();
  setRemoteWorkspaceCheckPending(false);
  useWebConnection.getState().workspaceVerified();
  useWebConnection.getState().foregroundVerified();
  await Promise.resolve();
  expect(callback).toHaveBeenCalledOnce();
  expect(callback).toHaveBeenCalledWith('workspace');
  useWebConnection.getState().disconnected();
  useWebConnection.getState().connected();
  await Promise.resolve();
  expect(callback.mock.calls).toEqual([['workspace'], ['workspace']]);
});

it('新版手机壳只在回前台且验证成功后交付一次，旧壳沿用可见性变化', () => {
  const resume = vi.fn();
  const publish = (snapshot: Window['weqRemoteConnection']) => {
    window.weqRemoteConnection = snapshot;
    window.dispatchEvent(new Event('weq-remote-connection'));
  };
  publish({ state: 'connected', foreground: 0 });
  cleanup.push(watchRemoteForeground(resume));
  show('hidden');
  show('visible');
  publish({ state: 'network', foreground: 0 });
  expect(resume).not.toHaveBeenCalled();
  publish({ state: 'connected', foreground: 1 });
  publish({ state: 'connected', foreground: 1 });
  expect(resume.mock.calls).toEqual([[true]]);

  // 验证回执先于可见性更新到达，不应丢失。
  show('hidden');
  publish({ state: 'connected', foreground: 2 });
  expect(resume).toHaveBeenCalledOnce();
  show('visible');
  expect(resume.mock.calls).toEqual([[true], [true]]);

  publish({ state: 'connected' });
  show('hidden');
  show('visible');
  expect(resume.mock.calls).toEqual([[true], [true], [false]]);
});

it('仅回前台时补查任务，不重复读取其他面板或主动拉取不活跃任务', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false } } });
  cleanup.push(() => client.clear());
  const setup = (path: string[], enabled = true) => {
    const key = [path, { type: 'query' }];
    const queryFn = vi.fn(async () => 'fresh');
    client.setQueryData(key, 'old');
    const observer = new QueryObserver(client, { queryKey: key, queryFn, enabled });
    cleanup.push(observer.subscribe(() => undefined));
    return { key, queryFn };
  };
  const tasks = setup(['backgroundTasks', 'list']);
  const archive = setup(['taskArchive', 'summaries']);
  const access = setup(['account', 'getGroupAlbumAccessState']);
  const detail = setup(['backgroundTasks', 'details'], false);
  const other = setup(['account', 'getGroupDetail']);
  const recovery = createWorkspaceQueryRecovery(client);
  cleanup.push(recovery.dispose, subscribeWorkspaceRecovery(recovery.request));
  useWebConnection.getState().foregroundVerified();
  await vi.waitFor(() => expect(client.getQueryData(tasks.key)).toBe('fresh'));
  await vi.waitFor(() => expect(client.getQueryData(archive.key)).toBe('fresh'));
  await vi.waitFor(() => expect(client.getQueryData(access.key)).toBe('fresh'));
  expect(tasks.queryFn).toHaveBeenCalledOnce();
  expect(archive.queryFn).toHaveBeenCalledOnce();
  expect(access.queryFn).toHaveBeenCalledOnce();
  expect(detail.queryFn).not.toHaveBeenCalled();
  expect(client.getQueryState(detail.key)?.isInvalidated).toBe(true);
  expect(other.queryFn).not.toHaveBeenCalled();
  expect(client.getQueryState(other.key)?.isInvalidated).toBe(false);
});

it('探测正常保留原订阅，旧连接无响应时无需等待关闭就能接收新消息', async () => {
  vi.useFakeTimers();
  const sockets: TestSocket[] = [];
  class TestSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent: { id: number; method: string; params?: { path: string } }[] = [];
    constructor() {
      super();
      sockets.push(this);
    }
    open() {
      this.readyState = TestSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    }
    send(json: string) {
      const request = JSON.parse(json);
      this.sent.push(...(Array.isArray(request) ? request : [request]));
    }
    respond(id: number, data: unknown) {
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ id, result: { type: 'data', data } }),
        }),
      );
    }
    close() {
      this.readyState = 2;
    }
  }
  const state = useWebConnection.getState();
  const remote = createRemoteSubscriptionClient({
    url: 'ws://remote.test/trpc-ws',
    WebSocket: TestSocket as unknown as typeof WebSocket,
    onOpen: state.connected,
    onClose: state.disconnected,
  });
  cleanup.push(remote.close);
  const client = createTRPCUntypedClient({ links: [wsLink({ client: remote })] });
  const onData = vi.fn();
  const onComplete = vi.fn();
  const live = client.subscription('account.onDbChanged', undefined, { onData, onComplete });
  const transient = client.subscription('backgroundTasks.onTaskPage', undefined, {});
  cleanup.push(live.unsubscribe, transient.unsubscribe);
  const original = sockets[0]!;
  original.open();
  await vi.advanceTimersByTimeAsync(1);
  const liveId = original.sent.find((value) => value.params?.path === 'account.onDbChanged')!.id;
  const healthy = remote.check(() => true);
  await vi.advanceTimersByTimeAsync(1);
  const probe = original.sent.find((value) => value.params?.path === 'startup.connectionProbe')!;
  expect(probe.method).toBe('query');
  original.respond(probe.id, true);
  expect(await healthy).toBe(true);
  expect(sockets).toHaveLength(1);
  expect(original.readyState).toBe(TestSocket.OPEN);

  const stale = remote.check(() => true);
  transient.unsubscribe();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await stale).toBe(false);
  expect(onComplete).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(2);
  const replacement = sockets[1]!;
  replacement.open();
  await vi.advanceTimersByTimeAsync(1);
  expect(replacement.sent.map((value) => value.params?.path)).toEqual(['account.onDbChanged']);
  original.respond(liveId, 'old');
  original.dispatchEvent(new Event('close'));
  expect(useWebConnection.getState().status).toBe('connected');
  replacement.respond(liveId, 'new');
  expect(onData.mock.calls).toEqual([['new']]);
});

it('目录独立校准，优先查询先取空位，隐藏后暂停余下读取', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { refetchOnMount: false, retry: false } },
  });
  cleanup.push(() => client.clear());
  const calls: string[] = [];
  const add = (name: string, type = 'query') => {
    const key = [name.split('.'), { type }];
    const release = Promise.withResolvers<string>();
    client.setQueryData(key, 'old');
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => {
        calls.push(name);
        return release.promise;
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    cleanup.push(unsubscribe);
    return { key, observer, release, unsubscribe };
  };

  const head = add('account.listRecentContacts');
  const history = add('account.listRecentContacts', 'infinite');
  const already = add('account.getGroupDetail');
  const ownRead = already.observer.refetch();
  const priority = ['startup.snapshot', 'bootstrap.getSettings', 'clientState.snapshot'].map(
    (name) => add(name),
  );
  const ordinary = Array.from({ length: 8 }, (_, i) => add(`account.fixture${i}`));
  const recovery = createWorkspaceQueryRecovery(client);
  cleanup.push(recovery.dispose);
  recovery.request();
  expect(calls).toEqual([
    'account.getGroupDetail',
    'startup.snapshot',
    'bootstrap.getSettings',
    'account.fixture0',
    'account.fixture1',
    'account.fixture2',
  ]);
  expect(client.getQueryState(head.key)?.isInvalidated).toBe(true);
  expect(client.getQueryState(history.key)?.isInvalidated).toBe(true);
  show('hidden');
  priority[0]!.release.resolve('fresh');
  ordinary[0]!.release.resolve('fresh');
  await vi.waitFor(() => expect(client.getQueryData(ordinary[0]!.key)).toBe('fresh'));
  expect(calls).toHaveLength(6);
  ordinary[3]!.unsubscribe();
  client.setQueryData(ordinary[4]!.key, 'verified by action');
  show('visible');
  await vi.waitFor(() => expect(calls).toContain('account.fixture5'));
  expect(calls).toContain('clientState.snapshot');
  expect(calls).not.toContain('account.fixture3');
  expect(calls).not.toContain('account.fixture4');
  expect(calls.filter((name) => name === 'account.getGroupDetail')).toHaveLength(1);
  // 剩余优先任务完成后，普通面板可用空位，不必等前面的慢面板。
  priority[1]!.release.resolve('fresh');
  priority[2]!.release.resolve('fresh');
  await vi.waitFor(() => expect(calls).toContain('account.fixture7'));
  for (const item of [...priority, ...ordinary, already]) item.release.resolve('fresh');
  await ownRead;
});
