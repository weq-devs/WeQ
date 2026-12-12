import { acknowledgeForwardTask } from '../../state/backgroundTasks';
import { EmptyState } from '../EmptyState';
import { eventTimeFormatter } from '@weq/time';
import { CompositionButton } from './CompositionButton';
import { LoadingIndicator } from '../LoadingIndicator';
import { useTabPanelMotion } from '../../hooks/useTabPanelMotion';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  Download,
  FilePlus2,
  FolderPlus,
  Forward,
  ListPlus,
  RefreshCw,
  Share2,
  Trash2,
  X,
  ExternalLink,
  Loader2,
  Minus,
  Square,
  Copy as RestoreWindow,
  Layers,
} from 'lucide-react';
import { client, trpc } from '../../trpc/client';
import { resolveDraftSave } from '../../lib/draftPersistence';
import { IS_ELECTRON } from '../../lib/target.shared';
import { RenderDocumentContext } from '../../lib/renderDocument';
import { useAppLock } from '../../state/lock';
import { copyTextToClipboard } from '../../im-template/template/clipboard';
import type { Message } from '../../im-template/template/types';
import { MergeForwardComposer } from './MergeForwardComposer';
import { runMergeForwardTask, type SendMergeForward } from './mergeForwardTask';
import { MergeForwardTargets } from './MergeForwardTargets';
import { SequentialForwardDialog } from '../SequentialForwardDialog';
import { Modal } from '../Dialog';
import { useDialog } from '../Dialog.shared';
import { useToast } from '../Toast.shared';
import { NotificationSourceProvider } from '../../lib/notificationNavigation';
import { notificationSource } from '../../lib/notificationNavigation.shared';
import { useExportSavePolicy } from '../../hooks/useExportSavePolicy';
import { ServerSavePrompt } from '../ServerSavePrompt';
import { HoverTooltip } from '../HoverTooltip';
import { TOOL_WINDOW_DISPOSE } from '../../../../shared/tool_window_close';
import { useToolWindowCloseRequest } from '../../hooks/useCompositionWindow';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { WorkspacePage } from '../WorkspacePages';
import {
  backupComposition,
  acknowledgeCompositionBackup,
  readCompositionBackups,
} from './workspaceRecovery';
import {
  coerceDraft,
  createEmptyDraft,
  draftTitle,
  mfId,
  validateDraft,
  segHasContent,
  isNestedContent,
  senderAvatarUrl,
  type MfDraft,
  type MfTarget,
} from './model';
import type { MfPerson } from './SenderPicker';
import {
  appendCompositionNodes,
  compositionMessages,
  compositionText,
  COMPOSITION_DRAG_TYPE,
  compositionRecords,
  insertCompositionEntry,
  compositionInsertionError,
  readCompositionEntries,
  sameDraftContent,
  type CompositionBinding,
  type CompositionRequest,
} from './workspaceModel';
import '../../styles/composition-workspace.css';

type ArchiveKind = 'material' | 'history';
interface SendRequest {
  draft: MfDraft;
  mode: 'merged' | 'sequential';
}

export function CompositionWorkspace(props: Parameters<typeof CompositionWorkspaceBody>[0]) {
  return (
    <NotificationSourceProvider
      source={notificationSource({ kind: 'app', target: { kind: 'composition' } })}
    >
      <CompositionWorkspaceBody {...props} />
    </NotificationSourceProvider>
  );
}

function CompositionWorkspaceBody({
  popup,
  fallback,
  materialTabRequest = 0,
  onClose,
  onPopOut,
  self,
  targets,
  sendAvailable,
  incoming,
  onRequestsHandled,
  onForward,
  onSend,
  onOpenTarget,
}: {
  popup: Window | null;
  fallback: boolean;
  materialTabRequest?: number;
  onClose: () => void;
  onPopOut: () => void;
  self: MfPerson;
  targets: MfTarget[];
  sendAvailable: boolean;
  incoming?: readonly CompositionRequest[];
  onRequestsHandled?: (ids: string[]) => void;
  onForward: SendMergeForward;
  onSend: (
    message: Message,
    target: MfTarget,
    signal: AbortSignal,
    binding: CompositionBinding,
  ) => Promise<void>;
  onOpenTarget: (target: MfTarget) => void;
}) {
  const mobile = useMobileWebLayout();
  const exportSave = useExportSavePolicy();
  const exportingComposition = useRef(false);
  const locked = useAppLock((state) => state.locked);
  const visible = Boolean(popup || fallback) && !locked;
  useEffect(() => {
    if (locked && (popup || fallback)) onClose();
  }, [locked, popup, fallback, onClose]);
  const ownerDocument = popup?.document ?? document;
  const NodeClass = ownerDocument.defaultView?.Node ?? Node;
  const ElementClass = ownerDocument.defaultView?.Element ?? Element;
  const config = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: visible,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  const latestConfig = useRef(config.data);
  latestConfig.current = config.data;
  const [binding, setBinding] = useState<CompositionBinding | null>(null);
  useEffect(() => {
    if (
      visible &&
      !binding &&
      !config.isFetching &&
      config.data?.uin === self.uin &&
      config.data.configId
    )
      setBinding({ expectedAccountUin: self.uin, expectedAccountConfigId: config.data.configId });
  }, [visible, binding, config.data, config.isFetching, self.uin]);
  const bound = binding ?? { expectedAccountUin: self.uin, expectedAccountConfigId: '' };
  const [tab, setTab] = useState<{ kind: ArchiveKind; request: number }>({
    kind: 'history',
    request: 0,
  });
  const kind = tab.request === materialTabRequest ? tab.kind : 'material';
  const { panel: entriesPanel } = useTabPanelMotion(kind);
  const entries = trpc.mergeForward.archiveList.useQuery(
    { ...bound, kind },
    { enabled: visible && Boolean(binding), refetchOnWindowFocus: false },
  );
  const saved = trpc.mergeForward.workspaceDrafts.useQuery(bound, {
    enabled: visible && Boolean(binding),
    refetchOnWindowFocus: false,
  });
  const history = trpc.mergeForward.archiveList.useQuery(
    { ...bound, kind: 'history' },
    { enabled: visible && Boolean(binding), refetchOnWindowFocus: false },
  );
  const [draft, setDraft] = useState<MfDraft>(createEmptyDraft);
  const [progress, setProgress] = useState<MfDraft | null>(null);
  const progressRef = useRef<MfDraft | null>(null);
  const working = progress ?? draft;
  const latestWorking = useRef(working);
  latestWorking.current = working;
  const sharedVersions = useRef(new Map<string, string | null>());
  const [recoveries, setRecoveries] = useState<MfDraft[]>([]);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!IS_ELECTRON || !window.electron) return;
    return window.electron.ipcRenderer.on('composition:state', (_event, value: unknown) => {
      if (
        value &&
        typeof value === 'object' &&
        'maximized' in value &&
        typeof value.maximized === 'boolean'
      )
        setMaximized(value.maximized);
    });
  }, []);
  const [dirty, setDirty] = useState(false);
  const [persisted, setPersisted] = useState(false);
  const [editorVersion, setEditorVersion] = useState(0);
  const [dragged, setDragged] = useState<{ id: string; kind: ArchiveKind } | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const [send, setSend] = useState<SendRequest | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const accepted = useRef(new Set<string>());
  const seenRequests = useRef(new Set<string>());
  const serial = useRef(Promise.resolve());
  const version = useRef(0);
  const dirtyRef = useRef(false);
  useEffect(() => {
    const working = latestWorking.current;
    for (const [id, revision] of Object.entries(saved.data?.versions ?? {}))
      if (id !== working.id || !dirtyRef.current) sharedVersions.current.set(id, revision);
    if (!dirtyRef.current) {
      const remote = saved.data?.current.find((entry) => entry.id === working.id);
      // 只比用户内容：保存回执里的 updatedAt / version 由服务端盖章，拿它们比较会让
      // 每次自动保存都被当成「别的端改了」，重挂载编辑器把正在输入的文本清掉。
      // 两侧都过 coerceDraft —— 归一化后的键顺序一致，否则同样的内容也会比出差异。
      try {
        const normalized = remote ? coerceDraft(remote) : null;
        if (normalized && !sameDraftContent(normalized, coerceDraft(working))) {
          setDraft(normalized);
          setEditorVersion((value) => value + 1);
        }
      } catch {
        /* 坏记录交给列表读取边界逐项反馈，不在这里重挂载编辑器 */
      }
    }
  }, [saved.data]);
  const disposing = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const pushToast = useToast((state) => state.push);
  const onProgress = useCallback((value: MfDraft | null) => {
    if (value || progressRef.current) {
      dirtyRef.current = true;
      version.current += 1;
      setDirty(true);
    }
    progressRef.current = value;
    setProgress(value);
  }, []);
  useEffect(() => {
    if (!visible && progressRef.current) {
      setDraft(progressRef.current);
      progressRef.current = null;
      setProgress(null);
    }
  }, [visible]);
  useEffect(() => {
    if (!binding) return;
    try {
      const result = readCompositionBackups(binding);
      setRecoveries(result.drafts);
      if (result.damaged) setError(`${result.damaged} 份本机草稿备份损坏，原备份已保留`);
    } catch (cause) {
      setError(`无法读取本机草稿备份：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }, [binding]);
  useLayoutEffect(() => {
    if (!dirty || !binding) return;
    try {
      backupComposition(binding, working);
    } catch (cause) {
      setError(`本机草稿备份不可用：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }, [binding, dirty, working]);
  const change = (next: MfDraft) => {
    dirtyRef.current = true;
    version.current += 1;
    setDraft({ ...next, updatedAt: Math.floor(Date.now() / 1000) });
    setDirty(true);
    setError('');
  };
  useEffect(() => {
    const handled: string[] = [];
    for (const request of incoming ?? []) {
      if (seenRequests.current.has(request.id)) continue;
      seenRequests.current.add(request.id);
      handled.push(request.id);
      if (request.pending) {
        setStatus('正在读取所选消息…');
        continue;
      }
      if (request.error) {
        setError(request.error);
        continue;
      }
      try {
        const prepared = appendCompositionNodes(createEmptyDraft(), request.draft.nodes).nodes;
        setError('');
        setStatus(`已添加 ${prepared.length} 条消息`);
        dirtyRef.current = true;
        version.current += 1;
        setDraft((current) => ({
          ...current,
          nodes: [...current.nodes, ...prepared],
          updatedAt: Math.floor(Date.now() / 1000),
        }));
        setDirty(true);
      } catch (cause) {
        setError(`未添加损坏内容：${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    if (handled.length) onRequestsHandled?.(handled);
  }, [incoming, onRequestsHandled]);

  const persist = async (snapshot: MfDraft, identity: CompositionBinding) => {
    const revision = version.current;
    const job = serial.current
      .catch(() => {})
      .then(async () => {
        const result = await resolveDraftSave(
          `composition:${snapshot.id}`,
          snapshot,
          sharedVersions.current.get(snapshot.id) ?? null,
          (expectedVersion) =>
            client.mergeForward.workspaceSave.mutate({
              ...identity,
              draft: snapshot,
              expectedVersion,
            }),
        );
        sharedVersions.current.set(snapshot.id, result.current.version);
        if (!result.local && revision === version.current) {
          const remote = result.current.value;
          const parsed = readCompositionEntries(remote === null ? [] : [remote]);
          if (parsed.rejected.length) throw new Error(parsed.rejected[0]!.error);
          setDraft(parsed.drafts[0] ?? createEmptyDraft());
          setEditorVersion((value) => value + 1);
        }
      });
    serial.current = job;
    await job;
    if (revision === version.current) {
      try {
        acknowledgeCompositionBackup(identity, snapshot);
        setRecoveries(readCompositionBackups(identity).drafts);
      } catch (cause) {
        setError(
          `记录已保存，但本机备份未清理：${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
      dirtyRef.current = false;
      setDirty(false);
      setPersisted(true);
      setStatus('已自动保存');
    }
    void saved.refetch();
  };
  const persistRef = useRef(persist);
  persistRef.current = persist;
  useEffect(() => {
    if (!dirty || !binding) return;
    const revision = version.current;
    const timer = window.setTimeout(() => {
      if (!dirtyRef.current || revision !== version.current) return;
      void persistRef.current(structuredClone(working), binding).catch((cause) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(`记录未保存：${message}`);
        pushToast({ tone: 'error', title: '合成记录未保存', detail: message });
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [working, dirty, binding, pushToast]);
  useEffect(() => {
    if (!popup) return;
    disposing.current = false;
    const guard = (event: BeforeUnloadEvent) => {
      if (disposing.current || !dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    popup.addEventListener('beforeunload', guard);
    const dispose = () => {
      disposing.current = true;
    };
    popup.addEventListener(TOOL_WINDOW_DISPOSE, dispose);
    return () => {
      popup.removeEventListener('beforeunload', guard);
      popup.removeEventListener(TOOL_WINDOW_DISPOSE, dispose);
    };
  }, [popup]);

  const perform = async (action: () => Promise<void>) => {
    if (busy) return false;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await action();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const archive = async (value = working) => {
    if (!binding) throw new Error('正在核对合成窗口账号');
    if (!value.nodes.some((node) => node.segs.some(segHasContent)))
      throw new Error('没有可保存的消息内容');
    const result = await client.mergeForward.archiveAppend.mutate({
      ...binding,
      kind: 'material',
      draft: value,
    });
    if (kind === 'material') await entries.refetch();
    setStatus('素材已保存');
    return coerceDraft(result);
  };
  const replace = async (value: MfDraft, duplicate = false) => {
    if (!binding) return;
    if (dirty) await persist(structuredClone(working), binding);
    if (dirtyRef.current) throw new Error('内容仍在更新，请稍后再切换记录');
    progressRef.current = null;
    setProgress(null);
    setEditorVersion((current) => current + 1);
    const next = duplicate
      ? { ...structuredClone(value), id: mfId('draft'), createdAt: Math.floor(Date.now() / 1000) }
      : structuredClone(value);
    if (next.title || next.nodes.length) change(next);
    else {
      setDraft(next);
      dirtyRef.current = false;
      setDirty(false);
    }
    setPersisted(false);
    setTab({ kind: 'history', request: materialTabRequest });
  };
  const copy = async (value: MfDraft) => {
    if (!(await copyTextToClipboard(compositionText(value), ownerDocument)))
      throw new Error('剪贴板不可用');
    setStatus('已复制文本');
  };
  const download = async (value: MfDraft) => {
    if (!binding || exportingComposition.current) return;
    exportingComposition.current = true;
    try {
      const snapshot = structuredClone(value);
      const policy = await exportSave.prepareSave(undefined, {
        kind: 'bundle',
        name: value.title || draftTitle(value.nodes),
      });
      if (!policy || !exportSave.isCurrent()) return;
      const result = await client.mergeForward.exportWorkspace.mutate({
        ...binding,
        draft: snapshot,
        savePolicy: policy,
      });
      if (!result.canceled) setStatus('合成记录导出已加入任务列表');
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '合成记录导出失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      exportingComposition.current = false;
    }
  };
  const requestSend = async (value: MfDraft, mode: SendRequest['mode']) => {
    const problem = validateDraft(value);
    if (problem) throw new Error(problem);
    if (binding && value.id === working.id) await persist(structuredClone(value), binding);
    const snapshot = structuredClone(value);
    setSelected(new Set());
    accepted.current.clear();
    setSend({ draft: snapshot, mode });
  };
  const sendMerged = async () => {
    if (!send || !binding) return;
    const picked = targets.filter(
      (target) => selected.has(target.id) && !accepted.current.has(target.id),
    );
    if (!picked.length) return;
    const result = await runMergeForwardTask({
      draft: send.draft,
      targets: picked,
      binding,
      send: onForward,
      isCurrent: () =>
        visibleRef.current &&
        !popup?.closed &&
        latestConfig.current?.uin === binding.expectedAccountUin &&
        latestConfig.current.configId === binding.expectedAccountConfigId,
    });
    for (const target of [...result.sent, ...result.unconfirmed]) accepted.current.add(target.id);
    setSelected(new Set(result.rejected.map((target) => target.id)));
    if (result.sent.length === picked.length) {
      setSend(null);
      setStatus('已发送');
      if (picked.length > 1 && visibleRef.current && popup?.document.hasFocus() !== false)
        void acknowledgeForwardTask(result.taskId, popup?.document).catch(() => undefined);
    } else {
      setStatus('请在任务列表查看转发结果');
    }
  };
  const decoded = useMemo(
    () => ({
      entries: readCompositionEntries(entries.data ?? []),
      current: readCompositionEntries(saved.data?.current ?? []),
      legacy: readCompositionEntries(saved.data?.legacy ?? []),
      history: readCompositionEntries(history.data ?? []),
    }),
    [entries.data, saved.data, history.data],
  );
  const records = compositionRecords(
    dirty || persisted ? [working] : [],
    recoveries,
    decoded.current.drafts,
    decoded.legacy.drafts,
    decoded.history.drafts,
  );
  const library = kind === 'material' ? decoded.entries.drafts : records;
  const invalidRecords =
    kind === 'material'
      ? decoded.entries.rejected
      : [...decoded.current.rejected, ...decoded.legacy.rejected, ...decoded.history.rejected];
  const rejected = [...new Map(invalidRecords.map((record) => [record.id, record])).values()];
  const insert = (
    entry: MfDraft,
    sourceKind: ArchiveKind,
    at = working.nodes.length,
    flatten = false,
  ) => {
    const next = insertCompositionEntry(working, entry, sourceKind, at, flatten);
    progressRef.current = null;
    setProgress(null);
    setEditorVersion((current) => current + 1);
    change(next);
  };
  const draggedEntry = dragged
    ? library.find((entry) => entry.id === dragged.id && dragged.kind === kind)
    : undefined;
  const canDrop =
    !busy && draggedEntry !== undefined && !compositionInsertionError(working, draggedEntry, kind);
  const prepareClose = () =>
    perform(async () => {
      if (dirtyRef.current && binding)
        await persist(structuredClone(latestWorking.current), binding);
      if (dirtyRef.current) throw new Error('内容仍在更新，请稍后再关闭');
      setDraft(latestWorking.current);
      progressRef.current = null;
      setProgress(null);
    });
  useToolWindowCloseRequest(popup, prepareClose);
  const close = () => {
    void prepareClose().then((allowed) => {
      if (allowed) onClose();
    });
  };
  if (!visible) return null;
  const content = (
    <RenderDocumentContext.Provider value={ownerDocument}>
      {exportSave.serverLocation ? (
        <ServerSavePrompt
          name={exportSave.serverLocation.name}
          onChoose={exportSave.chooseServerLocation}
        />
      ) : null}
      {ownerDocument !== document ? <HoverTooltip /> : null}
      <section
        className={`weq-composition-workspace${fallback ? ' is-fallback' : ''}`}
        aria-label="合成聊天记录"
      >
        <header className="weq-composition-head">
          <strong>合成聊天记录</strong>
          <span>本地合成</span>
          <span className="weq-composition-spacer" />
          {IS_ELECTRON ? (
            <>
              <CompositionButton
                className="weq-composition-window-control"
                type="button"
                title="最小化合成窗口"
                aria-label="最小化合成窗口"
                onClick={() => window.electron?.ipcRenderer.send('composition:control', 'minimize')}
              >
                <Minus size={16} />
              </CompositionButton>
              <CompositionButton
                className="weq-composition-window-control"
                type="button"
                title={maximized ? '还原合成窗口' : '最大化合成窗口'}
                aria-label={maximized ? '还原合成窗口' : '最大化合成窗口'}
                onClick={() =>
                  window.electron?.ipcRenderer.send('composition:control', 'toggle-maximize')
                }
              >
                {maximized ? <RestoreWindow size={15} /> : <Square size={15} />}
              </CompositionButton>
            </>
          ) : null}
          {fallback && !mobile ? (
            <CompositionButton
              type="button"
              title="打开独立窗口"
              aria-label="打开独立窗口"
              onClick={onPopOut}
            >
              <ExternalLink size={18} />
            </CompositionButton>
          ) : null}
          <CompositionButton
            className="weq-composition-window-control"
            type="button"
            title="关闭合成窗口"
            aria-label="关闭合成窗口"
            disabled={busy}
            disabledReason="正在处理当前操作，请稍后"
            onClick={close}
          >
            <X size={18} />
          </CompositionButton>
        </header>
        {!binding || config.isError ? (
          <div className="weq-composition-error" role={config.isError ? 'alert' : 'status'}>
            {config.isError ? config.error.message : '正在读取当前账号…'}
          </div>
        ) : (
          <div className="weq-composition-columns">
            <aside className="weq-composition-library">
              <div className="weq-composition-tabs" role="tablist" aria-label="合成资料">
                {(['history', 'material'] as const).map((value) => (
                  <CompositionButton
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={kind === value}
                    onClick={() => setTab({ kind: value, request: materialTabRequest })}
                  >
                    {value === 'material' ? '素材库' : '合成记录'}
                  </CompositionButton>
                ))}
                <span className="weq-composition-spacer" />
                <CompositionButton
                  type="button"
                  title="新建合成记录"
                  aria-label="新建合成记录"
                  disabled={busy}
                  disabledReason="正在处理当前操作，请稍后"
                  onClick={() => void perform(() => replace(createEmptyDraft()))}
                >
                  <FilePlus2 size={17} />
                </CompositionButton>
              </div>
              <div
                ref={entriesPanel}
                className="weq-composition-entries"
                role="tabpanel"
                aria-label={kind === 'material' ? '素材库' : '合成记录'}
              >
                {rejected.map((record) => (
                  <p role="alert" key={record.id}>
                    {record.title}：内容不可用，原记录已保留。{record.error}
                  </p>
                ))}
                {entries.isError || (kind === 'history' && (saved.isError || history.isError)) ? (
                  <p role="alert">
                    {entries.error?.message || saved.error?.message || history.error?.message}
                    <CompositionButton
                      type="button"
                      onClick={() => {
                        void entries.refetch();
                        void saved.refetch();
                        void history.refetch();
                      }}
                    >
                      重试
                    </CompositionButton>
                  </p>
                ) : entries.isLoading ||
                  (kind === 'history' && (saved.isLoading || history.isLoading)) ? (
                  <p role="status">
                    <LoadingIndicator />
                  </p>
                ) : !library.length ? (
                  <EmptyState
                    compact
                    icon={<Layers />}
                    title={
                      kind === 'material'
                        ? rejected.length
                          ? '暂无可用素材'
                          : '暂无素材'
                        : rejected.length
                          ? '暂无可用合成记录'
                          : '暂无合成记录'
                    }
                  />
                ) : (
                  library.map((entry) => {
                    return (
                      <article
                        key={entry.id}
                        className={`weq-composition-entry${kind === 'history' && entry.id === draft.id ? ' is-selected' : ''}`}
                        draggable={!busy}
                        onDragStart={(event) => {
                          event.dataTransfer.setData(
                            COMPOSITION_DRAG_TYPE,
                            JSON.stringify({ id: entry.id, kind }),
                          );
                          event.dataTransfer.effectAllowed = 'copy';
                          setDragged({ id: entry.id, kind });
                        }}
                        onDragEnd={() => {
                          setDragged(null);
                          setDropAt(null);
                        }}
                      >
                        <CompositionButton
                          type="button"
                          className="weq-composition-entry-open"
                          aria-label={entry.title || draftTitle(entry.nodes)}
                          aria-current={
                            kind === 'history' && entry.id === draft.id ? 'true' : undefined
                          }
                          disabled={busy}
                          disabledReason="正在处理当前操作，请稍后"
                          onClick={() => {
                            if (kind === 'history' && entry.id !== draft.id)
                              void perform(() => replace(entry));
                            else if (kind === 'material')
                              void perform(async () => insert(entry, kind));
                          }}
                        >
                          <span className="weq-composition-entry-title">
                            {entry.title || draftTitle(entry.nodes)}
                          </span>
                          <span className="weq-composition-entry-meta">
                            {
                              <span className="weq-number weq-number-inherit">
                                {entry.nodes.length}
                              </span>
                            }{' '}
                            条 ·{' '}
                            {
                              <span className="weq-number weq-number-inherit">
                                {eventTimeFormatter.format(new Date(entry.updatedAt * 1000))}
                              </span>
                            }
                          </span>
                          <span className="weq-composition-entry-preview" data-privacy-sensitive>
                            {compositionText(entry)}
                          </span>
                        </CompositionButton>
                        <div className="weq-composition-entry-actions">
                          <CompositionButton
                            type="button"
                            title={kind === 'history' ? '嵌套插入当前合成' : '添加到当前合成'}
                            aria-label={kind === 'history' ? '嵌套插入当前合成' : '添加到当前合成'}
                            disabled={busy || entry.id === draft.id}
                            disabledReason={
                              busy ? '正在处理当前操作，请稍后' : '不能把当前合成插入自身'
                            }
                            onClick={() => void perform(async () => insert(entry, kind))}
                          >
                            <FolderPlus size={16} />
                          </CompositionButton>
                          {kind === 'history' ? (
                            <CompositionButton
                              type="button"
                              title="展开插入当前合成"
                              aria-label="展开插入当前合成"
                              disabled={busy || entry.id === draft.id}
                              disabledReason={
                                busy ? '正在处理当前操作，请稍后' : '不能把当前合成插入自身'
                              }
                              onClick={() =>
                                void perform(async () =>
                                  insert(entry, kind, working.nodes.length, true),
                                )
                              }
                            >
                              <ListPlus size={16} />
                            </CompositionButton>
                          ) : null}
                          <CompositionButton
                            type="button"
                            title="创建副本"
                            aria-label="创建副本"
                            disabled={busy}
                            disabledReason="正在处理当前操作，请稍后"
                            onClick={() => void perform(() => replace(entry, true))}
                          >
                            <FilePlus2 size={16} />
                          </CompositionButton>
                          <CompositionButton
                            type="button"
                            title="复制文本"
                            aria-label="复制文本"
                            onClick={() => void perform(() => copy(entry))}
                          >
                            <Copy size={16} />
                          </CompositionButton>
                          <CompositionButton
                            type="button"
                            title="导出记录与媒体资源包"
                            aria-label="导出资源包"
                            onClick={() => void download(entry)}
                          >
                            <Download size={16} />
                          </CompositionButton>
                          <CompositionButton
                            type="button"
                            title="逐条发送"
                            aria-label="逐条发送"
                            disabled={!sendAvailable || busy}
                            disabledReason={
                              busy ? '正在发送，请稍后' : '在线能力受限，无法逐条发送消息'
                            }
                            onClick={() => void perform(() => requestSend(entry, 'sequential'))}
                          >
                            <Forward size={16} />
                          </CompositionButton>
                          <CompositionButton
                            type="button"
                            title="合并转发"
                            aria-label="合并转发"
                            disabled={!sendAvailable || busy}
                            disabledReason={
                              busy ? '正在发送，请稍后' : '在线能力受限，无法合并转发消息'
                            }
                            onClick={() => void perform(() => requestSend(entry, 'merged'))}
                          >
                            <Share2 size={16} />
                          </CompositionButton>
                          <CompositionButton
                            data-danger="outline"
                            type="button"
                            title={kind === 'history' ? '删除合成记录' : '删除素材'}
                            aria-label={kind === 'history' ? '删除合成记录' : '删除素材'}
                            disabled={busy}
                            disabledReason="正在处理当前操作，请稍后"
                            onClick={() =>
                              void perform(async () => {
                                if (
                                  !(await useDialog
                                    .getState()
                                    .confirm(
                                      kind === 'history' ? '删除合成记录' : '删除素材',
                                      `将删除「${entry.title || draftTitle(entry.nodes)}」，此操作无法撤销。`,
                                      { okLabel: '删除', danger: 'solid', ownerDocument },
                                    ))
                                )
                                  return;
                                if (kind === 'history') {
                                  if (dirtyRef.current)
                                    await persist(structuredClone(working), binding);
                                  if (dirtyRef.current)
                                    throw new Error('内容仍在更新，请稍后再删除');
                                  await serial.current.catch(() => {});
                                  const removed = await resolveDraftSave(
                                    `composition:${entry.id}`,
                                    null,
                                    sharedVersions.current.get(entry.id) ?? null,
                                    (expectedVersion) =>
                                      client.mergeForward.workspaceRemove.mutate({
                                        ...binding,
                                        id: entry.id,
                                        expectedVersion,
                                      }),
                                  );
                                  sharedVersions.current.set(entry.id, removed.current.version);
                                  if (!removed.local) {
                                    await saved.refetch();
                                    return;
                                  }
                                  acknowledgeCompositionBackup(binding, entry);
                                  setRecoveries(readCompositionBackups(binding).drafts);
                                  if (entry.id === draft.id) {
                                    progressRef.current = null;
                                    setProgress(null);
                                    setDraft(createEmptyDraft());
                                    setPersisted(false);
                                  }
                                  await saved.refetch();
                                  await history.refetch();
                                } else
                                  await client.mergeForward.archiveRemove.mutate({
                                    ...binding,
                                    kind,
                                    id: entry.id,
                                  });
                                await entries.refetch();
                              })
                            }
                          >
                            <Trash2 size={16} />
                          </CompositionButton>
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </aside>
            <main
              className={`weq-composition-editor${dragged ? (canDrop ? ' is-drop-target' : ' is-drop-forbidden') : ''}`}
              onDragOver={(event) => {
                event.preventDefault();
                if (!event.dataTransfer) return;
                if (event.dataTransfer.types.includes(COMPOSITION_DRAG_TYPE)) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = canDrop ? 'copy' : 'none';
                  if (!canDrop) {
                    setDropAt(null);
                    return;
                  }
                  const slot = (
                    event.target instanceof ElementClass ? event.target : null
                  )?.closest<HTMLElement>('[data-composition-index]');
                  const rect = slot?.getBoundingClientRect();
                  setDropAt(
                    slot && rect
                      ? Number(slot.dataset.compositionIndex) +
                          (event.clientY > rect.top + rect.height / 2 ? 1 : 0)
                      : working.nodes.length,
                  );
                }
              }}
              onDragLeave={(event) => {
                if (
                  !(event.relatedTarget instanceof NodeClass) ||
                  !event.currentTarget.contains(event.relatedTarget)
                )
                  setDropAt(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                try {
                  const text = event.dataTransfer?.getData(COMPOSITION_DRAG_TYPE);
                  if (!text) throw new Error('拖入内容不属于当前素材列表，未改变合成内容');
                  const data: unknown = JSON.parse(text);
                  if (
                    !data ||
                    typeof data !== 'object' ||
                    !('id' in data) ||
                    !('kind' in data) ||
                    data.kind !== kind
                  )
                    throw new Error('素材来源已变化');
                  if (busy) throw new Error('当前操作尚未完成');
                  const entry = library.find((item) => item.id === data.id);
                  if (!entry)
                    throw new Error(
                      rejected.some((record) => record.id === data.id)
                        ? '素材内容损坏，未插入，原记录已保留'
                        : '素材已不存在',
                    );
                  insert(entry, kind, dropAt ?? working.nodes.length);
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : String(cause));
                } finally {
                  setDropAt(null);
                  setDragged(null);
                }
              }}
            >
              <input
                className="weq-composition-title"
                aria-label="聊天记录标题"
                placeholder={draftTitle(draft.nodes)}
                value={draft.title}
                disabled={busy}
                title={busy ? '正在处理当前操作，请稍后' : '修改聊天记录标题'}
                onChange={(event) => change({ ...draft, title: event.target.value })}
              />
              <div
                className="weq-composition-canvas"
                inert={busy}
                title={busy ? '正在发送，完成后可继续编辑' : undefined}
              >
                <MergeForwardComposer
                  key={`${draft.id}:${editorVersion}`}
                  draft={draft}
                  onChange={change}
                  onProgress={onProgress}
                  self={self}
                  senderMode="global"
                  dropAt={dropAt}
                />
              </div>
              <footer className="weq-composition-actions">
                <span>
                  {<span className="weq-number weq-number-inherit">{working.nodes.length}</span>} 条
                  · {dirty ? '未保存' : persisted ? '已保存' : '新记录'}
                </span>
                <CompositionButton
                  type="button"
                  title="保存到素材库"
                  aria-label="保存到素材库"
                  disabled={busy || !working.nodes.length}
                  disabledReason={busy ? '正在处理当前操作，请稍后' : '当前合成还没有消息'}
                  onClick={() =>
                    void perform(async () => {
                      await archive();
                    })
                  }
                >
                  <FolderPlus size={17} />
                </CompositionButton>
                <CompositionButton
                  type="button"
                  title="复制文本"
                  aria-label="复制当前合成文本"
                  disabled={!working.nodes.length}
                  disabledReason="当前合成还没有消息"
                  onClick={() => void perform(() => copy(working))}
                >
                  <Copy size={17} />
                </CompositionButton>
                <CompositionButton
                  type="button"
                  title="导出记录与媒体资源包"
                  aria-label="导出当前合成资源包"
                  onClick={() => void download(working)}
                >
                  <Download size={17} />
                </CompositionButton>
                <CompositionButton
                  type="button"
                  title="逐条发送"
                  aria-label="逐条发送当前合成"
                  disabled={!sendAvailable || busy || !working.nodes.length}
                  disabledReason={
                    busy
                      ? '正在发送，请稍后'
                      : !working.nodes.length
                        ? '当前合成还没有消息'
                        : '在线能力受限，无法逐条发送消息'
                  }
                  onClick={() => void perform(() => requestSend(working, 'sequential'))}
                >
                  <Forward size={17} />
                </CompositionButton>
                <CompositionButton
                  type="button"
                  title="合并转发"
                  aria-label="合并转发当前合成"
                  disabled={!sendAvailable || busy || !working.nodes.length}
                  disabledReason={
                    busy
                      ? '正在发送，请稍后'
                      : !working.nodes.length
                        ? '当前合成还没有消息'
                        : '在线能力受限，无法合并转发消息'
                  }
                  onClick={() => void perform(() => requestSend(working, 'merged'))}
                >
                  <Share2 size={17} />
                </CompositionButton>
              </footer>
            </main>
          </div>
        )}
        <div className="weq-composition-status" role={error ? 'alert' : 'status'}>
          {busy ? <Loader2 size={15} className="spin" /> : null}
          {error || status}
          {error && dirty && binding ? (
            <CompositionButton
              type="button"
              title="重试保存"
              aria-label="重试保存"
              disabled={busy}
              disabledReason="正在处理当前操作，请稍后"
              onClick={() => void perform(() => persist(structuredClone(working), binding))}
            >
              <RefreshCw size={15} aria-hidden />
            </CompositionButton>
          ) : null}
        </div>
      </section>
      {send?.mode === 'sequential' ? (
        <SequentialForwardDialog
          messages={compositionMessages(send.draft)}
          user={{
            id: self.uid || self.uin,
            uid: self.uid,
            identityLabel: 'QQ',
            identityValue: self.uin,
            username: self.uid || self.uin,
            displayName: self.name,
            avatarUrl: senderAvatarUrl(self.uin),
          }}
          targets={targets}
          onOpenTarget={onOpenTarget}
          onStarted={(task) => {
            setStatus('已加入逐条转发任务，可在任务列表查看进度');
            void task.done.then(() => {
              if (visibleRef.current) setStatus('逐条转发已结束');
            });
          }}
          onSend={async (message, target, signal) => {
            if (!binding) throw new Error('合成窗口账号不可用');
            const node = send.draft.nodes.find((item) => item.id === message.id);
            if (node && isNestedContent(node.segs)) {
              signal.throwIfAborted();
              if (!visibleRef.current || popup?.closed) throw new Error('合成窗口已关闭');
              const sent = await onForward(
                {
                  ...send.draft,
                  nodes: node.segs.flatMap((segment) =>
                    segment.t === 'node'
                      ? [
                          {
                            id: segment.id,
                            sender: { uid: '', uin: segment.userUin, name: segment.nickname },
                            time: segment.time,
                            segs: segment.segs,
                            ...(segment.msgSeq !== undefined ? { msgSeq: segment.msgSeq } : {}),
                            ...(segment.clientSeq !== undefined
                              ? { clientSeq: segment.clientSeq }
                              : {}),
                            ...(segment.decoration ? { decoration: segment.decoration } : {}),
                            ...(segment.sourceCompositionId
                              ? { sourceCompositionId: segment.sourceCompositionId }
                              : {}),
                          },
                        ]
                      : [],
                  ),
                },
                target,
                binding,
              );
              if (sent === false) throw new Error('已取消转发此聊天记录');
              return;
            }
            await onSend(message, target, signal, binding);
          }}
          onClose={() => setSend(null)}
        />
      ) : send ? (
        <Modal onClose={busy ? undefined : () => setSend(null)} width={480}>
          <section className="weq-composition-send">
            <header>
              <strong>合并转发</strong>
              <CompositionButton
                type="button"
                title="关闭"
                aria-label="关闭发送目标"
                disabled={busy}
                disabledReason="正在处理当前操作，请稍后"
                onClick={() => setSend(null)}
              >
                <X size={17} />
              </CompositionButton>
            </header>
            <MergeForwardTargets
              targets={targets.filter((target) => !accepted.current.has(target.id))}
              selected={selected}
              onChange={setSelected}
            />
            {error ? <p role="alert">{error}</p> : null}
            <CompositionButton
              type="button"
              className="weq-action-primary"
              disabled={busy || !selected.size}
              disabledReason={busy ? '正在发送，请稍后' : '请选择至少一个目标会话'}
              onClick={() => void perform(sendMerged)}
            >
              <Share2 size={17} />
              发送
            </CompositionButton>
          </section>
        </Modal>
      ) : null}
    </RenderDocumentContext.Provider>
  );
  return popup ? (
    createPortal(content, popup.document.body)
  ) : mobile ? (
    <WorkspacePage title="合成聊天记录" onClose={close} mobileChrome>
      {content}
    </WorkspacePage>
  ) : (
    content
  );
}
