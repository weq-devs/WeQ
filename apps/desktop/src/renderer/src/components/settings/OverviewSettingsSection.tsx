import { useContext, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { formatDate, formatRelativeTime } from '@weq/time';
import {
  QQ_CAPABILITY_MODES,
  QQ_CAPABILITY_MODE_LABELS,
  type QqCapabilityMode,
} from '@weq/service/qq-capability-mode';
import { ArrowDownLeft, ArrowUpRight, Check, ChevronRight, Clock3 } from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../../shared/router';
import { trpc } from '../../trpc/client';
import { clientSurface } from '../../lib/clientSurface';
import { IS_WEB } from '../../lib/target.shared';
import { useTabActive } from '../RetainedTabs.shared';
import { NumericText } from '../NumericText';
import { QueryError, SectionHeader } from './controls';
import { SettingsNavigateContext } from './controls.shared';
import { SettingsResetContext } from './resetContext';
import { SETTINGS_PRESETS, type SettingsPresetId } from '../../../../shared/settings_presets';
import { SettingsPageIcon } from './pageIcons';
import { SETTINGS_PAGE_LABELS, type SettingsPageId } from './navigation';
import {
  antiRecallStateLabels,
  antiRecallRestartLabel,
} from '../../../../shared/anti_recall_status';
import '../../styles/settings-overview.css';

type Bootstrap = inferRouterOutputs<AppRouter>['bootstrap'];
type Status = Bootstrap['getOverviewStatus'];
type Runtime = Bootstrap['getOverviewStatistics']['runtime'];
type Tone = 'attention' | 'error';
type StatusDot = { label: string; filled: boolean };
type CardStatus = {
  page: SettingsPageId;
  label: string;
  value: string | ReactElement;
  detail?: string | ReactElement;
  dots?: StatusDot[];
  dotsLabel?: string;
  tone?: Tone;
  target?: SettingsPageId;
  settingId?: string;
};

const number = new Intl.NumberFormat('zh-CN');
const refreshing = {
  refetchInterval: 10000,
  refetchIntervalInBackground: false,
  refetchOnMount: 'always' as const,
  refetchOnWindowFocus: 'always' as const,
};
const recallLabels = {
  off: '已关闭',
  weq: '仅在 WeQ 中保留',
  proxy: 'QQ 代理拦截',
  database: '数据库拦截',
};
const presets = Object.keys(SETTINGS_PRESETS) as SettingsPresetId[];

function SettingsPresetCard({ active }: { active: boolean }) {
  const confirmation = useContext(SettingsResetContext);
  const match = trpc.settingsReset.presetMatch.useQuery(undefined, {
    enabled: active,
    refetchOnMount: 'always',
  });
  return (
    <section
      className="weq-overview-presets"
      aria-label="设置预设"
      aria-busy={match.isLoading}
      data-setting-id="overview-presets"
    >
      <h3>设置预设</h3>
      <div className="weq-overview-preset-options">
        {presets.map((id) => {
          const { label, description } = SETTINGS_PRESETS[id];
          const selected = id === match.data;
          return (
            <button
              key={id}
              type="button"
              className="weq-overview-tile weq-overview-preset"
              aria-pressed={selected}
              aria-disabled={selected || match.isLoading || !confirmation}
              onClick={() => {
                if (!selected && !match.isLoading) confirmation?.open({ preset: id });
              }}
            >
              <span className="weq-overview-preset-name">
                {label}
                {selected ? <Check size={15} aria-hidden /> : null}
              </span>
              <span className="weq-overview-detail">{description}</span>
            </button>
          );
        })}
      </div>
      {match.isError ? (
        <QueryError
          message="暂时无法确认当前预设"
          retryLabel="重新读取预设"
          retrying={match.isFetching}
          onRetry={() => void match.refetch()}
        />
      ) : null}
    </section>
  );
}

function duration(total: number) {
  const days = Math.floor(total / 86400);
  const time = [Math.floor(total / 3600) % 24, Math.floor(total / 60) % 60, total % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
  return days ? `${days} 天 ${time}` : time;
}

function Metric({
  icon,
  label,
  value,
  detail,
  description,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail: string;
  description?: string;
  onClick?: () => void;
}) {
  const contents = (
    <>
      <span className="weq-overview-label">
        {icon}
        {label}
        {onClick ? <ChevronRight className="weq-overview-chevron" size={16} aria-hidden /> : null}
      </span>
      <strong className="weq-overview-metric-value">
        <NumericText>{value}</NumericText>
      </strong>
      <span className="weq-overview-detail">
        <NumericText>{detail}</NumericText>
      </span>
    </>
  );
  return onClick ? (
    <button
      className="weq-overview-tile weq-overview-metric"
      type="button"
      title={description}
      onClick={onClick}
    >
      {contents}
    </button>
  ) : (
    <div className="weq-overview-tile weq-overview-metric" title={description}>
      {contents}
    </div>
  );
}

function RuntimeMetric({ runtime, sampledAt }: { runtime?: Runtime; sampledAt: number }) {
  const [elapsed, setElapsed] = useState({ sampledAt, seconds: 0 });
  useEffect(() => {
    if (!runtime?.counting) return;
    const start = performance.now();
    const timer = window.setInterval(() => {
      setElapsed({ sampledAt, seconds: Math.floor((performance.now() - start) / 1000) });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [runtime?.counting, sampledAt]);
  const seconds = runtime?.counting && elapsed.sampledAt === sampledAt ? elapsed.seconds : 0;
  return (
    <Metric
      icon={<Clock3 size={16} aria-hidden />}
      label="累计运行"
      value={runtime ? duration(runtime.totalSeconds + seconds) : '—'}
      detail={runtime?.startedAt ? `自 ${formatDate(runtime.startedAt)} 开始统计` : '本机 WeQ'}
    />
  );
}

function emptyCard(page: SettingsPageId, label: string): CardStatus {
  return { page, label, value: '—' };
}

function cardStatuses(
  data: Status | undefined,
  mode: QqCapabilityMode | undefined,
  hasFeedbackDraft: boolean,
): CardStatus[] {
  const capability = emptyCard('account', '能力档位');
  const recall = emptyCard('anti-recall', '防撤回');
  const ai = emptyCard('agentlab', 'AI 功能');
  const remote = emptyCard('remote', SETTINGS_PAGE_LABELS.remote);
  const mcp = emptyCard('mcp', 'MCP');
  const oneBot = emptyCard('onebot', 'OneBot');
  const packs = emptyCard('enhancement-packs', '增强包');
  const version = emptyCard('version', '版本与更新');
  const feedback: CardStatus = {
    page: 'feedback',
    label: '反馈',
    value: hasFeedbackDraft ? '继续编辑草稿' : '提交问题或建议',
    detail: '可附运行环境与日志',
  };
  const cards = [capability, recall, ai, remote, mcp, oneBot, packs, version, feedback];
  if (mode) {
    capability.value = QQ_CAPABILITY_MODE_LABELS[mode];
    capability.dots = QQ_CAPABILITY_MODES.map((option) => ({
      label: QQ_CAPABILITY_MODE_LABELS[option],
      filled: mode === option,
    }));
    const current = data?.capability;
    if (current?.mode !== mode) {
      capability.detail = '正在确认模式是否生效…';
      capability.tone = 'attention';
    } else if (current.source === 'none') capability.detail = '尚未打开 QQ 账号';
    else if (current.source === 'static') capability.detail = '当前数据源为离线快照';
    else if (current.pending) {
      capability.detail = {
        login: '等待登录 QQ',
        credentials: '需要配置登录凭据',
        authorization: '等待 QQ 读取授权',
        proxy: '等待 QQ 连接代理',
      }[current.pending];
      capability.tone = 'attention';
    } else if (mode === 'complete' && current.proxyConnected) capability.detail = 'QQ 代理已连接';
    else if (current.onlineReady) capability.detail = '在线能力就绪';
    else capability.detail = mode === 'read-only' ? '浏览、搜索与导出' : '读取本机 QQ 的更新';
  }
  if (!data) return cards;

  const protection = data.antiRecall;
  recall.value = recallLabels[protection.method];
  recall.dots = Object.entries(recallLabels).map(([method, label]) => ({
    label,
    filled: method === protection.method,
  }));
  const scope = protection.scope === 'all' ? '全部会话' : `指定 ${protection.selectedCount} 个会话`;
  const recallDetail =
    protection.state === 'account-required'
      ? '打开 QQ 账号后生效'
      : protection.state === 'installed' || protection.state === 'weq'
        ? scope
        : antiRecallStateLabels[protection.state];
  recall.detail = [
    recallDetail,
    protection.residual && protection.state !== 'residual' && antiRecallStateLabels.residual,
    protection.restartSuggested && antiRecallRestartLabel,
  ]
    .filter(Boolean)
    .join(' · ');
  if (protection.state === 'error') recall.tone = 'error';
  else if (
    protection.restartSuggested ||
    protection.residual ||
    ['waiting-proxy', 'no-conversations', 'missing', 'partial', 'mismatch'].includes(
      protection.state,
    )
  )
    recall.tone = 'attention';

  ai.dots = [
    { label: '推荐回复', filled: data.ai.enabled.replySuggestions },
    { label: '意图感知', filled: data.ai.enabled.intentSense },
    { label: '互动画像', filled: data.ai.enabled.interactionProfile },
  ];
  const enabled = ai.dots.filter((dot) => dot.filled).map((dot) => dot.label);
  ai.value = `已开启 ${enabled.length} / ${ai.dots.length} 项`;
  ai.detail = enabled.join('、') || ai.dots.map((dot) => dot.label).join('、');
  if (data.ai.missing) {
    ai.target = data.ai.missing;
    ai.settingId = data.ai.missingSettingId ?? undefined;
    ai.detail = {
      'reply-suggestions': '推荐回复待选模型',
      'intent-sense': '意图感知待选模型',
      'interaction-profile': '互动画像待选模型',
    }[ai.target];
    ai.tone = 'attention';
    ai.dotsLabel = `已开启 ${enabled.join('、')}`;
  }

  const phone = data.remote;
  remote.value = {
    unavailable: IS_WEB ? '请在电脑端查看' : '当前宿主不可用',
    off: '连接已关闭',
    ready: phone.pairedCount ? `已配对 ${phone.pairedCount} 台` : '等待配对',
    starting: '正在启动',
    error: '连接失败',
  }[phone.state];
  if (phone.pendingCount) {
    remote.detail = `${phone.pendingCount} 台设备待确认`;
    remote.tone = 'attention';
  } else if (phone.lastSeenAt) remote.detail = `最近访问 ${formatRelativeTime(phone.lastSeenAt)}`;
  if (phone.state === 'error') remote.tone = 'error';

  mcp.value = {
    off: '已关闭',
    listening: '监听中',
    'account-required': '等待打开 QQ 账号',
    error: '未能启动',
    unavailable: '当前宿主不可用',
  }[data.mcp.state];
  if (data.mcp.state === 'listening' && data.mcp.port) mcp.detail = `端口 ${data.mcp.port}`;
  if (data.mcp.state === 'error') mcp.tone = 'error';

  const bot = data.onebot;
  oneBot.value = {
    'account-required': '等待打开 QQ 账号',
    unconfigured: '未配置',
    ready: `${bot.runningCount} 个端点运行中`,
    starting: '正在启动',
    stopped: '未运行',
    error: '服务未就绪',
  }[bot.state];
  if (bot.failedCount) {
    oneBot.detail = `${bot.failedCount} 个端点连接异常`;
    oneBot.tone = 'attention';
  } else if (bot.state === 'ready') oneBot.detail = `${bot.connectionCount} 个客户端连接`;
  if (bot.state === 'error') oneBot.tone = 'error';

  const enhancement = data.enhancements;
  packs.value = '状态暂不可用';
  if (enhancement.known) {
    packs.value = `已安装 ${enhancement.installedCount} / ${enhancement.packs.length} 个`;
    packs.dots = enhancement.packs.map(({ name, installed }) => ({
      label: name,
      filled: installed,
    }));
    const installed = packs.dots.filter((dot) => dot.filled).map((dot) => dot.label);
    if (installed.length) packs.dotsLabel = `已安装 ${installed.join('、')}`;
  }
  if (enhancement.activeCount) packs.detail = `${enhancement.activeCount} 个正在处理`;
  else if (enhancement.pausedCount) packs.detail = `${enhancement.pausedCount} 个等待继续`;
  else if (enhancement.updateCount) packs.detail = `${enhancement.updateCount} 个可更新`;
  if (enhancement.pausedCount || enhancement.updateCount) packs.tone = 'attention';

  const app = data.version;
  if (app.version) {
    version.value = (
      <span className="weq-number weq-number-inherit">v{app.version.replace(/^v/, '')}</span>
    );
  }
  const update = {
    unchecked: '',
    unavailable: '',
    uptodate: '已是最新',
    available: '发现新版本',
    downloading: app.progress === null ? '下载中' : `下载中 ${Math.round(app.progress)}%`,
    paused: '下载已暂停',
    downloaded: '待重启安装',
    error: '更新失败',
  }[app.state];
  const channel = app.prerelease ? '测试版通道' : '正式版通道';
  version.detail =
    app.state === 'available' && app.latest ? (
      <>
        {channel} · 发现{' '}
        <span className="weq-number weq-number-inherit">v{app.latest.replace(/^v/, '')}</span>
      </>
    ) : (
      [channel, update].filter(Boolean).join(' · ')
    );
  if (app.state === 'error') version.tone = 'error';
  if (['available', 'paused', 'downloaded'].includes(app.state)) version.tone = 'attention';
  return cards;
}

export function OverviewSettingsSection({
  hasFeedbackDraft = false,
}: {
  hasFeedbackDraft?: boolean;
}) {
  const active = useTabActive();
  const navigate = useContext(SettingsNavigateContext);
  const utils = trpc.useUtils();
  const options = { ...refreshing, enabled: active };
  const statistics = trpc.bootstrap.getOverviewStatistics.useQuery(undefined, options);
  const usage = trpc.bootstrap.getApiUsageSummary.useQuery(undefined, options);
  const status = trpc.bootstrap.getOverviewStatus.useQuery(undefined, options);
  trpc.settings.antiRecall.getStatus.useQuery(undefined, {
    enabled: active,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    onSuccess: () => void utils.bootstrap.getOverviewStatus.invalidate(),
  });
  const capability = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: active,
    refetchOnMount: 'always',
    select: (settings) => settings.qqCapabilityMode,
  });
  trpc.bootstrap.onOverviewMessagesChanged.useSubscription(undefined, {
    enabled: active,
    onData: async () => {
      await utils.bootstrap.getOverviewStatistics.cancel();
      await utils.bootstrap.getOverviewStatistics.invalidate();
    },
  });
  const messages = statistics.data?.messages;
  const api = usage.data;
  const mode = capability.data ?? status.data?.capability.mode;
  const standalone = clientSurface() === 'standalone-web';
  const cards = cardStatuses(status.data, mode, hasFeedbackDraft).filter(
    ({ page }) => !standalone || page !== 'remote',
  );
  const failed = [statistics, usage, status].filter((query) => query.isError);
  const messagesUnavailable = statistics.data ? '打开 QQ 数据源后查看' : '当前 QQ 数据源';
  const messageStart = messages?.startedAt
    ? `自 ${formatDate(messages.startedAt)} 开始统计`
    : undefined;

  return (
    <div className="weq-set weq-overview">
      <SectionHeader title="总览" page="overview" pageReset={false} />
      {failed.length ? (
        <QueryError
          message="部分总览数据暂时无法读取"
          retryLabel="重新读取总览数据"
          retrying={failed.some((query) => query.isFetching)}
          onRetry={() => void Promise.all(failed.map((query) => query.refetch()))}
        />
      ) : null}
      <section
        className="weq-overview-metrics"
        aria-label="使用统计"
        data-setting-id="overview-statistics"
      >
        <RuntimeMetric runtime={statistics.data?.runtime} sampledAt={statistics.dataUpdatedAt} />
        <Metric
          icon={<ArrowDownLeft size={16} aria-hidden />}
          label="接收消息"
          value={messages ? `${number.format(messages.received)} 条` : '—'}
          detail={
            messages ? `近 24 小时 +${number.format(messages.received24h)}` : messagesUnavailable
          }
          description={
            [
              messageStart,
              messages?.lastReceivedAt
                ? `最近接收 ${formatRelativeTime(messages.lastReceivedAt)}`
                : undefined,
            ]
              .filter(Boolean)
              .join(' · ') || undefined
          }
        />
        <Metric
          icon={<ArrowUpRight size={16} aria-hidden />}
          label="发送消息"
          value={messages ? `${number.format(messages.sent)} 条` : '—'}
          detail={messages ? `近 24 小时 +${number.format(messages.sent24h)}` : messagesUnavailable}
          description={messageStart}
        />
        <Metric
          icon={<SettingsPageIcon page="model-usage" />}
          label="API 用量"
          value={
            !api
              ? '—'
              : api.totalCalls > 0 && api.totalCalls === api.unknownCalls
                ? '用量未知'
                : `${number.format(api.totalTokens)} token`
          }
          detail={
            !api
              ? '应用全局'
              : api.recentCalls > 0 && api.recentCalls === api.recentUnknownCalls
                ? '近 24 小时用量未知'
                : `近 24 小时 +${number.format(api.recentTokens)} token`
          }
          onClick={
            navigate
              ? () => navigate('model-usage', undefined, { apiUsagePeriod: '24h' })
              : undefined
          }
        />
      </section>
      <SettingsPresetCard active={active} />
      <section className="weq-overview-cards" aria-label="功能状态">
        {cards.map(({ page, label, value, detail, dots, dotsLabel, tone, target, settingId }) => (
          <button
            key={page}
            className="weq-overview-tile weq-overview-card"
            type="button"
            onClick={() => navigate?.(target ?? page, settingId)}
            disabled={!navigate}
            data-tone={tone}
          >
            <span className="weq-overview-label">
              <span className="weq-overview-icon">
                <SettingsPageIcon page={page} />
              </span>
              {label}
              <ChevronRight className="weq-overview-chevron" size={16} aria-hidden />
            </span>
            <span className="weq-overview-card-content">
              <span className="weq-overview-card-summary">
                <strong className="weq-overview-card-value">
                  {typeof value === 'string' ? <NumericText>{value}</NumericText> : value}
                </strong>
                {dots?.length ? (
                  <span
                    className="weq-overview-dots"
                    role={dotsLabel ? 'img' : undefined}
                    aria-label={dotsLabel}
                    aria-hidden={dotsLabel ? undefined : true}
                  >
                    {dots.map(({ label, filled }) => (
                      <span key={label} title={label} data-filled={filled || undefined} />
                    ))}
                  </span>
                ) : null}
              </span>
              {detail ? (
                <span className="weq-overview-detail">
                  {typeof detail === 'string' ? <NumericText>{detail}</NumericText> : detail}
                </span>
              ) : null}
            </span>
          </button>
        ))}
      </section>
    </div>
  );
}
