import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Server } from 'node:http';
import { z } from 'zod/v3';
import QRCode from 'qrcode';
import { RemotePairing } from './pairing';
import { createRemoteServer } from './http';
import type { RemoteWebGateway } from './web_gateway';
import {
  remoteInviteInput,
  remoteDirectAddresses,
  type RemoteConnectionMode,
} from '../../shared/remote_bootstrap';
import { RemoteStore } from './store';
import { join } from 'node:path';

const networkEvent = z.object({
  state: z.enum(['starting', 'login', 'online', 'offline', 'error']),
  authUrl: z.string().url().optional(),
  address: z.string().optional(),
  error: z.string().optional(),
  addresses: z.array(z.string().url()).optional(),
  fingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export class RemoteRuntime {
  constructor(private readonly launch: typeof spawn = spawn) {}
  readonly pairing = new RemotePairing();
  private config: {
    helper: string;
    stateDir: string;
    web?: () => RemoteWebGateway;
    readThemeAccent?: () => string;
    lanPort?: number;
  } | null = null;
  private server: Server | null = null;
  private web: RemoteWebGateway | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private state: z.infer<typeof networkEvent> = { state: 'offline' };
  private starting = false;
  private revision = 0;
  private store: RemoteStore | null = null;
  private mode: RemoteConnectionMode = 'lan';
  private closing: Promise<void> = Promise.resolve();
  private tailscaleChild: ChildProcessWithoutNullStreams | null = null;
  private tailscaleState: z.infer<typeof networkEvent> = { state: 'offline' };
  private tailscaleClosing: Promise<void> = Promise.resolve();

  configure(config: {
    helper: string;
    stateDir: string;
    web?: () => RemoteWebGateway;
    readThemeAccent?: () => string;
    onRequest?: () => void;
    lanPort?: number;
  }): void {
    this.config = config;
    this.pairing.onRequest = config.onRequest;
    try {
      this.store = new RemoteStore(config.stateDir);
      this.mode = this.store.read().mode;
      this.pairing.restore(this.store.claims(), (claims) => this.store?.save({ claims }));
    } catch {
      this.config = null;
      this.store = null;
      this.state = {
        state: 'error',
        error: '无法读取已保存的设备授权，请检查远程连接配置文件；原文件未被覆盖。',
      };
    }
  }

  async resume(): Promise<void> {
    if (this.store?.read().enabled) await this.start();
  }

  defaultAccountConfigId(): string | null {
    return this.store?.read().defaultAccountConfigId ?? null;
  }

  async restorePreferences(selected: readonly string[]): Promise<void> {
    if (!this.store) throw new Error('远程连接配置不可用');
    if (selected.includes('remoteAccess')) {
      const store = this.store;
      store.save({
        enabled: false,
        mode: 'lan',
        tailscaleEnabled: false,
        defaultAccountConfigId: null,
        claims: [],
      });
      this.mode = 'lan';
      this.pairing.restore([], (claims) => store.save({ claims }));
      await this.shutdown();
      return;
    }
    if (selected.includes('remoteMode')) {
      this.mode = 'lan';
      this.store.save({ mode: 'lan' });
    }
    if (selected.includes('tailscaleEnabled')) await this.setTailscaleEnabled(false);
    if (selected.includes('remoteEnabled')) this.stop(true);
  }

  preferences() {
    const saved = this.store?.read();
    return {
      enabled: saved?.enabled ?? false,
      mode: saved?.mode ?? 'lan',
      tailscaleEnabled: saved?.tailscaleEnabled ?? false,
    };
  }

  async setMode(mode: RemoteConnectionMode): Promise<void> {
    this.mode = mode;
    this.store?.save({ mode });
    await this.setTailscaleEnabled(mode !== 'lan');
  }

  async setTailscaleEnabled(enabled: boolean): Promise<void> {
    this.store?.save({ tailscaleEnabled: enabled });
    if (!enabled) {
      this.stopTailscale();
      return;
    }
    // 服务未开启时只保存偏好，等 start() 之后自动拉起（setMode 恢复偏好依赖这一行为）。
    if (!this.server) return;
    await this.startTailscale();
    // 服务已在运行却没能拉起 Tailscale 时，必须把具体原因抛给界面，不能停在「已停止」。
    if (!this.tailscaleChild)
      throw new Error(this.tailscaleState.error ?? 'Tailscale 服务未能启动，请稍后重试。');
  }

  private stopTailscale(): void {
    const child = this.tailscaleChild;
    this.tailscaleChild = null;
    this.tailscaleState = { state: 'offline' };
    // 独立关闭 Tailscale 不应取消仍有效的 LAN 邀请或待确认配对。
    if (!child) return;
    if (child.exitCode === null) {
      this.tailscaleClosing = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    child.stdin.end();
    child.kill();
  }

  private async startTailscale(): Promise<void> {
    await this.tailscaleClosing;
    if (this.tailscaleChild) return;
    // 守卫失败不能静默返回，否则界面只会停在「已停止」且没有任何提示。
    if (!this.server || !this.config || !this.state.fingerprint) {
      this.tailscaleState = {
        state: 'error',
        error: !this.config
          ? '远程连接配置不可用，无法启动 Tailscale 服务。'
          : !this.server
            ? '远程服务未启动，无法启动 Tailscale 服务。'
            : '网络辅助程序尚未就绪，无法启动 Tailscale 服务，请稍后重试。',
      };
      return;
    }
    // 调用方刚关闭开关的竞态属于正常取消，不算错误。
    if (!this.store?.read().tailscaleEnabled) return;
    const bound = this.server.address();
    if (!bound || typeof bound === 'string') {
      this.tailscaleState = {
        state: 'error',
        error: '远程服务未监听本地端口，无法启动 Tailscale 服务。',
      };
      return;
    }
    this.tailscaleState = { state: 'starting' };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.launch(
        this.config.helper,
        [
          '--backend',
          `http://127.0.0.1:${bound.port}`,
          '--state',
          this.store.read().networkIdentity
            ? join(this.config.stateDir, this.store.read().networkIdentity!)
            : this.config.stateDir,
          '--lan-state',
          this.config.stateDir,
          '--mode',
          'tailscale',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
    } catch {
      this.tailscaleState = { state: 'error', error: 'WeQ 专用 Tailscale 服务启动失败。' };
      return;
    }
    this.tailscaleChild = child;
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (this.tailscaleChild !== child || line.length > 8192) return;
      try {
        const event = networkEvent.parse(JSON.parse(line));
        if (event.authUrl && new URL(event.authUrl).protocol !== 'https:') return;
        if (
          event.state === 'online' &&
          (!/^http:\/\/100\.(?:\d{1,3}\.){2}\d{1,3}:7691$/.test(event.address ?? '') ||
            remoteDirectAddresses([(event.address ?? '').replace('http:', 'https:')], 'existing')
              .length !== 1)
        )
          return;
        this.tailscaleState = event;
      } catch {
        /* 只接受专用辅助进程的结构化状态。 */
      }
    });
    const failed = () => {
      lines.close();
      if (this.tailscaleChild !== child) return;
      this.stopTailscale();
      this.tailscaleState = {
        state: 'error',
        error: 'WeQ 专用 Tailscale 服务已停止，可重新启动。',
      };
    };
    child.once('error', failed);
    child.once('exit', failed);
  }

  async refreshNetwork(): Promise<void> {
    if (!this.server) return;
    this.stop();
    await this.start();
  }

  async changeNetwork(): Promise<void> {
    // 真正切换节点身份时才撤销旧邀请，防止二维码引用旧节点。
    this.pairing.cancelInvitation();
    this.stopTailscale();
    // 更换身份而不删除原节点；旧节点可在 Tailscale 管理台移除。
    this.store?.save({
      tailscaleEnabled: true,
      networkIdentity: `network-${Date.now()}`,
    });
    await this.startTailscale();
    if (!this.tailscaleChild)
      throw new Error(this.tailscaleState.error ?? 'Tailscale 服务未能启动，请稍后重试。');
  }

  private networkStatus(tailscaleEnabled: boolean) {
    const network =
      this.server && tailscaleEnabled && this.state.fingerprint ? this.tailscaleState : this.state;
    const { lan, system } = this.routeAddresses();
    const addresses = [...lan, ...system];
    return { ...network, addresses, fingerprint: this.state.fingerprint };
  }

  private routeAddresses() {
    const addresses = this.state.addresses ?? [];
    const lan = remoteDirectAddresses(addresses, 'lan');
    const embedded =
      this.tailscaleState.state === 'online' ? this.tailscaleState.address : undefined;
    const tailnet = embedded
      ? [embedded.replace('http:', 'https:').replace(/:7691$/, ':7692')]
      : [];
    const system = remoteDirectAddresses([...tailnet, ...addresses], 'existing');
    return { lan, system, embedded };
  }

  private connectionRoutes() {
    const fingerprint = this.state.fingerprint;
    if (!fingerprint) return undefined;
    return { endpoints: this.routeEndpoints(this.routeAddresses()), fingerprint };
  }

  private routeEndpoints({ lan, system, embedded }: ReturnType<RemoteRuntime['routeAddresses']>) {
    const tailnet = [...system.slice(0, 3), ...(embedded ? [embedded] : [])];
    return [...lan.slice(0, 8 - tailnet.length), ...tailnet];
  }

  status() {
    const { enabled: configuredEnabled, tailscaleEnabled } = this.preferences();
    return {
      available: this.config !== null,
      helperInstalled: !!this.config && existsSync(this.config.helper),
      enabled: this.server !== null,
      configuredEnabled,
      mode: this.mode,
      tailscaleEnabled,
      network: this.networkStatus(tailscaleEnabled),
      ...this.pairing.snapshot(),
    };
  }

  overviewStatus() {
    const preferences = this.preferences();
    const network = this.networkStatus(preferences.tailscaleEnabled);
    let state: 'unavailable' | 'off' | 'ready' | 'starting' | 'error' = 'off';
    if (this.server && (network.state === 'online' || network.addresses.length)) state = 'ready';
    else if (network.state === 'error') state = 'error';
    else if (!this.config || !existsSync(this.config.helper)) state = 'unavailable';
    else if (this.starting || this.server) state = 'starting';
    else if (preferences.enabled) state = 'error';
    return { state, ...this.pairing.deviceSummary() };
  }

  async start(defaultAccountConfigId?: string | null): Promise<void> {
    if (this.starting || this.server) return;
    if (!this.config || !existsSync(this.config.helper)) {
      throw new Error('尚未安装 WeQ Remote 网络辅助程序，请按原型文档构建。');
    }
    this.starting = true;
    const generation = this.revision;
    try {
      await this.closing;
      if (generation !== this.revision) return;
      this.web = this.config.web?.() ?? null;
      const server = createRemoteServer(
        this.pairing,
        this.web ?? undefined,
        this.config.readThemeAccent,
        () => this.connectionRoutes(),
      );
      this.server = server;
      this.state = { state: 'starting' };
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      if (this.server !== server) return;
      const bound = server.address();
      if (!bound || typeof bound === 'string') throw new Error('无法分配本地端口。');
      const child = this.launch(
        this.config.helper,
        [
          '--backend',
          `http://127.0.0.1:${bound.port}`,
          '--state',
          this.store?.read().networkIdentity
            ? join(this.config.stateDir, this.store.read().networkIdentity!)
            : this.config.stateDir,
          '--mode',
          'lan',
          '--lan-state',
          this.config.stateDir,
          ...(this.config.lanPort === undefined ? [] : ['--lan-port', String(this.config.lanPort)]),
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      this.child = child;
      // 不将含授权链接或网络身份的辅助进程输出写进应用日志。
      child.stderr.resume();
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        if (this.child !== child || line.length > 8192) return;
        try {
          const event = networkEvent.parse(JSON.parse(line));
          if (event.authUrl && new URL(event.authUrl).protocol !== 'https:') return;
          if (
            event.state === 'online' &&
            (!event.fingerprint ||
              !(event.addresses ?? []).every((value) =>
                /^https:\/\/(?:\d{1,3}\.){3}\d{1,3}:\d+$/.test(value),
              ))
          )
            return;
          this.state = event;
          if (event.state === 'online' && this.store?.read().tailscaleEnabled)
            void this.startTailscale();
        } catch {
          /* 只接受辅助程序的结构化事件。 */
        }
      });
      child.once('error', () => {
        if (this.child !== child) return;
        this.stop();
        this.state = { state: 'error', error: '网络辅助程序启动失败。' };
      });
      child.once('exit', () => {
        lines.close();
        if (this.child !== child) return;
        this.stop();
        this.state = { state: 'error', error: '网络辅助程序已退出。' };
      });
      this.store?.save({
        enabled: true,
        ...(defaultAccountConfigId !== undefined ? { defaultAccountConfigId } : {}),
      });
      if (this.store?.read().tailscaleEnabled) await this.startTailscale();
    } catch (error) {
      this.stop();
      this.state = { state: 'error', error: '远程服务启动失败。' };
      throw error;
    } finally {
      this.starting = false;
    }
  }

  stop(disable = false): void {
    this.revision++;
    this.web?.close();
    this.web = null;
    this.stopTailscale();
    if (disable) this.store?.save({ enabled: false });
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null)
      this.closing = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    child?.stdin.end();
    child?.kill();
    const server = this.server;
    this.server = null;
    server?.close();
    server?.closeAllConnections();
    this.pairing.clear();
    this.state = { state: 'offline' };
  }

  async shutdown(): Promise<void> {
    this.stop();
    await Promise.all([this.closing, this.tailscaleClosing]);
  }

  async invite(input?: z.infer<typeof remoteInviteInput>) {
    const bootstrap = remoteInviteInput.parse(input);
    const authKey = bootstrap && 'authKey' in bootstrap ? bootstrap.authKey : undefined;
    const mode = bootstrap && 'mode' in bootstrap ? bootstrap.mode : undefined;
    const fingerprint = this.state.fingerprint;
    const { lan, system, embedded } = this.routeAddresses();
    if (authKey && (!embedded || !fingerprint))
      throw new Error('请先启动并登录 WeQ 专用 Tailscale 服务。');
    if (!fingerprint) throw new Error(mode ? '请先开启 Remote 连接。' : '请先完成网络登录。');
    const selected = bootstrap && 'endpoint' in bootstrap ? bootstrap.endpoint : undefined;
    if (selected && !lan.includes(selected) && !system.includes(selected))
      throw new Error('所选网络地址已不可用。');
    if (mode === 'existing' && !system.length)
      throw new Error('没有可用的 Tailscale 地址，请检查网络或启动 WeQ 专用 Tailscale 服务。');
    const endpoints = selected
      ? [selected]
      : mode === 'lan'
        ? lan
        : this.routeEndpoints({
            lan,
            system,
            embedded: mode === 'existing' ? undefined : embedded,
          });
    if (!endpoints.length)
      throw new Error('没有可用的连接地址，请检查网络或启动 WeQ 专用 Tailscale 服务。');
    const invite = this.pairing.invite();
    const url = new URL('weq-remote://pair');
    url.searchParams.set('v', selected ? '3' : '4');
    for (const address of [...new Set(endpoints)].slice(0, 8))
      url.searchParams.append('endpoint', address);
    url.searchParams.set('invitation', invite.secret);
    url.searchParams.set('fingerprint', fingerprint);
    if (authKey) {
      url.searchParams.set('authKey', authKey);
      url.searchParams.set('expiresAt', String(invite.expiresAt));
    }
    return {
      id: invite.id,
      expiresAt: invite.expiresAt,
      pairingURL: url.toString(),
      qr: await QRCode.toDataURL(url.toString(), {
        width: 240,
        margin: 4,
        errorCorrectionLevel: 'M',
      }),
    };
  }
}

export const remoteRuntime = new RemoteRuntime();
