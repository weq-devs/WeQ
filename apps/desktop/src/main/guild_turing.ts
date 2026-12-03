/**
 * QQ 频道（pd.qq.com）写接口的 turing 凭据与签名。
 *
 * 网页发帖 / 评论时请求头带 `x-turing-signature`：
 * `sign = HMAC-SHA1(signKey, md5hex(body) + nonce + timestamp)`。运算在 native
 * （`signTuring`），本模块负责三件事：
 *
 * 1. **长期缓存** `{ signKey, signToken }` —— 写进账号配置（`AccountConfig.turing`），
 *    `signToken` 是服务端长期票据，正常可以复用很久。
 * 2. **设备 UUID** —— `deviceObj[1]` 的持久标识，首次生成后写配置，一个账号一个。
 * 3. **刷新** —— 缓存缺失 / 失效时，直接用纯 HTTP 走 TDID：
 *    `device_token`（10 分钟）→ `sign_token`。**不再开隐藏窗口跑频道页**。
 *
 * 详见 `turing/client.ts` 的链路说明。
 */

import { getLogger, OperationError, type AccountTuringState } from '@weq/service';
import { getAppContext } from './context/app_context';
import { exchangeSignToken, requestDeviceToken } from './turing/client';
import { murmur2Signed } from './turing/hash';

/** 取凭据只在真正发帖时发生；延迟取 logger，避免只读路由的单测需要完整服务 mock。 */
function logger() {
  return getLogger().child({ scope: 'qq-channel-turing' });
}

export interface ChannelTuringCredential {
  signKey: string;
  signToken: string;
}

/** 内存缓存：按 configId 只留一份，切换账号自动失效。 */
let cached: { configId: string; credential: ChannelTuringCredential } | null = null;
let pending: { configId: string; promise: Promise<ChannelTuringCredential> } | null = null;

/** 兼容旧签名：解析 `激活时间戳;SIGNKEY;SIGN_TOKEN`（频道页 localStorage 的格式）。 */
export function parseChannelTuringCredential(raw: unknown): ChannelTuringCredential | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(';');
  if (parts.length < 3) return null;
  const signKey = parts[1]?.trim();
  const signToken = parts[2]?.trim();
  if (!signKey || !/^[0-9A-Fa-f]{32}$/.test(signKey)) return null;
  if (!signToken || !/^-?\d+:[A-Za-z0-9+/=]+$/.test(signToken)) return null;
  return { signKey, signToken };
}

/** 凭据是否与服务端按 signKey 签发的 token 前缀一致。 */
export function credentialMatchesSignKey(credential: ChannelTuringCredential): boolean {
  const prefix = Number.parseInt(credential.signToken.split(':')[0] ?? '', 10);
  if (!Number.isFinite(prefix)) return false;
  return murmur2Signed(credential.signKey) === prefix;
}

function currentConfigId(): string | null {
  const ctx = getAppContext();
  if (!ctx.account?.context.uin) return null;
  const record = ctx.services?.accountConfig.getRecord();
  if (!record) return null;
  // getRecord 在账号尚未 save 时也能读到旧文件；configId 缺失说明还没落盘。
  return record.configId ?? null;
}

/** 随机 16 字节 → 32 位小写 hex，作为 `deviceObj[1]`。 */
function createDeviceUuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Buffer.from(bytes).toString('hex');
}

/** 随机 32 位 hex（signKey 形式）。内容无需与 deviceUuid 相关，服务端认的是绑定关系。 */
function createSignKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

function readCachedCredential(state: AccountTuringState | null): ChannelTuringCredential | null {
  if (!state?.signKey || !state.signToken) return null;
  const credential = { signKey: state.signKey, signToken: state.signToken };
  return credentialMatchesSignKey(credential) ? credential : null;
}

/**
 * 刷新凭据：必要时先拿 device_token，再换 sign_token，并回写账号配置。
 *
 * `signKey` 的流转按 SDK 的真实行为处理：服务端可能只在设备首次出现时下发，
 * 之后的响应里为空 —— 这时沿用已有 signKey（或本地随机一个），不能当失败。
 */
async function refreshCredential(params: {
  /** 刚生成/读到的 state；可能只有 `deviceUuid`（首跑）。 */
  state: AccountTuringState | null;
  configId: string;
  cookie?: string;
}): Promise<ChannelTuringCredential> {
  const accountConfig = getAppContext().services?.accountConfig;
  if (!accountConfig) throw new OperationError('账号配置不可用。', 'unavailable');
  const { state, configId } = params;
  // state 为 null 说明调用方还没落盘（不该发生），这里兜底再取一次。
  const deviceUuid = state?.deviceUuid ?? accountConfig.getTuringState()?.deviceUuid;
  if (!deviceUuid) throw new OperationError('缺少设备标识，请重试。', 'unavailable');

  const deviceToken = await requestDeviceToken({
    deviceUuid,
    ...(state?.riskToken ? { riskToken: state.riskToken } : {}),
  });

  const signKey = deviceToken.signKey || state?.signKey || createSignKey();
  if (!/^[0-9A-Fa-f]{32}$/.test(signKey)) {
    throw new OperationError('频道签名密钥格式异常，请稍后重试。', 'unavailable');
  }

  const signToken = await exchangeSignToken(deviceToken.deviceToken, {
    ...(params.cookie ? { cookie: params.cookie } : {}),
  });

  const credential = { signKey, signToken };
  if (!credentialMatchesSignKey(credential)) {
    // token 与 signKey 对不上：说明 signKey 不是服务端这次认的那个，别把坏数据写盘。
    throw new OperationError('频道签名凭据校验失败，请稍后重试。', 'unavailable');
  }

  const now = Date.now();
  // 首跑时 state 里只有 deviceUuid（patchTuringState 需要已有记录才生效）。
  accountConfig.saveTuringState({ deviceUuid, ...(state ?? {}) });
  accountConfig.patchTuringState({
    signKey,
    signToken,
    signTokenAt: now,
    ...(deviceToken.signKey ? { signKeyAt: now } : {}),
    deviceToken: deviceToken.deviceToken,
    deviceTokenExpiresAt: now + deviceToken.overtimeSeconds * 1000,
    ...(deviceToken.riskToken ? { riskToken: deviceToken.riskToken } : {}),
  });
  logger().info('refreshed channel turing credential', {
    event: 'channel-turing-refreshed',
    configId,
    overtimeSeconds: deviceToken.overtimeSeconds,
  });
  return credential;
}

async function loadCredential(configId: string): Promise<ChannelTuringCredential> {
  const accountConfig = getAppContext().services?.accountConfig;
  if (!accountConfig) throw new OperationError('账号配置不可用。', 'unavailable');

  const state = accountConfig.getTuringState();
  const reusable = readCachedCredential(state);
  if (reusable) {
    logger().info('reused channel turing credential', {
      event: 'channel-turing-cache-hit',
      configId,
    });
    return reusable;
  }

  // 首次：生成设备 UUID 并落盘，保证同一个账号的 deviceObj[1] 稳定。
  const nextState = state ?? { deviceUuid: createDeviceUuid() };
  if (!state) {
    accountConfig.saveTuringState(nextState);
    logger().info('generated channel turing device uuid', {
      event: 'channel-turing-device-uuid',
      configId,
    });
  }

  const cookie = await readChannelCookie();
  return refreshCredential({
    configId,
    state: nextState,
    ...(cookie ? { cookie } : {}),
  });
}

/** 从当前账号的频道分区读 pd.qq.com 的 Cookie（没有也不阻塞，接口可能不需要）。 */
async function readChannelCookie(): Promise<string | undefined> {
  try {
    const { resolveChannelPartition } = await import('./channel_session');
    const { session } = await import('electron');
    const cookies = await session
      .fromPartition(resolveChannelPartition())
      .cookies.get({ url: 'https://pd.qq.com/' });
    if (!cookies.length) return undefined;
    return cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  } catch {
    return undefined;
  }
}

/** 当前账号的签名凭据；同一次登录只取一次，失败的下一次重新取。 */
export function getChannelTuringCredential(): Promise<ChannelTuringCredential> {
  const configId = currentConfigId();
  if (!configId) return Promise.reject(new OperationError('尚未打开账号。', 'expected'));
  if (cached?.configId === configId) return Promise.resolve(cached.credential);
  if (pending?.configId === configId) return pending.promise;

  const promise = loadCredential(configId)
    .then((credential) => {
      // 读取期间账号可能被切换；凭据属于旧账号，不能拿去给新账号签名。
      if (currentConfigId() !== configId) {
        throw new OperationError('账号已切换，请重新发帖。', 'expected');
      }
      cached = { configId, credential };
      return credential;
    })
    .finally(() => {
      pending = null;
    });
  pending = { configId, promise };
  return promise;
}

/** 账号切换、凭据失效或刷新失败时丢掉内存缓存。 */
export function clearChannelTuringCredential(): void {
  cached = null;
}

/**
 * 给频道写接口算 `x-turing-signature`。`body` 必须是最终发出去的 JSON 字符串
 * 本身（协议层保证签名和发送用同一个序列化结果）。
 */
export async function signChannelRequest(body: string): Promise<string> {
  const nt = getAppContext().platform?.native.ntHelper;
  if (!nt || typeof nt.signTuring !== 'function') {
    throw new OperationError(
      '当前原生组件不支持频道签名，请更新 nt_helper 后重试。',
      'unavailable',
    );
  }
  const credential = await getChannelTuringCredential();
  try {
    const { header } = nt.signTuring(body, credential.signToken, credential.signKey);
    if (!header || /[^\x21-\x7e]/.test(header)) throw new TypeError('签名结果为空');
    return header;
  } catch (error) {
    // 签名失败多半是 signToken 失效：丢掉缓存，下一次重取。
    clearChannelTuringCredential();
    throw new OperationError(
      `频道签名失败：${error instanceof Error ? error.message : String(error)}`,
      'unavailable',
      { cause: error },
    );
  }
}
