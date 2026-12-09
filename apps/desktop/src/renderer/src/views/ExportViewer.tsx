import { AnimatedDetails } from '../components/AnimatedDetails';
import { ToolbarLabel } from '../components/CompactToolbar';
import { observeCompactToolbar } from '../components/CompactToolbar.shared';
import { NumericText } from '../components/NumericText';
import { EmptyState } from '../components/EmptyState';
import { LoadingIndicator } from '../components/LoadingIndicator';
import { MessageListSkeleton } from '../components/PageSkeletons';
import { eventTimeFormatter } from '@weq/time';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Download,
  ExternalLink,
  FolderOpen,
  FileJson,
  RefreshCw,
  Search,
  X,
  Loader2,
  SearchX,
} from 'lucide-react';
import type { ExportViewerMessage, ExportViewerPart } from '@weq/service';
import { client, trpc } from '../trpc/client';
import { useTabActive } from '../components/RetainedTabs.shared';
import { openMediaPreview } from '../components/mediaPreviewStore.shared';
import { mediaUrl } from '../lib/resourceUrl';
import { useDialog } from '../components/Dialog.shared';
import { FolderScanStatus } from '../components/FolderScanStatus';
import { CalendarDateField } from '../components/CalendarDateField';
import '../styles/export-viewer.css';
import type { ViewerScanEvent } from '../../../main/ipc/routers/export_viewer';
import { IS_WEB } from '../lib/target.shared';
import { useRemoteClient } from '../lib/remoteClient';
import { chooseBrowserFile, stageAccountFile } from '../lib/accountFilePicker';

type Source = Extract<ViewerScanEvent, { kind: 'source' }>['source'];
const time = (seconds: number) =>
  seconds ? eventTimeFormatter.format(new Date(seconds * 1000)) : '时间未知';

function Part({
  part,
  id,
  onError,
}: {
  part: ExportViewerPart;
  id: string;
  onError: (text: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  if (part.type === 'forward')
    return (
      <AnimatedDetails className="weq-ev-forward">
        <summary>
          合并转发
          <NumericText>
            {part.messages?.length ? ` · ${part.messages.length} 条` : ' · 未展开'}
          </NumericText>
        </summary>
        {part.messages?.map((message) => (
          <Message key={message.key} message={message} id={id} onError={onError} />
        ))}
      </AnimatedDetails>
    );
  if (part.type === 'text') return <span data-privacy-sensitive>{part.text}</span>;
  const unavailable = (
    <span className="weq-ev-unavailable">
      <span data-privacy-sensitive>{part.text}</span> · 媒体不可用
    </span>
  );
  const path = part.path;
  if (!path) return unavailable;
  const src = mediaUrl('exportviewer', { id, path });
  const preview = failed ? (
    unavailable
  ) : part.type === 'image' ? (
    <button
      type="button"
      className="weq-ev-image"
      title="查看原图"
      aria-label="查看原图"
      onClick={() =>
        openMediaPreview({
          items: [{ key: src, kind: 'image', src, title: part.text, saveSource: null }],
        })
      }
    >
      <img
        data-privacy-sensitive
        src={src}
        alt={part.text}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </button>
  ) : part.type === 'audio' ? (
    <audio controls preload="none" src={src} onError={() => setFailed(true)}>
      <track kind="captions" />
    </audio>
  ) : part.type === 'video' ? (
    <video data-privacy-sensitive controls preload="none" src={src} onError={() => setFailed(true)}>
      <track kind="captions" />
    </video>
  ) : IS_WEB ? (
    <span data-privacy-sensitive>{part.text}</span>
  ) : (
    <button
      type="button"
      onClick={() => {
        void client.exportViewer.revealMedia
          .mutate({ id, path })
          .catch((e: Error) => onError(e.message));
      }}
    >
      <FolderOpen size={15} />
      <span data-privacy-sensitive>{part.text}</span>
    </button>
  );
  const saveLabel = `另存${{ image: '图片', audio: '音频', video: '视频', file: '文件' }[part.type]}`;
  return (
    <div className="weq-ev-media">
      {preview}
      {IS_WEB ? (
        <a
          className="weq-icon-button"
          href={mediaUrl('exportviewer', { id, path, download: 1, intent: 'interactive' })}
          download
          title={saveLabel}
          aria-label={saveLabel}
        >
          <Download size={15} />
        </a>
      ) : (
        <button
          type="button"
          className="weq-icon-button"
          title={saveLabel}
          aria-label={saveLabel}
          aria-busy={saving}
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void client.exportViewer.saveMedia
              .mutate({ id, path })
              .catch((e: Error) => onError(e.message))
              .finally(() => setSaving(false));
          }}
        >
          {saving ? <Loader2 className="animate-spin" size={15} /> : <Download size={15} />}
        </button>
      )}
    </div>
  );
}
function Message({
  message,
  id,
  onJump,
  onError,
}: {
  message: ExportViewerMessage;
  id: string;
  onJump?: (id: string) => void;
  onError: (text: string) => void;
}) {
  return (
    <article className="weq-ev-message">
      <header>
        <strong>{message.sender}</strong>
        <time>
          {<span className="weq-number weq-number-inherit">{time(message.sendTime)}</span>}
        </time>
        {onJump && /^\d+$/.test(message.msgId) ? (
          <button
            type="button"
            title="定位本机消息"
            aria-label="定位本机消息"
            onClick={() => onJump(message.msgId)}
          >
            <ExternalLink size={14} />
          </button>
        ) : null}
      </header>
      <div className="weq-ev-body">
        {message.parts.map((part) => (
          <Part key={`${id}/${part.key}`} part={part} id={id} onError={onError} />
        ))}
      </div>
    </article>
  );
}

export function ExportViewer({
  onNavigate,
  onIncrement,
}: {
  onNavigate: () => void;
  onIncrement: (source: Source) => void;
}) {
  const active = useTabActive();
  const remote = useRemoteClient();
  const upload = useRef<AbortController | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [selected, setSelected] = useState('');
  const [picking, setPicking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanCount, setScanCount] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [date, setDate] = useState('');
  const [offset, setOffset] = useState(0);
  const owned = useRef<string[]>([]);
  const scanSub = useRef<{ unsubscribe(): void } | null>(null);
  const scanReject = useRef<((error: Error) => void) | null>(null);
  const scanId = useRef(0);
  const mounted = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const source = sources.find((item) => item.id === selected);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      scanId.current++;
      upload.current?.abort();
      scanSub.current?.unsubscribe();
      scanReject.current?.(new Error('扫描已取消'));
      if (owned.current.length)
        void client.exportViewer.close.mutate({ ids: owned.current }).catch(() => {});
    };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search);
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);
  const page = trpc.exportViewer.page.useQuery(
    { id: selected, offset, query, date: date || undefined },
    {
      enabled: Boolean(source) && active,
      retry: false,
      staleTime: 30000,
      cacheTime: 60_000,
      refetchOnMount: true,
    },
  );
  const local = trpc.exportViewer.local.useQuery(
    { id: selected },
    {
      enabled: Boolean(source) && active,
      retry: false,
      refetchOnWindowFocus: true,
    },
  );
  useEffect(() => {
    if (!page.data || query || date) return;
    const count = page.data.total;
    setSources((previous) =>
      previous.some((item) => item.id === selected && item.messageCount === null)
        ? previous.map((item) => (item.id === selected ? { ...item, messageCount: count } : item))
        : previous,
    );
  }, [page.data, query, date, selected]);

  function scanDirectory(token: string, recursive: boolean, id: number) {
    const found: Source[] = [];
    setScanning(true);
    setScanCount(0);
    return new Promise<{
      sources: Source[];
      truncated: boolean;
      unreadable: number;
      scanToken: string | null;
    }>((resolve, reject) => {
      scanReject.current = reject;
      scanSub.current = client.exportViewer.scanProgress.subscribe(
        { token, recursive },
        {
          onData(event: ViewerScanEvent) {
            if (!mounted.current || id !== scanId.current) return;
            if (event.kind === 'source') {
              if (found.some((source) => source.id === event.source.id)) return;
              if (!found.length) {
                if (owned.current.length)
                  void client.exportViewer.close.mutate({ ids: owned.current }).catch(() => {});
                owned.current = [];
                setSelected(event.source.id);
                setOffset(0);
                setSearch('');
                setQuery('');
                setDate('');
              }
              found.push(event.source);
              owned.current.push(event.source.id);
              setSources([...found]);
              setScanCount(found.length);
            } else {
              scanReject.current = null;
              scanSub.current?.unsubscribe();
              scanSub.current = null;
              resolve({ sources: found, ...event });
            }
          },
          onError(error) {
            if (mounted.current && id === scanId.current) {
              scanReject.current = null;
              reject(error);
            }
          },
        },
      );
    });
  }

  const pick = async (directory: boolean) => {
    if (remote && directory) return;
    const id = ++scanId.current;
    const controller = new AbortController();
    upload.current?.abort();
    upload.current = controller;
    setPicking(true);
    setError('');
    setNotice('');
    try {
      let uploadPath: string | undefined;
      if (IS_WEB && !directory) {
        const file = await chooseBrowserFile(
          '.json,.jsonl,.jsonl.gz,application/json,application/gzip',
          controller.signal,
        );
        if (!file) return;
        uploadPath = (await stageAccountFile(file, undefined, controller.signal)).path;
      }
      let result = await client.exportViewer.pick.mutate({
        directory,
        ...(uploadPath ? { uploadPath } : {}),
        ...(directory ? { deferScan: true } : {}),
      });
      if (!mounted.current || !activeRef.current || id !== scanId.current) {
        if (result?.sources.length)
          await client.exportViewer.close.mutate({ ids: result.sources.map((s) => s.id) });
        if (result?.scanToken)
          await client.exportViewer.scan.mutate({ token: result.scanToken, recursive: false });
        return;
      }
      let streamed = false;
      if (result?.scanToken) {
        streamed = true;
        result = await scanDirectory(result.scanToken, false, id);
      }
      if (result?.scanToken) {
        const recursive =
          mounted.current &&
          activeRef.current &&
          (await useDialog
            .getState()
            .confirm(
              '递归扫描导出文件夹？',
              '当前文件夹及下一级未找到导出，是否继续扫描所有子文件夹？大目录可能需要较长时间。',
              { okLabel: '递归扫描', cancelLabel: '取消' },
            ));
        if (recursive) result = await scanDirectory(result.scanToken, true, id);
        else {
          await client.exportViewer.scan.mutate({ token: result.scanToken, recursive: false });
          return;
        }
      }
      if (!result) return;
      if (!mounted.current || id !== scanId.current) {
        await client.exportViewer.close.mutate({ ids: result.sources.map((s) => s.id) });
        return;
      }
      if (streamed) {
        if (!result.sources.length) setNotice('未找到可查看的导出。');
        else if (result.truncated || result.unreadable)
          setNotice('部分目录未扫描或无法读取，当前列表可能不完整。');
        return;
      }
      const old = owned.current;
      owned.current = result.sources.map((s) => s.id);
      setSources(result.sources);
      setSelected(result.sources[0]?.id ?? '');
      setOffset(0);
      setSearch('');
      setQuery('');
      setDate('');
      if (old.length) await client.exportViewer.close.mutate({ ids: old });
      if (result.truncated) setNotice('目录或文件较多，列表可能不完整，请选择更具体的导出文件夹。');
      else if (result.unreadable)
        setNotice(`有 ${result.unreadable} 个子目录无法读取，列表可能不完整。`);
    } catch (e) {
      if (mounted.current && id === scanId.current && !controller.signal.aborted)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (upload.current === controller) upload.current = null;
      if (mounted.current && id === scanId.current) {
        setPicking(false);
        setScanning(false);
      }
    }
  };
  const jump = async (msgId?: string) => {
    if (!local.data) return;
    setError('');
    try {
      await client.exportViewer.jump.mutate({
        id: selected,
        msgId,
        expectedUin: local.data.uin,
        expectedConfigId: local.data.configId,
      });
      onNavigate();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <section className="weq-export-viewer">
      <div className="weq-ev-toolbar">
        {!remote && (
          <button type="button" disabled={picking} onClick={() => void pick(true)}>
            <FolderOpen size={16} />
            打开文件夹
          </button>
        )}
        <button type="button" disabled={picking} onClick={() => void pick(false)}>
          <FileJson size={16} />
          {remote ? '上传归档' : '打开归档'}
        </button>
        {picking ? (
          scanning ? (
            <FolderScanStatus count={scanCount} unit="个导出" />
          ) : (
            <span role="status">
              <LoadingIndicator>正在读取…</LoadingIndicator>
            </span>
          )
        ) : null}
        {picking && upload.current && !scanning ? (
          <button
            type="button"
            title="取消读取"
            aria-label="取消读取"
            onClick={() => upload.current?.abort()}
          >
            <X size={16} />
          </button>
        ) : null}
        {sources.length ? (
          <button
            type="button"
            title="关闭导出"
            aria-label="关闭导出"
            onClick={() => {
              scanId.current++;
              scanSub.current?.unsubscribe();
              scanSub.current = null;
              scanReject.current?.(new Error('扫描已取消'));
              scanReject.current = null;
              setPicking(false);
              setScanning(false);
              void client.exportViewer.close.mutate({ ids: owned.current }).catch(() => {});
              owned.current = [];
              setSources([]);
              setSelected('');
            }}
          >
            <X size={16} />
          </button>
        ) : null}
      </div>
      {error || page.error ? (
        <p className="weq-ev-notice" role="alert">
          {error || page.error?.message}
        </p>
      ) : null}
      {notice ? <p className="weq-ev-notice">{notice}</p> : null}
      {source?.notice ? (
        <p className="weq-ev-notice" role="status">
          {source.notice}
        </p>
      ) : null}
      {local.error ? (
        <p className="weq-ev-notice">本机会话检查失败：{local.error.message}</p>
      ) : null}
      {!sources.length ? (
        <div className="weq-ev-empty">
          <EmptyState
            icon={<FolderOpen />}
            title="还没有打开导出"
            body="打开一个导出文件夹或归档，就能在这里查看会话和消息。"
          />
          <button
            type="button"
            className="weq-set-btn"
            disabled={picking}
            onClick={() => void pick(false)}
          >
            {remote ? '上传归档' : '打开导出'}
          </button>
        </div>
      ) : (
        <div className="weq-ev-layout">
          <nav className="weq-ev-sources" aria-label="导出列表">
            {sources.map((item) => (
              <button
                type="button"
                key={item.id}
                aria-pressed={item.id === selected}
                onClick={() => {
                  setSelected(item.id);
                  setOffset(0);
                  setError('');
                }}
              >
                <strong>{item.name}</strong>
                <span>
                  {item.conversation
                    ? `${item.conversation.kind === 'group' ? '群聊' : '私聊'} ${item.conversation.conv}`
                    : '会话未识别'}
                </span>
                <span>
                  {item.messageCount === null ? (
                    '条数待统计'
                  ) : (
                    <NumericText>{`约 ${item.messageCount} 条`}</NumericText>
                  )}{' '}
                  · {item.format.toUpperCase()} ·{' '}
                  <span className="weq-number weq-number-inherit">
                    {(item.bytes / 1048576).toFixed(1)}
                  </span>{' '}
                  MiB
                </span>
                <span>
                  {
                    <span className="weq-number weq-number-inherit">
                      {time(item.updatedAt / 1000)}
                    </span>
                  }
                </span>
                {item.range ? (
                  <span>
                    {item.range.start ? (
                      <span className="weq-number weq-number-inherit">
                        {time(item.range.start)}
                      </span>
                    ) : (
                      '不限起点'
                    )}{' '}
                    至{' '}
                    {item.range.end ? (
                      <span className="weq-number weq-number-inherit">{time(item.range.end)}</span>
                    ) : (
                      '不限终点'
                    )}
                  </span>
                ) : null}
              </button>
            ))}
          </nav>
          <div className="weq-ev-content">
            <div ref={observeCompactToolbar} className="weq-ev-actions">
              <label className="weq-ev-search">
                <Search size={15} />
                <input
                  aria-label="搜索导出消息"
                  placeholder="搜索消息"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
              <CalendarDateField
                label="消息日期（北京时间）"
                value={date}
                onChange={(day) => {
                  setDate(day);
                  setOffset(0);
                }}
              />
              <button
                type="button"
                disabled={!local.data}
                title={local.data ? '打开本机会话' : '当前账号没有匹配会话'}
                onClick={() => void jump()}
              >
                <ExternalLink size={15} />
                <ToolbarLabel>打开会话</ToolbarLabel>
              </button>
              <button
                type="button"
                disabled={!local.data || !source?.baselineDirectory}
                title={
                  !source?.baselineDirectory
                    ? '缺少可用的增量基线'
                    : !local.data
                      ? '当前账号没有匹配会话'
                      : '增量导出'
                }
                onClick={() =>
                  source &&
                  local.data &&
                  onIncrement({
                    ...source,
                    conversation: { kind: local.data.kind, conv: local.data.conv },
                  })
                }
              >
                <RefreshCw size={15} />
                <ToolbarLabel>增量导出</ToolbarLabel>
              </button>
            </div>
            {source && !source.conversation ? (
              <p className="weq-ev-notice">此文件没有稳定的会话标识，仅离线查看。</p>
            ) : null}
            <div className="weq-ev-messages" aria-busy={page.isFetching}>
              {!page.data && page.isFetching ? (
                <MessageListSkeleton />
              ) : page.data?.messages.length ? (
                page.data.messages.map((m) => (
                  <Message
                    key={`${selected}:${m.key}`}
                    message={m}
                    id={selected}
                    onJump={local.data ? (id) => void jump(id) : undefined}
                    onError={setError}
                  />
                ))
              ) : !page.error ? (
                <EmptyState compact icon={<SearchX />} title="没有匹配的消息" />
              ) : null}
            </div>
            <footer className="weq-ev-pagination">
              <button
                type="button"
                title="上一页"
                aria-label="上一页"
                disabled={!offset || page.isFetching}
                onClick={() => setOffset(Math.max(0, offset - 100))}
              >
                <ArrowLeft size={16} />
              </button>
              <span>
                {page.data?.total ? (
                  <NumericText>{`${offset + 1}–${Math.min(offset + 100, page.data.total)} / ${page.data.total}`}</NumericText>
                ) : (
                  '0 条'
                )}
              </span>
              <button
                type="button"
                title="下一页"
                aria-label="下一页"
                disabled={!page.data || offset + 100 >= page.data.total || page.isFetching}
                onClick={() => setOffset(offset + 100)}
              >
                <ArrowRight size={16} />
              </button>
            </footer>
          </div>
        </div>
      )}
    </section>
  );
}
