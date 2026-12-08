// @vitest-environment node
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UserConfigService } from '@weq/service';
import { expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { DesktopWebEntry } from '../src/main/desktop_services/web_entry';
import { createRemoteServer } from '../src/main/remote/http';
import { RemotePairing, tokenHash } from '../src/main/remote/pairing';
import { RemoteWebGateway } from '../src/main/remote/web_gateway';
import { createWebHost, lookupDownload } from '../src/main/web/host';
import { withWebAccountRoute } from '../src/main/web/account_route';
import { DesktopMcpGateway, mcpCredentialId } from '../src/main/desktop_services/mcp_gateway';
import { McpGrants, mcpGrantInput } from '../src/main/desktop_services/mcp_grants';
import {
  connectDesktopService,
  desktopServiceIsRunning,
  DesktopServiceRegistry,
  listenPrivate,
  openControl,
  PRIVATE_TOKEN_HEADER,
  sendJson,
  stopPrivate,
} from '../src/main/desktop_services/control';
import { connectDesktopServices, desktopWebStatus } from '../src/main/desktop_services/host';
import {
  AccountRuntime,
  accountRuntimeEvents,
  currentAccountRuntime,
} from '../src/main/context/account_runtime';
import { observable } from '@trpc/server/observable';
import { procedure, router } from '../src/main/ipc/trpc';
import type { WebCore } from '../src/main/web/application';
import {
  PRIVATE_ACCOUNT_HEADER,
  DesktopAccountRoutes,
  registerAccountWorker,
  type RoutedAccount,
} from '../src/main/desktop_services/accounts';
import {
  LAST_REMOTE_ACCOUNT_KEY,
  REMOTE_ACCOUNT_ACCESS,
  REMOTE_ACCOUNT_ENTRY,
  REMOTE_WORKSPACE_KEY,
} from '../src/shared/remote_account_switch';

async function fixture(
  configIds = ['101', '202'],
  uins: Record<string, string> = {},
  shell?: string,
) {
  const accounts = configIds.map((configId) => ({
    configId,
    uin: uins[configId] ?? configId,
    displayName: `账号 ${configId}`,
    static: false,
  }));
  const stale = new Set<string>();
  const toolCalls: unknown[] = [];
  const tcp = createServer((req, res) => {
    const uin = req.headers[PRIVATE_ACCOUNT_HEADER];
    if (req.headers[PRIVATE_TOKEN_HEADER] !== 'a'.repeat(64) || typeof uin !== 'string')
      return sendJson(res, 403, {});
    if (stale.has(uin)) return res.writeHead(401).end();
    if (shell && req.url === '/')
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end(shell);
    if (req.url === '/tool') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const call = JSON.parse(Buffer.concat(chunks).toString());
        toolCalls.push(call);
        const downloadPath =
          call.name === 'download_group_file' ? '/files/fixture' : '/chat/videos/fixture';
        sendJson(res, 200, { value: { uin, downloadPath } });
      });
      return;
    }
    sendJson(res, 200, { uin });
  });
  const port = await listenPrivate(tcp);
  const endpoint = { port, token: 'a'.repeat(64) };
  const find = vi.fn(async (configId: string): Promise<RoutedAccount | undefined> => {
    const account = accounts.find((item) => item.configId === configId);
    if (!account) return undefined;
    return {
      account: { ...account, generation: configId },
      mcp: endpoint,
      browser: endpoint,
      remote: endpoint,
      control: endpoint,
    };
  });
  const open = vi.fn(async (configId: string) => {
    const account = await find(configId);
    if (!account) throw new Error('账号不存在');
    return account;
  });
  const windows = vi.fn(async (): ReturnType<DesktopAccountRoutes['windows']> => []);
  const routes = { list: () => accounts, open, find, windows } as unknown as DesktopAccountRoutes;
  return { routes, open, find, windows, stale, toolCalls, tcp, close: () => stopPrivate(tcp) };
}

it('桌面宿主等待旧服务退出，多个窗口复用宿主，退出后释放服务与所有权', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-desktop-host-'));
  const registry = new DesktopServiceRegistry(root);
  const legacyPing = vi.fn(() => {
    setImmediate(() => legacy.close());
    return true;
  });
  const legacy = await openControl(legacyPing);
  mkdirSync(registry.root, { recursive: true });
  writeFileSync(join(registry.root, 'service.json'), JSON.stringify(legacy.endpoint));
  const config = new UserConfigService({ appDataRoot: () => root }, true);
  const stop = connectDesktopServices(registry, {
    dataRoot: root,
    config,
    publicDir: root,
    remoteDirectory: join(root, 'remote-network'),
    remoteHelper: join(root, 'helper'),
  });
  const signal = AbortSignal.timeout(3000);
  try {
    const [main, window] = await Promise.all([
      desktopWebStatus(),
      connectDesktopService(registry, undefined, signal),
    ]);
    expect(legacyPing).toHaveBeenCalledWith('ping', undefined);
    expect(main).toMatchObject({ available: true, enabled: false });
    expect(window).toEqual(await registry.endpoint('service'));
    expect(window.token).not.toBe(legacy.endpoint.token);
    expect(await registry.claimHost()).toBeNull();
    await stop();
    expect(await registry.endpoint('service')).toBeNull();
    expect(await desktopServiceIsRunning(window, signal)).toBe(false);
    const release = await registry.claimHost();
    expect(release).not.toBeNull();
    release?.();
  } finally {
    legacy.close();
    await stop();
    rmSync(root, { force: true, recursive: true });
  }
});

it('账号窗口退出可以取消对尚未启动的主进程的等待', async () => {
  const controller = new AbortController();
  const lookup = vi.fn(async () => null);
  const pending = connectDesktopService({ endpoint: lookup }, undefined, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('窗口 IPC 的异步查询和晚挂载订阅始终留在发送窗口的账号中', async () => {
  const a = new AccountRuntime();
  const b = new AccountRuntime();
  const labels = new Map([
    [a, 'A'],
    [b, 'B'],
  ]);
  const events = accountRuntimeEvents();
  const calls = router({
    read: procedure.query(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return labels.get(currentAccountRuntime());
    }),
    watch: procedure.subscription(() =>
      observable<string>((observer) => {
        const receive = (msg: string) => observer.next(msg);
        events.on('message', receive);
        return () => events.off('message', receive);
      }),
    ),
  });
  const left = calls.createCaller({ accountRuntime: a });
  const right = calls.createCaller({ accountRuntime: b });
  expect(await Promise.all([left.read(), right.read()])).toEqual(['A', 'B']);
  const inboxA = vi.fn();
  const inboxB = vi.fn();
  const subscriptionA = (await left.watch()).subscribe({ next: inboxA });
  const subscriptionB = (await right.watch()).subscribe({ next: inboxB });
  try {
    a.run(() => events.emit('message', 'only A'));
    expect(inboxA).toHaveBeenCalledWith('only A');
    expect(inboxB).not.toHaveBeenCalled();
    subscriptionA.unsubscribe();
    expect(a.run(() => events.listenerCount('message'))).toBe(0);
    b.run(() => events.emit('message', 'still B'));
    expect(inboxB).toHaveBeenCalledWith('still B');
  } finally {
    subscriptionA.unsubscribe();
    subscriptionB.unsubscribe();
  }
});

it('同一主进程的账号窗口各自注册，关闭 A 后 B 的地址和上下文仍可用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-account-windows-'));
  const registry = new DesktopServiceRegistry(root);
  const routes = new DesktopAccountRoutes(root, registry);
  const scopes = new Map<AccountRuntime, string>();
  const release = 'f'.repeat(64);
  const pendingRelease = Promise.withResolvers<string>();
  const stableWebRelease = vi.fn(() => pendingRelease.promise);
  const core = {
    entry: () => ({
      handle: (_request: unknown, response: Parameters<typeof sendJson>[0]) => {
        sendJson(response, 200, { account: scopes.get(currentAccountRuntime()) });
      },
      attach: () => {},
      close: () => {},
      stableWebRelease,
    }),
  } as unknown as WebCore;
  const register = (configId: string) => {
    const runtime = new AccountRuntime();
    scopes.set(runtime, configId);
    const session = {};
    return runtime.run(() =>
      registerAccountWorker({
        registry,
        core,
        currentAccount: () => ({ configId, uin: configId, session }),
        watchClosing: () => () => {},
        launch: async () => {},
        openHere: async () => {},
        reveal: () => {},
      }),
    );
  };
  const stop = await Promise.all([register('101'), register('202')]);
  const read = async ({ account, remote }: RoutedAccount) => {
    const response = await fetch(`http://127.0.0.1:${remote.port}/`, {
      headers: {
        [PRIVATE_TOKEN_HEADER]: remote.token,
        [PRIVATE_ACCOUNT_HEADER]: account.generation,
      },
    });
    return response.json();
  };
  try {
    const a = (await routes.find('101'))!;
    const b = (await routes.find('202'))!;
    expect(stableWebRelease).not.toHaveBeenCalled();
    const preparing = await routes.find('101', release);
    expect(preparing?.account).toEqual(a.account);
    expect(preparing?.webRelease).toBeUndefined();
    expect(stableWebRelease).toHaveBeenCalledTimes(1);
    pendingRelease.resolve(release);
    expect((await routes.find('101', release))?.webRelease).toBe(release);
    expect(stableWebRelease).toHaveBeenCalledTimes(1);
    expect((await routes.find('101', '0'.repeat(64)))?.webRelease).toBeUndefined();
    expect(await Promise.all([read(a), read(b)])).toEqual([{ account: '101' }, { account: '202' }]);
    stop.shift()?.();
    expect(await routes.find('101')).toBeUndefined();
    expect((await routes.find('202'))?.remote).toEqual(b.remote);
    expect(await read(b)).toEqual({ account: '202' });
  } finally {
    for (const close of stop) close();
    rmSync(root, { force: true, recursive: true });
  }
});

it('查到目标账号后不等待无关窗口响应', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-account-find-'));
  const registry = new DesktopServiceRegistry(root);
  const slowReply = Promise.withResolvers<null>();
  const stalled = await openControl(() => slowReply.promise);
  const target = await openControl(() => ({
    account: { configId: 'target', uin: '101', generation: 'fixture' },
  }));
  try {
    await registry.publish(
      `window-${process.pid}-00000000-0000-0000-0000-000000000001`,
      stalled.endpoint,
    );
    await registry.publish(
      `window-${process.pid}-00000000-0000-0000-0000-000000000002`,
      target.endpoint,
    );
    const deadline = AbortSignal.timeout(900);
    const matched = await Promise.race([
      new DesktopAccountRoutes(root, registry).find('target'),
      new Promise<never>((_, reject) => {
        deadline.addEventListener('abort', () => reject(new Error('目标账号仍在等待无关窗口')), {
          once: true,
        });
      }),
    ]);
    expect(matched?.account.configId).toBe('target');
  } finally {
    slowReply.resolve(null);
    target.close();
    stalled.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it('同一 Web 登录中的两个标签页可以分别读 A、B，退出 A 只释放 A', async () => {
  const worker = await fixture();
  const entry = new DesktopWebEntry({
    accounts: worker.routes,
    publicDir: '/fixture/web',
    loadAccountAvatar: async () => null,
    auth: {
      login: async () => false,
      logout: () => {},
      isAuthed: (req) => !!req.headers.cookie,
      identityKey: (req) => req.headers.cookie ?? null,
      watchSession: () => () => {},
    },
  });
  const server = createServer((req, res) => entry.handle(req, res));
  const base = `http://127.0.0.1:${await listenPrivate(server)}`;
  entry.attach(server);
  const headers = { cookie: 'fixture=one', origin: base };
  const open = async (configId: string) => {
    const response = await fetch(base + '/_weq/select-account', {
      method: 'POST',
      headers,
      body: new URLSearchParams({ configId }),
      redirect: 'manual',
    });
    expect(response.status).toBe(303);
    return base + response.headers.get('location');
  };
  try {
    const a = await open('101');
    const b = await open('202');
    expect(await (await fetch(a + 'trpc/fixture', { headers })).json()).toEqual({ uin: '101' });
    expect(await (await fetch(b + 'trpc/fixture', { headers })).json()).toEqual({ uin: '202' });
    expect((await fetch(a + 'trpc/fixture', { headers: { cookie: 'fixture=other' } })).status).toBe(
      409,
    );
    expect((await fetch(a + '_weq/leave-account', { method: 'POST', headers })).status).toBe(204);
    expect((await fetch(a + 'trpc/fixture', { headers })).status).toBe(409);
    expect(await (await fetch(b + 'trpc/fixture', { headers })).json()).toEqual({ uin: '202' });
  } finally {
    entry.close();
    stopPrivate(server);
    worker.close();
  }
});

it('MCP 会话独立切号，旧下载票据随原会话切号失效', async () => {
  const worker = await fixture();
  const token = 'c'.repeat(64);
  const gateway = new DesktopMcpGateway(worker.routes, (id) =>
    id === mcpCredentialId(token) ? ['101', '202'] : undefined,
  );
  await gateway.configure({ port: 0, token });
  const base = `http://127.0.0.1:${gateway.boundPort}`;
  const headers = { Authorization: `Bearer ${token}` };
  const a = new Client({ name: 'fixture-a', version: '1' });
  const b = new Client({ name: 'fixture-b', version: '1' });
  const connect = (client: Client) =>
    client.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers } }));
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError).not.toBe(true);
    return JSON.parse((response.content as { text: string }[])[0]!.text);
  };
  try {
    await Promise.all([connect(a), connect(b)]);
    await call(a, 'switch_account', { configId: '101' });
    await call(b, 'switch_account', { configId: '202' });
    const old = await call(a, 'get_self_profile');
    expect(old.uin).toBe('101');
    expect((await call(b, 'get_self_profile')).uin).toBe('202');
    expect((await fetch(base + old.downloadPath, { headers })).status).toBe(200);
    const file = await call(a, 'download_group_file', { groupCode: '12345', fileId: 'fixture' });
    expect(file.downloadPath).toMatch(/^\/downloads\//);
    expect((await fetch(base + file.downloadPath, { headers })).status).toBe(200);
    worker.stale.add('101');
    expect((await a.callTool({ name: 'get_self_profile' })).isError).toBe(true);
    expect((await call(b, 'get_self_profile')).uin).toBe('202');
    await call(a, 'switch_account', { configId: '202' });
    expect((await fetch(base + old.downloadPath, { headers })).status).toBe(404);
    expect((await fetch(base + file.downloadPath, { headers })).status).toBe(404);
    expect((await call(b, 'get_self_profile')).uin).toBe('202');
  } finally {
    await Promise.all([a.close(), b.close()]);
    await gateway.stop();
    worker.close();
  }
});

it('MCP 后台会话只选择已打开的授权账号', async () => {
  const worker = await fixture();
  const token = 'c'.repeat(64);
  const gateway = new DesktopMcpGateway(worker.routes, (id) =>
    id === mcpCredentialId(token) ? ['101', '202'] : undefined,
  );
  await gateway.configure({ port: 0, token });
  const client = new Client({ name: 'fixture-background', version: '1' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${gateway.boundPort}`),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
  );
  const select = (configId: string) =>
    client.callTool({ name: 'select_open_account', arguments: { configId } });
  try {
    await client.connect(transport);
    worker.windows.mockResolvedValueOnce([(await worker.find('101'))!]);
    worker.find.mockClear();
    const accounts = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(JSON.parse((accounts.content as { text: string }[])[0]!.text)).toEqual([
      expect.objectContaining({ configId: '101', open: true, current: false }),
      expect.objectContaining({ configId: '202', open: false, current: false }),
    ]);
    expect((await select('303')).isError).toBe(true);
    expect(worker.find).not.toHaveBeenCalled();
    worker.find.mockResolvedValueOnce(undefined);
    expect((await select('202')).isError).toBe(true);
    expect((await select('101')).isError).not.toBe(true);
    const profile = await client.callTool({ name: 'get_self_profile', arguments: {} });
    expect(JSON.parse((profile.content as { text: string }[])[0]!.text).uin).toBe('101');
    expect(worker.open).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await gateway.stop();
    worker.close();
  }
});

it('旧 MCP 令牌保留读权限，移除账号时同步撤销操作权限', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-mcp-grants-'));
  const token = 'c'.repeat(64);
  const id = mcpCredentialId(token);
  try {
    mkdirSync(join(root, 'desktop-services'));
    writeFileSync(
      join(root, 'desktop-services', 'mcp-grants.json'),
      JSON.stringify([{ id, label: '默认令牌', configIds: ['101', '202'] }]),
    );
    const grants = new McpGrants(root);
    expect(grants.list(token)[0]).toMatchObject({ configIds: ['101', '202'], writeConfigIds: [] });
    grants.set(token, id, ['101', '202'], ['202']);
    expect(new McpGrants(root).list(token)[0]?.writeConfigIds).toEqual(['202']);
    expect(mcpGrantInput.parse({ id, configIds: ['101', '202'] })).toEqual({
      id,
      configIds: ['101', '202'],
    });
    grants.set(token, id, ['101']);
    grants.set(token, id, ['101', '202']);
    expect(new McpGrants(root).list(token)[0]?.writeConfigIds).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('MCP 单账号权限使用已保存的授权，降级和撤销时保留同一令牌下其他账号的权限', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-mcp-grants-'));
  const token = 'c'.repeat(64);
  const id = mcpCredentialId(token);
  try {
    const grants = new McpGrants(root);
    expect(grants.setAccountPermission(token, id, '101', 'operate')).toBe(true);
    expect(grants.setAccountPermission(token, id, '202', 'operate')).toBe(true);
    expect(grants.setAccountPermission(token, id, '101', 'read')).toBe(true);
    expect(grants.setAccountPermission(token, id, '101', 'read')).toBe(false);
    expect(new McpGrants(root).list(token)[0]).toMatchObject({
      configIds: ['101', '202'],
      writeConfigIds: ['202'],
    });
    expect(grants.setAccountPermission(token, id, '101', 'none')).toBe(true);
    expect(new McpGrants(root).list(token)[0]).toMatchObject({
      configIds: ['202'],
      writeConfigIds: ['202'],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('精简 MCP 只公布目录工具，操作授权跟随当前令牌选中的账号', async () => {
  const worker = await fixture();
  const token = 'c'.repeat(64);
  const credential = mcpCredentialId(token);
  const gateway = new DesktopMcpGateway(
    worker.routes,
    (id) => (id === credential ? ['101', '202'] : undefined),
    (id, configId) => id === credential && configId === '202',
  );
  await gateway.configure({ port: 0, token });
  const base = `http://127.0.0.1:${gateway.boundPort}`;
  const client = new Client({ name: 'compact-fixture', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base + '/mcp/compact'), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual([
      'call_capability',
      'get_capability',
      'get_feature',
      'list_accounts',
      'list_capabilities',
      'list_features',
      'select_open_account',
      'switch_account',
    ]);
    for (const configId of ['101', '202']) {
      const selection = await client.callTool({
        name: 'select_open_account',
        arguments: { configId },
      });
      expect(selection.isError).not.toBe(true);
      const result = await client.callTool({ name: 'list_capabilities', arguments: {} });
      expect(result.structuredContent).toMatchObject({ uin: configId });
    }
    expect(worker.toolCalls).toEqual([
      { name: 'list_capabilities', args: expect.any(Object), compact: true, allowWrites: false },
      { name: 'list_capabilities', args: expect.any(Object), compact: true, allowWrites: true },
    ]);
  } finally {
    await client.close();
    await gateway.stop();
    worker.close();
  }
});

it('已有只读客户端只能直连令牌唯一授权的在用账号，不会开窗或切号', async () => {
  const worker = await fixture();
  const token = 'c'.repeat(64);
  let grant = ['101'];
  const gateway = new DesktopMcpGateway(worker.routes, (id) =>
    id === mcpCredentialId(token) ? grant : undefined,
  );
  await gateway.configure({ port: 0, token });
  const call = (name: string, credential = token) =>
    fetch(`http://127.0.0.1:${gateway.boundPort}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }),
    });
  try {
    expect((await call('get_self_profile', 'd'.repeat(64))).status).toBe(401);
    expect((await call('switch_account')).status).toBe(400);
    const response = await (await call('get_self_profile')).json();
    expect(response.id).toBe(1);
    expect(JSON.parse(response.result.content[0].text).uin).toBe('101');
    for (const ids of [[], ['101', '202']]) {
      grant = ids;
      expect((await (await call('get_self_profile')).json()).result.isError).toBe(true);
    }
    grant = ['202'];
    worker.find.mockRejectedValueOnce(new Error('窗口未打开'));
    expect((await (await call('get_self_profile')).json()).result.isError).toBe(true);
    expect(worker.find.mock.calls).toEqual([['101'], ['202']]);
    expect(worker.open).not.toHaveBeenCalled();
  } finally {
    await gateway.stop();
    worker.close();
  }
});

it('Remote 网页订阅写入失败只关闭该连接，仍可验证电脑状态', async () => {
  const worker = await fixture(['101']);
  const upstream = new WebSocketServer({ server: worker.tcp });
  const pairing = new RemotePairing();
  const token = 'b'.repeat(64);
  const claim = pairing.claim({
    invitation: pairing.invite().secret,
    name: '测试手机',
    scope: 'web:access',
    tokenHash: tokenHash(token),
  });
  pairing.decide(claim.id, true, ['101']);
  const gateway = new RemoteWebGateway(
    pairing,
    (auth) =>
      new DesktopWebEntry({
        auth,
        accounts: worker.routes,
        publicDir: '/fixture/web',
        loadAccountAvatar: async () => null,
      }),
  );
  const server = createRemoteServer(pairing, gateway);
  const base = `http://127.0.0.1:${await listenPrivate(server)}`;
  const headers = { Authorization: `Bearer ${token}` };
  let peer: WebSocket | undefined;
  try {
    const response = await fetch(`${base}/_weq/accounts?resume=1`, { headers, redirect: 'manual' });
    expect(response.status).toBe(303);
    const route = response.headers.get('location');
    const upgraded = once(server, 'upgrade');
    peer = new WebSocket(`${base.replace('http:', 'ws:')}${route}trpc-ws`, { headers });
    await once(peer, 'open');
    const socket = (await upgraded)[1] as Duplex;
    const closed = once(peer, 'close');
    socket.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await closed;
    expect(await (await fetch(`${base}/v1/status`, { headers })).json()).toMatchObject({
      online: true,
    });
  } finally {
    peer?.terminate();
    for (const client of upstream.clients) client.terminate();
    upstream.close();
    gateway.close();
    stopPrivate(server);
    worker.close();
  }
});

it('Remote 在线入口先选账号，再加载一份带首屏资源的网页', async () => {
  const shell = '<!doctype html><script type="module" src="/assets/entry.js"></script>';
  const worker = await fixture(['101', '202'], {}, shell);
  const publicDir = mkdtempSync(join(tmpdir(), 'weq-account-entry-'));
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>测试离线入口</title>');
  const pairing = new RemotePairing();
  const token = 'b'.repeat(64);
  const claim = pairing.claim({
    invitation: pairing.invite().secret,
    name: '测试手机',
    scope: 'web:access',
    tokenHash: tokenHash(token),
  });
  pairing.decide(claim.id, true, ['101', '202']);
  const gateway = new RemoteWebGateway(
    pairing,
    (auth) =>
      new DesktopWebEntry({
        auth,
        accounts: worker.routes,
        publicDir,
        loadAccountAvatar: async () => null,
      }),
  );
  const server = createRemoteServer(pairing, gateway);
  const base = `http://127.0.0.1:${await listenPrivate(server)}`;
  const get = (path: string, redirect: RequestRedirect = 'manual') =>
    fetch(base + path, { redirect, headers: { Authorization: `Bearer ${token}` } });
  try {
    expect(await (await get('/v1/status')).json()).toMatchObject({ webAccountEntry: true });
    expect((await fetch(base + REMOTE_ACCOUNT_ENTRY)).status).toBe(403);
    const entry = await get(REMOTE_ACCOUNT_ENTRY);
    expect(entry.status).toBe(200);
    expect(entry.headers.get('cache-control')).toBe('no-store');
    const html = await entry.text();
    expect(html).not.toMatch(/<(?:link\b|script\b[^>]*\bsrc\s*=)/i);
    const script = /<script>([\s\S]+)<\/script>/.exec(html)?.[1];
    expect(script).toBeTruthy();
    const resume = async (storage: Record<string, string> = {}) => {
      let path = '';
      runInNewContext(script!, {
        URLSearchParams,
        Event,
        window: new EventTarget(),
        localStorage: { getItem: (key: string) => storage[key] ?? null },
        location: {
          replace: (target: string) => {
            path = target;
          },
        },
      });
      return get(path, 'follow');
    };
    const first = await resume();
    expect(new URL(first.url).pathname).toBe('/_weq/accounts');
    const accounts = await first.text();
    expect(accounts).toContain('name="configId" value="101"');
    expect(accounts).toContain('name="configId" value="202"');

    const workspace = (configId: string) =>
      JSON.stringify({ configId, uin: configId, static: false, mobile: false });
    const returning = await resume({
      [LAST_REMOTE_ACCOUNT_KEY]: '202',
      [REMOTE_WORKSPACE_KEY]: workspace('101'),
    });
    expect(new URL(returning.url).pathname).toMatch(/^\/_weq\/account\/202\//);
    expect(await returning.text()).toBe(shell);
    const migrated = await resume({ [REMOTE_WORKSPACE_KEY]: workspace('101') });
    expect(new URL(migrated.url).pathname).toMatch(/^\/_weq\/account\/101\//);
    expect(await migrated.text()).toBe(shell);
    const malformed = await resume({ [REMOTE_WORKSPACE_KEY]: '{' });
    expect(new URL(malformed.url).pathname).toBe('/_weq/accounts');
    await malformed.text();

    pairing.setAccountConfigIds(claim.id, ['101']);
    const single = await get('/_weq/accounts?resume=1');
    const accountPath = single.headers.get('location')!;
    expect(accountPath).toMatch(/^\/_weq\/account\/101\//);
    const revoked = await resume({ [LAST_REMOTE_ACCOUNT_KEY]: '202' });
    expect(new URL(revoked.url).pathname).toBe('/_weq/accounts');
    const revokedPicker = await revoked.text();
    expect(revokedPicker).not.toContain('/assets/entry.js');
    expect(revokedPicker).toContain('data-request-account="202"');
    expect(revokedPicker).toContain('未授权');

    const switchPath = `${accountPath}_weq/switch-account`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    expect((await fetch(base + switchPath, { method: 'HEAD', headers })).status).toBe(204);
    const list = async () => (await fetch(base + switchPath, { headers })).json();
    expect(await list()).toMatchObject([
      { configId: '101', authorized: true, online: false },
      { configId: '202', authorized: false, online: null, avatarUrl: null },
    ]);
    const post = (path: string, origin?: string) =>
      fetch(base + path, {
        method: 'POST',
        headers: { ...headers, ...(origin ? { Origin: origin } : {}) },
        body: new URLSearchParams({ configId: '202' }),
        redirect: 'manual',
      });
    expect((await post(`${accountPath}_weq/select-account`)).status).toBe(409);
    expect((await post(REMOTE_ACCOUNT_ACCESS, 'http://different.invalid')).status).toBe(403);
    expect(pairing.snapshot().accountRequests).toEqual([]);
    const request = await (await post(REMOTE_ACCOUNT_ACCESS)).json();
    expect(request).toMatchObject({ state: 'pending', id: expect.any(String) });
    const accessPath = `${REMOTE_ACCOUNT_ACCESS}?id=${request.id}`;
    expect(await (await get(accessPath)).json()).toEqual(request);
    expect((await post(`${accountPath}_weq/select-account`)).status).toBe(409);
    pairing.decideAccountAccess(request.id, true, (account) => account.configId === '202');
    expect(await (await get(accessPath)).json()).toEqual({ state: 'approved' });
    expect(await list()).toMatchObject([
      { configId: '101', authorized: true },
      { configId: '202', authorized: true },
    ]);
    expect((await post(`${accountPath}_weq/select-account`)).status).toBe(200);
    expect(await (await get('/')).text()).toContain('测试离线入口');
  } finally {
    stopPrivate(server);
    worker.close();
    rmSync(publicDir, { recursive: true, force: true });
  }
});

it('远程页面只打开已授权账号，选择失败和服务重启后可重新选择', async () => {
  const worker = await fixture(['101', '202', '303', '404'], { '303': '202' });
  worker.windows.mockResolvedValue([(await worker.find('202'))!]);
  const avatarBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWMQ6d4FAAIQAVpr3peTAAAAAElFTkSuQmCC',
    'base64',
  );
  const loadAccountAvatar = vi.fn(async () => ({ data: avatarBytes, contentType: 'image/png' }));
  let grant = ['101'];
  const publicDir = mkdtempSync(join(tmpdir(), 'weq-scoped-web-'));
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>测试 Web 首屏</title>');
  const createEntry = () =>
    new DesktopWebEntry({
      accounts: worker.routes,
      publicDir,
      loadAccountAvatar,
      auth: {
        remoteClient: true,
        accountIds: () => grant,
        login: async () => false,
        logout: () => {},
        isAuthed: () => true,
        identityKey: () => 'remote-fixture',
        watchSession: () => () => {},
      },
    });
  let entry = createEntry();
  const server = createServer((req, res) => entry.handle(req, res));
  const base = `http://127.0.0.1:${await listenPrivate(server)}`;
  try {
    const shell = await fetch(base, { redirect: 'manual' });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('测试 Web 首屏');
    const startup = await fetch(base + '/trpc/startup.snapshot');
    expect(startup.headers.get('x-weq-account-selection')).toBe('required');
    const first = await fetch(base + '/_weq/accounts?resume=1', { redirect: 'manual' });
    expect(first.headers.get('location')).toMatch(/^\/_weq\/account\/101\//);

    grant = ['101', '202', '303'];
    worker.open.mockClear();
    const picker = await fetch(base + '/_weq/accounts?resume=1', { redirect: 'manual' });
    expect(picker.status).toBe(200);
    const list = await picker.text();
    expect(list).toContain('账号 101');
    expect(list).toContain('账号 202');
    expect(list).toContain('账号 303');
    expect(list).not.toContain('账号 404');
    const row = (configId: string) =>
      list.split('</form>').find((part) => part.includes(`value="${configId}"`));
    expect(row('202')).toContain('WeQ 在线');
    expect(row('303')).toContain('WeQ 离线');
    expect(loadAccountAvatar).not.toHaveBeenCalled();
    expect(row('202')).toContain('/_weq/account-avatar?configId=202');
    const avatar = await fetch(`${base}/_weq/account-avatar?configId=202`);
    expect(avatar.status).toBe(200);
    expect(avatar.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await avatar.arrayBuffer())).toEqual(avatarBytes);
    expect((await fetch(`${base}/_weq/account-avatar?configId=404`)).status).toBe(404);
    expect(loadAccountAvatar.mock.calls).toEqual([['202']]);
    const select = (configId: string) =>
      fetch(base + '/_weq/select-account', {
        method: 'POST',
        headers: { authorization: `Bearer ${'a'.repeat(64)}` },
        body: new URLSearchParams({ configId }),
        redirect: 'manual',
      });
    expect((await select('404')).status).toBe(200);
    expect(worker.open).not.toHaveBeenCalled();
    worker.open.mockRejectedValueOnce(new Error('账号尚未就绪'));
    expect((await select('202')).status).toBe(200);
    const selected = await select('202');
    expect(selected.status).toBe(303);
    const accountPath = selected.headers.get('location')!;
    const switchPath = `${base}${accountPath}_weq/switch-account`;
    expect((await fetch(switchPath, { method: 'HEAD' })).status).toBe(204);
    const switching = await fetch(switchPath, { redirect: 'manual' });
    expect(switching.status).toBe(200);
    expect(await switching.text()).toContain(`href="${accountPath}"`);
    const choices = await fetch(switchPath, { headers: { accept: 'application/json' } });
    expect(choices.headers.get('cache-control')).toBe('no-store');
    expect(await choices.json()).toMatchObject([
      { configId: '202', online: true, avatarUrl: '/_weq/account-avatar?configId=202' },
      { configId: '101', online: false },
      { configId: '303', online: false },
    ]);
    const changeAccount = (configId: string, accept = 'text/html') =>
      fetch(`${base}${accountPath}_weq/select-account`, {
        method: 'POST',
        headers: { authorization: `Bearer ${'a'.repeat(64)}`, accept },
        body: new URLSearchParams({ configId }),
        redirect: 'manual',
      });
    expect(await (await changeAccount('404')).text()).toContain(`href="${accountPath}"`);
    expect((await changeAccount('101')).headers.get('location')).toMatch(/^\/_weq\/account\/101\//);
    const denied = await changeAccount('404', 'application/json');
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual({ error: '此账号未授权。' });
    const changed = await changeAccount('101', 'application/json');
    expect(changed.status).toBe(200);
    const destination = (await changed.json()).location;
    expect(destination).toMatch(/^\/_weq\/account\/101\//);
    expect(await (await fetch(`${base}${destination}trpc/startup.snapshot`)).json()).toEqual({
      uin: '101',
    });
    grant = ['202'];
    expect((await fetch(switchPath, { method: 'HEAD' })).status).toBe(404);
    grant = ['101', '202', '303'];
    const route = accountPath.split('/').at(-2);
    const media = await fetch(`${base}/_media/pic?cid=test~${route}`);
    expect(await media.json()).toEqual({ uin: '202' });

    const snapshotPath = `${base}${accountPath}trpc/startup.snapshot`;
    expect(await (await fetch(snapshotPath)).json()).toEqual({ uin: '202' });
    worker.stale.add('202');
    const closedAccount = await fetch(snapshotPath);
    expect(closedAccount.status).toBe(409);
    expect(closedAccount.headers.get('x-weq-account-selection')).toBe('required');
    expect((await fetch(snapshotPath, { method: 'POST' })).status).toBe(401);
    expect(await (await fetch(`${base}${destination}trpc/startup.snapshot`)).json()).toEqual({
      uin: '101',
    });
    worker.stale.delete('202');
    entry.close();
    entry = createEntry();
    worker.open.mockClear();
    for (const path of ['startup.snapshot', 'account.listRecentContacts?batch=1']) {
      const stale = await fetch(`${base}${accountPath}trpc/${path}`);
      expect(stale.status).toBe(409);
      expect(stale.headers.get('x-weq-account-selection')).toBe('required');
    }
    const staleWrite = await fetch(`${base}${accountPath}trpc/account.sendMessage`, {
      method: 'POST',
    });
    expect(staleWrite.status).toBe(409);
    expect(staleWrite.headers.has('x-weq-account-selection')).toBe(false);
    expect(worker.open).not.toHaveBeenCalled();
    const release = 'f'.repeat(64);
    const resumedAccount = (await worker.find('202'))!;
    const resume = (configId: string, cached?: string) =>
      fetch(`${base}/_weq/accounts?resume=1&last=${configId}`, {
        redirect: 'manual',
        headers: cached ? { 'x-weq-cached-workspace': cached } : undefined,
      });
    const resumed = await resume('202');
    expect(resumed.status).toBe(303);
    expect(resumed.headers.get('location')).toMatch(/^\/_weq\/account\/202\//);
    expect(resumed.headers.has('x-weq-cached-workspace')).toBe(false);
    worker.find.mockResolvedValueOnce({ ...resumedAccount, webRelease: release });
    expect((await resume('202', release)).headers.get('x-weq-cached-workspace')).toBe(release);
    expect(worker.find).toHaveBeenLastCalledWith('202', release);
    worker.find.mockResolvedValueOnce({ ...resumedAccount, webRelease: release });
    expect((await resume('202', '0'.repeat(64))).headers.has('x-weq-cached-workspace')).toBe(false);
    worker.find.mockResolvedValueOnce(undefined);
    expect((await resume('303')).status).toBe(200);
    grant = ['101'];
    worker.find.mockClear();
    const revoked = await resume('202', release);
    expect(revoked.status).toBe(200);
    expect(await revoked.text()).not.toContain('账号 202');
    expect(worker.find).not.toHaveBeenCalled();
    expect(worker.open).not.toHaveBeenCalled();
  } finally {
    entry.close();
    stopPrivate(server);
    worker.close();
    rmSync(publicDir, { recursive: true, force: true });
  }
});

it('Remote 下载正式及开发网页的启动脚本时不需要先选账号', async () => {
  const worker = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'weq-scoped-web-startup-'));
  const startupTheme = 'window.startupTheme = true;';
  writeFileSync(join(dir, 'startup-theme.js'), startupTheme);
  const scripts = new Map([
    ['/startup-theme.js', startupTheme],
    ['/bundledDevClient.mjs', 'export const developmentClient = true;'],
    ['/@rolldown/experimental-runtime.mjs', 'export const runtime = true;'],
  ]);
  const upstream = createServer((req, res) => {
    const body = scripts.get(req.url ?? '');
    if (!body) return res.writeHead(404).end();
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(body);
  });
  const developmentUrl = `http://127.0.0.1:${await listenPrivate(upstream)}`;
  let allowed = true;
  const publicOptions = {
    accounts: worker.routes,
    publicDir: dir,
    loadAccountAvatar: async () => null,
    auth: {
      remoteClient: true,
      login: async () => false,
      logout: () => {},
      isAuthed: () => allowed,
      watchSession: () => () => {},
    },
  };
  const entry = new DesktopWebEntry(publicOptions);
  const dev = new DesktopWebEntry({ ...publicOptions, developmentUrl });
  const server = createServer((req, res) =>
    (req.headers['x-fixture-dev'] ? dev : entry).handle(req, res),
  );
  const base = `http://127.0.0.1:${await listenPrivate(server)}`;
  try {
    const theme = await fetch(`${base}/startup-theme.js`);
    expect(theme.status).toBe(200);
    expect(await theme.text()).toBe(startupTheme);
    const headers = { 'x-fixture-dev': '1', 'user-agent': 'WeQRemote' };
    for (const [path, content] of scripts) {
      const response = await fetch(base + path, { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(content);
    }
    allowed = false;
    expect((await fetch(`${base}/startup-theme.js`)).status).toBe(401);
    expect((await fetch(`${base}/bundledDevClient.mjs`, { headers })).status).toBe(401);
    expect(worker.open).not.toHaveBeenCalled();
  } finally {
    entry.close();
    dev.close();
    stopPrivate(server);
    stopPrivate(upstream);
    worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('固定网页会话签发的文件下载不能交给另一个会话', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-scoped-download-'));
  const a = '/_weq/account/101/11111111-1111-4111-8111-111111111111';
  const b = '/_weq/account/101/22222222-2222-4222-8222-222222222222';
  try {
    const host = createWebHost({ exportDir: root, version: 'test' });
    const download = withWebAccountRoute(a, () =>
      host.registerDownload!(join(root, 'test.txt'), 'test.txt', 'file'),
    );
    expect(download.url.startsWith(`${a}/_download/`)).toBe(true);
    const id = download.url.split('/').at(-1)!;
    expect(withWebAccountRoute(a, () => lookupDownload(id))).toBeDefined();
    expect(withWebAccountRoute(b, () => lookupDownload(id))).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('多账号令牌在仅有一个已打开窗口时自动选中该账号，静态目录查询免选号', async () => {
  const worker = await fixture();
  const token = 'c'.repeat(64);
  const gateway = new DesktopMcpGateway(worker.routes, (id) =>
    id === mcpCredentialId(token) ? ['101', '202'] : undefined,
  );
  await gateway.configure({ port: 0, token });
  const base = `http://127.0.0.1:${gateway.boundPort}`;
  const headers = { Authorization: `Bearer ${token}` };
  const a = new Client({ name: 'auto-select', version: '1' });
  const b = new Client({ name: 'multi-open', version: '1' });
  const connect = (client: Client) =>
    client.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers } }));
  try {
    await Promise.all([connect(a), connect(b)]);

    // 多个窗口同时打开时，静态目录工具无需选号即可直通，且能搜到「群友圈子」别名；账号类工具仍需显式选号
    worker.windows.mockResolvedValue([(await worker.find('101'))!, (await worker.find('202'))!]);
    const features = await b.callTool({ name: 'list_features', arguments: { query: '群友圈子' } });
    expect(features.isError).not.toBe(true);
    const featureData = JSON.parse((features.content as { text: string }[])[0]!.text);
    expect(featureData.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'groups.intersection' })]),
    );
    const settings = await b.callTool({ name: 'list_settings', arguments: {} });
    expect(settings.isError).not.toBe(true);
    expect((await b.callTool({ name: 'get_self_profile', arguments: {} })).isError).toBe(true);

    // 仅有一个已打开授权窗口时，自动选中该窗口，不额外开窗
    worker.windows.mockResolvedValue([(await worker.find('101'))!]);
    const profile = await a.callTool({ name: 'get_self_profile', arguments: {} });
    expect(profile.isError).not.toBe(true);
    expect(JSON.parse((profile.content as { text: string }[])[0]!.text).uin).toBe('101');
    expect(worker.open).not.toHaveBeenCalled();
  } finally {
    await Promise.all([a.close(), b.close()]);
    await gateway.stop();
    worker.close();
  }
});
