/**
 * 输入联想梗图条 —— 输入框上方、回复建议条之上的一行关键词联想表情。
 *
 * 设计约束（性能优先）：
 *
 *   1. **打字期间零工作**：正文变化只推给一个 ref 回调（不触发 chatPane 重渲染），
 *      组件自己重置 timer；输入静止 {@link DEBOUNCE_MS} 后才做词表判定。
 *   2. **词表只在第一次需要时加载**：`resources/meme-suggest/words.json` 由
 *      `weq-asset://` 取一次，构建模块级 `Set<string>`；判定是 O(1) 的 `has()`。
 *   3. **不在词库里就什么都不做**：判定不命中直接返回 `null`，不挂请求、不发网络包。
 *   4. **图片全部 lazy**：结果最多 50 张，`loading="lazy"` + `decoding="async"`，
 *      横向滚动容器不虚拟化（固定尺寸节点足够便宜）。
 *   5. 命中后结果由主进程 5 分钟缓存，前端 `staleTime` 同为 5 分钟 —— 删一个字再
 *      打回来不会重新发包。
 *
 * 交互：点击一张图**直接发送**（不写进输入框），发送中该卡片置灰。
 */

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import { ChevronLeft, ChevronRight, Sparkles } from 'lucide-react';
import { ShimmerImage } from '../ShimmerImage';
import { useClosingContent } from '../../hooks/useClosingContent';
import { trpc } from '../../trpc/client';
import { resourceUrl } from '../../lib/resourceUrl';
import { fadeInSurface, prefersReducedMotion, surfaceMotionTiming } from '../../lib/surfaceMotion';
import type { MemeSendItem } from './types';
import '../../styles/meme-suggest.css';

/** 输入静止多久后才判定 / 查询。给得比一般搜索大：联想不能跟着每一次按键抖。 */
const DEBOUNCE_MS = 400;
/** 查询结果缓存时长，与主进程 `MemeSuggestService` 的 5 分钟一致。 */
const STALE_MS = 5 * 60 * 1000;

// ───────────────────────── 词库 ─────────────────────────

let wordSet: Set<string> | null = null;
let wordMaxLength = 0;
let wordLoad: Promise<Set<string> | null> | null = null;

/**
 * 懒加载关联词表。失败返回 `null` 并允许下次重试 —— 文件缺失不应该让组件
 * 反复 fetch，也不应该抛错打断输入。
 */
function loadWords(): Promise<Set<string> | null> {
  if (wordSet) return Promise.resolve(wordSet);
  if (!wordLoad) {
    wordLoad = fetch(resourceUrl('meme-suggest', 'words.json'), { cache: 'force-cache' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { words?: unknown } | null) => {
        const words = Array.isArray(data?.words)
          ? data.words.filter((word): word is string => typeof word === 'string')
          : [];
        if (!words.length) {
          wordLoad = null;
          return null;
        }
        wordSet = new Set(words);
        // 词表里最长的一条实测 24 字符（「........................」），长度上限必须
        // 从数据里算 —— 写死一个更小的值会误杀合法长词。
        wordMaxLength = words.reduce((max, word) => Math.max(max, word.length), 0);
        return wordSet;
      })
      .catch(() => {
        wordLoad = null;
        return null;
      });
  }
  return wordLoad;
}

/**
 * 抽取「可参与匹配的整段关键词」。
 *
 * 含图片 / 表情 token（`[[chat:…]]`）、换行、超过词库最长词长都直接放弃 ——
 * 更长的输入不可能是词表里的整词，没必要去查 `Set`。
 */
function keywordOf(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > wordMaxLength) return null;
  if (/[\r\n]/.test(trimmed)) return null;
  if (trimmed.includes('[[')) return null;
  return trimmed;
}

/** 组件所需的发送结果形状（只取渲染要用的字段）。 */
type MemeItem = MemeSendItem & {
  thumbWidth: number;
  thumbHeight: number;
};

const EMPTY_ITEMS: MemeItem[] = [];

export function MemeSuggestBar({
  subscribeText,
  onSendMeme,
  onBusyChange,
  trackRef,
  scope,
}: {
  /**
   * 订阅输入框正文。宿主只在 ref 上回调、不 setState —— 逐键打字不会让 chatPane
   * 重渲染。返回取消订阅函数。
   */
  subscribeText: (listener: (text: string) => void) => () => void;
  /** 点击一张图直接发送；抛错由调用方决定怎么提示。 */
  onSendMeme: (item: MemeSendItem) => Promise<void>;
  /** 有图正在发送时通知外层。 */
  onBusyChange?: (busy: boolean) => void;
  /** 挂载点需要把轨道 ref 交给外层做布局诊断。 */
  trackRef?: RefObject<HTMLDivElement | null>;
  /** 会话切换时立即清空退场残留。 */
  scope?: string;
}): ReactElement | null {
  const [wordsReady, setWordsReady] = useState(() => wordSet !== null);
  const [keyword, setKeyword] = useState('');
  const [sendingId, setSendingId] = useState<string | null>(null);
  const latestText = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 词库只在第一次真正需要时加载（组件首次挂载即开始，失败静默）。
  useEffect(() => {
    if (wordSet) return;
    let alive = true;
    void loadWords().then((words) => {
      if (alive && words) setWordsReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 正文 → 静止后的关键词。每次按键只是重置 timer，没有词表 / 网络工作。
  const settle = useEffectEvent(() => {
    const candidate = keywordOf(latestText.current);
    if (!candidate || !wordSet?.has(candidate)) {
      setKeyword((current) => (current === '' ? current : ''));
      return;
    }
    setKeyword((current) => (current === candidate ? current : candidate));
  });
  useEffect(() => {
    if (!wordsReady) return;
    const listener = (text: string) => {
      latestText.current = text;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => settle(), DEBOUNCE_MS);
    };
    const unsubscribe = subscribeText(listener);
    return () => {
      unsubscribe();
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [subscribeText, wordsReady]);

  const query = trpc.account.memeSuggest.search.useQuery(
    { keyword },
    {
      enabled: keyword !== '',
      staleTime: STALE_MS,
      cacheTime: STALE_MS,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
      retry: false,
    },
  );
  const items: MemeItem[] =
    keyword !== '' && query.data && !query.data.unavailable
      ? (query.data.items as MemeItem[])
      : EMPTY_ITEMS;
  const activePayload = useMemo(() => (items.length ? { keyword, items } : null), [keyword, items]);
  const displayed = useClosingContent(activePayload, scope, surfaceMotionTiming.exit);
  const closing = activePayload === null && displayed !== null;
  const displayedItems = displayed?.items ?? EMPTY_ITEMS;
  const displayedKeyword = displayed?.keyword ?? '';

  const scrollRef = useRef<HTMLDivElement>(null);
  const previousKeyword = useRef('');
  const [overflow, setOverflow] = useState({ back: false, forward: false });
  const updateOverflow = useEffectEvent(() => {
    const track = scrollRef.current;
    if (!track) return;
    const back = track.scrollLeft > 1;
    const forward = track.scrollLeft + track.clientWidth < track.scrollWidth - 1;
    setOverflow((current) =>
      current.back === back && current.forward === forward ? current : { back, forward },
    );
  });
  useLayoutEffect(() => {
    const track = scrollRef.current;
    track?.scrollTo({ left: 0 });
    const prev = previousKeyword.current;
    previousKeyword.current = displayedKeyword;
    if (prev && displayedKeyword && prev !== displayedKeyword) {
      const motion = fadeInSurface(track, { from: 0.35, duration: surfaceMotionTiming.enter });
      return () => motion?.cancel();
    }
  }, [displayedKeyword]);
  useLayoutEffect(() => {
    const track = scrollRef.current;
    if (!track) return;
    updateOverflow();
    track.addEventListener('scroll', updateOverflow, { passive: true });
    const observer = new ResizeObserver(updateOverflow);
    observer.observe(track);
    return () => {
      track.removeEventListener('scroll', updateOverflow);
      observer.disconnect();
    };
  }, [displayedItems]);

  const scrollByPage = useCallback((direction: 1 | -1) => {
    const track = scrollRef.current;
    if (!track) return;
    track.scrollBy({
      left: direction * track.clientWidth * 0.8,
      behavior: prefersReducedMotion(track) ? 'auto' : 'smooth',
    });
  }, []);

  const send = async (item: MemeItem) => {
    if (sendingId) return;
    setSendingId(item.id);
    onBusyChange?.(true);
    try {
      await onSendMeme(item);
    } finally {
      setSendingId(null);
      onBusyChange?.(false);
    }
  };

  if (!displayedItems.length) return null;

  return (
    <div
      className={`weq-meme-suggest${closing ? ' is-closing' : ''}`}
      aria-label="输入联想表情"
      aria-hidden={closing || undefined}
      inert={closing || undefined}
    >
      <span className="weq-meme-suggest-lead" aria-hidden>
        <Sparkles size={12} />
      </span>
      <button
        type="button"
        className="weq-meme-suggest-nav"
        aria-label="向前翻页"
        disabled={closing || !overflow.back}
        onClick={() => scrollByPage(-1)}
      >
        <ChevronLeft size={14} />
      </button>
      <div className="weq-meme-suggest-viewport">
        <div
          className="weq-meme-suggest-track"
          ref={(node) => {
            scrollRef.current = node;
            if (trackRef) trackRef.current = node;
          }}
        >
          {displayedItems.map((item) => {
            const busy = sendingId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`weq-meme-suggest-item${busy ? ' is-sending' : ''}`}
                title={`发送表情：${item.id.slice(0, 8)}`}
                disabled={closing || sendingId !== null}
                onClick={() => void send(item)}
              >
                <ShimmerImage
                  src={item.thumbUrl}
                  alt=""
                  width={64}
                  height={64}
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
              </button>
            );
          })}
        </div>
      </div>
      <button
        type="button"
        className="weq-meme-suggest-nav"
        aria-label="向后翻页"
        disabled={closing || !overflow.forward}
        onClick={() => scrollByPage(1)}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}
