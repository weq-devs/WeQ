/**
 * QQ 频道（pd.qq.com）写接口的 turing 签名。
 *
 * 网页发帖 / 评论时会在请求头带 `x-turing-signature`：`sign = HMAC-SHA1(signKey,
 * md5hex(body) + nonce + timestamp)`，`signKey` / `signToken` 由频道页的 TDID SDK
 * 生成并保存在 **pd.qq.com 的 localStorage** 里（`<salt>6aa48df2`，内容为
 * `激活时间戳;SIGNKEY;SIGN_TOKEN`）。签名运算在 native（`signTuring`），取凭据则要
 * 借当前账号的频道分区执行一次页面脚本。
 *
 * 做法：用同分区的隐藏窗口打开 pd.qq.com（先试 200 字节的 robots.txt，只为一个
 * 同源文档）。存储里已有凭据就直接读；没有就让页面自己跑 TDID 初始化，轮询到
 * 写入为止。读完立即销毁窗口，分区里的 localStorage 会落盘，下次读很快。
 */

import { BrowserWindow } from 'electron';
import { getLogger, OperationError } from '@weq/service';
import { getAppContext } from './context/app_context';
import { CHANNEL_URL, resolveChannelPartition } from './channel_session';

/** 取凭据只在真正发帖时发生；延迟取 logger，避免只读路由的单测需要完整服务 mock。 */
function logger() {
  return getLogger().child({ scope: 'qq-channel-turing' });
}
/** 频道页 TDID 初始化时使用的固定 channel。 */
const TDID_CHANNEL = '109005';
/** 存储键后缀：`<salt>6aa48df2` = `激活时间戳;SIGNKEY;SIGN_TOKEN`。 */
const CREDENTIAL_SUFFIX = '6aa48df2';
/** 未拿到 native 的 salt 计算能力时的兜底值（channel 109005）。 */
const FALLBACK_SALT = '35032627';
/** 轻量的同源文档：只为了拿到 pd.qq.com 的 localStorage。 */
const PROBE_URL = 'https://pd.qq.com/robots.txt';
const CREDENTIAL_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 500;

export interface ChannelTuringCredential {
  signKey: string;
  signToken: string;
}

let cached: { partition: string; credential: ChannelTuringCredential } | null = null;
let pending: Promise<ChannelTuringCredential> | null = null;

function storageKey(): string {
  const nt = getAppContext().platform?.native.ntHelper;
  let salt = FALLBACK_SALT;
  if (typeof nt?.turingStorageSalt === 'function') {
    try {
      salt = nt.turingStorageSalt(TDID_CHANNEL) || FALLBACK_SALT;
    } catch (error) {
      logger().warn('turing salt calculation failed', {
        event: 'channel-turing-salt',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return `${salt}${CREDENTIAL_SUFFIX}`;
}

/** 解析 `激活时间戳;SIGNKEY;SIGN_TOKEN`；任何一段不合法就当作没有凭据。 */
export function parseChannelTuringCredential(raw: unknown): ChannelTuringCredential | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(';');
  if (parts.length < 3) return null;
  const signKey = parts[1]?.trim();
  const signToken = parts[2]?.trim();
  if (!signKey || !/^[0-9A-Fa-f]{32}$/.test(signKey)) return null;
  if (!signToken || !/^\d+:[A-Za-z0-9+/=]+$/.test(signToken)) return null;
  return { signKey, signToken };
}

async function readStored(
  win: BrowserWindow,
  key: string,
): Promise<ChannelTuringCredential | null> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return null;
  try {
    const raw: unknown = await win.webContents.executeJavaScript(
      `localStorage.getItem(${JSON.stringify(key)})`,
      true,
    );
    return parseChannelTuringCredential(raw);
  } catch {
    // 页面还没加载完 / 正在跳转时执行脚本会失败，下一轮再试。
    return null;
  }
}

async function loadCredential(): Promise<ChannelTuringCredential> {
  const partition = resolveChannelPartition();
  const key = storageKey();
  const win = new BrowserWindow({
    show: false,
    width: 480,
    height: 640,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  let homeLoaded = false;
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(CHANNEL_URL)) event.preventDefault();
    });
    await win.loadURL(PROBE_URL).catch(() => undefined);

    const deadline = Date.now() + CREDENTIAL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const stored = await readStored(win, key);
      if (stored) {
        logger().info('turing credential loaded', { event: 'channel-turing-ready', partition });
        cached = { partition, credential: stored };
        return stored;
      }
      if (!homeLoaded) {
        homeLoaded = true;
        // 存储里没有就交给频道页自己跑 TDID 初始化；不 await，SPA 加载可能很慢。
        void win.loadURL(CHANNEL_URL).catch(() => undefined);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    throw new OperationError(
      '未能从频道网页读取签名凭据。请先在 WeQ 里打开一次 QQ 频道，确认网页能正常加载后重试。',
      'unavailable',
    );
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/** 当前账号的签名凭据；同一分区只读一次，失败的下一次重新读。 */
export function getChannelTuringCredential(): Promise<ChannelTuringCredential> {
  const partition = resolveChannelPartition();
  if (cached?.partition === partition) return Promise.resolve(cached.credential);
  if (!pending) {
    pending = loadCredential().finally(() => {
      pending = null;
    });
  }
  return pending.then((credential) => {
    // 读取期间账号可能被切换；凭据属于旧分区，不能拿去给新账号签名。
    if (resolveChannelPartition() !== partition) {
      throw new OperationError('账号已切换，请重新发帖。', 'expected');
    }
    return credential;
  });
}

/** 账号切换或凭据失效时丢掉内存缓存。 */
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
    throw new OperationError(
      `频道签名失败：${error instanceof Error ? error.message : String(error)}`,
      'unavailable',
      { cause: error },
    );
  }
}
