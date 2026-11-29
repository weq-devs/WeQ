/**
 * Entry point for the browser-served WeQ.
 *
 * Assembles the same services the desktop app uses (`initAppContext` from
 * `apps/desktop/src/main`, which is Electron-free by construction), installs
 * the web {@link HostBridge}, then starts the HTTP + WebSocket server.
 *
 * Environment:
 *   WEQ_TOKEN       access token. Required when binding beyond loopback;
 *                   auto-generated (and printed) otherwise.
 *   WEQ_HOST        bind address (default 127.0.0.1). Set 0.0.0.0 to expose.
 *   WEQ_PORT        preferred port (default 7690). Probes forward if taken.
 *   WEQ_EXPORT_DIR  where exports/saves land (default <cwd>/weq-exports).
 *   WEQ_DATA_DIR    business data and logs (default <cwd>/weq-data).
 *   WEQ_NATIVE_DIR  override for the native/ bundle (see @weq/native loader).
 */

import { createHash, randomBytes } from 'node:crypto';
import { applyRestoredHostPreferences } from '@weq/desktop/main/context/backup_host_preferences';
import { weqAppDataRoot } from '@weq/platform';
import { AccountInstances } from '@weq/desktop/main/account_instances';
import { setAccountInstanceScope } from '@weq/desktop/main/account_instance_scope';
import { standaloneDataDirectory } from './data_directory';
import { DEFAULT_SERVICE_PORTS } from '@weq/service/service-ports';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  weqBackupRestoreStatus,
  setHost,
  initRuntimeLogging,
  configureDevelopmentLogging,
  flushFileLogger,
  getLogger,
  logErrorContext,
} from '@weq/service';
import {
  initAppContext,
  getAppContext,
  setIntentSenseLocalEngine,
} from '@weq/desktop/main/context/app_context';
import { getIntentSenseLocalEngine } from '@weq/desktop/main/intent_sense/bridge';
import { assistantResourceServer } from '@weq/desktop/main/weq_assistant/server';
import { appRouter } from '@weq/desktop/main/ipc/router';
import { currentGroupCall } from '@weq/desktop/main/group_call';
import { startAnnouncements } from '@weq/desktop/main/announcements';
import { AuthGate } from './auth';
import { createWebHost } from './host';
import { startServer } from './http';
import { createTrpcHandler, attachWsHandler } from './trpc_adapter';
import {
  finishPerformanceRecordingReset,
  installPerformanceMonitor,
} from '@weq/service/performance';
import { createNodeCollector } from '@weq/service/performance-node';
import { performanceDatabaseDetails } from '@weq/desktop/main/performance_database';
import { getBackupContext } from '@weq/desktop/main/context/backup_context';
import { startOverviewStatistics } from '@weq/desktop/main/overview_statistics';

const here = dirname(fileURLToPath(import.meta.url));

const HOST = process.env.WEQ_HOST || '127.0.0.1';
const PORT = Number(process.env.WEQ_PORT || DEFAULT_SERVICE_PORTS.web);
const EXPORT_DIR = process.env.WEQ_EXPORT_DIR || join(process.cwd(), 'weq-exports');
const PUBLIC_DIR = resolve(here, 'public');

const isLoopback = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';

/**
 * Baked in by `scripts/build-server.mjs` (esbuild `define`). Running from
 * source leaves the identifier undeclared, so the lookup is guarded — a bare
 * reference would throw ReferenceError rather than yield undefined.
 */
declare const __WEQ_VERSION__: string;
declare const __WEQ_BUILD_REVISION__: { commit: string | null; builtAt: string } | undefined;
const VERSION = ((): string => {
  try {
    return __WEQ_VERSION__;
  } catch {
    return '0.0.0-dev';
  }
})();

/**
 * Resolve the access token. Binding beyond loopback with an auto-generated
 * token would mean the only copy is a console line the operator may never
 * read — so in that case we refuse to start instead.
 */
function resolveToken(): string {
  const fromEnv = process.env.WEQ_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (!isLoopback) {
    console.error(
      `\n拒绝启动：绑定到 ${HOST}（非本机回环）时必须显式设置 WEQ_TOKEN。\n` +
        `  例：WEQ_TOKEN=$(openssl rand -hex 24) WEQ_HOST=0.0.0.0 node server.mjs\n` +
        `远程暴露时请同时考虑放在 HTTPS 反向代理之后。\n`,
    );
    process.exit(1);
  }
  return randomBytes(24).toString('hex');
}

async function main(): Promise<void> {
  const desktopRoot = weqAppDataRoot();
  const DATA_DIR = standaloneDataDirectory(
    process.env.WEQ_DATA_DIR || join(process.cwd(), 'weq-data'),
    desktopRoot,
  );
  const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development';
  configureDevelopmentLogging(mode === 'development', 'web-server');
  initRuntimeLogging(DATA_DIR, {
    version: VERSION,
    build: typeof __WEQ_BUILD_REVISION__ === 'undefined' ? undefined : __WEQ_BUILD_REVISION__,
    mode,
    host: 'web',
  });
  const directoryOwner = new AccountInstances(DATA_DIR);
  try {
    directoryOwner.claim('standalone-web');
  } catch (error) {
    throw new Error('无法独占独立 Web 数据目录，请检查是否已有 Web 进程在使用。', { cause: error });
  }
  process.once('exit', () => directoryOwner.dispose());
  getLogger().info('WeQ Web 启动', {
    scope: 'web',
    event: 'startup',
    version: VERSION,
    mode,
    platform: process.platform,
    arch: process.arch,
  });
  // The native addon writes its own log through a separate path that would
  // otherwise default to `<cwd>/logs`, dropping files into the release bundle.
  process.env.WEQ_LOG_DIR ??= join(DATA_DIR, 'logs');

  const token = resolveToken();
  const generated = !process.env.WEQ_TOKEN?.trim();

  setHost(createWebHost({ exportDir: EXPORT_DIR, version: VERSION }));
  setAccountInstanceScope(new AccountInstances(desktopRoot));
  const statistics = startOverviewStatistics(DATA_DIR);
  process.once('exit', () => statistics.close());
  initAppContext(DATA_DIR);
  const intentEngine = getIntentSenseLocalEngine();
  setIntentSenseLocalEngine(intentEngine);
  const stopAnnouncements = startAnnouncements({
    dataRoot: DATA_DIR,
    platform: 'web',
    version: VERSION,
    bannerEnabled: () =>
      getAppContext().bootstrap?.userConfig.getSettings().notificationEvents.officialAnnouncement
        .banner ?? true,
  });
  void import('@weq/desktop/main/data_saver')
    .then(async ({ refreshTransferPolicy }) => {
      await refreshTransferPolicy();
      getAppContext().bootstrap?.enhancements.updates.start();
    })
    .catch(() => undefined);
  const performanceMonitor = installPerformanceMonitor(
    DATA_DIR,
    createNodeCollector(performanceDatabaseDetails),
  );
  const files = getBackupContext();
  if (files.ok) {
    void finishPerformanceRecordingReset(files.config).catch((error: unknown) => {
      console.warn('[web] 恢复性能记录档位未完成:', error);
    });
    const pending = files.result?.hostPending
      ? files.result
      : weqBackupRestoreStatus(files.root).result;
    if (pending?.hostPending)
      void applyRestoredHostPreferences(files.root, pending, false).catch((error: unknown) => {
        console.warn('[web] 应用备份中的本机设置失败:', error);
      });
  }

  const assistant = getAppContext().bootstrap?.userConfig.getSettings().weqAssistant;
  if (assistant?.enabled)
    void getAppContext()
      .applyWeqAssistant(assistant)
      .catch((error: unknown) => {
        console.warn('[web] assistant resource startup failed:', error);
      });

  const auth = new AuthGate({
    token,
    remote: !isLoopback,
    cookieName: `weq_session_${createHash('sha256').update(DATA_DIR).digest('hex').slice(0, 16)}`,
  });
  const { server, port } = await startServer({
    port: PORT,
    host: HOST,
    publicDir: PUBLIC_DIR,
    auth,
    trpc: createTrpcHandler(appRouter, auth),
  });
  const closeSockets = attachWsHandler(
    server,
    appRouter,
    auth,
    undefined,
    undefined,
    (id) => currentGroupCall(id)?.session,
  );

  console.log(`\n  WeQ Web  →  http://${isLoopback ? '127.0.0.1' : HOST}:${port}`);
  if (generated) console.log(`  访问令牌  →  ${token}    (设置 WEQ_TOKEN 可固定)`);
  console.log(`  导出目录  →  ${EXPORT_DIR}\n`);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopAnnouncements();
    closeSockets();
    getAppContext().bootstrap?.enhancements.updates.stop();
    void assistantResourceServer.shutdown();
    const servicesStopped = Promise.allSettled([performanceMonitor.dispose(), intentEngine.stop()]);
    server.close(() => {
      void servicesStopped.finally(async () => {
        await flushFileLogger();
        process.exit(0);
      });
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(async (e) => {
  getLogger().error('WeQ Web 启动失败', {
    scope: 'web',
    event: 'startup-web-failed',
    ...logErrorContext(e),
  });
  console.error('[web] failed to start:', e);
  await flushFileLogger();
  process.exit(1);
});
