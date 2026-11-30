// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  bootstrapWeqBackupFiles,
  applyPendingWeqBackupRestore,
  setHost,
  type HostBridge,
  type WeqDefaultsChoice,
  type WeqFileStartup,
} from '@weq/service';
import { dataSaverSession } from '@weq/service/transfer-policy';
import { backupProcedures } from '../src/main/ipc/routers/backup';
import { backgroundTasks } from '../src/main/background_tasks';
import { procedure, router } from '../src/main/ipc/trpc';
import { runtimeMaintenance, MAINTENANCE_DRAIN_TIMEOUT_MS } from '../src/main/runtime_maintenance';
import { DEFAULT_QQ_SYNC_PORT } from '../src/main/qq_sync/ipc';
import { desktopWebRuntime } from '../src/main/web/runtime';
import { remoteRuntime } from '../src/main/remote/runtime';
import { WebCore } from '../src/main/web/application';
import { DesktopServiceRegistry, PRIVATE_TOKEN_HEADER } from '../src/main/desktop_services/control';
import {
  DesktopAccountRoutes,
  PRIVATE_ACCOUNT_HEADER,
  registerAccountWorker,
} from '../src/main/desktop_services/accounts';
import superjson from 'superjson';
import { botRuntime } from '../src/main/bot_runtime';

const context = vi.hoisted(() => ({
  current: null as WeqFileStartup | null,
  closing: vi.fn(async () => {}),
  invalidateLegacyMigration: vi.fn(),
  visitOpenAccounts: vi.fn(),
  syncAccountOneBot: vi.fn(async () => {}),
  proxy: null as { enabled: boolean; port: number } | null,
  debug: false,
  logDirectory: '',
}));
vi.mock('@weq/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/service')>()),
  getLogDir: () => context.logDirectory,
}));
vi.mock('@weq/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/native')>()),
  getNativeLogRoot: () => context.logDirectory,
}));
vi.mock('../src/main/qq_sync/runtime', () => ({
  qqSyncStatus: async () => ({ ...context.proxy }),
  setQqSyncProxyEnabled: async (_root: string, enabled: boolean) => {
    context.proxy!.enabled = enabled;
  },
  setQqSyncPort: async (_root: string, port: number) => {
    if (context.proxy!.enabled) throw new Error('代理仍在监听');
    context.proxy!.port = port;
  },
}));
vi.mock('../src/main/context/backup_context', () => ({
  getBackupContext: () => context.current,
  applyLiveBackupContext: () => {
    const files = context.current!;
    const result = applyPendingWeqBackupRestore(files.root, files.cacheRoot);
    if (files.ok) files.config.reload();
    files.result = result;
    return result;
  },
}));
vi.mock('../src/main/context/app_context', () => ({
  retryBackupRecovery: () => true,
  visitOpenAccounts: context.visitOpenAccounts,
  syncAccountOneBot: context.syncAccountOneBot,
  getAppContext: () => ({
    bootstrap: context.proxy
      ? {
          qqSyncRoot: context.current!.root,
          userConfig: context.current!.config,
          apiUsage: { invalidateLegacyMigration: context.invalidateLegacyMigration },
          ocrModels: { listModels: () => [] },
          voiceTranscribe: { listModels: () => [] },
        }
      : null,
    applyWeqAssistant: async () => {},
    clearAccount: context.closing,
    platform: {
      native: {
        ntHelper: {
          isDebugLogEnabled: () => context.debug,
          setDebugLog: (enabled: boolean) => {
            context.debug = enabled;
          },
        },
      },
    },
  }),
}));
vi.mock('../src/main/ipc/routers/db_repair', () => ({ isDbRepairBusy: () => false }));
vi.mock('../src/main/ipc/routers/intent_sense', () => ({ isIntentModelDownloading: () => false }));
vi.mock('../src/main/weq_assistant/server', () => ({
  assistantResourceServer: { stop: async () => {} },
}));
const roots: string[] = [];
afterEach(() => {
  dataSaverSession.clearTemporary();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  context.current = null;
  context.proxy = null;
  context.debug = false;
  context.logDirectory = '';
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'weq-backup-rpc-'));
  roots.push(root);
  context.current = bootstrapWeqBackupFiles(root);
  const host: HostBridge = {
    canReveal: false,
    canAutostart: false,
    pickDirectory: async () => null,
    pickFile: async () => null,
    pickSaveTarget: async () => ({ path: join(root, 'synthetic.zip'), downloadId: 'synthetic' }),
    registerDownload: () => ({ url: '/synthetic-download' }),
    revealPath: async () => {},
    revealInFolder: async () => {},
    openExternal: async () => {},
    openHtmlReport: async () => null,
    renderHtmlToPdf: async () => Buffer.alloc(0),
    renderHtmlToSlidesPng: async () => [],
    renderHtmlToLongPng: async () => Buffer.alloc(0),
    openBotConsole: async () => null,
    appVersion: () => 'synthetic',
    isPackaged: () => false,
    currentExePath: () => '/synthetic',
  };
  setHost(host);
  const routes = router(backupProcedures);
  return { root, caller: routes.createCaller({}), routes, host };
}
it('备份重启后仅本设备能取回原文件，变动后拒绝签发新链接', async () => {
  const f = fixture();
  f.host.exportRoot = f.root;
  const downloadClient = crypto.randomUUID();
  const other = crypto.randomUUID();
  const saved = await f.caller.backupExport({ parts: ['settings'], downloadClient });
  expect(saved?.downloadUrl).toBe('/synthetic-download');
  context.current = bootstrapWeqBackupFiles(f.root);
  expect((await f.caller.backupInventory({ downloadClient })).previousDownload).toEqual({
    name: 'synthetic.zip',
  });
  expect(
    (await f.caller.backupInventory({ downloadClient: other })).previousDownload,
  ).toBeUndefined();
  await expect(f.caller.backupDownloadExport({ downloadClient })).resolves.toEqual({
    url: '/synthetic-download',
  });
  writeFileSync(saved!.path, Buffer.alloc(readFileSync(saved!.path).length));
  await expect(f.caller.backupDownloadExport({ downloadClient })).rejects.toThrow('文件已变化');
});
it('生成备份失败后原设备可继续，保存冲突不会覆盖原文件', async () => {
  const f = fixture();
  f.host.exportRoot = f.root;
  const downloadClient = crypto.randomUUID();
  const target = join(f.root, 'synthetic.zip');
  writeFileSync(target, '合成的已有文件');
  await expect(f.caller.backupExport({ parts: ['settings'], downloadClient })).rejects.toThrow();
  expect(readFileSync(target, 'utf8')).toBe('合成的已有文件');
  context.current = bootstrapWeqBackupFiles(f.root);
  expect((await f.caller.backupInventory({ downloadClient })).interruptedExport).toEqual({
    name: 'synthetic.zip',
  });
  await expect(f.caller.backupResumeExport({ downloadClient })).rejects.toThrow('已有不同文件');
  rmSync(target);
  await expect(f.caller.backupResumeExport({ downloadClient })).resolves.toMatchObject({
    path: target,
    downloadUrl: '/synthetic-download',
  });
  expect((await f.caller.backupInventory({ downloadClient })).interruptedExport).toBeUndefined();
});
it('全局恢复在日志删除范围变化后要求重新确认，确认后才设置默认策略并删除', async () => {
  const f = fixture();
  const config = context.current!.config!;
  context.logDirectory = mkdtempSync(join(tmpdir(), 'weq-backup-log-reset-'));
  roots.push(context.logDirectory);
  config.setSettings({ logRetentionDays: 0, logCapacityMiB: 0 });
  const first = join(context.logDirectory, '2020-01-01.log.gz');
  const second = join(context.logDirectory, '2020-01-02.log.gz');
  const mtime = new Date(Date.now() - 10 * 86_400_000);
  writeFileSync(first, 'synthetic');
  utimesSync(first, mtime, mtime);
  const preview = (await f.caller.backupDefaultsInfo()).logPrune;
  expect(preview).toMatchObject({ expiredFiles: 1, capacityFiles: 0 });
  await expect(f.caller.backupDefaults()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(context.closing).not.toHaveBeenCalled();
  context.closing.mockImplementationOnce(async () => {
    writeFileSync(second, 'synthetic');
    utimesSync(second, mtime, mtime);
  });
  await expect(
    f.caller.backupDefaults({ pruneConfirmation: preview?.confirmation }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(config.getSettings().logRetentionDays).toBe(0);
  expect((await f.caller.backupStatus()).pending).toBeNull();
  expect(existsSync(first) && existsSync(second)).toBe(true);
  const reread = (await f.caller.backupDefaultsInfo()).logPrune;
  expect(reread?.expiredFiles).toBe(2);
  expect((await f.caller.backupDefaults({ pruneConfirmation: reread?.confirmation })).status).toBe(
    'applied',
  );
  expect(config.getSettings()).toMatchObject({ logRetentionDays: 7, logCapacityMiB: 256 });
  expect(existsSync(first) || existsSync(second)).toBe(false);
});
it('恢复默认 RPC 只返回必要确认信息，未选择的自启保持不变', async () => {
  const f = fixture();
  const tasks = backgroundTasks.snapshot();
  const host = {
    ...f.host,
    canAutostart: true,
    getAutostart: vi.fn(async () => ({
      supported: true,
      enabled: true,
      registered: true,
      requiresApproval: false,
    })),
    setAutostart: vi.fn(async () => ({
      supported: true,
      enabled: false,
      registered: false,
      requiresApproval: false,
    })),
  };
  setHost(host);
  const files = context.current!;
  if (!files.ok) throw Error(files.error);
  files.config.setSettings({
    webServiceAutoStart: true,
    showWindowOnAutostart: true,
    mcp: { token: 'synthetic-private-token' },
  });
  const info = await f.caller.backupDefaultsInfo();
  expect(info.connections.map((item) => item.id)).toEqual(
    expect.arrayContaining(['systemAutostart', 'webServiceAutoStart', 'showWindowOnAutostart']),
  );
  expect(JSON.stringify(info)).not.toContain('synthetic-private-token');
  const result = await f.caller.backupDefaults({
    clearApi: true,
    resetConnections: ['showWindowOnAutostart'],
  });
  expect(result.status).toBe('applied');
  expect(backgroundTasks.snapshot()).toEqual(tasks);
  expect(host.setAutostart).not.toHaveBeenCalled();
  expect(files.config.getSettings()).toMatchObject({
    webServiceAutoStart: true,
    showWindowOnAutostart: false,
    mcp: { token: '' },
  });
});

it('恢复默认后系统自启变更失败，返回且持久记录具体未完成项', async () => {
  const f = fixture();
  setHost({
    ...f.host,
    canAutostart: true,
    setAutostart: async () => {
      throw Error('合成系统自启错误');
    },
  });
  const result = await f.caller.backupDefaults({ resetConnections: ['systemAutostart'] });
  expect(result.status).toBe('applied');
  expect(result.warnings.join('；')).toContain('合成系统自启错误');
  expect((await f.caller.backupStatus()).result?.warnings).toEqual(result.warnings);
});
it('全局恢复关闭调试日志，QQ 代理连接设置仅在勾选后重置', async () => {
  const f = fixture();
  context.proxy = { enabled: true, port: 29317 };
  context.debug = true;
  expect((await f.caller.backupDefaultsInfo()).connections.map(({ id }) => id)).toEqual([
    'qqProxyEnabled',
    'qqProxyPort',
  ]);
  const first = await f.caller.backupDefaults();
  expect(first.status).toBe('applied');
  expect(context.invalidateLegacyMigration).toHaveBeenCalledOnce();
  expect(context.debug).toBe(false);
  expect(context.proxy).toEqual({ enabled: true, port: 29317 });
  await f.caller.backupAcknowledgeClient({ id: first.id });
  const { status, warnings } = await f.caller.backupDefaults({
    resetConnections: ['qqProxyEnabled', 'qqProxyPort'],
  });
  expect(status).toBe('applied');
  expect(warnings).toEqual([]);
  expect(context.proxy).toEqual({ enabled: false, port: DEFAULT_QQ_SYNC_PORT });
});
it('账号收尾失败时取消本次暂存，弹窗重试可重新提交而不被旧暂存阻塞', async () => {
  const f = fixture();
  const tasks = backgroundTasks.snapshot();
  const revision = runtimeMaintenance.status().revision;
  dataSaverSession.update('auto', dataSaverSession.status().host, false);
  dataSaverSession.setTemporary({ enabled: true, duration: 'exit' });
  context.closing.mockRejectedValueOnce(new Error('合成账号收尾失败'));
  await expect(f.caller.backupDefaults()).rejects.toThrow('合成账号收尾失败');
  expect(runtimeMaintenance.status().revision).toBe(revision);
  expect(dataSaverSession.status().effectiveMode).toBe('always');
  expect((await f.caller.backupStatus()).pending).toBeNull();
  expect((await f.caller.backupDefaults()).status).toBe('applied');
  expect(dataSaverSession.status()).toMatchObject({ effectiveMode: 'auto', temporary: null });
  expect(backgroundTasks.snapshot()).toEqual(tasks);
});
it('恢复默认等待旧请求超时后返回错误，不暂存、不关闭账号，旧请求结束后可重试', async () => {
  vi.useFakeTimers();
  const f = fixture();
  let release!: () => void;
  const caller = router({
    account: router({
      pendingRead: procedure.query(() => new Promise<void>((resolve) => (release = resolve))),
    }),
    bootstrap: f.routes,
  }).createCaller({});
  const old = caller.account.pendingRead();
  await vi.advanceTimersByTimeAsync(0);
  const revision = runtimeMaintenance.status().revision;
  const failed = expect(caller.bootstrap.backupDefaults()).rejects.toThrow('account.pendingRead');
  await vi.advanceTimersByTimeAsync(MAINTENANCE_DRAIN_TIMEOUT_MS);
  await failed;
  expect(context.closing).not.toHaveBeenCalled();
  expect(runtimeMaintenance.status()).toMatchObject({ state: 'ready', revision });
  expect((await f.caller.backupStatus()).pending).toBeNull();
  release();
  await old;
  expect((await f.caller.backupDefaults()).status).toBe('applied');
});
it('真实备份 RPC 无 Native 可读取、导出、分片导入、预览并直接应用，无待重启任务', async () => {
  const f = fixture();
  const tasks = backgroundTasks.snapshot();
  expect(await f.caller.backupDefaultsInfo()).toEqual({
    hasApi: false,
    hasModelApi: false,
    access: 'desktop',
    paths: [],
    connections: [],
    logPrune: null,
  });
  expect(await f.caller.backupStartup()).toMatchObject({
    ok: true,
    canRestart: false,
    client: null,
  });
  const output = await f.caller.backupExport({ parts: ['settings'], includeClient: false });
  expect(output).toMatchObject({ downloadUrl: '/synthetic-download' });
  const bytes = readFileSync(join(f.root, 'synthetic.zip'));
  setHost({ ...f.host, pickFile: async () => join(f.root, 'synthetic.zip') });
  expect(await f.caller.backupPick()).toMatchObject({ name: 'synthetic.zip' });
  const id = await f.caller.backupBeginUpload({ name: 'synthetic.zip', bytes: bytes.length });
  await f.caller.backupUploadChunk({ id, offset: 0, data: bytes.toString('base64') });
  const source = await f.caller.backupFinishUpload({ id });
  const preview = await f.caller.backupPrepare({
    sourceId: source.id,
    parts: ['settings'],
    conflict: 'overwrite',
  });
  await f.caller.backupStage({ previewId: preview.id });
  const status = await f.caller.backupStatus();
  expect(status.pending).toBeNull();
  expect(status.result?.status).toBe('applied');
  await f.caller.backupCancel();
  expect((await f.caller.backupStatus()).pending).toBeNull();
  await expect(f.caller.backupRestart()).rejects.toThrow('服务管理器');
  expect(backgroundTasks.snapshot()).toEqual(tasks);
});
it('备份路由仍执行现有授权中间件，拒绝时不导出任何数据', async () => {
  const f = fixture();
  const caller = f.routes.createCaller({
    authorize: () => {
      throw Error('synthetic-unauthorized');
    },
  });
  await expect(caller.backupInventory()).rejects.toThrow('synthetic-unauthorized');
  await expect(caller.backupExport({ parts: ['api'] })).rejects.toThrow('synthetic-unauthorized');
});

it('Remote 可恢复配置；Web 和 Remote 均不能恢复访问设置或清空账号列表', async () => {
  const f = fixture();
  const { bootstrap: remote } = router({ bootstrap: f.routes }).createCaller({
    host: { ...f.host, accountScoped: true, remoteClient: true },
    authorize: () => {},
  });
  expect(await remote.backupInventory()).toMatchObject({
    canPickFile: false,
    canActivateServices: false,
  });
  await expect(remote.backupPick()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await remote.backupExport({ parts: ['settings'], includeClient: false })).toMatchObject({
    downloadUrl: '/synthetic-download',
  });
  const bytes = readFileSync(join(f.root, 'synthetic.zip'));
  const id = await remote.backupBeginUpload({ name: 'synthetic.zip', bytes: bytes.length });
  await remote.backupUploadChunk({ id, offset: 0, data: bytes.toString('base64') });
  const source = await remote.backupFinishUpload({ id });
  const preview = await remote.backupPrepare({
    sourceId: source.id,
    parts: ['settings'],
    conflict: 'skip',
  });
  expect(await remote.backupStage({ previewId: preview.id })).toMatchObject({ status: 'applied' });

  for (const id of ['remoteEnabled', 'remoteMode', 'tailscaleEnabled'] as const)
    await expect(remote.backupDefaults({ resetConnections: [id] })).rejects.toThrow(
      '请在桌面端恢复本机连接与自启设置',
    );
  const stopWeb = vi.spyOn(desktopWebRuntime, 'stop').mockImplementation(() => {});
  const resetRemote = vi.spyOn(remoteRuntime, 'restorePreferences');
  expect(await remote.backupDefaultsInfo()).toMatchObject({ access: 'remote' });
  const registry = new DesktopServiceRegistry(f.root);
  const session = {};
  let active = true;
  let closing: (() => void) | undefined;
  writeFileSync(join(f.root, 'index.html'), 'synthetic');
  const stop = await registerAccountWorker({
    registry,
    core: new WebCore({
      publicDir: f.root,
      exportDir: f.root,
      version: 'test',
      router: router({ bootstrap: f.routes }),
    }),
    currentAccount: () => (active ? { configId: '10001', uin: '10001', session } : null),
    watchClosing: (callback) => {
      closing = callback;
      return () => {
        closing = undefined;
      };
    },
    launch: async () => {},
    openHere: async () => {},
    reveal: () => {},
  });
  try {
    const route = (await new DesktopAccountRoutes(f.root, registry).find('10001'))!;
    const restore = (client: 'browser' | 'remote', input: WeqDefaultsChoice) =>
      fetch(`http://127.0.0.1:${route[client].port}/trpc/bootstrap.backupDefaults`, {
        method: 'POST',
        headers: {
          [PRIVATE_TOKEN_HEADER]: route[client].token,
          [PRIVATE_ACCOUNT_HEADER]: route.account.generation,
          'Content-Type': 'application/json',
        },
        body: superjson.stringify(input),
      });
    for (const client of ['browser', 'remote'] as const) {
      for (const input of [
        { groups: ['access'] },
        { groups: ['accountList'] },
        { clearAccountList: true },
      ] satisfies WeqDefaultsChoice[]) {
        const response = await restore(client, input);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          error: { json: { data: { code: 'FORBIDDEN' } } },
        });
      }
    }
    context.closing.mockImplementationOnce(async () => {
      active = false;
      closing?.();
    });
    const response = await restore('remote', { groups: ['startup'] });
    expect(await response.json()).toMatchObject({
      result: { data: { json: { status: 'applied' } } },
    });
  } finally {
    stop();
  }
  expect(stopWeb).not.toHaveBeenCalled();
  expect(resetRemote).not.toHaveBeenCalled();
});

it('恢复服务配置会停掉其他已打开账号的 SSE 和 OneBot，不干预访问服务', async () => {
  const f = fixture();
  const account = { account: { context: { uin: '20002' } }, applySsePush: vi.fn(async () => {}) };
  context.visitOpenAccounts.mockImplementationOnce((visit) => visit(account));
  vi.spyOn(botRuntime, 'inspectOneBot').mockResolvedValueOnce({ state: 'starting' });
  const stopWeb = vi.spyOn(desktopWebRuntime, 'stop');
  const resetRemote = vi.spyOn(remoteRuntime, 'restorePreferences');
  expect(await f.caller.backupDefaults({ groups: ['services'] })).toMatchObject({
    status: 'applied',
    warnings: [],
  });
  expect(account.applySsePush).toHaveBeenCalledWith(
    expect.objectContaining({ enabledServerId: null }),
  );
  expect(context.syncAccountOneBot).toHaveBeenCalledWith(account, account.account, {
    networks: { wsServers: [], wsClients: [], httpServers: [], httpClients: [] },
  });
  expect(stopWeb).not.toHaveBeenCalled();
  expect(resetRemote).not.toHaveBeenCalled();
});

it('全局恢复只在成功后移除确认过的已打开来源，不会扩大移除范围', async () => {
  const f = fixture();
  const remove = vi.fn(async () => {
    expect(context.closing).toHaveBeenCalled();
    return false;
  });
  const otherRemove = vi.fn(async () => false);
  const account = (uin: string, confirmation: string, action: () => Promise<boolean>) => ({
    account: { msgDbPath: `/${uin}/nt_msg.db` },
    services: {
      accountConfig: { getRecord: () => ({ uin, configId: uin, dataDir: `/${uin}` }) },
      antiRecall: {
        previewResetTriggerRemoval: async () => ({ confirmation }),
        prepareResetTriggerRemoval: () => action,
      },
    },
  });
  const sources = [account('10001', 'first', remove), account('10002', 'second', otherRemove)];
  context.visitOpenAccounts.mockImplementationOnce((visit) => sources.forEach(visit));
  const preview = await f.caller.backupDefaultsInfo();
  expect(preview.recallTriggers?.map(({ source }) => source)).toEqual(['10001', '10002']);
  await expect(
    f.caller.backupDefaults({ groups: ['startup'], recallConfirmations: ['first'] }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(remove).not.toHaveBeenCalled();
  const kept = await f.caller.backupDefaults({ groups: ['accountPreferences'] });
  expect(kept.status).toBe('applied');
  expect(remove).not.toHaveBeenCalled();
  await f.caller.backupAcknowledgeClient({ id: kept.id });
  context.closing.mockClear();
  context.visitOpenAccounts.mockImplementationOnce((visit) => sources.forEach(visit));
  expect(
    (
      await f.caller.backupDefaults({
        groups: ['accountPreferences'],
        recallConfirmations: ['first'],
      })
    ).warnings,
  ).toEqual([]);
  expect(remove).toHaveBeenCalledOnce();
  expect(otherRemove).not.toHaveBeenCalled();
});
