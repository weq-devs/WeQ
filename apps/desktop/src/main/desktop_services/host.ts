import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v3';
import type { UserConfigService } from '@weq/service';
import { getLogger, MediaCacheService } from '@weq/service';
import { onSettingsChanged } from '@weq/service/settings-changes';
import { DesktopWebRuntime, desktopWebRuntime } from '../web/runtime';
import { DesktopAccountRoutes } from './accounts';
import {
  callControl,
  connectDesktopService,
  desktopServiceIsRunning,
  type DesktopServiceRegistry,
  openControl,
  type ServiceEndpoint,
} from './control';
import { DesktopWebEntry } from './web_entry';
import type { WebAuth } from '../web/application';
import { RemoteRuntime } from '../remote/runtime';
import { RemoteWebGateway } from '../remote/web_gateway';
import {
  remoteAccountAccessDecisionInput,
  remoteConnectionMode,
  remoteInviteInput,
  remotePairingDecisionInput,
} from '../../shared/remote_bootstrap';
import { migrateRemoteDevices } from './remote_migration';
import { DesktopMcpGateway, mcpCredentialId } from './mcp_gateway';
import { McpGrants, mcpGrantInput } from './mcp_grants';

interface DesktopServiceOptions {
  dataRoot: string;
  config: UserConfigService;
  publicDir: string;
  developmentUrl?: string;
  remoteDirectory: string;
  remoteHelper: string;
}

async function runDesktopServices(
  registry: DesktopServiceRegistry,
  options: DesktopServiceOptions,
) {
  const { config, publicDir, developmentUrl } = options;
  const accounts = new DesktopAccountRoutes(options.dataRoot, registry);
  const avatarCache = new MediaCacheService(config);
  const loadAccountAvatar = (uin: string) => {
    const src = `https://thirdqq.qlogo.cn/g?b=sdk&nk=${uin}&s=100`;
    const preferences = config.getSharedPreference('client');
    return preferences.dataSaverMode === 'always' && preferences.dataSaverAvatars === false
      ? avatarCache.getLocal(src, 'avatar')
      : avatarCache.get(src, 'avatar');
  };
  const createWebEntry = (auth: WebAuth) =>
    new DesktopWebEntry({ auth, accounts, publicDir, developmentUrl, loadAccountAvatar });
  const mcpGrants = new McpGrants(options.dataRoot);
  const findGrant = (id: string) => {
    const settings = config.getSettings().mcp;
    return settings.enabled
      ? mcpGrants.list(settings.token).find((grant) => grant.id === id)
      : undefined;
  };
  const mcp = new DesktopMcpGateway(
    accounts,
    (id) => findGrant(id)?.configIds,
    (id, configId) => findGrant(id)?.writeConfigIds.includes(configId) === true,
  );
  const configureMcp = async () => {
    const settings = config.getSettings().mcp;
    await mcp.configure(settings.enabled ? { port: settings.port, token: settings.token } : null);
    return mcpStatus();
  };
  const mcpStatus = () => ({ running: mcp.boundPort !== null, port: mcp.boundPort });
  const web = new DesktopWebRuntime();
  const remote = new RemoteRuntime();
  web.configure({
    core: {
      assetsInstalled: !!developmentUrl || existsSync(join(publicDir, 'index.html')),
      entry: createWebEntry,
    },
    getAutoStart: () => config.getSettings().webServiceAutoStart,
    setAutoStart: (enabled) => config.setSettings({ webServiceAutoStart: enabled }),
  });
  migrateRemoteDevices(options.dataRoot, options.remoteDirectory);
  remote.configure({
    helper: options.remoteHelper,
    stateDir: options.remoteDirectory,
    web: () => new RemoteWebGateway(remote.pairing, createWebEntry),
    readThemeAccent: () => config.getSharedPreference('client').accent ?? '',
    onRequest: () => {
      void accounts
        .windows()
        .then(([window]) =>
          window
            ? callControl(window.control, 'reveal', undefined, AbortSignal.timeout(1000))
            : undefined,
        )
        .catch(() => undefined);
    },
  });
  function checkRemoteAccountConfigIds(configIds: readonly string[]): void {
    const saved = new Set(accounts.list().map((account) => account.configId));
    if (configIds.some((configId) => !saved.has(configId))) throw new Error('账号数据源已经变化。');
  }
  async function remoteCommand(method: string, input: unknown): Promise<unknown> {
    switch (method) {
      case 'remote.enabled': {
        const { enabled, configId } = z
          .object({
            enabled: z.boolean(),
            configId: z.string().nullable(),
          })
          .parse(input);
        const exists = configId && accounts.list().some((account) => account.configId === configId);
        if (enabled) await remote.start(exists ? configId : null);
        else remote.stop(true);
        return remote.status();
      }
      case 'remote.mode':
        return remote.setMode(remoteConnectionMode.parse(input));
      case 'remote.tailscale':
        await remote.setTailscaleEnabled(z.boolean().parse(input));
        return remote.status();
      case 'remote.changeNetwork':
        return remote.changeNetwork();
      case 'remote.refreshNetwork':
        return remote.refreshNetwork();
      case 'remote.invite':
        return remote.invite(remoteInviteInput.parse(input));
      case 'remote.decide': {
        const { id, approve, configIds } = remotePairingDecisionInput.parse(input);
        if (!approve) return remote.pairing.decide(id, false);
        if (configIds !== undefined) {
          checkRemoteAccountConfigIds(configIds);
          return remote.pairing.decide(id, true, configIds);
        }
        const configId = remote.defaultAccountConfigId();
        const exists = configId && accounts.list().some((account) => account.configId === configId);
        return remote.pairing.decide(id, true, exists ? [configId] : undefined);
      }
      case 'remote.revoke':
        return remote.pairing.revoke(z.string().uuid().parse(input));
      case 'remote.decideAccountAccess': {
        const { id, approve } = remoteAccountAccessDecisionInput.parse(input);
        return remote.pairing.decideAccountAccess(id, approve, (requested) =>
          accounts
            .list()
            .some(
              ({ configId, uin, static: isStatic }) =>
                configId === requested.configId &&
                uin === requested.uin &&
                isStatic === requested.static,
            ),
        );
      }
      case 'remote.accountConfigIds': {
        const { id, configIds } = z
          .object({
            id: z.string().uuid(),
            configIds: z.array(z.string()).max(256),
          })
          .parse(input);
        checkRemoteAccountConfigIds(configIds);
        return remote.pairing.setAccountConfigIds(id, configIds);
      }
      case 'remote.restore':
        return remote.restorePreferences(z.array(z.string()).parse(input));
      default:
        throw new Error('未知 WeQ Remote 服务命令。');
    }
  }
  let commandQueue: Promise<unknown> = Promise.resolve();
  let stopping = false;
  const controller = await openControl((method, input) => {
    if (method === 'ping') return true;
    if (method === 'web.status') return web.status();
    if (method === 'web.token') return web.accessToken();
    if (method === 'remote.status') return remote.status();
    if (method === 'settings.overviewServices')
      return { remote: remote.overviewStatus(), mcp: mcpStatus() };
    if (method === 'remote.preferences') return remote.preferences();
    if (method === 'remote.accounts') return accounts.list();
    if (method === 'mcp.status') return mcpStatus();
    if (method === 'mcp.grants')
      return { accounts: accounts.list(), grants: mcpGrants.list(config.getSettings().mcp.token) };
    const run = commandQueue.then(async () => {
      if (stopping) throw new Error('WeQ 正在退出。');
      if (method.startsWith('remote.')) return remoteCommand(method, input);
      if (method === 'mcp.configure') {
        config.reload();
        return configureMcp();
      }
      if (method === 'mcp.resetGrants') {
        config.reload();
        await configureMcp();
        mcpGrants.clear();
        return;
      }
      if (method === 'mcp.rotate') {
        const { previous, next } = z
          .object({ previous: z.string(), next: z.string() })
          .parse(input);
        config.reload();
        if (next !== config.getSettings().mcp.token) throw new Error('MCP 令牌已变化。');
        mcpGrants.rotate(previous, next);
        mcp.invalidateCredential(mcpCredentialId(previous));
        return configureMcp();
      }
      if (method === 'mcp.grant') {
        const grant = mcpGrantInput.parse(input);
        const entries = accounts.list();
        const token = config.getSettings().mcp.token;
        if ('permission' in grant) {
          const { id, configId, permission } = grant;
          const account = entries.find((entry) => entry.configId === configId);
          if (!account) throw new Error('账号数据源已经变化。');
          if (account.static && permission === 'operate') throw new Error('静态备份只支持读取。');
          if (mcpGrants.setAccountPermission(token, id, configId, permission)) {
            mcp.invalidateCredential(id);
          }
          return;
        }
        const { id, configIds, writeConfigIds } = grant;
        const saved = new Set(entries.map((account) => account.configId));
        if (configIds.some((configId) => !saved.has(configId)))
          throw new Error('账号数据源已经变化。');
        if (
          writeConfigIds?.some(
            (configId) =>
              !configIds.includes(configId) ||
              !entries.some((account) => !account.static && account.configId === configId),
          )
        )
          throw new Error('QQ 在线操作只可授权给令牌已勾选的在线账号。');
        mcpGrants.set(token, id, configIds, writeConfigIds);
        mcp.invalidateCredential(id);
        return;
      }
      if (method === 'mcp.create')
        return mcpGrants.create(z.string().trim().min(1).max(64).parse(input));
      if (method === 'mcp.revoke') {
        const id = z.string().parse(input);
        if (id === mcpCredentialId(config.getSettings().mcp.token))
          throw new Error('默认令牌请使用重新生成操作。');
        mcpGrants.remove(id);
        mcp.invalidateCredential(id);
        return;
      }
      if (method === 'web.enabled') {
        if (z.boolean().parse(input)) await web.start();
        else web.stop();
      } else if (method === 'web.autoStart') {
        web.setAutoStart(z.boolean().parse(input));
      } else throw new Error('未知 WeQ 服务命令。');
      return web.status();
    });
    commandQueue = run.catch(() => undefined);
    return run;
  });
  let unpublish: () => Promise<void>;
  try {
    unpublish = await registry.publish('service', controller.endpoint);
  } catch (error) {
    controller.close();
    throw error;
  }
  commandQueue = configureMcp().catch((error: unknown) =>
    getLogger().warn('MCP 服务恢复失败', { error: String(error) }),
  );
  const restoreWeb = web.status().autoStart
    ? web
        .start()
        .catch((error: unknown) =>
          getLogger().warn('本机 Web 服务自动恢复失败', { error: String(error) }),
        )
    : undefined;
  const restoreRemote = remote
    .resume()
    .catch((error: unknown) => getLogger().warn('远程连接恢复失败', { error: String(error) }));
  const stopSettings = onSettingsChanged((change) => {
    if (!change?.fields.includes('mcp')) return;
    commandQueue = commandQueue
      .then(async () => {
        if (!stopping) await configureMcp();
      })
      .catch((error: unknown) =>
        getLogger().warn('应用 MCP 共享设置失败', { error: String(error) }),
      );
  });
  return {
    endpoint: controller.endpoint,
    async stop() {
      stopping = true;
      stopSettings();
      controller.close();
      web.stop();
      await Promise.all([commandQueue, restoreWeb, restoreRemote, remote.shutdown()]);
      await Promise.all([mcp.stop(), unpublish()]);
    },
  };
}

type WebStatus = ReturnType<DesktopWebRuntime['status']>;
type RemoteStatus = ReturnType<RemoteRuntime['status']>;

let desktopServices:
  | {
      getEndpoint: () => Promise<ServiceEndpoint>;
      peekEndpoint: () => Promise<ServiceEndpoint | null>;
      state?: WebStatus;
      remote?: RemoteStatus;
      mcp?: { running: boolean; port: number | null };
    }
  | undefined;

export function connectDesktopServices(
  registry: DesktopServiceRegistry,
  options?: DesktopServiceOptions,
): () => Promise<void> {
  const lifetime = new AbortController();
  let starting: Promise<ServiceEndpoint> | undefined;
  let stopping: Promise<void> | undefined;
  let hosted: Awaited<ReturnType<typeof runDesktopServices>> | undefined;
  let releaseHost: (() => void) | undefined;
  const startHost = options
    ? async (signal: AbortSignal) => {
        const release = await registry.claimHost();
        if (!release) return null;
        try {
          const legacy = await registry.legacyService();
          if (legacy && (await desktopServiceIsRunning(legacy, signal))) return null;
          signal.throwIfAborted();
          hosted = await runDesktopServices(registry, options);
          releaseHost = release;
          return hosted.endpoint;
        } finally {
          if (!releaseHost) release();
        }
      }
    : undefined;
  desktopServices = {
    async peekEndpoint() {
      if (lifetime.signal.aborted) return null;
      return hosted?.endpoint ?? registry.endpoint('service');
    },
    async getEndpoint() {
      lifetime.signal.throwIfAborted();
      if (hosted) return hosted.endpoint;
      starting ??= connectDesktopService(registry, startHost, lifetime.signal).finally(() => {
        starting = undefined;
      });
      return starting;
    },
  };
  async function stop() {
    lifetime.abort();
    if (starting) await starting.catch(() => undefined);
    try {
      await hosted?.stop();
    } finally {
      releaseHost?.();
      releaseHost = undefined;
      hosted = undefined;
    }
  }
  return () => {
    stopping ??= stop();
    return stopping;
  };
}

export async function desktopWebStatus(): Promise<WebStatus> {
  if (!desktopServices) return desktopWebRuntime.status();
  const status = await callControl<WebStatus>(await desktopServices.getEndpoint(), 'web.status');
  desktopServices.state = status;
  return status;
}

export function desktopWebLastStatus(): WebStatus {
  return desktopServices?.state ?? desktopWebRuntime.status();
}

export async function setDesktopWebEnabled(enabled: boolean): Promise<WebStatus> {
  if (!desktopServices) {
    if (enabled) await desktopWebRuntime.start();
    else desktopWebRuntime.stop();
    return desktopWebRuntime.status();
  }
  const status = await callControl<WebStatus>(
    await desktopServices.getEndpoint(),
    'web.enabled',
    enabled,
  );
  desktopServices.state = status;
  return status;
}

export async function setDesktopWebAutoStart(enabled: boolean): Promise<WebStatus> {
  if (!desktopServices) {
    desktopWebRuntime.setAutoStart(enabled);
    return desktopWebRuntime.status();
  }
  const status = await callControl<WebStatus>(
    await desktopServices.getEndpoint(),
    'web.autoStart',
    enabled,
  );
  desktopServices.state = status;
  return status;
}

export async function desktopWebToken(): Promise<string> {
  if (!desktopServices) return desktopWebRuntime.accessToken();
  return callControl(await desktopServices.getEndpoint(), 'web.token');
}

export async function desktopServiceCommand<T>(
  method: string,
  input: unknown,
  fallback: () => T | Promise<T>,
): Promise<T> {
  if (!desktopServices) return fallback();
  const value = await callControl<T>(await desktopServices.getEndpoint(), method, input);
  if (method === 'remote.status') desktopServices.remote = value as RemoteStatus;
  if (method === 'mcp.status')
    desktopServices.mcp = value as { running: boolean; port: number | null };
  return value;
}

export function hostedRemoteRunning(): boolean | undefined {
  return desktopServices?.remote?.enabled;
}

export function hostedMcpRunning(): boolean | undefined {
  return desktopServices?.mcp?.running;
}

export function hasDesktopServices(): boolean {
  return desktopServices !== undefined;
}

export type DesktopOverviewServices = {
  remote: ReturnType<RemoteRuntime['overviewStatus']>;
  mcp: { running: boolean; port: number | null };
};

/** 仅查询已经发布的桌面服务端点，打开总览不参与常驻服务的启动或选主。 */
export async function inspectDesktopOverviewServices(): Promise<DesktopOverviewServices | null> {
  const endpoint = await desktopServices?.peekEndpoint();
  if (!endpoint) return null;
  return callControl<DesktopOverviewServices>(
    endpoint,
    'settings.overviewServices',
    undefined,
    AbortSignal.timeout(750),
  ).catch(() => null);
}

export async function desktopMcpStatus(): Promise<{ running: boolean; port: number | null }> {
  return desktopServiceCommand('mcp.status', undefined, () => ({ running: false, port: null }));
}
