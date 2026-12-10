/**
 * Electron implementation of {@link HostBridge} — native file dialogs and
 * opening paths in the system file manager. Installed once from `index.ts`
 * before any router runs.
 */

import { type AccountRuntime, currentAccountRuntime } from './context/account_runtime';
import { getAppContext } from './context/app_context';
import { assertQqFileWriteAllowed } from '@weq/db';
import { app, dialog, shell, nativeImage, Notification } from 'electron';
import { makeSolidPng } from '@weqbot/protocol';
import { applicationBadgeBitmap } from '../shared/message_notifications';
import { getMainWindow } from './main_window';
import { spawn } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { HostBridge, SaveTarget, StorageRoot } from '@weq/service';
import { clearStorageAfterExit, clearStorageNow, storageCleanupResult } from './storage_cleanup';
import { DialogLocations } from './dialog_locations';
import { AppAutostart } from './autostart';
import { manualRestartArgs } from './startup_window';
import { scheduleDevelopmentRestart } from './development_restart';
import { networkFetch } from '@weq/network';
import { scheduleApplicationRelaunch } from './app_quit_lifecycle';
import { appImageRelaunchCommand } from './linux_window_backend';
import {
  type ConversationIcon,
  conversationNotificationIcon,
  conversationNotificationOptions,
} from './conversation_notification_icon';
import { globalClientState } from './ipc/routers/client_state';
import { PRIVATE_MESSAGE_NOTICE } from '../shared/notification_copy';

let startup: AppAutostart | null = null;
let applicationRestart: AbortController | undefined;
const messageNotifications = new Set<Notification>();
const accountBadges = new Map<AccountRuntime, number>();

export function cancelApplicationRestart(): void {
  applicationRestart?.abort();
  applicationRestart = undefined;
}

export async function restartApplication(): Promise<void> {
  if (applicationRestart) return;
  const request = new AbortController();
  applicationRestart = request;
  const { signal } = request;
  const reset = () => {
    if (applicationRestart === request) applicationRestart = undefined;
  };

  try {
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
      scheduleDevelopmentRestart(app, signal);
    } else {
      const args = manualRestartArgs(process.argv);
      const appImage = process.platform === 'linux' ? process.env.APPIMAGE?.trim() : undefined;
      scheduleApplicationRelaunch(
        app,
        appImage ? appImageRelaunchCommand(appImage, args) : { args },
        signal,
      );
    }
    // IPC 调用需要先返回，再关闭发起调用的窗口。
    setTimeout(() => {
      if (applicationRestart === request) app.quit();
    }, 200);
  } catch (error) {
    reset();
    if (!signal.aborted) throw error;
  }
}

function appAutostart(): AppAutostart {
  startup ??= new AppAutostart({
    platform: process.platform,
    home: homedir(),
    env: process.env,
    configDir: app.getPath('userData'),
    exePath: process.env.APPIMAGE || app.getPath('exe'),
    supported: app.isPackaged,
    native: {
      get: (options) => app.getLoginItemSettings(options),
      set: (options) => app.setLoginItemSettings(options),
    },
  });
  return startup;
}

export function migrateLegacyAutostart(): Promise<void> {
  return appAutostart().migrateLegacy();
}

export function dialogLocations(): DialogLocations {
  return new DialogLocations(join(app.getPath('userData'), 'dialog-locations.json'));
}

function defaultSaveDirectory(selected?: string): string {
  if (selected) return selected;
  return (
    getAppContext().bootstrap?.userConfig.getSettings().defaultExportDir || app.getPath('desktop')
  );
}

/**
 * `shell.openPath` 在 Windows / Linux 上都会等待系统处理程序返回：
 *   - Windows：Explorer / “打开方式”对话框（Electron 36.8 才合入 non-blocking
 *     修复，electron/electron#48087）；
 *   - Linux：GNOME 上拉起 Nautilus 后去连 Tracker3 索引，连接失败时 promise
 *     永不 resolve，主进程主线程被同步卡死（IPC 不回复、应用无法退出）。
 * 因此两平台都改用独立进程打开目录、立刻返回；只有 macOS 走 `shell.openPath`。
 */
function revealInFileManager(path: string): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const child = spawn('explorer', [path], { detached: true, stdio: 'ignore' });
      child.on('error', () => {
        // explorer 启动失败（极罕见）时退回 openPath，fire-and-forget 避免再卡。
        void shell.openPath(path).catch(() => {});
      });
      child.unref();
      resolve();
    });
  }
  if (process.platform === 'linux') {
    return new Promise((resolve) => {
      const child = spawn('xdg-open', [path], { detached: true, stdio: 'ignore' });
      child.on('error', () => {
        // xdg-open 缺失时退回 gio open（同样独立进程，不等待）。
        const gio = spawn('gio', ['open', path], { detached: true, stdio: 'ignore' });
        gio.on('error', () => {
          // 最后的兜底：不等待的 shell.openPath（极少触发，避免再卡）。
          void shell.openPath(path).catch(() => {});
        });
        gio.unref();
      });
      child.unref();
      resolve();
    });
  }
  return shell.openPath(path).then((err) => {
    if (err) throw new Error(err);
  });
}

function desktopStorageRoots(): StorageRoot[] {
  const home = homedir();
  const cache =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Caches')
      : process.platform === 'win32'
        ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
        : process.env.XDG_CACHE_HOME || join(home, '.cache');
  const roots: StorageRoot[] = [
    { path: app.getPath('userData'), label: '桌面运行数据', category: 'desktop-data' },
    { path: app.getPath('sessionData'), label: '浏览器会话数据', category: 'desktop-data' },
    { path: app.getPath('logs'), label: '桌面日志', category: 'diagnostics' },
    ...[
      ...new Set([
        'weq-updates',
        '@weqdesktop-updater',
        'weq-updater',
        `${app.getName().replace(/[\\/]/g, '')}-updater`,
      ]),
    ].map((name) => ({
      path: join(cache, name),
      label: '更新下载数据',
      category: 'updates' as const,
    })),
  ];
  if (process.platform === 'darwin') {
    roots.push(
      { path: join(cache, 'app.weq.desktop'), label: '桌面系统缓存', category: 'desktop-data' },
      { path: join(cache, 'app.weq.desktop.ShipIt'), label: '更新安装数据', category: 'updates' },
    );
  }
  if (app.isPackaged) {
    const appPath = app.getAppPath();
    roots.push({
      path:
        process.platform === 'darwin'
          ? join(dirname(appPath), '..', '..')
          : process.env.APPIMAGE || dirname(app.getPath('exe')),
      label: '应用安装资源',
      category: 'app-resources',
      protected: true,
    });
  }
  return roots.map((root) => (root.protected ? root : { ...root, clearableAfterExit: true }));
}

function showMessageToast(
  notice: { title: string; body: string },
  onClick: () => void,
  icon?: ConversationIcon,
): void {
  const notification = new Notification(conversationNotificationOptions(notice, icon));
  messageNotifications.add(notification);
  notification.on('close', () => messageNotifications.delete(notification));
  notification.on('failed', (_event, error) => {
    messageNotifications.delete(notification);
    console.warn('[message-notifications] 系统未展示通知', error);
  });
  notification.on(
    'click',
    currentAccountRuntime().bind(() => {
      electronHost.showMainWindow?.();
      onClick();
    }),
  );
  notification.show();
  while (messageNotifications.size > 20) {
    const first = messageNotifications.values().next().value!;
    first.close();
    messageNotifications.delete(first);
  }
}

export const electronHost: HostBridge = {
  setApplicationBadge(count) {
    if (process.platform !== 'win32') {
      const owner = currentAccountRuntime();
      if (count > 0) accountBadges.set(owner, count);
      else accountBadges.delete(owner);
      return app.setBadgeCount(
        [...accountBadges.values()].reduce((total, value) => total + value, 0),
      );
    }
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return false;
    const red = nativeImage
      .createFromBuffer(Buffer.from(makeSolidPng(1, 1, [220, 38, 38])))
      .toBitmap();
    const white = nativeImage
      .createFromBuffer(Buffer.from(makeSolidPng(1, 1, [255, 255, 255])))
      .toBitmap();
    const image =
      count > 0
        ? nativeImage.createFromBitmap(Buffer.from(applicationBadgeBitmap(count, red, white)), {
            width: 16,
            height: 16,
          })
        : null;
    window.setOverlayIcon(image, count > 0 ? `${count} 条未读消息` : '没有未读消息');
    return true;
  },
  showMessageNotification(notice, onClick, conversation) {
    if (!Notification.isSupported()) return false;
    if (!conversation) {
      showMessageToast(notice, onClick);
      return true;
    }
    const services = getAppContext().services;
    void conversationNotificationIcon(conversation)
      .then((icon) => {
        if (getAppContext().services !== services) return;
        if (globalClientState().snapshot().values.privacyMode === true) {
          showMessageToast(PRIVATE_MESSAGE_NOTICE, onClick);
        } else {
          showMessageToast(notice, onClick, icon);
        }
      })
      .catch((error: unknown) => console.warn('[message-notifications] 系统未展示通知', error));
    return true;
  },
  storageRoots: desktopStorageRoots,
  clearStorageAfterExit,
  clearStorageNow,
  storageCleanupResult,
  restartApplication,
  fetchMedia: (url, opts) => networkFetch(url, opts),
  async validateImageBuffer(bytes) {
    return !nativeImage.createFromBuffer(Buffer.from(bytes)).isEmpty();
  },
  async inspectCollectionImage(path) {
    const image = nativeImage.createFromPath(path);
    return image.isEmpty() ? null : image.getSize();
  },
  canReveal: true,

  /**
   * 唤起主窗口。窗口可能被收进托盘、或被用户关掉（托盘常驻，进程还在），
   * 两种都得处理：前者 show/focus，后者走 `mainWindowLifecycle` 新建。
   *
   * 动态 import 是为了避开 `host.ts ↔ index.ts` 的循环依赖 —— index 在启动时
   * 才 `setHost(electronHost)`，此时模块早已求值完毕。
   */
  showMainWindow() {
    void import('./main_window_lifecycle_instance').then((m) => m.revealMainWindow());
  },

  async pickDirectory(opts) {
    const key = `directory:${opts?.locationKey ?? opts?.title ?? 'default'}`;
    const result = await dialog.showOpenDialog({
      title: opts?.title,
      defaultPath:
        dialogLocations().directory(key) ??
        (opts?.locationKey ? defaultSaveDirectory(opts.defaultDirectory) : undefined),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    if (result.filePaths[0]) dialogLocations().remember(key, result.filePaths[0], true);
    return result.filePaths[0] ?? null;
  },

  async pickFile(opts) {
    const key = `file:${opts?.title ?? 'default'}:${opts?.extensions?.join(',') ?? '*'}`;
    const result = await dialog.showOpenDialog({
      title: opts?.title,
      defaultPath: dialogLocations().directory(key),
      filters: opts?.extensions?.length
        ? [{ name: 'File', extensions: opts.extensions }]
        : undefined,
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    if (result.filePaths[0]) dialogLocations().remember(key, result.filePaths[0]);
    return result.filePaths[0] ?? null;
  },

  async pickSaveTarget({
    defaultName,
    extension,
    locationKey,
    defaultDirectory,
  }): Promise<SaveTarget | null> {
    const key = `save:${locationKey ?? extension ?? 'default'}`;
    const result = await dialog.showSaveDialog({
      defaultPath: join(
        dialogLocations().directory(key) ?? defaultSaveDirectory(defaultDirectory),
        basename(defaultName),
      ),
      filters: extension
        ? [{ name: 'File', extensions: [extension.split('.').at(-1)!] }]
        : undefined,
    });
    if (result.canceled || !result.filePath) return null;
    assertQqFileWriteAllowed(result.filePath);
    dialogLocations().remember(key, result.filePath);
    return { path: result.filePath, downloadId: null };
  },

  async revealPath(path) {
    await revealInFileManager(path);
  },

  async revealInFolder(path) {
    shell.showItemInFolder(path);
  },

  async openExternal(url) {
    await shell.openExternal(url);
  },

  async openHtmlReport(path) {
    const { openReportWindow } = await import('./report_window');
    await openReportWindow(path);
    return null;
  },

  async renderHtmlToPdf(html) {
    const { renderPdfFromHtml } = await import('./annual_report_pdf');
    return renderPdfFromHtml(html);
  },

  async renderHtmlToSlidesPng(html, opts) {
    const { renderHtmlToSlidesPng } = await import('./html_shot');
    return renderHtmlToSlidesPng(html, opts);
  },

  async renderHtmlToLongPng(html) {
    const { renderHtmlToLongPng } = await import('./html_shot');
    return renderHtmlToLongPng(html);
  },

  async openBotConsole({ url, key, title }) {
    const { openBotWebUiWindow } = await import('./bot_webui_window');
    await openBotWebUiWindow(url, key, title);
    return null;
  },

  appVersion: () => app.getVersion(),
  isPackaged: () => app.isPackaged,
  // 系统直接启动安装版 WeQ；开发态没有稳定的安装路径。
  canAutostart: app.isPackaged,
  getAutostart: () => appAutostart().status(),
  setAutostart: (enabled) => appAutostart().set(enabled),
  currentExePath: () => {
    // AppImage 下 `app.getPath('exe')` 是本次运行的临时挂载点
    // （`/tmp/.mount_<name>.<rand>/…`），重启后必然不存在 —— 必须用 $APPIMAGE
    // （AppImage 文件本身，路径稳定）。其它打包形态两者等价。
    const appImage = process.env.APPIMAGE;
    return appImage && appImage.length > 0 ? appImage : app.getPath('exe');
  },
};
