import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { LockKeyhole, Radio, X } from 'lucide-react';
import { useToolWindow } from '../hooks/useCompositionWindow';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import { IS_WEB } from '../lib/target.shared';
import { useTabPanelMotion } from '../hooks/useTabPanelMotion';
import { readWithRetry } from '../lib/autoRead';
import { RenderDocumentContext } from '../lib/renderDocument';
import {
  useCaptureWindow,
  type CaptureWindowRequest as WindowRequest,
} from '../state/captureWindow';
import { useAppLock } from '../state/lock';
import { client } from '../trpc/client';
import { lazyPanel } from '../lib/lazyPanel';
import { TabActivity } from './RetainedTabs';
import { Modal } from './Dialog';
import { PageShell } from './PageShell';
import { notificationContent, notificationSource } from '../lib/notificationNavigation.shared';
import { HoverTooltip } from './HoverTooltip';
import { QueryError } from './settings/controls';
import '../styles/capture-window.css';

const CapturePanel = lazyPanel<ComponentProps<typeof import('./CapturePanel').CapturePanel>>(
  () => import('./CapturePanel').then((module) => ({ default: module.CapturePanel })),
  'inline',
);
const UdpCapturePanel = lazyPanel<object>(
  () => import('./UdpCapturePanel').then((module) => ({ default: module.UdpCapturePanel })),
  'inline',
);

export function CaptureWindowRequest({
  source,
  uin,
  onRequested,
}: {
  source: string;
  uin: string;
  onRequested?: () => void;
}) {
  const initial = useRef({ source, uin, onRequested });
  useEffect(() => {
    useCaptureWindow.getState().open(initial.current.source, initial.current.uin);
    initial.current.onRequested?.();
  }, []);
  return null;
}

function CaptureWindowPanel({
  initialUin,
  initialTab,
  source,
  onClose,
}: {
  initialUin: string;
  initialTab?: 'tcp' | 'udp';
  source: string;
  onClose?: () => void;
}) {
  /** 两个抓包面板：TCP（QQNT / OIDB，按账号）与 UDP（按进程，不解析协议）。 */
  const [tab, setTab] = useState<'tcp' | 'udp'>(initialTab ?? 'tcp');
  const { panel: tabPanel } = useTabPanelMotion(tab);
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  const activity = useQQReadActivity(true, { onlineOnly: IS_WEB });
  const [accounts, setAccounts] = useState<
    Awaited<ReturnType<typeof client.wonderfulTools.overview.query>>
  >([]);
  const [loading, setLoading] = useState(activity.enabled);
  const [error, setError] = useState<string | null>(null);
  const enabled = useRef(activity.enabled);
  enabled.current = activity.enabled;
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);
  const refresh = useCallback(async () => {
    if (!mounted.current || !enabled.current) return;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    setError(null);
    try {
      const rows = await readWithRetry(
        () => client.wonderfulTools.overview.query(),
        request.signal,
      );
      if (!request.signal.aborted && mounted.current && enabled.current) setAccounts(rows);
    } catch (error) {
      if (!request.signal.aborted && mounted.current && enabled.current)
        setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!request.signal.aborted && mounted.current && enabled.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (activity.enabled) void refresh();
    else {
      controller.current?.abort();
      setLoading(false);
    }
    return () => controller.current?.abort();
  }, [activity.enabled, activity.revision, refresh]);
  return notificationContent(
    notificationSource(
      { kind: 'local', open: () => useCaptureWindow.getState().open(source, initialUin, tab) },
      '返回对应抓包面板',
      null,
    ),
    <div className="weq-capture-native">
      <header className="weq-capture-window-head">
        <Radio size={17} />
        <div className="weq-capture-window-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tcp'}
            className={`weq-capture-window-tab${tab === 'tcp' ? ' is-active' : ''}`}
            onClick={() => setTab('tcp')}
          >
            TCP / OIDB
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'udp'}
            className={`weq-capture-window-tab${tab === 'udp' ? ' is-active' : ''}`}
            onClick={() => setTab('udp')}
          >
            UDP
          </button>
        </div>
        {tab === 'tcp' && loading ? (
          <span className="weq-capture-window-status" role="status">
            读取中…
          </span>
        ) : null}
        {onClose ? (
          <button
            type="button"
            className="weq-set-iconbtn"
            title="关闭抓包窗口"
            aria-label="关闭抓包窗口"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        ) : null}
      </header>
      {error ? (
        <QueryError
          message={`QQ 账号读取失败：${error}`}
          onRetry={() => void refresh()}
          retryLabel="重新读取 QQ 账号"
          retrying={loading}
        />
      ) : null}
      <div ref={tabPanel} className="weq-capture-window-content">
        {tab === 'udp' ? (
          <UdpCapturePanel />
        ) : (
          <CapturePanel
            initialUin={initialUin}
            accounts={accounts.map((account) => ({
              uin: account.uin,
              name: account.userName,
              avatarUrl: account.avatarUrl,
              pid: account.pid,
            }))}
          />
        )}
      </div>
    </div>,
  );
}

function dismissRequest(request: WindowRequest) {
  const state = useCaptureWindow.getState();
  if (state.request === request) state.dismiss(request.source);
}

/** 独立于设置页挂载；请求的完整来源变化时，旧面板和会话一起释放。 */
export function CaptureWindowHost() {
  const request = useCaptureWindow((state) => state.request);
  const locked = useAppLock((state) => state.locked);
  const tool = useToolWindow({
    name: 'weq-capture',
    title: 'WeQ · QQNT 抓包',
    width: 1060,
    height: 780,
    bodyClass: 'weq-capture-window-body',
  });
  const { open, close } = tool;
  const opened = useRef<{ popup: Window; request: WindowRequest } | null>(null);
  const openRequest = useCallback(
    (current: WindowRequest) => {
      if (useAppLock.getState().locked) return;
      const popup = open();
      opened.current = popup ? { popup, request: current } : null;
    },
    [open],
  );
  useEffect(() => {
    if (request) openRequest(request);
    else {
      opened.current = null;
      close();
    }
  }, [request, openRequest, close]);
  useEffect(() => {
    const previous = opened.current;
    if (tool.popup || !previous?.popup.closed) return;
    opened.current = null;
    dismissRequest(previous.request);
  }, [tool.popup]);
  const dismiss = () => {
    if (request) dismissRequest(request);
  };
  const popup = tool.popup && !tool.popup.closed ? tool.popup : null;
  if (tool.fallback && request && !locked)
    return (
      <Modal width={360} centered onClose={dismiss} labelledBy="weq-capture-window-error-title">
        <PageShell
          title="无法打开 QQNT 抓包窗口"
          titleId="weq-capture-window-error-title"
          onClose={dismiss}
          closeLabel="关闭抓包窗口提示"
        >
          <div
            className="weq-capture-window-error"
            role="alert"
            aria-labelledby="weq-capture-window-error-title"
          >
            <button type="button" className="weq-set-btn" onClick={() => openRequest(request)}>
              重新打开
            </button>
          </div>
        </PageShell>
      </Modal>
    );
  return popup && request
    ? createPortal(
        <RenderDocumentContext.Provider value={popup.document}>
          <TabActivity active={!locked}>
            <div
              key={request.source}
              className="weq-capture-window-surface"
              hidden={locked}
              inert={locked}
            >
              <CaptureWindowPanel
                initialUin={request.uin}
                initialTab={request.tab}
                source={request.source}
                onClose={IS_WEB ? dismiss : undefined}
              />
              {!locked ? <HoverTooltip /> : null}
            </div>
          </TabActivity>
          {locked ? (
            <div className="weq-capture-window-locked" role="status">
              <LockKeyhole size={24} />
              <span>应用已锁定</span>
            </div>
          ) : null}
        </RenderDocumentContext.Provider>,
        popup.document.body,
      )
    : null;
}
