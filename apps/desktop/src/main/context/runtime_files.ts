import { isQqSyncProxyEnabled, setQqSyncProxyEnabled } from '../qq_sync/runtime';
import { join } from 'node:path';
import { getLogger, recordWeqRestoreWarnings } from '@weq/service';
import { finishPerformanceRecordingReset } from '@weq/service/performance';
import { dataSaverSession } from '@weq/service/transfer-policy';
import {
  getAppContext,
  requireBootstrap,
  accountRuntimeCacheRoot,
  bootstrapRuntimeCacheRoot,
  blockRuntimeForBackupRecovery,
} from './app_context';
import { applyRestoredHostPreferences } from './backup_host_preferences';
import { getBackupContext, applyLiveBackupContext } from './backup_context';
import { isDbRepairBusy } from '../ipc/routers/db_repair';
import { isIntentModelDownloading } from '../ipc/routers/intent_sense';
import { assistantResourceServer } from '../weq_assistant/server';
import { runtimeMaintenance } from '../runtime_maintenance';
import { maintainDesktopStorage } from '../desktop_storage';
import { assertQqDatabaseWritesIdle } from '@weq/db';
import { applyNativeQqReadOnly } from '../qq_output_path';

export function assertRuntimeFilesIdle(): void {
  if (isDbRepairBusy()) throw new Error('数据库修复或回滚仍在进行，请等待完成');
  const ctx = getAppContext();
  if (
    ctx.services?.exportManager
      .listTasks()
      .some((task) => ['running', 'pending'].includes(task.status))
  )
    throw new Error('导出任务仍在进行，请先暂停或取消任务');
  const boot = ctx.bootstrap;
  if (
    isIntentModelDownloading() ||
    (boot &&
      [...boot.ocrModels.listModels(), ...boot.voiceTranscribe.listModels()].some(
        (model) => model.downloading,
      ))
  )
    throw new Error('模型仍在下载，请等待完成');
}

export function runtimeFileBusyPaths(): string[] {
  const ctx = getAppContext();
  const files = getBackupContext();
  const boot = requireBootstrap();
  const cache = boot.userConfig.cacheBaseDir();
  const paths = [
    join(files.root, 'config.json'),
    join(files.root, 'config'),
    join(bootstrapRuntimeCacheRoot() ?? cache, 'api_usage'),
  ];
  if (isDbRepairBusy()) {
    for (const name of ['db-repair', 'db_repair', 'dbfix', 'dbfix2']) paths.push(join(cache, name));
    const scratch = boot.userConfig.getDbRepairCacheDir();
    if (scratch) paths.push(scratch);
  }
  if (
    isIntentModelDownloading() ||
    [...boot.ocrModels.listModels(), ...boot.voiceTranscribe.listModels()].some(
      (model) => model.downloading,
    )
  )
    paths.push(join(files.root, 'models'));
  if (boot.userConfig.getSettings().weqAssistant.enabled) paths.push(join(cache, 'weq-assistant'));
  if (ctx.services) {
    const accountCache = accountRuntimeCacheRoot(ctx) ?? cache;
    for (const name of [
      'agentlab',
      'ocr',
      'roam-msg',
      'roaming-jobs',
      'export',
      'search-index',
      'content-search',
      'collection-history',
      'deleted',
      'anti_recall',
      'intent_sense',
      'db_tolerance',
      'flash',
    ])
      paths.push(join(accountCache, name));
  }
  return paths;
}

export function applyBackupLive(
  stage?: () => unknown,
  afterApply?: (result: NonNullable<ReturnType<typeof applyLiveBackupContext>>) => Promise<void>,
  refreshOnFailure = true,
  desktop = true,
  beforeApply?: () => void,
) {
  return runtimeMaintenance.run(() =>
    maintainDesktopStorage(async () => {
      assertRuntimeFilesIdle();
      stage?.();
      const ctx = getAppContext();
      const files = getBackupContext();
      const resetBefore = files.config?.read().performanceRecordingResetRevision;
      let failure: string | undefined;
      try {
        await ctx.clearAccount(true);
        await assistantResourceServer.stop();
        assertQqDatabaseWritesIdle();
        beforeApply?.();
        const oldMode = files.ok ? files.config.getSetting('qqCapabilityMode') : undefined;
        const result = applyLiveBackupContext();
        if (result.needsRecovery) blockRuntimeForBackupRecovery(result.error || '恢复回滚尚未完成');
        if (result.status !== 'applied') throw new Error(result.error || '恢复未应用');
        ctx.bootstrap?.apiUsage.invalidateLegacyMigration();
        if (files.ok && ctx.platform) {
          const mode = files.config.getSetting('qqCapabilityMode');
          if (mode === 'read-only' || oldMode === 'read-only') {
            try {
              applyNativeQqReadOnly(ctx.platform, files.config, mode === 'read-only');
            } catch (error) {
              if (mode === 'read-only') blockRuntimeForBackupRecovery((error as Error).message);
              throw error;
            }
          }
        }
        if (files.ok) {
          const reset = files.config.read().performanceRecordingResetRevision;
          if (reset !== undefined && reset !== resetBefore) dataSaverSession.clearTemporary();
          try {
            await finishPerformanceRecordingReset(files.config);
          } catch (error) {
            result.warnings.push(`恢复性能记录档位未完成：${String(error)}`);
            try {
              recordWeqRestoreWarnings(files.root, result);
            } catch (receiptError) {
              getLogger().warn('保存性能记录恢复回执失败', { error: String(receiptError) });
            }
          }
        }
        try {
          if (ctx.bootstrap)
            await ctx.applyWeqAssistant(ctx.bootstrap.userConfig.getSettings().weqAssistant);
        } catch (error) {
          result.warnings.push(`数据已恢复，助手服务未能启动：${String(error)}`);
        }
        const proxyActivationRequested = result.hostPending?.activateServices !== false;
        try {
          await applyRestoredHostPreferences(files.root, result, desktop);
          const boot = ctx.bootstrap;
          if (
            proxyActivationRequested &&
            oldMode !== 'complete' &&
            boot?.userConfig.getSetting('qqCapabilityMode') === 'complete' &&
            !isQqSyncProxyEnabled(boot.qqSyncRoot)
          ) {
            try {
              await setQqSyncProxyEnabled(boot.qqSyncRoot, true);
            } catch (error) {
              result.warnings.push(`QQ 能力已恢复为完整模式，代理尚未启动：${String(error)}`);
              recordWeqRestoreWarnings(files.root, result);
            }
          }
        } catch (error) {
          result.warnings.push(`备份数据已恢复，本机设置回执待确认：${String(error)}`);
        }
        await afterApply?.(result);
        return result;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        if (!failure || refreshOnFailure || !getBackupContext().ok)
          runtimeMaintenance.refreshClients(failure);
      }
    }),
  );
}
