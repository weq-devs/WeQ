/**
 * QQ Web 凭据按作用域和来源分开管理。
 *
 * skey 在账号会话内共享，由启动时的 OIDB ClientKey → 一次 Web 跳转预取。
 * p_skey 按域读取，在线档位只走 OIDB `0x102a_0`。低于在线档位时，只有用户开启
 * `ptLoginCredentialsEnabled` 才会探测本地端口并走独立 pt_login 流程。
 * CookieJar 也按域缓存，QZone CookieJar 不会用于其它域。
 */

import type { NtHelperBinding } from '@weq/native';
import { qqCapabilityAllowsOnline, type QqCapabilityMode } from '../../common/qq_capability_mode';
import { getLogger, logErrorContext } from '../../common/logger';
import { createNativeSingleFlight } from '../../common/native_single_flight';
import { OperationError } from '../../common/operation_error';
import { fetchClientKey } from '../online_ticket';

export { computeBkn, cookieHeader, WebAuthError, withRetry } from '@weqbot/protocol';
export type { WebCredential, WebCredentialSource } from '@weqbot/protocol';
import { cookieHeader, type WebCredential } from '@weqbot/protocol';

const QZONE_DOMAIN = 'qzone.qq.com';

export type WebNative = Pick<
  NtHelperBinding,
  | 'ptFetchOidbPskey'
  | 'ptFetchWebSkey'
  | 'ptFetchClientKey'
  | 'probePtLoginPort'
  | 'ptFetchSkey'
  | 'ptFetchPskey'
>;

export interface WebClientKey {
  clientKey: string;
  keyIndex: string;
  ttlSeconds: number;
  fetchedAt?: number;
}

export interface WebCredentialProviderOptions {
  getCapabilityMode?: () => QqCapabilityMode;
  isPtLoginEnabled?: () => boolean;
  resolveClientKey?: () => WebClientKey | null | undefined;
  resolvePid?: () => number;
}

const webSkeyReads = createNativeSingleFlight<Awaited<ReturnType<WebNative['ptFetchWebSkey']>>>();
const oidbPskeyReads =
  createNativeSingleFlight<Awaited<ReturnType<WebNative['ptFetchOidbPskey']>>>();
const ptLoginPskeyReads =
  createNativeSingleFlight<Awaited<ReturnType<WebNative['ptFetchPskey']>>>();
const ptLoginSkeyReads = createNativeSingleFlight<Awaited<ReturnType<WebNative['ptFetchSkey']>>>();

function nativeKey(pid: number, uin: string, domain = ''): string {
  return JSON.stringify([pid, uin, domain]);
}

function pskeyFromOidb(nt: WebNative, pid: number, uin: string, domain: string) {
  return oidbPskeyReads.run(nt, nativeKey(pid, uin, domain), () =>
    nt.ptFetchOidbPskey(pid, domain),
  );
}

function pskeyFromPtLogin(nt: WebNative, pid: number, uin: string, domain: string) {
  return ptLoginPskeyReads.run(nt, nativeKey(pid, uin, domain), async () => {
    const probe = nt.probePtLoginPort(pid);
    if (!probe.success || probe.port <= 0)
      return {
        success: false,
        msg: probe.msg || 'pt_login 端口不可用',
        skey: '',
        pskey: '',
        cookie: '',
      };
    return nt.ptFetchPskey(probe.port, uin, domain);
  });
}

function skeyFromPtLogin(nt: WebNative, pid: number, uin: string) {
  return ptLoginSkeyReads.run(nt, nativeKey(pid, uin), async () => {
    const probe = nt.probePtLoginPort(pid);
    if (!probe.success || probe.port <= 0)
      return { success: false, msg: probe.msg || 'pt_login 端口不可用', skey: '' };
    return nt.ptFetchSkey(probe.port, uin);
  });
}

function isFreshClientKey(
  value: WebClientKey | null | undefined,
  now = Date.now(),
): value is WebClientKey {
  if (!value?.clientKey || !value.keyIndex || !value.fetchedAt || value.ttlSeconds <= 0)
    return false;
  return value.fetchedAt + value.ttlSeconds * 1000 > now;
}

function replaceCookie(cookie: string, name: string, value: string): string {
  const entries = cookie
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => {
      const separator = entry.indexOf('=');
      return separator >= 0 && entry.slice(0, separator).trim().toLowerCase() !== name;
    });
  if (value) entries.push(`${name}=${value}`);
  return entries.join('; ');
}

function getCookie(cookie: string, name: string): string | null {
  for (const entry of cookie.split(';')) {
    const separator = entry.indexOf('=');
    if (separator < 0 || entry.slice(0, separator).trim().toLowerCase() !== name) continue;
    return entry.slice(separator + 1).trim();
  }
  return null;
}

function qzoneCookieHeader(cookie: string, credential: WebCredential): string {
  let result = cookie;
  if (credential.skey) result = replaceCookie(result, 'skey', credential.skey);
  result = replaceCookie(result, 'p_skey', credential.pskey);
  if (!getCookie(result, 'uin')) result += `${result ? '; ' : ''}uin=o${credential.uin}`;
  if (!getCookie(result, 'p_uin')) result += `; p_uin=o${credential.uin}`;
  return result;
}

export interface WebTokens {
  skey: string;
  pskey: string;
  cookie?: string;
  error?: string;
}

/** Account-scoped provider for global skey, domain p_skey, and domain CookieJars. */
export class WebCredentialProvider {
  private skey: string | null = null;
  private skeyPid: number | null = null;
  private skeySource: 'oidb-jump' | 'pt-login' | null = null;
  private skeyTask: { pid: number; task: Promise<void> } | null = null;
  private readonly pskeyByDomain = new Map<string, string>();
  private readonly cookieByDomain = new Map<string, string>();
  private readonly seededDomains = new Set<string>();
  private readonly generations = new Map<string, number>();
  private lastPid: number | undefined;
  private lastCapabilityMode: QqCapabilityMode | undefined;
  private readonly logger;
  private readonly resolvePid: () => number;

  constructor(
    private readonly nt: WebNative,
    private readonly uin: string,
    resolvePid: () => number,
    private readonly onSeedInvalidated?: (domain: string) => void,
    private readonly options: WebCredentialProviderOptions = {},
  ) {
    this.resolvePid = options.resolvePid ?? resolvePid;
    this.logger = getLogger().child({ scope: 'web-credential', accountUin: this.uin });
  }

  seedPskey(byDomain: Record<string, string>): void {
    for (const [domain, pskey] of Object.entries(byDomain)) {
      if (!pskey) continue;
      this.invalidateRead(domain);
      this.pskeyByDomain.set(domain, pskey);
      this.seededDomains.add(domain);
    }
  }

  /** Preload the account-wide skey once after the current QQ session is ready. */
  primeSkey(pid = this.resolvePid(), clientKey?: WebClientKey): Promise<void> {
    if (pid <= 0)
      return Promise.reject(new OperationError('QQ 未在线，无法预取 skey。', 'unavailable'));
    this.trackPid(pid);
    const mode = this.trackCapabilityMode();
    const online = qqCapabilityAllowsOnline(mode);
    if (!online && !this.options.isPtLoginEnabled?.())
      return Promise.reject(new OperationError('低档位 pt_login 凭据选项未开启。', 'unavailable'));
    const source = online ? 'oidb-jump' : 'pt-login';
    if (this.skeyPid === pid && this.skey && this.skeySource === source) return Promise.resolve();
    if (this.skeyTask?.pid === pid) return this.skeyTask.task;

    const task = this.readSkey(pid, clientKey);
    this.skeyTask = { pid, task };
    void task.then(
      () => {
        if (this.skeyTask?.task === task) this.skeyTask = null;
      },
      () => {
        if (this.skeyTask?.task === task) this.skeyTask = null;
      },
    );
    return task;
  }

  async waitForSkey(): Promise<string> {
    const pid = this.resolvePid();
    this.trackPid(pid);
    this.trackCapabilityMode();
    if (this.skeyTask?.pid === pid) await this.skeyTask.task;
    if (this.skeyPid !== pid || !this.skey)
      throw new OperationError('全局 skey 尚未在 QQ 在线会话就绪时预取。', 'unavailable');
    return this.skey;
  }

  invalidate(domain: string): void {
    this.invalidateRead(domain);
    const wasSeeded = this.seededDomains.has(domain);
    this.logger.info('invalidating cached domain p_skey', {
      event: 'invalidate-web-credential',
      domain,
      wasSeeded,
    });
    this.pskeyByDomain.delete(domain);
    this.cookieByDomain.delete(domain);
    this.seededDomains.delete(domain);
    if (wasSeeded) this.dropSeededPskey(domain);
  }

  private trackPid(pid: number): void {
    if (this.lastPid !== undefined && this.lastPid !== pid) {
      this.skey = null;
      this.skeyPid = null;
      this.skeySource = null;
      for (const key of this.pskeyByDomain.keys())
        if (!this.seededDomains.has(key)) this.pskeyByDomain.delete(key);
      this.cookieByDomain.clear();
      for (const key of this.generations.keys()) this.invalidateRead(key);
    }
    this.lastPid = pid;
  }

  private trackCapabilityMode(): QqCapabilityMode {
    const mode = this.options.getCapabilityMode?.() ?? 'online';
    if (this.lastCapabilityMode !== undefined && this.lastCapabilityMode !== mode) {
      this.skey = null;
      this.skeyPid = null;
      this.skeySource = null;
      this.cookieByDomain.clear();
      for (const domain of this.pskeyByDomain.keys())
        if (!this.seededDomains.has(domain)) this.pskeyByDomain.delete(domain);
    }
    this.lastCapabilityMode = mode;
    return mode;
  }

  private async readSkey(pid: number, storedClientKey?: WebClientKey): Promise<void> {
    try {
      const mode = this.trackCapabilityMode();
      if (qqCapabilityAllowsOnline(mode)) {
        const resolvedClientKey = this.options.resolveClientKey?.();
        const cached = isFreshClientKey(storedClientKey)
          ? storedClientKey
          : isFreshClientKey(resolvedClientKey)
            ? resolvedClientKey
            : undefined;
        const key = cached ?? (await fetchClientKey(this.nt, pid, this.uin));
        const requestKey = JSON.stringify([pid, this.uin]);
        const result = await webSkeyReads.run(this.nt, requestKey, () =>
          this.nt.ptFetchWebSkey(this.uin, key.clientKey, key.keyIndex),
        );
        if (this.trackCapabilityMode() !== mode)
          throw new OperationError('QQ 能力档位已变化，已丢弃旧 skey。', 'expected');
        if (!result.success || !result.skey)
          throw new OperationError(result.msg || '获取全局 skey 失败。', 'unavailable');
        if (this.resolvePid() !== pid)
          throw new OperationError('在线来源已变化，已丢弃旧 skey。', 'expected');
        this.skey = result.skey;
        this.skeyPid = pid;
        this.skeySource = 'oidb-jump';
        if (result.cookie) this.cookieByDomain.set(QZONE_DOMAIN, result.cookie);
      } else {
        if (!this.options.isPtLoginEnabled?.())
          throw new OperationError('低档位 pt_login 凭据选项未开启。', 'unavailable');
        const result = await skeyFromPtLogin(this.nt, pid, this.uin);
        if (this.trackCapabilityMode() !== mode)
          throw new OperationError('QQ 能力档位已变化，已丢弃旧 skey。', 'expected');
        if (!result.success || !result.skey)
          throw new OperationError(result.msg || 'pt_login 未返回 skey。', 'unavailable');
        if (this.resolvePid() !== pid)
          throw new OperationError('在线来源已变化，已丢弃旧 skey。', 'expected');
        this.skey = result.skey;
        this.skeyPid = pid;
        this.skeySource = 'pt-login';
      }
    } catch (error) {
      this.logger[error instanceof OperationError ? 'debug' : 'error'](
        'failed to preload account skey',
        { event: 'preload-web-skey-failed', pid, ...logErrorContext(error) },
      );
      throw error;
    }
  }

  private invalidateRead(domain: string): void {
    this.generations.set(domain, (this.generations.get(domain) ?? 0) + 1);
    if (this.lastPid === undefined || this.lastPid <= 0) return;
    oidbPskeyReads.forget(this.nt, nativeKey(this.lastPid, this.uin, domain));
    ptLoginPskeyReads.forget(this.nt, nativeKey(this.lastPid, this.uin, domain));
  }

  private dropSeededPskey(domain: string): void {
    if (!this.onSeedInvalidated) return;
    try {
      this.onSeedInvalidated(domain);
    } catch (error) {
      this.logger.warn('failed to drop invalid login p_skey', {
        event: 'drop-seeded-pskey-failed',
        domain,
        ...logErrorContext(error),
      });
    }
  }

  private async readPskey(pid: number, domain: string) {
    const mode = this.trackCapabilityMode();
    const result = qqCapabilityAllowsOnline(mode)
      ? await pskeyFromOidb(this.nt, pid, this.uin, domain)
      : this.options.isPtLoginEnabled?.()
        ? await pskeyFromPtLogin(this.nt, pid, this.uin, domain)
        : null;
    if (!result) throw new OperationError('低档位 pt_login 凭据选项未开启。', 'unavailable');
    if (this.trackCapabilityMode() !== mode)
      throw new OperationError('QQ 能力档位已变化，已丢弃旧 p_skey。', 'expected');
    if (!result.success || !result.pskey)
      throw new OperationError(result.msg || `获取 ${domain} 的 p_skey 失败。`, 'unavailable');
    return result;
  }

  private async fullCookieIfRequired(
    pid: number,
    domain: string,
    requireFullCookie: boolean,
  ): Promise<string | undefined> {
    if (!requireFullCookie) return undefined;
    if (domain !== QZONE_DOMAIN)
      throw new OperationError('该域没有可用的完整 CookieJar。', 'unavailable');
    if (this.skeyTask?.pid === pid) await this.skeyTask.task;
    const cookie = this.cookieByDomain.get(domain);
    if (!cookie) throw new OperationError('QZone 完整 CookieJar 尚未预取。', 'unavailable');
    return cookie;
  }

  async forDomain(
    domain: string,
    { requireFullCookie = false }: { requireFullCookie?: boolean } = {},
  ): Promise<WebCredential> {
    const pid = this.resolvePid();
    this.trackPid(pid);
    this.trackCapabilityMode();
    const generation = this.generations.get(domain) ?? 0;
    this.generations.set(domain, generation);
    this.logger.info('resolving Web domain credential', {
      event: 'resolve-web-credential',
      pid,
      domain,
      hasSkey: this.skeyPid === pid && Boolean(this.skey),
      hasPskey: this.pskeyByDomain.has(domain),
      hasDomainCookie: this.cookieByDomain.has(domain),
    });

    try {
      let pskey = this.pskeyByDomain.get(domain);
      if (!pskey || requireFullCookie) {
        if (pid <= 0)
          throw new OperationError('QQ 未在线，且没有可用的登录 p_skey。', 'unavailable');
        const result = await this.readPskey(pid, domain);
        pskey = result.pskey;
        if (this.resolvePid() !== pid)
          throw new OperationError('在线来源已变化，已丢弃旧 p_skey。', 'expected');
        if (this.generations.get(domain) !== generation)
          throw new OperationError('Web 凭据已失效，请重新获取。', 'expected');
        this.pskeyByDomain.set(domain, pskey);
        this.seededDomains.delete(domain);
        if (result.cookie) this.cookieByDomain.set(domain, result.cookie);
        if (result.skey) {
          this.skey = result.skey;
          this.skeyPid = pid;
          this.skeySource = 'pt-login';
        }
      }
      if (!pskey) throw new OperationError(`没有 ${domain} 的 p_skey。`, 'unavailable');

      const skeyTask = this.skeyTask?.pid === pid ? this.skeyTask.task : null;
      if (skeyTask) await skeyTask.catch(() => undefined);

      const requiredCookieJar = await this.fullCookieIfRequired(pid, domain, requireFullCookie);
      const cookieJar = requiredCookieJar ?? this.cookieByDomain.get(domain);
      const skey =
        (this.skeyPid === pid ? this.skey : null) ??
        (cookieJar ? getCookie(cookieJar, 'skey') : null) ??
        '';
      const base: WebCredential = { uin: this.uin, skey, pskey };
      if (cookieJar) return { ...base, cookie: qzoneCookieHeader(cookieJar, base) };
      return { ...base, cookie: cookieHeader(base) };
    } catch (error) {
      this.logger[error instanceof OperationError ? 'debug' : 'error'](
        'failed to resolve Web domain credential',
        { event: 'resolve-web-credential-failed', pid, domain, ...logErrorContext(error) },
      );
      throw error;
    }
  }
}
