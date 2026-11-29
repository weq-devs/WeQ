import { getHost, isCompleteSessionMaterial, type AntiRecallStatus } from '@weq/service';
import { qqCapabilityAllowsOnline } from '@weq/service/qq-capability-mode';
import { normalizeSharedIntentPreferences } from '@weq/service/shared-preferences';
import { botRuntime } from '../../bot_runtime';
import {
  getActiveIntentSenseLocalEngine,
  getAppContext,
  requireBootstrap,
} from '../../context/app_context';
import { hasDesktopServices, inspectDesktopOverviewServices } from '../../desktop_services/host';
import { enhancementDownloadTask } from '../../enhancements/tasks';
import { isMcpRunning, runningMcpConfig } from '../../mcp/server';
import { qqSyncStatus } from '../../qq_sync/runtime';
import { remoteRuntime } from '../../remote/runtime';
import { getUpdateActions, getUpdateState } from '../../update/state';
import { sharedAntiRecallStatus } from './anti_recall';

type Context = ReturnType<typeof getAppContext>;
type Bootstrap = ReturnType<typeof requireBootstrap>;
type Settings = ReturnType<Bootstrap['userConfig']['getSettings']>;
type Source = 'none' | 'static' | 'live';

async function qqCapabilityStatus(
  ctx: Context,
  boot: Bootstrap,
  settings: Settings,
  source: Source,
) {
  const mode = settings.qqCapabilityMode;
  const record = ctx.services?.accountConfig.getRecord();
  let pending: 'login' | 'credentials' | 'authorization' | 'proxy' | null = null;
  let onlineReady = false;
  let proxyConnected = false;
  if (source === 'live' && qqCapabilityAllowsOnline(mode)) {
    if (!record?.qqOnline || !record.qqPid) pending = 'login';
    else if (ctx.onlineCredentialsIssue()) pending = 'authorization';
    else {
      const { qqPid, session, uid, guid } = record;
      onlineReady = Boolean(
        qqPid &&
          session?.pid === qqPid &&
          isCompleteSessionMaterial(session) &&
          uid &&
          guid &&
          (await ctx.platform?.native.ntHelper.hasSsoSession(qqPid).catch(() => false)),
      );
      if (!onlineReady) pending = 'credentials';
    }
    if (mode === 'complete' && onlineReady) {
      const proxy = await qqSyncStatus(boot.qqSyncRoot);
      proxyConnected = proxy.running && !!record && proxy.accounts.includes(record.uin);
      if (!proxyConnected) pending = 'proxy';
    }
  }
  return { mode, source, onlineReady, proxyConnected, pending };
}

function antiRecallState(status: AntiRecallStatus, source: Source, androidBackup: boolean) {
  if (status.applying && (status.enabled || status.installed.length > 0)) return 'applying';
  if (!status.enabled) return 'off';
  if (source === 'none') return 'account-required';
  if (source === 'static' && !androidBackup) return 'static';
  if (status.error) return 'error';
  if (status.mode === 'selected' && !status.targets.length) return 'no-conversations';
  if (status.method === 'proxy' && !status.proxyConnected) return 'waiting-proxy';
  if ((status.method ?? 'database') === 'database') {
    if (!status.installed.length) return 'not-installed';
    if (status.restartSuggested && status.qqRunning) return 'restart';
  }
  return 'active';
}

async function antiRecallStatus(ctx: Context, source: Source) {
  const service = ctx.services?.antiRecall;
  const status = service?.statusSnapshot() ?? (await sharedAntiRecallStatus());
  // 只读档不部署触发器。已有触发器仍可能正常工作，需要从实际数据库读取。
  const needsRead =
    service &&
    source === 'live' &&
    status.databaseReadOnly &&
    status.enabled &&
    (status.method ?? 'database') === 'database';
  const actual = needsRead
    ? await service.getStatus().catch(() => ({ ...status, error: '读取防撤回状态失败' }))
    : status;
  return {
    method: actual.enabled ? (actual.method ?? 'database') : ('off' as const),
    scope: actual.enabled ? actual.mode : ('off' as const),
    selectedCount: actual.targets.length,
    state: antiRecallState(actual, source, ctx.accountIsAndroidBackup),
  };
}

function aiStatus(boot: Bootstrap) {
  const config = normalizeSharedIntentPreferences(
    boot.userConfig.getSharedPreference('intent'),
    boot.userConfig.getLocalModelId('intent'),
  );
  const hasEndpoint = (ref: typeof config.providerRef): boolean => {
    if (!ref) return false;
    try {
      return Boolean(boot.agentLabConfig.resolveEndpoint(ref, 'chat'));
    } catch {
      return false;
    }
  };
  const engine = getActiveIntentSenseLocalEngine();
  let missing: 'reply-suggestions' | 'intent-sense' | 'interaction-profile' | null = null;
  let missingSettingId: string | null = null;
  if (config.suggestionsEnabled && !hasEndpoint(config.suggestionProviderRef)) {
    missing = 'reply-suggestions';
    missingSettingId = 'suggestions-model';
  } else if (
    config.enabled &&
    !(config.engine === 'api' ? hasEndpoint(config.providerRef) : engine?.isModelDownloaded())
  ) {
    missing = 'intent-sense';
    missingSettingId = config.engine === 'api' ? 'intent-api-model' : 'intent-model-resources';
  } else if (
    config.profileEnabled &&
    config.profileEngine !== 'heuristic' &&
    !(config.profileEngine === 'api'
      ? hasEndpoint(config.profileProviderRef)
      : engine
          ?.listModels?.()
          .some((model) => model.id === config.profileLocalModelId && model.downloaded))
  ) {
    missing = 'interaction-profile';
    missingSettingId = config.profileEngine === 'api' ? 'profile-api-model' : 'profile-local-model';
  }
  return {
    enabled: {
      replySuggestions: config.suggestionsEnabled,
      intentSense: config.enabled,
      interactionProfile: config.profileEnabled,
    },
    missing,
    missingSettingId,
  };
}

const remoteUnavailable = {
  state: 'unavailable' as const,
  pairedCount: 0,
  pendingCount: 0,
  lastSeenAt: null,
};

async function desktopServicesStatus(ctx: Context, settings: Settings, desktopClient: boolean) {
  const host = getHost();
  const mcpAvailable = !(host.accountScoped && host.remoteClient);
  const hosted = hasDesktopServices();
  const services =
    hosted && (desktopClient || (mcpAvailable && settings.mcp.enabled))
      ? await inspectDesktopOverviewServices()
      : null;
  const remote = !desktopClient
    ? remoteUnavailable
    : (services?.remote ?? (hosted ? remoteUnavailable : remoteRuntime.overviewStatus()));
  const running = hosted ? services?.mcp.running : isMcpRunning();
  const port = hosted ? services?.mcp.port : runningMcpConfig()?.port;
  let state: 'off' | 'listening' | 'account-required' | 'error' | 'unavailable' = 'error';
  if (!mcpAvailable) state = 'unavailable';
  else if (!settings.mcp.enabled) state = 'off';
  else if (running) state = 'listening';
  else if (!hosted && !ctx.services) state = 'account-required';
  else if (hosted && !services) state = 'unavailable';
  return { remote, mcp: { state, port: state === 'listening' ? (port ?? null) : null } };
}

async function oneBotStatus(ctx: Context, settings: Settings, source: Source) {
  const uin = ctx.account?.context.uin;
  const empty = { runningCount: 0, connectionCount: 0, failedCount: 0 };
  if (!uin || source !== 'live') return { ...empty, state: 'account-required' as const };
  if (!settings.oneBotByUin[uin]) return { ...empty, state: 'unconfigured' as const };
  try {
    const active = await botRuntime.inspectOneBot(uin);
    if (active.state !== 'connected') return { ...empty, state: active.state };
    const listeners = active.listeners;
    const runningCount = listeners.filter(
      (item) => item.state === 'listening' || item.state === 'connected',
    ).length;
    const failedCount = listeners.filter((item) => item.state === 'error').length;
    const connectionCount = listeners.reduce((total, item) => total + (item.clients ?? 0), 0);
    let state: 'ready' | 'starting' | 'error' | 'stopped' = 'stopped';
    if (runningCount > 0) state = 'ready';
    else if (listeners.some((item) => item.state === 'connecting')) state = 'starting';
    else if (failedCount > 0) state = 'error';
    return { state, runningCount, connectionCount, failedCount };
  } catch {
    return { ...empty, state: 'error' as const };
  }
}

function enhancementStatus({ enhancements }: Bootstrap) {
  const { known, packs } = enhancements.packs.overviewStatus();
  let installedCount = 0;
  let updateCount = 0;
  let activeCount = 0;
  let pausedCount = 0;
  for (const pack of packs) {
    const task = enhancementDownloadTask(enhancements.packs, pack.id);
    if (pack.installed) installedCount++;
    if (pack.updateAvailable) updateCount++;
    if (pack.paused || task?.status === 'paused') pausedCount++;
    else if (pack.preparing) activeCount++;
  }
  return { known, packs, installedCount, updateCount, activeCount, pausedCount };
}

function versionStatus(settings: Settings) {
  const actions = getUpdateActions();
  const update = getUpdateState();
  const task = actions.getDownloadTask?.();
  let state:
    | 'unchecked'
    | 'unavailable'
    | 'uptodate'
    | 'available'
    | 'downloading'
    | 'paused'
    | 'downloaded'
    | 'error' = actions.supported ? 'unchecked' : 'unavailable';
  if (task?.status === 'running') state = 'downloading';
  else if (task?.status === 'paused') state = 'paused';
  else if (task?.status === 'completed') state = 'downloaded';
  else if (task?.status === 'failed') state = 'error';
  else if (update?.hasUpdate) state = 'available';
  else if (update?.latest) state = 'uptodate';
  return {
    version: getHost().appVersion(),
    prerelease: settings.updateCheckPrerelease,
    latest: task?.version ?? update?.latest ?? null,
    state,
    progress: task?.progress?.percent ?? null,
  };
}

export async function overviewStatus(desktopClient: boolean) {
  const ctx = getAppContext();
  const boot = requireBootstrap();
  const settings = boot.userConfig.getSettings();
  const services = ctx.services;
  const source: Source = !ctx.account ? 'none' : ctx.accountIsStatic ? 'static' : 'live';
  const [capability, antiRecall, desktop, onebot] = await Promise.all([
    qqCapabilityStatus(ctx, boot, settings, source),
    antiRecallStatus(ctx, source),
    desktopServicesStatus(ctx, settings, desktopClient),
    oneBotStatus(ctx, settings, source),
  ]);
  if (ctx.services !== services) throw new Error('账号已切换，请重新读取总览。');
  return {
    capability,
    antiRecall,
    ai: aiStatus(boot),
    ...desktop,
    onebot,
    enhancements: enhancementStatus(boot),
    version: versionStatus(settings),
  };
}
