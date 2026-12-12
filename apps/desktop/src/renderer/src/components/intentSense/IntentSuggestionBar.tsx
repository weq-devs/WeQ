/**
 * 回复建议条 —— composer 上方的一行候选回复 pills。
 *
 * 回复建议独立开启；API 不依赖意图感知引擎，本地只提供规则候选兜底。
 * 点击一条把文本填进 composer 草稿（onInsert）。手动换一批绕过候选缓存，
 * 不受自己发送后的自动推荐开关限制，等待期间仍保留原候选。
 */

import { NumericText } from '../NumericText';
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import { Lightbulb, RefreshCw, ChevronUp, ChevronDown, Square, Info, Play } from 'lucide-react';
import { trpc, client } from '../../trpc/client';
import { useToastApi } from '../Toast.shared';
import { useTabActive } from '../RetainedTabs.shared';
import { useIntentSenseStatus } from './context.shared';
import { ReplySuggestionHistory } from './ReplySuggestionHistory';
import { ReplySuggestionDetailsPanel } from './ReplySuggestionDetailsPanel';
import type { ReplySuggestionHistoryEntry, SuggestionUnsentMessage } from '@weq/service';
import { INTENT_TUNING, MAX_INTENT_CONTEXT_MESSAGES } from '@weq/service/intent-context';
import type { Message } from '../../im-template/template/types';
import { formatSuggestionAge } from '../../lib/suggestionExpiry';
import { useAutomaticAiRestricted } from '../../lib/dataSaver';
import { useClosingContent } from '../../hooks/useClosingContent';
import { prefersReducedMotion, surfaceMotionTiming } from '../../lib/surfaceMotion';
import '../../styles/intent-sense.css';

interface LiveSuggestionProgress {
  stage: string;
  detail?: string;
  preprocessCanSkip?: boolean;
  queuedForLatest?: boolean;
}

/** 仅在生成中且详情查询可用时挂载，复用同一 query key 获取实时阶段，避免无详情 mock 的单测受影响。 */
function SuggestionLiveProgressWatcher({
  kind,
  conv,
  onProgress,
}: {
  kind: 'c2c' | 'group';
  conv: string;
  onProgress: (progress: LiveSuggestionProgress | null) => void;
}) {
  const details = trpc.account.intentSense.getSuggestionDetails.useQuery(
    { kind, conv },
    {
      refetchOnWindowFocus: false,
      staleTime: 0,
      cacheTime: 0,
      retry: false,
      refetchInterval: (data) => (data?.progress?.status === 'running' ? 600 : false),
    },
  );
  const progress = details.data?.progress;
  const running = progress?.status === 'running';
  const stage = running ? progress.stage : '';
  const detail = running ? (progress.detail ?? '') : '';
  const preprocessCanSkip = running ? progress.preprocessCanSkip === true : false;
  const queuedForLatest = running ? progress.queuedForLatest === true : false;
  useEffect(() => {
    if (!running) {
      onProgress(null);
      return;
    }
    onProgress({
      stage,
      ...(detail ? { detail } : {}),
      ...(preprocessCanSkip ? { preprocessCanSkip: true } : {}),
      ...(queuedForLatest ? { queuedForLatest: true } : {}),
    });
  }, [running, stage, detail, preprocessCanSkip, queuedForLatest, onProgress]);
  useEffect(() => () => onProgress(null), [onProgress]);
  return null;
}

export function IntentSuggestionBar({
  kind,
  conv,
  replyTargetId,
  latestMessageId,
  messages,
  messageScrollRef,
  onInsert,
  onLocate,
}: {
  kind: 'c2c' | 'group';
  conv: string;
  /** 明确为空时，仅在自己发言后推荐已开启且消息已发送时查询。 */
  replyTargetId?: string | null;
  latestMessageId?: string | null;
  messages?: readonly Pick<Message, 'createdAt' | 'optimistic' | 'optimisticRejected'>[];
  messageScrollRef?: RefObject<HTMLDivElement | null>;
  onInsert: (text: string) => void;
  onLocate?: (target: ReplySuggestionHistoryEntry['target']) => void | Promise<void>;
}): ReactElement | null {
  const notificationToast = useToastApi();
  const tabActive = useTabActive();
  const [busy, setBusy] = useState(false);
  const [historyScope, setHistoryScope] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    scope: string;
    id?: string;
    anchor: HTMLButtonElement;
  } | null>(null);
  const historyId = useId();
  const [refreshError, setRefreshError] = useState<{ context: string; message: string } | null>(
    null,
  );
  const status = useIntentSenseStatus();
  const restricted = useAutomaticAiRestricted();
  const manual = status.data?.suggestionMode === 'manual' || restricted;
  const replyAllowed =
    replyTargetId !== null || (status.data?.suggestAfterSelf === true && !!latestMessageId);
  const overridden = status.data?.conversationOverrides?.[`${kind}:${conv}`];
  const active = overridden !== false && !!status.data?.suggestionsEnabled;
  const unsentMessages = useMemo(() => {
    if (!active || !messages) return undefined;
    const unsent: SuggestionUnsentMessage[] = [];
    let sent = 0;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      const failed = message.optimistic === 'failed';
      if (failed || message.optimisticRejected) {
        const sendTime = Math.floor(Date.parse(message.createdAt) / 1000);
        if (Number.isFinite(sendTime) && sendTime > 0) unsent.push([sendTime, failed]);
        if (unsent.length === MAX_INTENT_CONTEXT_MESSAGES) break;
      } else if (++sent > MAX_INTENT_CONTEXT_MESSAGES) break;
    }
    return unsent.length ? unsent.reverse() : undefined;
  }, [active, messages]);
  const scope = JSON.stringify([kind, conv, status.data?.suggestionRevision ?? 0, active]);
  const historyOpen = tabActive && historyScope === scope;
  if (historyScope !== null && !historyOpen) setHistoryScope(null);
  const historyPresent = useClosingContent(
    historyOpen ? true : null,
    scope,
    surfaceMotionTiming.exit,
  );
  const historyClosing = !historyOpen && Boolean(historyPresent);
  useEffect(() => {
    const messageScroll = messageScrollRef?.current;
    if (!historyOpen || !messageScroll) return;
    const closeHistory = () => setHistoryScope(null);
    messageScroll.addEventListener('click', closeHistory, true);
    return () => messageScroll.removeEventListener('click', closeHistory, true);
  }, [historyOpen, messageScrollRef]);
  const entry = useRef({ scope, at: Date.now() });
  if (entry.current.scope !== scope) entry.current = { scope, at: Date.now() };
  const [stopped, setStopped] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [skippingPreprocess, setSkippingPreprocess] = useState(false);
  const [liveProgress, setLiveProgress] = useState<LiveSuggestionProgress | null>(null);
  const [actionHovered, setActionHovered] = useState(false);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const update = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const messageContext = JSON.stringify([scope, latestMessageId, replyTargetId]);
  const debounceMs = Math.max(
    0,
    Math.round(
      (status.data?.suggestionDebounceSeconds ?? INTENT_TUNING.suggestionDebounceSeconds.default) *
        1000,
    ),
  );
  const latestMessageAt = useMemo(() => {
    if (!messages?.length) return null;
    for (let index = messages.length - 1; index >= 0; index--) {
      const item = messages[index]!;
      if (item.optimistic === 'failed' || item.optimisticRejected) continue;
      const parsed = Date.parse(item.createdAt);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }, [messages]);
  // 连发自适应防抖：若最近两条正常消息间隔 ≤ 5 秒，适当放宽防抖上限，减少首条抢跑。
  const effectiveDebounceMs = useMemo(() => {
    if (debounceMs <= 0 || !messages || messages.length < 2) return debounceMs;
    const times: number[] = [];
    for (let index = messages.length - 1; index >= 0 && times.length < 2; index--) {
      const item = messages[index]!;
      if (item.optimistic === 'failed' || item.optimisticRejected) continue;
      const parsed = Date.parse(item.createdAt);
      if (Number.isFinite(parsed)) times.push(parsed);
    }
    if (times.length === 2 && Math.abs(times[0]! - times[1]!) <= 5000) {
      return Math.max(debounceMs, 3500);
    }
    return debounceMs;
  }, [debounceMs, messages]);
  const [settledContext, setSettledContext] = useState<string | null>(null);
  const remainingDebounceMs = useMemo(() => {
    if (effectiveDebounceMs <= 0 || latestMessageAt === null) return 0;
    const ageMs = Math.max(0, Date.now() - latestMessageAt);
    return ageMs < effectiveDebounceMs ? effectiveDebounceMs - ageMs : 0;
  }, [effectiveDebounceMs, latestMessageAt, messageContext]);
  useEffect(() => {
    if (!active || manual || !replyAllowed || !tabActive || !pageVisible) return;
    if (remainingDebounceMs <= 0) return;
    const timer = setTimeout(() => setSettledContext(messageContext), remainingDebounceMs);
    return () => clearTimeout(timer);
  }, [active, manual, replyAllowed, tabActive, pageVisible, remainingDebounceMs, messageContext]);
  const debounceReady = remainingDebounceMs <= 0 || settledContext === messageContext;
  const history = trpc.account.intentSense.getSuggestionHistory.useQuery(
    { kind, conv },
    { enabled: active, refetchOnWindowFocus: false, staleTime: 0, cacheTime: 0, retry: false },
  );
  const latestHistory = history.data?.[0];
  const upToDate = !!latestMessageId && latestHistory?.target.msgId === latestMessageId;
  const expiryMinutes =
    status.data?.suggestionExpiryMinutes ?? INTENT_TUNING.suggestionExpiryMinutes.default;
  const suggestions = trpc.account.intentSense.getSuggestionRound.useQuery(
    {
      kind,
      conv,
      revision: status.data?.suggestionRevision ?? 0,
      replyAllowed,
      ...(latestMessageId !== undefined ? { targetId: latestMessageId } : {}),
      ...(unsentMessages ? { unsentMessages } : {}),
    },
    {
      enabled:
        active &&
        tabActive &&
        pageVisible &&
        debounceReady &&
        !manual &&
        replyAllowed &&
        !history.isLoading &&
        !upToDate &&
        !stopping &&
        stopped !== messageContext,
      refetchOnWindowFocus: false,
      staleTime: (status.data?.suggestionCacheSeconds ?? 90) * 1000,
      cacheTime: 0,
      retry: false,
    },
  );

  const requestContext = useRef('');
  requestContext.current = scope;
  const refreshPending = useRef(false);
  const requestEpoch = useRef(0);
  const [previous, setPrevious] = useState<{
    scope: string;
    round: ReplySuggestionHistoryEntry;
  } | null>(null);
  const [archived, setArchived] = useState<{
    scope: string;
    round: ReplySuggestionHistoryEntry;
  } | null>(null);
  const recent =
    latestHistory &&
    (upToDate ||
      restricted ||
      expiryMinutes === -1 ||
      (expiryMinutes > 0 && entry.current.at - latestHistory.createdAt <= expiryMinutes * 60_000))
      ? latestHistory
      : undefined;
  useEffect(() => {
    if (!active) {
      setPrevious(null);
      return;
    }
    const next = upToDate
      ? latestHistory
      : replyAllowed && suggestions.data
        ? suggestions.data
        : undefined;
    setPrevious((current) =>
      next ? { scope, round: next } : current?.scope === scope ? current : null,
    );
  }, [active, replyAllowed, scope, suggestions.data, upToDate, latestHistory]);
  useEffect(() => {
    if (!active || !recent) return;
    setPrevious((current) => (current?.scope === scope ? current : { scope, round: recent }));
  }, [active, scope, recent]);
  const previousData = useRef(suggestions.data);
  useEffect(() => {
    if (previousData.current === suggestions.data) return;
    previousData.current = suggestions.data;
    if (suggestions.data) void history.refetch();
  }, [suggestions.data, history.refetch]);
  // 空结果或停止本轮都不清空候选；时间限制只在进入会话时应用。
  const latestRound =
    previous?.scope === scope
      ? previous.round
      : ((replyAllowed ? suggestions.data : undefined) ?? recent);
  const trackRef = useRef<HTMLDivElement>(null);
  const exitRef = useRef<Animation | null>(null);
  const [pointerInBar, setPointerInBar] = useState(false);
  const [presentation, setPresentation] = useState<{
    scope: string;
    round: ReplySuggestionHistoryEntry;
    enter: boolean;
  } | null>(null);
  const currentRound = presentation?.scope === scope ? presentation.round : undefined;
  const currentRoundId = currentRound?.id;
  const pendingRound =
    latestRound?.suggestions.length && latestRound.id !== currentRoundId ? latestRound : undefined;
  const hasPendingRound = Boolean(pendingRound);
  const presentLatestRound = useEffectEvent((animate: boolean) => {
    if (!pendingRound) return;
    const restoring = !currentRound && pendingRound.id === recent?.id;
    setPresentation({ scope, round: pendingRound, enter: animate && !restoring });
  });
  useLayoutEffect(() => {
    if (!active) {
      setPresentation(null);
      setPointerInBar(false);
      return;
    }
    const track = trackRef.current;
    if (!track || !hasPendingRound || pointerInBar) return;
    const canAnimate = typeof track.animate === 'function' && !prefersReducedMotion(track);
    if (!currentRoundId || !canAnimate) {
      presentLatestRound(canAnimate);
      return;
    }

    // 离场只播放一次，结束时取最新一轮。鼠标移回或离开会话仍可取消离场。
    const outgoing = track.querySelector('.weq-int-suggest-round') ?? track;
    const exit = outgoing.animate(
      [{ transform: 'translateX(0)' }, { transform: 'translateX(-100%)' }],
      {
        duration: 150,
        easing: 'cubic-bezier(0.45, 0, 0.8, 0.65)',
        fill: 'forwards',
      },
    );
    exitRef.current = exit;
    void exit.finished.then(
      () => {
        if (exitRef.current === exit && exit.playState === 'finished') presentLatestRound(true);
      },
      () => {},
    );
    return () => {
      exitRef.current = null;
      exit.cancel();
    };
  }, [active, currentRoundId, hasPendingRound, pointerInBar, scope]);
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track || !currentRound) return;
    track.scrollLeft = 0;
    if (!presentation?.enter || prefersReducedMotion(track)) return;
    const distance = track.clientWidth;
    const entries = Array.from(track.querySelectorAll('.weq-int-suggest-pill'), (pill, index) => {
      const animation = pill.animate(
        [
          {
            transform: `translateX(${distance}px)`,
            easing: 'cubic-bezier(0.3, 0.6, 0.45, 1)',
          },
          { transform: 'translateX(-7px)', offset: 0.73, easing: 'ease-out' },
          { transform: 'translateX(2px)', offset: 0.91, easing: 'ease-out' },
          { transform: 'translateX(0)' },
        ],
        { duration: 410, delay: Math.min(index, 3) * 17, fill: 'backwards' },
      );
      // 会话切换或新一轮到达时会取消尚未完成的入场。
      void animation.finished.catch(() => {});
      return animation;
    });
    return () => {
      for (const entry of entries) entry.cancel();
    };
  }, [currentRound, presentation?.enter]);

  const list = currentRound?.suggestions ?? [];
  const loading =
    stopped !== messageContext &&
    ((!manual && !upToDate && replyAllowed && suggestions.isFetching) || busy);
  const archivedRound = loading
    ? latestRound
    : archived?.scope === scope
      ? archived.round
      : undefined;
  useEffect(() => {
    if (loading && latestRound) setArchived({ scope, round: latestRound });
  }, [loading, latestRound, scope]);
  // 旧候选可能比历史查询先到。生成过程中也可以立即在历史栏使用它。
  const archivedWhileFetching =
    archivedRound &&
    status.data?.suggestionHistoryLimit !== 0 &&
    (!latestHistory || archivedRound.createdAt > latestHistory.createdAt)
      ? archivedRound
      : undefined;
  const showStop = loading && actionHovered;
  const showStart = !loading && (manual || stopped === messageContext);
  const currentTarget = currentRound?.target;
  const waitingForPointer = pointerInBar && !!pendingRound;
  const error =
    refreshError?.context === requestContext.current
      ? refreshError.message
      : replyAllowed
        ? suggestions.error?.message
        : undefined;
  const expiredAt =
    active && !loading && !error && !currentRound && !recent && latestHistory?.suggestions.length
      ? latestHistory.createdAt
      : undefined;
  const [, tick] = useState(0);
  useEffect(() => {
    if (expiredAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const age = Math.max(0, Date.now() - expiredAt);
      const unit = age < 60_000 ? 1000 : 60_000;
      timer = setTimeout(
        () => {
          tick((value) => value + 1);
          schedule();
        },
        unit - (age % unit),
      );
    };
    schedule();
    return () => clearTimeout(timer);
  }, [expiredAt]);
  const expiredAge = expiredAt !== undefined ? formatSuggestionAge(Date.now() - expiredAt) : null;
  const emptyText = error
    ? '推荐回复失败，可重试'
    : restricted
      ? '省流量模式已暂停自动推荐'
      : expiredAt !== undefined
        ? `暂无推荐回复（距上次推荐 ${expiredAge}，已过期）`
        : replyAllowed
          ? '暂无推荐回复'
          : '等待对方新消息';
  const visible = active;
  useEffect(() => {
    const track = trackRef.current;
    if (!visible || !track) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented || track.scrollWidth <= track.clientWidth) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1;
      // 直接消费每帧位移，避免平滑滚动反复重启；整条候选只保留一个滚动面。
      track.scrollLeft += delta * unit;
      event.preventDefault();
    };
    track.addEventListener('wheel', onWheel, { passive: false });
    return () => track.removeEventListener('wheel', onWheel);
  }, [visible, kind, conv]);
  if (!visible) return null;
  const triggerManualRefresh = async (opts?: { skipImages?: boolean }) => {
    if (refreshPending.current || loading) return;
    refreshPending.current = true;
    const expected = requestContext.current;
    const epoch = ++requestEpoch.current;
    setStopped(null);
    setBusy(true);
    setRefreshError(null);
    try {
      const round = await client.account.intentSense.getSuggestionRound.query({
        kind,
        conv,
        revision: status.data?.suggestionRevision ?? 0,
        ...(latestMessageId !== undefined ? { targetId: latestMessageId } : {}),
        ...(unsentMessages ? { unsentMessages } : {}),
        refresh: true,
        ...(opts?.skipImages ? { skipImages: true } : {}),
      });
      if (requestContext.current === expected && requestEpoch.current === epoch && round) {
        setPrevious({ scope, round });
        void history.refetch();
      }
    } catch (error) {
      if (requestContext.current === expected && requestEpoch.current === epoch) {
        setRefreshError({
          context: expected,
          message: error instanceof Error ? error.message : String(error),
        });
        notificationToast.push({
          tone: 'error',
          message: '刷新推荐回复失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      refreshPending.current = false;
      if (requestEpoch.current === epoch) setBusy(false);
    }
  };
  const liveStageText = liveProgress?.detail || liveProgress?.stage || '正在生成推荐回复';
  const canWatchLiveProgress =
    loading && Boolean(trpc.account.intentSense?.getSuggestionDetails?.useQuery);

  return (
    <div
      className={`weq-int-suggest${historyPresent ? ' is-history-open' : ''}${historyClosing ? ' is-history-closing' : ''}`}
      aria-label="推荐回复"
    >
      {canWatchLiveProgress ? (
        <SuggestionLiveProgressWatcher kind={kind} conv={conv} onProgress={setLiveProgress} />
      ) : null}
      {detail?.scope === scope ? (
        <ReplySuggestionDetailsPanel
          key={detail.id ?? 'in-progress'}
          kind={kind}
          conv={conv}
          id={detail.id}
          generating={loading}
          anchor={detail.anchor}
          onClose={() => setDetail(null)}
          onRerun={(opts) => void triggerManualRefresh(opts)}
        />
      ) : null}
      {historyPresent ? (
        <div
          id={historyId}
          className="weq-int-history-slot"
          inert={historyClosing || undefined}
          aria-hidden={historyClosing || undefined}
        >
          <ReplySuggestionHistory
            key={`${kind}:${conv}`}
            history={history}
            currentRoundId={latestRound?.id === archivedRound?.id ? undefined : latestRound?.id}
            archivedWhileFetching={archivedWhileFetching}
            onDetails={(id, anchor) => setDetail({ scope, id, anchor })}
            onInsert={onInsert}
            onLocate={onLocate}
          />
        </div>
      ) : null}
      <div
        className="weq-int-suggest-bar"
        aria-busy={loading}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse') return;
          exitRef.current?.cancel();
          setPointerInBar(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') setPointerInBar(false);
        }}
      >
        <button
          type="button"
          className="weq-int-suggest-refresh weq-int-suggest-locate"
          title="定位到当前推荐的最后一条输入消息"
          aria-label="定位到当前推荐的最后一条输入消息"
          disabled={!onLocate || !currentTarget}
          onClick={() => currentTarget && void onLocate?.(currentTarget)}
        >
          <Lightbulb size={12} className="weq-int-suggest-icon" aria-hidden />
        </button>
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {loading
            ? '正在生成推荐回复…'
            : error
              ? `推荐回复失败：${error}`
              : waitingForPointer
                ? '移开鼠标后显示新推荐回复'
                : list.length
                  ? '推荐回复已更新'
                  : emptyText}
        </span>
        <div className="weq-int-suggest-viewport">
          <div key={`${kind}:${conv}`} ref={trackRef} className="weq-int-suggest-track">
            {waitingForPointer && list.length === 0 ? (
              <span className="weq-int-suggest-empty">移开鼠标后显示推荐回复</span>
            ) : loading && list.length === 0 ? (
              <span className="weq-int-suggest-empty weq-int-suggest-progress">
                <span>{liveStageText}</span>
                {liveProgress?.preprocessCanSkip ? (
                  <button
                    type="button"
                    className="weq-int-suggest-skip"
                    disabled={skippingPreprocess}
                    onClick={async () => {
                      if (skippingPreprocess) return;
                      setSkippingPreprocess(true);
                      try {
                        await client.account.intentSense.skipSuggestionPreprocess?.mutate({
                          kind,
                          conv,
                        });
                      } finally {
                        setSkippingPreprocess(false);
                      }
                    }}
                  >
                    {skippingPreprocess ? '正在跳过…' : '跳过读图'}
                  </button>
                ) : null}
              </span>
            ) : expiredAge !== null ? (
              <span className="weq-int-suggest-empty weq-int-suggest-expired" title={emptyText}>
                <span className="weq-int-suggest-expired-label">上次推荐已过期</span>
                <span className="weq-int-suggest-expired-age">
                  {' '}
                  · <NumericText>{expiredAge}</NumericText>前
                </span>
              </span>
            ) : list.length === 0 ? (
              <span className="weq-int-suggest-empty" title={error ?? emptyText}>
                {emptyText}
              </span>
            ) : (
              <div className="weq-int-suggest-round">
                {list.map((s) => (
                  <button
                    key={`${s.tone ?? ''}:${s.text}`}
                    type="button"
                    className="weq-int-suggest-pill"
                    title={`${s.tone ? `[${s.tone}] ` : ''}${s.text}\n点击填入输入框`}
                    onClick={() => onInsert(s.text)}
                  >
                    {s.tone ? <span className="weq-int-suggest-tone">{s.tone}</span> : null}
                    <span className="weq-int-suggest-text">{s.text}</span>
                  </button>
                ))}
                {error ? (
                  <span className="weq-int-suggest-error" title={error}>
                    更新失败
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </div>
        <div className="weq-int-suggest-actions">
          <button
            type="button"
            className={`weq-int-suggest-refresh${loading && list.length > 0 ? ' is-progress' : ''}`}
            title={
              loading
                ? `当前阶段：${liveStageText}（点击查看详情${liveProgress?.preprocessCanSkip ? '或跳过预处理' : ''}）`
                : '查看当前推荐详情'
            }
            aria-label="查看当前推荐详情"
            disabled={!currentRound && !loading}
            onClick={(event) =>
              setDetail({
                scope,
                id: loading ? undefined : currentRound?.id,
                anchor: event.currentTarget,
              })
            }
          >
            <Info size={12} />
          </button>
          <button
            type="button"
            className={`weq-int-suggest-refresh weq-int-suggest-action${loading && !showStop ? ' is-busy' : ''}`}
            title={
              showStop
                ? '停止推荐回复'
                : error
                  ? '重试推荐回复'
                  : showStart
                    ? '开始推荐回复'
                    : '换一批'
            }
            aria-label={showStop ? '停止推荐回复' : showStart ? '开始推荐回复' : '换一批建议'}
            aria-busy={loading}
            disabled={stopping}
            onMouseEnter={() => setActionHovered(true)}
            onMouseLeave={() => setActionHovered(false)}
            onFocus={() => setActionHovered(true)}
            onBlur={() => setActionHovered(false)}
            onClick={async () => {
              if (loading) {
                if (stopping) return;
                const expected = scope;
                const stoppedContext = messageContext;
                setStopping(true);
                try {
                  await client.account.intentSense.stopSuggestions.mutate({ kind, conv });
                  if (requestContext.current === expected) {
                    requestEpoch.current++;
                    setStopped(stoppedContext);
                    setBusy(false);
                  }
                } catch (error) {
                  notificationToast.push({
                    tone: 'error',
                    message: '停止推荐回复失败',
                    detail: error instanceof Error ? error.message : String(error),
                  });
                } finally {
                  setStopping(false);
                }
                return;
              }
              await triggerManualRefresh();
            }}
          >
            {showStop ? (
              <Square size={12} />
            ) : showStart ? (
              <Play size={12} />
            ) : (
              <RefreshCw size={12} />
            )}
          </button>
          <button
            type="button"
            className="weq-int-suggest-refresh"
            title={historyOpen ? '收起回复历史' : '展开回复历史'}
            aria-label={historyOpen ? '收起回复历史' : '展开回复历史'}
            aria-expanded={historyOpen}
            aria-controls={historyId}
            onClick={() => setHistoryScope(historyOpen ? null : scope)}
          >
            {historyOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
        </div>
      </div>
    </div>
  );
}
