/**
 * Top-level router. `AppRouter` type is the contract the renderer uses
 * to derive end-to-end-typed tRPC clients.
 *
 * The three sub-routers split by lifecycle, NOT by URL aesthetics:
 *   - `bootstrap` — usable any time (read-only platform probes, dbkey
 *      acquisition, account open/close)
 *   - `account`   — requires a live AccountSession (msg / peer queries / annual report)
 *   - `update`    — in-app updates; the shell installs the implementation
 *      (`UpdateActions`), so this module stays Electron-free and the web app
 *      can mount the very same router.
 */

import { router } from './trpc';
import { clientStateRouter } from './routers/client_state';
import { bootstrapRouter } from './routers/bootstrap';
import { accountRouter } from './routers/account';
import { updateRouter } from './routers/update';
import { announcementsRouter } from './routers/announcements';
import { helpRouter } from './routers/help';
import { groupFeedbackRouter } from './routers/group_feedback';
import { wonderfulToolsRouter } from './routers/wonderful_tools';
import { dbRepairRouter } from './routers/db_repair';
import { mergeForwardRouter } from './routers/merge_forward';
import { mailRouter } from './routers/mail';
import { remoteRouter } from './routers/remote';
import { remoteCacheRouter } from './routers/remote_cache';
import { exportViewerRouter } from './routers/export_viewer';
import { callRouter } from './routers/call';
import { groupCallRouter } from './routers/group_call';
import { udpCaptureRouter } from './routers/udp_capture';
import { taskArchiveRouter } from './routers/task_archive';
import { backgroundTasksRouter } from './routers/background_tasks';
import { startupRouter } from './routers/startup';
import { settingsResetRouter } from './routers/settings_reset';
import { sharedSettingsRouter } from './routers/shared_settings';
import { performanceMonitorRouter } from './routers/performance_monitor';
import { qrScanRouter } from './routers/qr_scan';

const utilityRoutes = {
  settings: sharedSettingsRouter,
  clientState: clientStateRouter,
  performanceMonitor: performanceMonitorRouter,
  settingsReset: settingsResetRouter,
  startup: startupRouter,
  backgroundTasks: backgroundTasksRouter,
  taskArchive: taskArchiveRouter,
  exportViewer: exportViewerRouter,
  remote: remoteRouter,
  remoteCache: remoteCacheRouter,
  /** 语音通话（仅主动发起）。 */
  call: callRouter,
  groupCall: groupCallRouter,
  mail: mailRouter,
  update: updateRouter,
  announcements: announcementsRouter,
  help: helpRouter,
  groupFeedback: groupFeedbackRouter,
  wonderfulTools: wonderfulToolsRouter,
  /** 通用 UDP 抓包（与 QQNT / OIDB 抓包分开，不依赖账号）。 */
  udpCapture: udpCaptureRouter,
  /**
   * 设置 → 数据维护 → 维护工具 → 数据库修复。挂在顶层而不是 `account` 下：修库要在 QQ 与当前账号都
   * 不持有库的时候做，所以它不该要求"有活动会话"（见 routers/db_repair.ts 的头注）。
   */
  dbRepair: dbRepairRouter,
  /** 「合成聊天记录」草稿的本地持久化（合并转发发送由另一分支接入）。 */
  mergeForward: mergeForwardRouter,
  /** 图片二维码识别（不依赖登录或活跃账号会话，预览和导出查看器共用）。 */
  qrScan: qrScanRouter,
};

// 引用两组大型路由的类型，避免在总路由声明中展开全部业务契约。
type AppRoutes = typeof utilityRoutes & {
  bootstrap: typeof bootstrapRouter;
  account: typeof accountRouter;
};
export type AppRouter = ReturnType<typeof router<AppRoutes>>;
export const appRouter: AppRouter = router({
  ...utilityRoutes,
  bootstrap: bootstrapRouter,
  account: accountRouter,
});
