import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import {
  ChevronDown,
  ChevronUp,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { ReportManifest } from '@weq/service';
import { z } from 'zod/v3';
import { ALL_TIME_YEAR, reportEraLabel, reportPeriodLabel } from '@weq/service/report-time';
import { client, trpc } from '../../trpc/client';
import { EmptyState } from '../../components/EmptyState';
import { AnnualReportStage } from './AnnualReportStage';
import { AnnualReportEntry } from './AnnualReportEntry';
import { renderReportPage } from './pageRegistry.shared';
import { usePrefersReducedMotion } from './Odometer.shared';
import { applyReportFont, clearReportFont } from './reportFont';
import {
  ReportViewContext,
  type PageTurnGuard,
  type ReportViewContextValue,
} from './reportContext';
import '../../styles/annual-report.css';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { usePageDataCache, usePageState } from '../../components/PageSnapshots.shared';
import { pageValue } from '../../lib/pageSnapshots';
import { useMobileBack } from '../../hooks/useMobileNavigation';
import { scheduleBackgroundLoad } from '../../lib/backgroundLoad';
import type { ExportSlide } from './exportHtml';
import type { AnalysisScope } from '../analysis/model';

type PageState = { status: 'idle' | 'loading' | 'ok' | 'error'; data?: unknown; error?: string };
type CachedReportPage =
  | { version: string; status: 'ok'; data: unknown }
  | { version: string; status: 'unavailable' };
type CachedReportPages = { pages: Record<string, CachedReportPage> };

const ENTRY_SLIDE = 'entry';
const reportSlideSchema = z.object({ year: pageValue.number, pageId: z.string() }).nullable();
const SLIDE_EXIT_MS = 360;
const EMPTY_PAGES: ReportManifest['pages'] = [];
const IDLE_PAGE: PageState = { status: 'idle' };
const EMPTY_SLIDES: ExportSlide[] = [];
const ReportPageContent = memo(function ReportPageContent({
  page,
  data,
  active,
}: {
  page: ReportManifest['pages'][number];
  data: unknown;
  active: boolean;
}) {
  return renderReportPage(page, data, active);
});

/**
 * 每页真正的等待工作。年度报告页面共享同一批内存缓存，但每个页面的统计仍然
 * 各自要扫自己的那几列 / 解自己的正文 —— 这里把它翻译成人话，告诉用户主进程
 * 此刻卡在哪一步，而不是只转一个圈。
 */
function computationDescription(pageId: string): string {
  switch (pageId) {
    case 'overview':
      return '正在扫描私聊与群聊消息，统计这一年发出 / 收到多少条';
    case 'dress':
      return '正在扫描这一年发出的消息，统计用过的气泡、字体与挂件';
    case 'spark':
      return '正在按「会话 × 日期」扫私聊记录，找最忙的一天与最长火花';
    case 'friends':
      return '正在把同一天的私聊记录归到每个好友，排出好友榜';
    case 'openers':
      return '正在按 5 小时静默间隔切分私聊，数每段聊天由谁先开口';
    case 'rhythm':
      return '正在把发出的消息按星期与小时归桶，还原你的作息';
    case 'voice':
      return '正在逐条解码你发出的消息并分词，最慢的一页，请稍候';
    case 'home':
      return '正在统计各群发言量，并读取说得最多的那个群的正文';
    case 'at':
      return '正在扫描群消息正文，数你 @ 过谁、谁在人群里喊过你';
    case 'poke':
      return '正在扫描群消息正文，数戳一戳与被戳的那些一下';
    case 'echo':
      return '正在扫描群消息正文，找那些被大家接住的同一句话';
    case 'months':
      return '正在把私聊按月分桶，排出每个月的聊天第一名';
    case 'mate':
      return '正在扫群成员与好友名册，计算跨群兴趣重合度';
    case 'qzone':
      return '正在从你的 QQ 空间逐页拉取说说（需要 QQ 在线）';
    case 'end':
      return '正在收尾这一份报告';
    default:
      return '正在本地统计这一年';
  }
}

/**
 * 整页等待态 —— 展示已完成的页数。年份可选列表出现之后，剩下的
 * “等待”基本都发生在某一页的统计上：已完成页数 / 总页数就是能稳定给出的进度，
 * 正在算的那页再由 {@link computationDescription} 告诉用户具体在扫什么。
 */
function ReportPageLoading({
  page,
  order,
  readyCount,
  total,
  queued,
}: {
  page: ReportManifest['pages'][number];
  order: number;
  readyCount: number;
  total: number;
  queued: boolean;
}): ReactElement {
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - (total > 0 ? readyCount / total : 0));
  return (
    <div className="weq-report-page-status is-progress" role="status" aria-live="polite">
      <div
        className="weq-report-page-ring"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={readyCount}
        aria-label="年度报告统计进度"
        aria-valuetext={`已完成 ${readyCount} / ${total} 页`}
      >
        <svg viewBox="0 0 104 104" aria-hidden>
          <circle className="weq-report-page-ring-track" cx="52" cy="52" r={radius} />
          <circle
            className="weq-report-page-ring-bar"
            cx="52"
            cy="52"
            r={radius}
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 52 52)"
          />
        </svg>
        <span className="weq-report-page-ring-count weq-number">
          {readyCount}
          <small>/{total}</small>
        </span>
      </div>
      <p className="weq-report-page-status-title">
        {queued ? '排队等待统计' : '正在整理'}第 {order} 页 · {page.title}
      </p>
      {!queued && <p className="weq-report-page-status-desc">{computationDescription(page.id)}</p>}
    </div>
  );
}

export function AnnualReportView({
  configuredYear,
  scope,
  instanceKey,
}: {
  configuredYear?: number;
  scope?: AnalysisScope;
  instanceKey?: string;
} = {}): ReactElement {
  const active = useTabActive();
  /**
   * `null` = 还没选过，让服务端决定开屏口径（最近一个真的有数据的年份）。
   * 不再默认 `new Date().getFullYear()` —— 今年可能一条都没发过，那样开屏
   * 就落在一个空报告上。选定之后才带上 `year` 查询。
   */
  const [selectedYear, setYear] = usePageState(
    'report:year',
    null,
    pageValue.number.nullable(),
    false,
    configuredYear === undefined,
  );
  const year = configuredYear ?? selectedYear;
  const manifestQuery = trpc.account.annualReport.getManifest.useQuery(
    {
      ...(year == null ? {} : { year }),
      ...scope,
      ...(instanceKey ? { reportInstance: instanceKey } : {}),
    },
    {
      refetchOnWindowFocus: false,
      staleTime: configuredYear === undefined ? 60_000 : Infinity,
      // 切年份时保留上一份目录继续展示、后台静默换新：availableYears（可选年份
      // 列表）本就不随年份变化，不该陪着闪一次 skeleton。
      keepPreviousData: true,
      enabled: active,
    },
  );
  /** 服务端回填的口径 —— 首次加载时它就是「开屏该看哪一段」的答案。 */
  const effectiveYear = year ?? manifestQuery.data?.year ?? ALL_TIME_YEAR;

  return (
    <ReportDeckView
      key={JSON.stringify([
        configuredYear,
        instanceKey,
        scope?.expectedAccountUin,
        scope?.expectedAccountConfigId,
      ])}
      year={effectiveYear}
      manifest={manifestQuery.data ?? null}
      manifestCurrent={manifestQuery.data?.year === effectiveYear}
      manifestLoading={manifestQuery.isLoading}
      manifestFetching={manifestQuery.isFetching}
      manifestError={manifestQuery.error?.message ?? null}
      onSelectYear={setYear}
      entry={configuredYear === undefined}
      scope={scope}
      onRetry={() => void manifestQuery.refetch()}
    />
  );
}

function ReportDeckView({
  year,
  manifest,
  manifestCurrent,
  manifestLoading,
  manifestFetching,
  manifestError,
  onSelectYear,
  entry,
  scope,
  onRetry,
}: {
  year: number;
  manifest: ReportManifest | null;
  manifestCurrent: boolean;
  manifestLoading: boolean;
  manifestFetching: boolean;
  manifestError: string | null;
  onSelectYear: (year: number) => void;
  entry: boolean;
  scope?: AnalysisScope;
  onRetry: () => void;
}): ReactElement {
  const tabActive = useTabActive();
  const pageCache = usePageDataCache();
  const pageOffset = entry ? 1 : 0;
  /**
   * manifest 里现在只带“候选页”（不再逐页探测资格）。真正会出现在 deck 里的
   * 页存在 `pages` state 里：某页 `getPageData` 返回 `unavailable` 时把它摘掉，
   * 这样年份选择不用等整份报告的资格扫描，翻页也不会遇到“今年没有这页”的哑页。
   */
  const candidatePages = manifestCurrent ? (manifest?.pages ?? EMPTY_PAGES) : EMPTY_PAGES;
  const cacheKey = useMemo(
    () => JSON.stringify(['report:pages', year, manifest?.scope ?? null]),
    [year, manifest?.scope],
  );
  const deckKey = useMemo(
    () =>
      JSON.stringify([
        year,
        manifest?.scope ?? null,
        candidatePages.map((page) => [page.id, page.version ?? '']),
      ]),
    [year, manifest?.scope, candidatePages],
  );
  const pageVersionsRef = useRef(new Map<string, string>());
  pageVersionsRef.current = new Map(candidatePages.map((page) => [page.id, page.version ?? '']));
  const [savedSlide, setSavedSlide] = usePageState(
    'report:slide',
    null,
    reportSlideSchema,
    false,
    entry,
  );
  const savedSlideRef = useRef(savedSlide);
  savedSlideRef.current = savedSlide;
  const restoreSnapshot = useCallback(() => {
    const cached = entry ? pageCache.read<CachedReportPages>(cacheKey)?.pages : undefined;
    const pages: ReportManifest['pages'] = [];
    const states: Record<string, PageState> = {};
    for (const page of candidatePages) {
      const version = page.version ?? '';
      const hit = cached?.[page.id];
      if (hit && hit.version === version) {
        if (hit.status === 'unavailable') continue;
        states[page.id] = { status: 'ok', data: hit.data };
      }
      pages.push(page);
    }
    const saved = savedSlideRef.current;
    const savedIndex =
      saved?.year === year ? pages.findIndex((page) => page.id === saved.pageId) : -1;
    const index = savedIndex < 0 ? 0 : savedIndex + pageOffset;
    return { deck: { pages, index }, states };
  }, [entry, pageCache, cacheKey, candidatePages, year, pageOffset]);
  const [{ pages, index }, setDeck] = useState(() => restoreSnapshot().deck);
  /** 该口径下所有候选页都因没有「自己发出的消息」被摘掉（可能有收到的消息）。 */
  const noOwnData = candidatePages.length > 0 && pages.length === 0;
  /**
   * 旧入口保留年份页；工具确认的报告不再重复选年，从第一张实际报告开始。
   * pageOffset 同时决定页码、边界和删除不可用页后的定位。
   */
  const setIndex = useCallback(
    (index: number) => {
      if (entry) {
        const pageId = pages[index - pageOffset]?.id;
        setSavedSlide(pageId ? { year, pageId } : null);
      }
      setDeck((deck) => (deck.index === index ? deck : { ...deck, index }));
    },
    [entry, pages, pageOffset, year, setSavedSlide],
  );
  const [states, setStates] = useState<Record<string, PageState>>(() => restoreSnapshot().states);
  const appliedDeckKeyRef = useRef(deckKey);
  const generationRef = useRef(0);
  const fontRequest = useRef(0);
  const inFlight = useRef(new Map<string, Promise<void>>());
  const reduceMotion = usePrefersReducedMotion();
  /** 全屏播放的宿主：元素级全屏请求打在报告根节点上，应用自己的标题栏与图标栏留在外面。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const pageScroll = useRef(new Map<string, number>());
  const homeCardIndex = useRef(0);
  /** 报告内的浮层宿主（目前只有 QQ 空间分享灯箱）—— 详见 ReportViewContextValue。 */
  const overlayHostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tabActive || !rootRef.current?.querySelector('[data-layout="reading"]')) return;
    rootRef.current
      .querySelector<HTMLElement>('.weq-report-tick[aria-current="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [index, tabActive]);
  /** 由 fullscreenchange 同步，不自己猜：Esc 退出时按钮文案也要跟着回正。 */
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [immersive, setImmersive] = useState(false);
  useMobileBack(
    immersive && tabActive,
    () => setImmersive(false),
    90,
    () => rootRef.current,
  );
  useEffect(() => {
    if (!immersive) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setImmersive(false);
      }
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [immersive]);
  /**
   * 报告主字体。装扮页选中「最爱字体」后写在这里，作用于整份报告 —— 已经翻过的
   * 总览页、这一页、结尾页，以及之后加入的任何一页。换年份 / 离开报告时还原。
   */
  const [reportFontId, setReportFontIdState] = useState(0);
  /**
   * 当前页注册的翻页守卫，供「我的主场」先处理轮盘转动。
   * 存在 ref 里而不是 state：注册/注销发生在页面的 effect 里，用 state 会让
   * context value 变化再触发页面重渲，绕回来又重新注册。
   */
  const guardRef = useRef<PageTurnGuard | null>(null);
  const registerPageGuard = useCallback((guard: PageTurnGuard) => {
    guardRef.current = guard;
    return () => {
      // 只清掉自己那个 —— 翻页时新页可能已经先注册上来了。
      if (guardRef.current === guard) guardRef.current = null;
    };
  }, []);
  const runPageGuard = useCallback(
    (direction: 1 | -1) => guardRef.current?.(direction) ?? false,
    [],
  );

  const setReportFontId = useCallback((itemId: number | null) => {
    // applyReportFont 会先把 ttf 加载好再落 CSS；失败时静默还原（返回 false），
    // 所以 state 以它的返回值为准，不以点击意图为准。
    const request = ++fontRequest.current;
    void applyReportFont(itemId, [rootRef.current, overlayHostRef.current]).then((ok) => {
      if (fontRequest.current === request) setReportFontIdState(ok && itemId ? itemId : 0);
    });
  }, []);

  useLayoutEffect(() => {
    if (appliedDeckKeyRef.current === deckKey) return;
    appliedDeckKeyRef.current = deckKey;
    const restored = restoreSnapshot();
    setDeck(restored.deck);
    setStates(restored.states);
    inFlight.current.clear();
    pageScroll.current.clear();
    homeCardIndex.current = 0;
    generationRef.current += 1;
    setReportFontIdState(0);
    fontRequest.current++;
    clearReportFont([rootRef.current, overlayHostRef.current]);
  }, [deckKey, restoreSnapshot]);

  /**
   * 全屏播放：把整个报告根节点交给 Fullscreen API。
   *
   * 用元素级全屏而不是「把窗口拉大」—— 报告根节点之外还有应用自己的标题栏和
   * 左侧图标栏，元素级全屏能把它们一起挡在 fullscreen 层之外，只留报告本身。
   * 退出有两条路：浏览器原生的 Esc，或再点一次这个按钮；两条路都触发
   * fullscreenchange，按钮文案据此同步。
   */
  const toggleFullscreen = useCallback(() => {
    const element = rootRef.current;
    if (!element) return;
    if (immersive) {
      setImmersive(false);
      return;
    }
    if (document.fullscreenElement === element) {
      void document.exitFullscreen();
      return;
    }
    if (typeof element.requestFullscreen !== 'function') {
      setImmersive(true);
      return;
    }
    // 被浏览器拒绝（不是用户手势、权限策略等）时静默 —— 报告本身照常可用。
    void element.requestFullscreen().catch(() => setImmersive(true));
  }, [immersive]);

  useEffect(() => {
    const onFullscreenChange = (): void => {
      setIsFullscreen(document.fullscreenElement === rootRef.current);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  // 离开报告时把注入的换字样式收干净，别影响应用其余部分。
  useEffect(() => {
    const fontTargets = [rootRef.current, overlayHostRef.current];
    return () => {
      generationRef.current++;
      inFlight.current.clear();
      fontRequest.current++;
      clearReportFont(fontTargets);
    };
  }, []);

  // 报告是全视口的固定舞台：进来时把页面滚回顶部，上一屏可能已经滚到别处。
  useEffect(() => {
    if (entry) window.scrollTo(0, 0);
  }, [entry]);

  /** 回到第 0 页（年份选择海报）。错误/空态用它兜底：海报是常驻的第 0 页。 */
  const backToEntry = useCallback(() => setIndex(0), [setIndex]);

  /** 本页今年没有数据：把它从 deck 摘掉，并保持“当前正在看的内容”不跳变。 */
  const dropUnavailablePage = useCallback(
    (pageId: string): void => {
      if (entry) {
        setSavedSlide((saved) => (saved?.year === year && saved.pageId === pageId ? null : saved));
      }
      setDeck((deck) => {
        const original = deck.pages.findIndex((page) => page.id === pageId);
        if (original < 0) return deck;
        const removed = original + pageOffset;
        const pages = deck.pages.filter((page) => page.id !== pageId);
        // 前面的候选页被摘掉时仍停留在同一页；当前页被摘则由后继填上。
        const next = removed < deck.index ? deck.index - 1 : deck.index;
        return { pages, index: Math.max(0, Math.min(next, pages.length + pageOffset - 1)) };
      });
      setStates((current) => {
        const rest = { ...current };
        delete rest[pageId];
        return rest;
      });
    },
    [entry, pageOffset, setSavedSlide, year],
  );

  const cachePageResult = useCallback(
    (
      pageId: string,
      entryValue: { status: 'ok'; data: unknown } | { status: 'unavailable' },
    ): void => {
      if (!entry) return;
      const version = pageVersionsRef.current.get(pageId) ?? '';
      const existing = pageCache.read<CachedReportPages>(cacheKey);
      pageCache.write(cacheKey, {
        pages: {
          ...existing?.pages,
          [pageId]:
            entryValue.status === 'ok'
              ? { version, status: 'ok', data: entryValue.data }
              : { version, status: 'unavailable' },
        },
      } satisfies CachedReportPages);
    },
    [entry, pageCache, cacheKey],
  );

  /** 加载一页；成功/失败都 resolve，让顺序队列继续往下走。 */
  const loadPage = useCallback(
    async (pageId: string): Promise<void> => {
      const currentGeneration = generationRef.current;
      const pending = inFlight.current.get(pageId);
      if (pending) return pending;
      let work!: Promise<void>;
      const clearInFlight = () => {
        if (inFlight.current.get(pageId) === work) inFlight.current.delete(pageId);
      };
      work = (async () => {
        setStates((current) => ({ ...current, [pageId]: { status: 'loading' } }));
        try {
          const result = await client.account.annualReport.getPageData.query({
            year,
            pageId,
            ...scope,
          });
          clearInFlight();
          if (generationRef.current !== currentGeneration) return;
          if (result.status === 'ok') {
            cachePageResult(pageId, { status: 'ok', data: result.data });
            setStates((current) => ({ ...current, [pageId]: { status: 'ok', data: result.data } }));
          } else if (result.status === 'unavailable') {
            cachePageResult(pageId, { status: 'unavailable' });
            dropUnavailablePage(pageId);
          } else {
            setStates((current) => ({
              ...current,
              [pageId]: { status: 'error', error: result.error?.message ?? '页面加载失败' },
            }));
          }
        } catch (error) {
          clearInFlight();
          if (generationRef.current !== currentGeneration) return;
          setStates((current) => ({
            ...current,
            [pageId]: {
              status: 'error',
              error: error instanceof Error ? error.message : String(error),
            },
          }));
        } finally {
          clearInFlight();
        }
      })();
      inFlight.current.set(pageId, work);
      await work;
    },
    [year, dropUnavailablePage, scope, cachePageResult],
  );

  const onEntry = entry && index === 0;
  const currentPage = pages[index - pageOffset];
  const currentSlide = onEntry ? ENTRY_SLIDE : currentPage?.id;
  const [navigation, setNavigation] = useState({
    current: currentSlide,
    index,
    leaving: undefined as string | undefined,
    direction: 1,
  });
  // 同一页因前面的候选页被摘掉而改变序号时，保留页面和滚动位置。
  if (navigation.current !== currentSlide || navigation.index !== index) {
    setNavigation({
      current: currentSlide,
      index,
      leaving: navigation.current !== currentSlide ? navigation.current : navigation.leaving,
      direction: index >= navigation.index ? 1 : -1,
    });
  }
  const leaving = tabActive && !reduceMotion ? navigation.leaving : undefined;
  useEffect(() => {
    if (!navigation.leaving) return;
    const finish = () => setNavigation((nav) => ({ ...nav, leaving: undefined }));
    if (!leaving) {
      finish();
      return;
    }
    const timer = window.setTimeout(finish, SLIDE_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving, navigation]);

  const currentStatus = currentPage ? states[currentPage.id]?.status : undefined;
  useLayoutEffect(() => {
    if (!tabActive || !currentSlide || (currentStatus !== 'ok' && !onEntry)) return;
    const slide = rootRef.current?.querySelector<HTMLElement>(
      '[data-layout="reading"] .weq-report-slide.is-active',
    );
    if (slide) slide.scrollTop = pageScroll.current.get(currentSlide) ?? 0;
  }, [tabActive, currentSlide, currentStatus, onEntry]);

  // 本地统计只维持一个请求，翻页时下一笔优先处理当前页。QQ 空间走
  // 独立网络，慢请求不挡住本地卡片，也不因连续翻页重复启动。
  useEffect(() => {
    if (!tabActive || onEntry || !manifestCurrent) return;
    const isIdle = (pageId: string) => !states[pageId] && !inFlight.current.has(pageId);
    const localBusy = [...inFlight.current.keys()].some((pageId) => pageId !== 'qzone');
    const nextLocal = pages.find((page) => page.id !== 'qzone' && isIdle(page.id));
    const qzone = pages.find((page) => page.id === 'qzone' && isIdle(page.id));

    if (currentPage && isIdle(currentPage.id) && (currentPage.id === 'qzone' || !localBusy)) {
      void loadPage(currentPage.id);
      return;
    }
    const next = localBusy ? (!nextLocal ? qzone : undefined) : (nextLocal ?? qzone);
    if (next)
      return scheduleBackgroundLoad(() => {
        if (isIdle(next.id)) return loadPage(next.id);
      }, SLIDE_EXIT_MS);
  }, [tabActive, onEntry, manifestCurrent, currentPage, pages, states, loadPage]);

  const retryPage = (pageId: string) => {
    setStates((current) => {
      const next = { ...current };
      delete next[pageId];
      return next;
    });
  };

  const moveTo = useCallback(
    (next: number) => {
      setIndex(Math.max(0, Math.min(pages.length + pageOffset - 1, next)));
    },
    [pages.length, pageOffset, setIndex],
  );

  const scopeLabel = useMemo(() => {
    const scope = manifest?.scope;
    if (!scope) return '';
    return [scope.includeC2c && '私聊', scope.includeGroups && '群聊'].filter(Boolean).join(' + ');
  }, [manifest?.scope]);

  const contextValue = useMemo<ReportViewContextValue>(
    () => ({
      year,
      scopeLabel,
      readScope: scope,
      slides: EMPTY_SLIDES,
      reportFontId,
      setReportFontId,
      registerPageGuard,
      homeCardIndex,
      overlayHostRef,
    }),
    [year, scopeLabel, scope, reportFontId, setReportFontId, registerPageGuard, overlayHostRef],
  );

  const readyPages = useMemo(
    () =>
      pages.flatMap((page) =>
        states[page.id]?.status === 'ok' ? [{ page, data: states[page.id]?.data }] : [],
      ),
    [pages, states],
  );
  const endContext = useMemo(
    () => ({ ...contextValue, slides: readyPages }),
    [contextValue, readyPages],
  );

  if ((manifestLoading && !manifest) || (!entry && !manifestCurrent && manifestFetching)) {
    return (
      <div className="weq-report-root weq-report-loading">
        <LoaderCircle className="weq-report-spin" size={32} aria-label="正在加载年度报告" />
      </div>
    );
  }
  if (!manifest) {
    return (
      <div className="weq-report-root weq-report-error">
        <p>年度报告目录加载失败</p>
        <button type="button" onClick={onRetry}>
          <RefreshCw size={16} />
          返回重试
        </button>
      </div>
    );
  }
  if ((manifestCurrent && candidatePages.length === 0) || (!entry && noOwnData)) {
    return (
      <div className="weq-report-root weq-report-empty">
        <EmptyState
          icon={<Sparkles />}
          title={`${reportEraLabel(year)}还没有可讲的卡片`}
          body="至少需要发出过一条私聊或群聊消息，年度报告才会出现。"
        />
        <button type="button" onClick={entry ? backToEntry : onRetry}>
          {entry ? '换个年份' : '重新读取'}
        </button>
      </div>
    );
  }

  const readyCount = readyPages.length;
  const visiblePages = pages.filter((page) => page.id === currentSlide || page.id === leaving);

  return (
    <div
      className="weq-report-root is-deck"
      ref={rootRef}
      data-playing={tabActive ? 'yes' : 'no'}
      data-entry={onEntry ? 'yes' : 'no'}
      data-immersive={immersive || undefined}
    >
      <div className="weq-report-chrome">
        <button
          type="button"
          className="weq-report-fullscreen"
          onClick={toggleFullscreen}
          aria-pressed={isFullscreen || immersive}
          aria-label={isFullscreen || immersive ? '退出全屏播放' : '全屏播放'}
          title={isFullscreen || immersive ? '退出全屏（Esc）' : '全屏播放'}
        >
          {isFullscreen || immersive ? (
            <Minimize2 size={14} aria-hidden />
          ) : (
            <Maximize2 size={14} aria-hidden />
          )}
          <span>{isFullscreen || immersive ? '退出全屏' : '全屏播放'}</span>
        </button>
        <div className="weq-report-brand">
          <span
            className={`weq-report-brand-year${year === ALL_TIME_YEAR ? ' is-all-time' : ' weq-number'}`}
          >
            {reportPeriodLabel(year)}
          </span>
          <span className="weq-report-brand-name">
            {year === ALL_TIME_YEAR ? '全部记录' : '年度报告'}
          </span>
          {scopeLabel ? <span className="weq-report-brand-scope">{scopeLabel}</span> : null}
        </div>
        <div className="weq-report-progress">
          <span className="weq-number">
            {String(Math.max(1, index - pageOffset + 1)).padStart(2, '0')}
          </span>
          <span className="weq-report-progress-slash" aria-hidden>
            /
          </span>
          <span className="weq-report-progress-total weq-number">
            {String(pages.length).padStart(2, '0')}
          </span>
        </div>
      </div>

      <AnnualReportStage
        index={index}
        count={pages.length + pageOffset}
        onIndexChange={moveTo}
        guard={runPageGuard}
      >
        {entry && (onEntry || leaving === ENTRY_SLIDE) && (
          <div
            className={`weq-report-slide${onEntry ? ' is-active' : ''}`}
            data-slide-direction={navigation.direction}
            aria-hidden={!onEntry || !tabActive}
            inert={!onEntry || !tabActive}
            tabIndex={onEntry && tabActive ? 0 : -1}
          >
            <div className="weq-report-entry-wrap">
              <AnnualReportEntry
                manifest={manifest}
                loading={manifestLoading}
                isFetching={manifestFetching || !manifestCurrent}
                error={manifestError}
                noOwnData={noOwnData}
                selectedYear={year}
                onSelectYear={(nextYear) => {
                  if (nextYear !== year) setSavedSlide(null);
                  onSelectYear(nextYear);
                }}
                onGenerate={() => moveTo(1)}
              />
            </div>
          </div>
        )}
        {visiblePages.map((page) => {
          const pageIndex = pages.indexOf(page);
          const state = states[page.id] ?? IDLE_PAGE;
          const current = page.id === currentSlide;
          const active = current && tabActive;
          return (
            <div
              className={`weq-report-slide${current ? ' is-active' : ''}`}
              key={page.id}
              data-slide-direction={navigation.direction}
              aria-hidden={!active}
              inert={!active}
              tabIndex={active ? 0 : -1}
              onScroll={
                active && state.status === 'ok'
                  ? (event) => pageScroll.current.set(page.id, event.currentTarget.scrollTop)
                  : undefined
              }
            >
              {state.status === 'loading' || state.status === 'idle' ? (
                <ReportPageLoading
                  page={page}
                  order={pageIndex + 1}
                  readyCount={readyCount}
                  total={pages.length}
                  queued={state.status === 'idle'}
                />
              ) : null}
              {state.status === 'error' ? (
                <div className="weq-report-page-status">
                  <p>{state.error}</p>
                  <button type="button" onClick={() => retryPage(page.id)}>
                    <RefreshCw size={16} />
                    重试
                  </button>
                </div>
              ) : null}
              {state.status === 'ok' ? (
                <ReportViewContext.Provider value={page.id === 'end' ? endContext : contextValue}>
                  <ReportPageContent page={page} data={state.data} active={active} />
                </ReportViewContext.Provider>
              ) : null}
            </div>
          );
        })}
      </AnnualReportStage>

      <div className="weq-report-rail" aria-label="报告翻页">
        <button
          type="button"
          className="weq-report-rail-arrow"
          onClick={() => moveTo(index - 1)}
          disabled={index === 0}
          aria-label="上一页"
        >
          <ChevronUp size={16} aria-hidden />
        </button>
        <div className="weq-report-ticks">
          {pages.map((page, pageIndex) => (
            <button
              key={page.id}
              type="button"
              className={`weq-report-tick${pageIndex + pageOffset === index ? ' is-active' : ''}`}
              onClick={() => moveTo(pageIndex + pageOffset)}
              aria-label={`第 ${pageIndex + 1} 页：${page.title}`}
              aria-current={pageIndex + pageOffset === index}
            >
              <span className="weq-report-tick-name" aria-hidden>
                {page.title}
              </span>
              <span className="weq-report-tick-mark" aria-hidden />
            </button>
          ))}
        </div>
        <button
          type="button"
          className="weq-report-rail-arrow"
          onClick={() => moveTo(index + 1)}
          disabled={index === pages.length + pageOffset - 1}
          aria-label="下一页"
        >
          <ChevronDown size={16} aria-hidden />
        </button>
      </div>
      <div className="weq-report-hint" data-visible={index === 1 ? 'yes' : 'no'}>
        <span className="weq-report-hint-arrow" aria-hidden />
        向下滑动继续
      </div>
      {/* 报告内的浮层宿主 —— 全屏播放时分享灯箱挂这里，否则仍挂 body。详见 reportContext.ts。 */}
      <div className="weq-report-overlay" ref={overlayHostRef} />
    </div>
  );
}
