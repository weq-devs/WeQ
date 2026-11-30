/**
 * 设置 → MCP 服务器.
 *
 * 电脑上的 MCP 服务只监听 127.0.0.1。Remote 可调整服务开关和端口，
 * 不读取令牌或管理电脑上的 AI 客户端。
 *
 * 后端契约（bootstrap router）：
 *   - getMcpStatus        — { enabled, running, port, token(全量), host, url }
 *   - setMcpEnabled       — 开关（首次开启自动生成令牌）；可能因端口占用抛错
 *   - setMcpPort          — 改端口（运行中会重启）
 *   - regenerateMcpToken  — 重新生成令牌
 *   - getMcpClientConfig  — 可粘贴的客户端配置 JSON 片段
 *   - listMcpAgentTargets — 扫描本机已安装的 MCP 客户端（含安装状态）
 *   - installMcpToAgents  — 把 WeQ 写入选中的客户端（自动启用服务，不重复安装）
 *
 * 查询用 staleTime:0 + refetchOnMount:'always'，避免重开弹窗看到旧值。
 */

import { NumericText } from '../NumericText';
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import { usePageDraftConfirmation, usePageState } from '../PageSnapshots.shared';
import { allSelectionIdsSelected } from '../../lib/multiSelection';
import { pageValue } from '../../lib/pageSnapshots';
import {
  AlertCircle,
  Check,
  CheckCheck,
  ClipboardCopy,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Power,
  Link,
  RefreshCw,
  RotateCcw,
  Save,
  Square,
  UserRoundCheck,
} from 'lucide-react';
import { client, trpc } from '../../trpc/client';
import { IS_WEB } from '../../lib/target.shared';
import { useRemoteClient } from '../../lib/remoteClient';
import { useTabActive } from '../RetainedTabs.shared';
import { useMultiSelection } from '../../hooks/useMultiSelection';
import { useDialog } from '../Dialog.shared';
import { useToast } from '../Toast.shared';
import { SegmentedControl } from '../SegmentedControl';
import type { McpAccountPermission } from '../../../../main/desktop_services/mcp_grants';
import { Card, QueryError, Row, SectionHeader, Toggle } from './controls';
import '../../styles/settings-services.css';

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface AgentTarget {
  key: string;
  name: string;
  configPath: string;
  available: boolean;
  installed: boolean;
  upToDate: boolean;
  error?: string;
}

export function McpServerSection(): ReactElement {
  const remote = useRemoteClient();
  const active = useTabActive();
  const activity = useRef(active);
  activity.current = active;
  const copyTimer = useRef<number | null>(null);
  const showError = useDialog((s) => s.showError);
  const pushToast = useToast((s) => s.push);
  const utils = trpc.useUtils();

  const status = trpc.bootstrap.getMcpStatus.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const clientConfig = trpc.bootstrap.getMcpClientConfig.useQuery(undefined, {
    enabled: active && !remote,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  const setEnabled = trpc.bootstrap.setMcpEnabled.useMutation();
  const setPort = trpc.bootstrap.setMcpPort.useMutation();
  const regen = trpc.bootstrap.regenerateMcpToken.useMutation();
  const busy = setEnabled.isLoading || setPort.isLoading || regen.isLoading;

  const data = status.data;
  const agentTargets = trpc.bootstrap.listMcpAgentTargets.useQuery(undefined, {
    enabled: active && !remote,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const installToAgents = trpc.bootstrap.installMcpToAgents.useMutation();
  const token = data?.token ?? '';
  const [reveal, setReveal] = useState(false);
  useEffect(() => {
    if (!active) setReveal(false);
  }, [active]);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<'standard' | 'compact' | null>(null);
  const [copiedConfig, setCopiedConfig] = useState(false);
  const [portDraft, setPortDraft] = usePageState('mcp:port', '', pageValue.string, true);
  usePageDraftConfirmation(
    'mcp:port',
    status.data?.configuredPort == null ? undefined : String(status.data.configuredPort),
  );
  const previousPort = useRef<string | null>(null);
  const [selectedAgents, setSelectedAgents] = useState<Set<string>>(new Set());
  const hydratedAgents = useRef(false);

  /** 只展示本机确实存在的客户端，并按安装状态分组。 */
  const visibleTargets = useMemo(
    () => (agentTargets.data ?? []).filter((t) => t.available),
    [agentTargets.data],
  );
  const actionableAgentIds = useMemo(
    () => visibleTargets.filter((t) => !t.installed || !t.upToDate).map((t) => t.key),
    [visibleTargets],
  );
  const allAgentsSelected = allSelectionIdsSelected(actionableAgentIds, selectedAgents);

  // 首次扫描完成时默认勾选所有可安装 / 可更新的客户端；之后用户手动改选不覆盖。
  useEffect(() => {
    if (!agentTargets.data || hydratedAgents.current) return;
    hydratedAgents.current = true;
    setSelectedAgents(
      new Set(
        agentTargets.data
          .filter((t) => t.available && (!t.installed || !t.upToDate))
          .map((t) => t.key),
      ),
    );
  }, [agentTargets.data]);

  // 扫描结果变化后，把已不存在的勾选清掉（例如刚安装完已变成「已是最新」）。
  useEffect(() => {
    const actionableKeys = new Set(actionableAgentIds);
    setSelectedAgents((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (actionableKeys.has(key)) {
          next.add(key);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [actionableAgentIds]);

  // Sync the port input whenever the server reports a (possibly changed) port.
  useEffect(() => {
    if (data?.configuredPort == null) return;
    const previous = previousPort.current;
    const next = String(data.configuredPort);
    setPortDraft((draft) => (draft === (previous ?? '') ? next : draft));
    previousPort.current = next;
  }, [data?.configuredPort, setPortDraft]);
  useEffect(() => {
    if (!active) {
      setCopiedToken(false);
      setCopiedUrl(null);
      setCopiedConfig(false);
    }
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, [active]);

  const maskedToken = token ? '•'.repeat(Math.min(token.length, 48)) : '';

  async function copyText(text: string, onOk?: () => void): Promise<void> {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (!activity.current) return;
      onOk?.();
      pushToast({ tone: 'success', title: '已复制到剪贴板' });
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => {
        setCopiedToken(false);
        setCopiedUrl(null);
        setCopiedConfig(false);
        copyTimer.current = null;
      }, 1500);
    } catch (e) {
      showError('复制失败', errMsg(e));
    }
  }

  async function refreshMcpSettings(): Promise<void> {
    await Promise.all([
      status.refetch(),
      utils.bootstrap.getOverviewStatus.invalidate(),
      !remote ? clientConfig.refetch() : undefined,
      !remote ? agentTargets.refetch() : undefined,
      data?.sharedService && !IS_WEB ? utils.bootstrap.getMcpAccountGrants.invalidate() : undefined,
    ]);
  }

  async function onToggle(next: boolean): Promise<void> {
    try {
      const requested = data?.configuredPort;
      const result = await setEnabled.mutateAsync({ enabled: next });
      if (next && requested != null && result.port !== requested) {
        pushToast({
          tone: 'info',
          title: '端口已自动调整',
          message: `${requested} 被占用，MCP 服务器现监听 ${result.port}`,
        });
      }
    } catch (e) {
      showError(next ? '启动 MCP 服务器失败' : '停止 MCP 服务器失败', errMsg(e));
    } finally {
      await refreshMcpSettings();
    }
  }

  async function onSavePort(): Promise<void> {
    const port = Number(portDraft);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      showError('端口无效', '请输入 1–65535 之间的端口号。');
      return;
    }
    try {
      const result = await setPort.mutateAsync({ port });
      await refreshMcpSettings();
      if (result.port !== port) {
        pushToast({
          tone: 'info',
          title: `MCP 服务器已改用端口 ${result.port}`,
          summary: `端口 ${port} 已被占用`,
        });
      } else {
        pushToast({ tone: 'success', title: `MCP 服务器端口已更新为 ${port}` });
      }
    } catch (e) {
      showError('无法修改 MCP 服务器端口', errMsg(e));
      await refreshMcpSettings();
    }
  }

  async function onRegen(): Promise<void> {
    try {
      await regen.mutateAsync();
      pushToast({ tone: 'success', title: '令牌已重新生成' });
    } catch (e) {
      showError('重新生成令牌失败', errMsg(e));
    } finally {
      await refreshMcpSettings();
    }
  }

  async function onRescan(): Promise<void> {
    hydratedAgents.current = false;
    await agentTargets.refetch();
  }

  const agentsMulti = useMultiSelection({
    ids: actionableAgentIds,
    selected: selectedAgents,
    onChange: setSelectedAgents,
    disabled: installToAgents.isLoading,
  });

  function agentStatus(t: AgentTarget): { tone: 'ok' | 'stale' | 'new'; text: string } {
    if (t.installed && t.upToDate) return { tone: 'ok', text: '已是最新' };
    if (t.installed) return { tone: 'stale', text: '需更新' };
    return { tone: 'new', text: '可安装' };
  }

  async function onInstallAgents(): Promise<void> {
    const targets = [...selectedAgents];
    if (!targets.length) return;
    try {
      const result = await installToAgents.mutateAsync({ targets });

      const ok = result.results.filter((r) =>
        ['installed', 'updated', 'up-to-date'].includes(r.status),
      ).length;
      const errors = result.results.filter((r) => r.status === 'error');
      const skipped = result.results.filter((r) => r.status === 'skipped').length;
      if (errors.length) {
        showError(
          '部分客户端安装失败',
          errors.map((e) => `${e.name}：${e.message ?? '未知错误'}`).join('\n'),
        );
      } else if (result.results.length === 0) {
        pushToast({ tone: 'info', durationKind: 'success', title: '没有可安装的客户端' });
      } else {
        const parts: string[] = [];
        if (ok) parts.push(`${ok} 个成功`);
        if (skipped) parts.push(`${skipped} 个跳过`);
        pushToast({
          tone: errors.length ? 'error' : 'success',
          title: parts.length ? `安装完成（${parts.join('，')}）` : '安装完成',
          message: '重启 AI 客户端后即可在对话中调用 WeQ 工具。',
        });
      }
    } catch (e) {
      showError('安装到客户端失败', errMsg(e));
    } finally {
      await refreshMcpSettings();
    }
  }

  const enabled = data?.enabled ?? false;
  const running = data?.running ?? false;
  /** 已启用、但当前没有账号打开 —— 服务等下一个账号起来才监听。 */
  const waitingForAccount =
    enabled && !running && data?.accountOpen === false && !data.sharedService;
  const serviceAddress = data ? `${remote ? '电脑本机：' : ''}${data.url}` : '';

  return (
    <div className="weq-set weq-service-settings">
      <SectionHeader
        page="mcp"
        title="MCP 服务器"
        desc="支持 MCP 的 AI 客户端通过本机接口读取已授权账号的聊天数据。"
      />

      {/* Switch + live state */}
      <Card title="服务开关" icon={<Power size={15} strokeWidth={1.8} />}>
        {status.error ? (
          <QueryError
            message={`MCP 状态读取失败：${status.error.message}`}
            retryLabel="重新读取 MCP 状态"
            retrying={status.isFetching}
            onRetry={() => void status.refetch()}
          />
        ) : null}
        <Row
          settingId="mcp-enabled"
          label="启用 MCP 服务器"
          desc={
            remote
              ? '修改后在连接的电脑上生效。'
              : data && !token
                ? '首次启用会自动生成默认令牌。'
                : data?.sharedService
                  ? '整台电脑共用一个入口，各 MCP 会话独立选择账号。'
                  : '打开账号后开始监听。'
          }
          control={
            <Toggle
              checked={enabled}
              indeterminate={!data}
              disabled={busy || status.isLoading || !data}
              onChange={(next) => void onToggle(next)}
              label="启用 MCP 服务器"
            />
          }
        />
        <Row
          label={
            <span className="weq-set-mcp-state">
              <span className={`weq-set-mcp-dot${running ? ' is-on' : ''}`} aria-hidden />
              {!data
                ? status.isLoading
                  ? '正在读取服务状态…'
                  : '服务状态未知'
                : running
                  ? '运行中'
                  : enabled
                    ? waitingForAccount
                      ? '已启用（等待账号）'
                      : '已启用（未在监听）'
                    : '已停止'}
            </span>
          }
          desc={
            data
              ? !enabled || running || waitingForAccount
                ? serviceAddress
                : `${serviceAddress} · 服务未监听，可尝试关闭后重新开启`
              : '—'
          }
          control={
            <div className="weq-set-btn-group">
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                disabled={!data?.url}
                onClick={() => void copyText(data?.url ?? '', () => setCopiedUrl('standard'))}
              >
                {copiedUrl === 'standard' ? (
                  <Check size={13} className="weq-set-ok" />
                ) : (
                  <Copy size={13} />
                )}
                复制地址
              </button>
              {data?.sharedService && data.url ? (
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                  onClick={() =>
                    void copyText(`${data.url}/mcp/compact`, () => setCopiedUrl('compact'))
                  }
                >
                  {copiedUrl === 'compact' ? (
                    <Check size={13} className="weq-set-ok" />
                  ) : (
                    <Copy size={13} />
                  )}
                  复制精简地址
                </button>
              ) : null}
            </div>
          }
        />
      </Card>

      {data?.sharedService && !IS_WEB && (
        <McpAccountAccess active={active} hasDefaultToken={Boolean(token)} />
      )}

      {/* Connection details */}
      <Card
        settingId={remote ? undefined : 'mcp-connection'}
        title="连接信息"
        icon={<Link size={15} strokeWidth={1.8} />}
      >
        {!remote && clientConfig.error ? (
          <QueryError
            message={`MCP 客户端配置读取失败：${clientConfig.error.message}`}
            retryLabel="重新读取 MCP 客户端配置"
            retrying={clientConfig.isFetching}
            onRetry={() => void clientConfig.refetch()}
          />
        ) : null}
        <Row
          settingId="mcp-port"
          label="端口"
          desc="修改后会立即重启服务（若正在运行）。"
          control={
            <div className="weq-set-btn-group">
              <input
                className="weq-set-input weq-set-input-sm weq-number"
                value={portDraft}
                inputMode="numeric"
                spellCheck={false}
                disabled={busy || status.isLoading || !data}
                onChange={(e) => setPortDraft(e.target.value.replace(/[^0-9]/g, ''))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void onSavePort();
                }}
                aria-label="MCP 端口"
              />
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                disabled={busy || status.isLoading || !data}
                onClick={() => void onSavePort()}
              >
                <Save size={13} aria-hidden="true" />
                保存
              </button>
            </div>
          }
        />

        {remote ? (
          <p className="weq-set-note">令牌和账号授权请在电脑端管理。</p>
        ) : (
          <>
            <div className="weq-set-keyfield">
              <KeyRound size={15} strokeWidth={1.8} className="weq-set-keyfield-icon" aria-hidden />
              <code className="weq-set-keyval">
                {token
                  ? reveal
                    ? token
                    : maskedToken
                  : status.isLoading
                    ? '读取中…'
                    : status.error
                      ? '读取失败'
                      : '未生成'}
              </code>
              <div className="weq-set-keyfield-actions">
                <button
                  type="button"
                  className="weq-set-iconbtn"
                  title={reveal ? '隐藏' : '显示'}
                  aria-label={reveal ? '隐藏令牌' : '显示令牌'}
                  disabled={!token}
                  onClick={() => setReveal((v) => !v)}
                >
                  {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
                <button
                  type="button"
                  className="weq-set-iconbtn"
                  title="复制"
                  aria-label="复制令牌"
                  disabled={!token}
                  onClick={() => void copyText(token, () => setCopiedToken(true))}
                >
                  {copiedToken ? <Check size={15} className="weq-set-ok" /> : <Copy size={15} />}
                </button>
                {token && (
                  <button
                    type="button"
                    className="weq-set-iconbtn"
                    title="重新生成"
                    aria-label="重新生成令牌"
                    disabled={busy}
                    onClick={() => void onRegen()}
                  >
                    <RotateCcw size={15} />
                  </button>
                )}
              </div>
            </div>
            <p className="weq-set-note">
              访问令牌（Bearer Token）。客户端每次请求需在 <code>Authorization</code> 头携带它。
            </p>

            <div className="weq-set-actions">
              <button
                type="button"
                className="weq-set-btn"
                disabled={!token || !clientConfig.data || clientConfig.isFetching}
                onClick={() => void copyText(clientConfig.data ?? '', () => setCopiedConfig(true))}
              >
                {copiedConfig ? (
                  <Check size={14} className="weq-set-ok" />
                ) : (
                  <ClipboardCopy size={14} strokeWidth={1.8} />
                )}
                复制客户端配置
              </button>
            </div>
          </>
        )}
      </Card>

      {/* Install into local agents */}
      <Card
        settingId="mcp-install"
        title="安装到本机 AI 客户端"
        icon={<Download size={15} strokeWidth={1.8} />}
        action={
          !agentTargets.error && (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
              disabled={agentTargets.isFetching}
              onClick={() => void onRescan()}
            >
              <RefreshCw size={13} className={agentTargets.isFetching ? 'is-spin' : ''} />
              重新扫描
            </button>
          )
        }
      >
        <p className="weq-set-note">
          自动把当前地址与访问令牌写入所选客户端的 MCP 配置；若服务尚未启用会先自动开启。
          同一客户端只保留一个 <code>weq</code> 条目，不会重复安装。
        </p>

        {agentTargets.error ? (
          <QueryError
            message={`MCP 客户端扫描失败：${agentTargets.error.message}`}
            retryLabel="重新扫描 MCP 客户端"
            retrying={agentTargets.isFetching}
            onRetry={() => void onRescan()}
          />
        ) : null}
        {agentTargets.isLoading ? (
          <p className="weq-set-empty">正在扫描本机客户端…</p>
        ) : visibleTargets.length === 0 ? (
          agentTargets.error ? null : (
            <div className="weq-set-empty">
              <AlertCircle size={15} aria-hidden />
              <span>
                没找到本机已安装的 MCP 客户端。请先安装 Claude Code / Codex / Cursor / VS Code
                等，再回来扫描。
              </span>
            </div>
          )
        ) : (
          <div className="weq-set-agent-list" {...agentsMulti.rootProps}>
            {actionableAgentIds.length > 1 ? (
              <button
                type="button"
                className="weq-set-btn weq-set-btn-sm"
                disabled={installToAgents.isLoading}
                onClick={() =>
                  setSelectedAgents(allAgentsSelected ? new Set() : new Set(actionableAgentIds))
                }
              >
                {allAgentsSelected ? (
                  <Square size={13} aria-hidden />
                ) : (
                  <CheckCheck size={13} aria-hidden />
                )}
                {allAgentsSelected ? '取消全选' : '全选'}
              </button>
            ) : null}
            {visibleTargets.map((t) => {
              const actionable = !t.installed || !t.upToDate;
              const status = agentStatus(t);
              const checked = selectedAgents.has(t.key);
              return (
                <div
                  key={t.key}
                  className={`weq-set-agent-item${actionable ? ' is-actionable' : ''}${
                    checked ? ' is-on' : ''
                  }`}
                  role="checkbox"
                  aria-checked={actionable && checked}
                  {...agentsMulti.itemProps(t.key, !actionable)}
                >
                  <span className={`weq-set-agent-chk${checked ? ' is-on' : ''}`} aria-hidden>
                    {checked ? <Check size={12} /> : null}
                  </span>
                  <span className="weq-set-agent-main">
                    <span className="weq-set-agent-name" title={t.name}>
                      {t.name}
                    </span>
                    <code className="weq-set-agent-path" title={t.configPath}>
                      {t.configPath}
                    </code>
                  </span>
                  <span
                    className={`weq-set-agent-tag is-${status.tone}`}
                    title={
                      status.tone === 'stale' ? '地址或令牌已变化，可勾选后重新写入' : undefined
                    }
                  >
                    {status.text}
                  </span>
                  {t.error ? (
                    <span className="weq-set-agent-tag is-error" title={t.error}>
                      读取失败
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        <div className="weq-set-actions">
          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary"
            disabled={!selectedAgents.size || installToAgents.isLoading}
            onClick={() => void onInstallAgents()}
          >
            <Download size={14} strokeWidth={1.8} />
            {installToAgents.isLoading ? (
              '正在安装…'
            ) : (
              <NumericText>{`安装到已选客户端（${selectedAgents.size}）`}</NumericText>
            )}
          </button>
        </div>
      </Card>
    </div>
  );
}

interface CreatedMcpToken {
  id: string;
  label: string;
  token: string;
}

function McpAccountAccess({
  active,
  hasDefaultToken,
}: {
  active: boolean;
  hasDefaultToken: boolean;
}) {
  const access = trpc.bootstrap.getMcpAccountGrants.useQuery(undefined, { enabled: active });
  const accounts = access.data?.accounts;
  const acting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState('');
  const [createdTokens, setCreatedTokens] = useState<CreatedMcpToken[]>([]);
  const pageSession = useRef<AbortController | null>(null);
  const showError = useDialog((state) => state.showError);
  useEffect(() => {
    if (!active) {
      setCreatedTokens([]);
      return;
    }
    const session = new AbortController();
    pageSession.current = session;
    return () => session.abort();
  }, [active]);

  const createdById = new Map((active ? createdTokens : []).map((token) => [token.id, token]));
  const grants = new Map(access.data?.grants.map((grant) => [grant.id, grant]));
  // 创建成功即显示一次性令牌，账号授权列表刷新失败时也能复制。
  for (const { id, label } of createdById.values()) {
    if (!grants.has(id)) grants.set(id, { id, label, configIds: [], writeConfigIds: [] });
  }

  function dismissToken(id: string) {
    setCreatedTokens((tokens) => tokens.filter((token) => token.id !== id));
  }

  async function act(action: () => Promise<unknown>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    try {
      await action();
      await access.refetch();
    } catch (error) {
      showError('无法更新 MCP 授权', errMsg(error));
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  if (!hasDefaultToken && grants.size === 0 && !access.error) return null;

  return (
    <div className="weq-set-mcp-access">
      <Card
        title="令牌可访问的账号"
        icon={<UserRoundCheck size={15} strokeWidth={1.8} />}
        desc="为每个令牌设置各账号的权限。「读取和操作」还允许通过 MCP 发送消息和执行 QQ 在线操作。修改后，相关客户端需重新连接。"
      >
        {access.error ? (
          <QueryError
            message={`MCP 授权读取失败：${access.error.message}`}
            retryLabel="重新读取 MCP 授权"
            retrying={access.isFetching}
            onRetry={() => void access.refetch()}
          />
        ) : null}
        {Array.from(grants.values(), (grant) => {
          const created = createdById.get(grant.id);
          return (
            <Card
              key={grant.id}
              title={grant.label}
              action={
                !grant.primary ? (
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-sm"
                    data-danger="outline"
                    aria-label={`撤销令牌 ${grant.label}`}
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await client.bootstrap.revokeMcpAccountToken.mutate({ id: grant.id });
                        dismissToken(grant.id);
                      })
                    }
                  >
                    撤销令牌
                  </button>
                ) : null
              }
            >
              {created ? (
                <McpCreatedToken
                  created={created}
                  needsGrant={grant.configIds.length === 0}
                  hasAccounts={accounts === undefined ? undefined : accounts.length > 0}
                  onDismiss={() => dismissToken(grant.id)}
                />
              ) : null}
              {accounts?.map(({ configId, displayName, uin, static: isStatic }) => {
                const canRead = grant.configIds.includes(configId);
                const canOperate = !isStatic && grant.writeConfigIds?.includes(configId);
                const permission = !canRead ? 'none' : canOperate ? 'operate' : 'read';
                const accountDesc = `${uin}${isStatic ? ' · 静态备份' : ''}`;
                return (
                  <Row
                    key={configId}
                    label={displayName}
                    desc={accountDesc}
                    control={
                      <SegmentedControl<McpAccountPermission>
                        label={`${grant.label} · ${displayName}（${accountDesc}）权限`}
                        value={permission}
                        disabled={busy}
                        options={[
                          { value: 'none', label: '不授权' },
                          { value: 'read', label: '只读' },
                          { value: 'operate', label: '读取和操作', hidden: isStatic },
                        ]}
                        onChange={(nextPermission) => {
                          if (nextPermission === permission) return;
                          void act(() =>
                            client.bootstrap.setMcpAccountGrant.mutate({
                              id: grant.id,
                              configId,
                              permission: nextPermission,
                            }),
                          );
                        }}
                      />
                    }
                  />
                );
              })}
            </Card>
          );
        })}
        {hasDefaultToken && (
          <form
            className="weq-set-btn-group"
            onSubmit={(event) => {
              event.preventDefault();
              const name = label.trim();
              if (!name) return;
              const session = pageSession.current;
              void act(async () => {
                const created = await client.bootstrap.createMcpAccountToken.mutate({
                  label: name,
                });
                if (session && !session.signal.aborted) {
                  setCreatedTokens((tokens) => [...tokens, { ...created, label: name }]);
                }
                setLabel((value) => (value.trim() === name ? '' : value));
              });
            }}
          >
            <input
              aria-label="令牌名称"
              placeholder="令牌名称"
              maxLength={64}
              className="weq-set-input"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
            <button type="submit" className="weq-set-btn" disabled={busy || !label.trim()}>
              创建令牌
            </button>
          </form>
        )}
      </Card>
    </div>
  );
}

function McpCreatedToken({
  created,
  needsGrant,
  hasAccounts,
  onDismiss,
}: {
  created: CreatedMcpToken;
  needsGrant: boolean;
  hasAccounts: boolean | undefined;
  onDismiss: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [reveal, setReveal] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'error'>('idle');

  useEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' });
    panel.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (copyState !== 'copied') return;
    const timeout = window.setTimeout(() => setCopyState('idle'), 2000);
    return () => window.clearTimeout(timeout);
  }, [copyState]);

  async function copy() {
    if (copyState === 'copying') return;
    setCopyState('copying');
    try {
      await navigator.clipboard.writeText(created.token);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  }

  return (
    <div
      ref={panel}
      className="weq-set-mcp-created"
      role="group"
      aria-labelledby={titleId}
      tabIndex={-1}
    >
      <strong id={titleId} className="weq-set-card-title">
        {`「${created.label}」令牌已创建`}
      </strong>
      <p className="weq-set-note">收起提示或离开此页后，将无法再查看此令牌。请先复制保存。</p>
      <div className="weq-set-mcp-created-actions">
        <div className="weq-set-keyfield">
          <code className="weq-set-keyval" aria-hidden={!reveal}>
            {reveal ? created.token : '••••••••••••••••'}
          </code>
        </div>
        <div className="weq-set-btn-group">
          <button
            type="button"
            className="weq-set-btn weq-set-btn-sm"
            onClick={() => setReveal(!reveal)}
          >
            {reveal ? '隐藏令牌' : '显示令牌'}
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
            aria-disabled={copyState === 'copying'}
            onClick={() => void copy()}
          >
            {copyState === 'copying' ? '正在复制…' : copyState === 'copied' ? '已复制' : '复制令牌'}
          </button>
          <button type="button" className="weq-set-btn weq-set-btn-sm" onClick={onDismiss}>
            收起提示
          </button>
        </div>
      </div>
      <span className="sr-only" role="status">
        {copyState === 'copied' ? '令牌已复制' : ''}
      </span>
      {copyState === 'error' ? (
        <p className="weq-set-note" role="alert">
          复制失败，请重试，或点击「显示令牌」手动复制。
        </p>
      ) : null}
      {needsGrant && hasAccounts !== undefined ? (
        <p className="weq-set-note">
          {hasAccounts
            ? '请在下方设置此令牌的账号权限。'
            : '添加账号后，可在此为令牌设置访问权限。'}
        </p>
      ) : null}
    </div>
  );
}
