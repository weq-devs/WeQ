/**
 * Built-in QQ 频道 (pd.qq.com) browser.
 *
 * Opens a dedicated BrowserWindow that loads https://pd.qq.com/ in a
 * **persistent, per-account** session partition. Electron persists that
 * partition's cookie jar to disk automatically, so:
 *   - login state survives app restarts ("本地保存 Cookie，有 cookie 自动注入"),
 *   - each account gets its own jar keyed by the same (uin, dataDir) id the rest
 *     of the app uses ("按账号隔离") — switching accounts switches the partition.
 *
 * Auto-login: when 设置 → 启用 QQ 在线能力 is on AND a logged-in QQ.exe for the
 * account is running, we ask nt_helper for a `pd.qq.com` p_skey and seed the jar with
 * `uin` / `p_uin` / `p_skey` — enough for pd.qq.com to treat the page as logged
 * in. If the setting is off or no online instance exists, we fall back to
 * whatever cookies the persistent partition already holds.
 *
 * The window hosts untrusted remote content, so it gets NO preload and runs
 * sandboxed/context-isolated — the privileged tRPC bridge never reaches it.
 *
 * The harvested cookies live on in the persistent partition, ready for future
 * 频道相关的导出/分析 work (see `channel:get-cookies`).
 */

import { accountIpc } from './window_account_runtime';
import { labelPerformanceWindow } from './performance_process_labels';
import { BrowserWindow, nativeTheme, session } from 'electron';
import { accountConfigId, fetchWebTokens, getLogger, logErrorContext } from '@weq/service';
import { getAppContext } from './context/app_context';
import { windowDecorationOptions, installWindowControls } from './window_controls';
import { setLegacyGuildTicketStore } from './ipc/routers/guild';

const CHANNEL_URL = 'https://pd.qq.com/';
/** Domain the channel p_skey is minted for (`ptFetchCredentials` argument). */
const CHANNEL_PSKEY_DOMAIN = 'pd.qq.com';

/** WeQ's theme preference, mirrored 1:1 onto `nativeTheme.themeSource`. */
type ChannelTheme = 'system' | 'light' | 'dark';

/**
 * Follow WeQ's 深/浅 mode. `nativeTheme.themeSource` is the only lever Electron
 * gives for a window's `prefers-color-scheme`, and it's process-global — so the
 * channel window's remote content (pd.qq.com) and native chrome track WeQ. The
 * main window is unaffected in practice: it themes via CSS classes, and only
 * consults `prefers-color-scheme` when the user picked 跟随系统 ('system'), where
 * we set the source back to 'system' (Electron's default) so the OS still drives.
 */
function applyChannelTheme(theme: ChannelTheme | undefined): void {
  if (theme === 'system' || theme === 'light' || theme === 'dark') {
    nativeTheme.themeSource = theme;
  }
}

const logger = getLogger().child({ scope: 'qq-channel' });

/** Live channel windows, keyed by session partition (one per account). */
const channelWindows = new Map<string, BrowserWindow>();

/**
 * Persistent session partition for the currently-open account. Cookies live on
 * disk under this partition; the `persist:` prefix is what makes Electron keep
 * them across restarts. Keyed by `accountConfigId(uin, dataDir)` so two accounts
 * — even the same UIN from different data dirs — never share a cookie jar.
 */
function resolvePartition(): string {
  const ctx = getAppContext();
  const uin = ctx.account?.context.uin;
  if (!uin) return 'persist:qqchannel-anon';
  const dataDir = ctx.services?.accountConfig.getRecord()?.dataDir;
  return `persist:qqchannel-${accountConfigId(String(uin), dataDir)}`;
}

/**
 * Best-effort auto-login: seed `uin` / `p_uin` / `p_skey` into the channel jar
 * from the live QQ instance. No-op (returns silently) unless 启用 QQ 在线能力
 * is on and a logged-in QQ.exe is online — the monitor attaches on
 * account-online, so the p_skey fetch works off the recorded pid. On any failure we
 * leave the jar untouched and let the persistent cookies (if any) carry login.
 */
async function injectAutoLoginCookies(partition: string): Promise<void> {
  const ctx = getAppContext();
  const uin = ctx.account?.context.uin;
  const nt = ctx.platform?.native.ntHelper;
  const record = ctx.services?.accountConfig.getRecord();
  if (!uin || !nt || !record?.qqOnline || !record.qqPid) return;

  // 固定域由 native 的 ptlogin2 流程换取；TS 不再自己发 xlogin / jump。
  const ses = session.fromPartition(partition);
  const cookies = await ses.cookies.get({ url: CHANNEL_URL });
  if (
    cookies.some(({ name, value }) => name === 'p_uin' && value === `o${uin}`) &&
    cookies.some(({ name, value }) => name === 'p_skey' && value)
  )
    return;
  const pskey =
    record.loginPskey?.[CHANNEL_PSKEY_DOMAIN] ||
    (await fetchWebTokens(nt, String(uin), record.qqPid, CHANNEL_PSKEY_DOMAIN)).pskey;
  if (!pskey) return;

  const pUin = `o${uin}`;
  // Domain-scoped to .qq.com so the cookies ride along to every pd.qq.com page;
  // url must match the domain for Electron to accept a domain cookie.
  const base = { url: 'https://pd.qq.com', domain: '.qq.com', path: '/' } as const;
  await Promise.all([
    ses.cookies.set({ ...base, name: 'uin', value: pUin }),
    ses.cookies.set({ ...base, name: 'p_uin', value: pUin }),
    ses.cookies.set({ ...base, name: 'p_skey', value: pskey }),
  ]);
  logger.info('seeded qq channel login cookies', { event: 'channel-autologin', uin: String(uin) });
}

async function openChannelWindow(): Promise<void> {
  const partition = resolvePartition();
  const existing = channelWindows.get(partition);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }

  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    title: 'QQ 频道',
    autoHideMenuBar: true,
    ...windowDecorationOptions(),
    backgroundColor: '#ffffff',
    webPreferences: {
      // Per-account, on-disk cookie jar — the whole point of the feature.
      partition,
      sandbox: true,
      contextIsolation: true,
      // No preload: this hosts remote content (pd.qq.com); keep the app's
      // privileged bridge out of its reach.
    },
  });
  labelPerformanceWindow(win, 'QQ 频道');
  installWindowControls(win);
  channelWindows.set(partition, win);
  win.on('closed', () => {
    if (channelWindows.get(partition) === win) channelWindows.delete(partition);
  });

  // QQ 登录 (扫码 / 快捷登录) flows open child popups — allow them so the popup
  // shares this partition and its cookies land in the same per-account jar.
  win.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: windowDecorationOptions(),
  }));
  win.webContents.on('did-create-window', (child, details) =>
    installWindowControls(child, details.options.frame === false),
  );

  // Seed login cookies before the first navigation so the very first request to
  // pd.qq.com already carries them. Failures are non-fatal — fall back to the
  // persistent jar.
  await injectAutoLoginCookies(partition).catch((error) => {
    logger.warn('channel auto-login cookie injection failed', {
      event: 'channel-autologin-failed',
      ...logErrorContext(error),
    });
  });

  logger.info('opening qq channel browser', { event: 'channel-open', partition });
  void win.loadURL(CHANNEL_URL);
}

export function registerChannelIpc(): void {
  setLegacyGuildTicketStore({
    async read(configId, uin) {
      const cookies = await session.fromPartition(`persist:qqchannel-${configId}`).cookies.get({
        url: CHANNEL_URL,
      });
      if (cookies.some(({ name, value }) => name === 'p_uin' && value === `o${uin}`))
        return cookies.find(({ name }) => name === 'p_skey')?.value;
    },
    async discard(configId, pskey) {
      const jar = session.fromPartition(`persist:qqchannel-${configId}`).cookies;
      const cookies = await jar.get({ url: CHANNEL_URL, name: 'p_skey' });
      if (cookies.some(({ value }) => value === pskey)) await jar.remove(CHANNEL_URL, 'p_skey');
    },
  });
  accountIpc.handle('channel:open', async (_event, theme?: ChannelTheme) => {
    applyChannelTheme(theme);
    await openChannelWindow();
    return true;
  });

  // 内嵌模式（ChannelView 的 <webview>）入口：应用主题、解析 per-account 分区、
  // 在首次导航前把自动登录 cookie 种进该分区，然后把 partition/url 交给渲染层，
  // 由 <webview> 用同一个 partition 加载。cookie 注入失败不致命 —— 回退到持久
  // 分区里已有的 cookie。返回的 partition 与独立窗口用的是同一套，登录状态互通。
  accountIpc.handle('channel:prepare', async (_event, theme?: ChannelTheme) => {
    applyChannelTheme(theme);
    const partition = resolvePartition();
    await injectAutoLoginCookies(partition).catch((error) => {
      logger.warn('channel auto-login cookie injection failed', {
        event: 'channel-autologin-failed',
        ...logErrorContext(error),
      });
    });
    logger.info('preparing embedded qq channel webview', { event: 'channel-prepare', partition });
    return { partition, url: CHANNEL_URL };
  });

  // Live theme follow: the renderer pushes this whenever WeQ's 深/浅 mode changes
  // so an already-open channel window updates without being reopened.
  accountIpc.handle('channel:set-theme', (_event, theme?: ChannelTheme) => {
    applyChannelTheme(theme);
    return true;
  });

  // Future 频道导出/分析: read the current account's pd.qq.com cookies straight
  // from its persistent partition (no window needs to be open).
  accountIpc.handle('channel:get-cookies', async () => {
    const partition = resolvePartition();
    const cookies = await session.fromPartition(partition).cookies.get({ domain: 'qq.com' });
    return cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path }));
  });
}
