import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactElement,
} from 'react';
import {
  ChevronRight,
  Clock,
  Compass,
  Flame,
  Hash,
  Loader2,
  MessageCircle,
  MessagesSquare,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  Share2,
  ThumbsUp,
  UsersRound,
  WifiOff,
  X,
} from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import { formatListTimestamp } from '@weq/time';
import type { AppRouter } from '../../../shared/router';
import { EmptyState } from '../components/EmptyState';
import { FaceEmoji } from '../components/FaceEmoji';
import { GuildCommentsDialog, type GuildCommentsTarget } from '../components/GuildCommentsDialog';
import { GuildMembersDialog } from '../components/GuildMembersDialog';
import { GuildMessageList, type GuildMessage } from '../components/GuildMessageList';
import { GuildPostComposer } from '../components/GuildPostComposer';
import { GuildVoiceRoomView } from '../components/GuildVoiceRoom';
import { openMediaPreview } from '../components/mediaPreviewStore.shared';
import { QqAvatar } from '../components/QqAvatar';
import { TimeLabel } from '../components/TimeLabel';
import { useToast } from '../components/Toast.shared';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { openExternalLink } from '../lib/openExternalLink';
import { client, trpc } from '../trpc/client';
import { fadeInSurface } from '../lib/surfaceMotion';
import '../styles/channel.css';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
type GuildInfo = GuildOutput['info'];
type FeedCard = GuildOutput['feed']['items'][number];
type FeedImage = FeedCard['images'][number];
type SearchHit = GuildOutput['search']['items'][number];

const countFormat = new Intl.NumberFormat();
const queryOptions = { staleTime: 30_000, cacheTime: 60_000, retry: false } as const;
const emptyBinding = { expectedAccountUin: '', expectedAccountConfigId: '' };

/** 单图按原比例缩进这个框；过长、过宽的图裁到 1:2 ~ 3:1。 */
const SINGLE_IMAGE = { width: 320, height: 240 } as const;

function officialUrl(guild: string) {
  return `https://pd.qq.com/g/${encodeURIComponent(guild)}`;
}

/** 点赞、分享等帖子操作共用的定位参数；缺省字段不传，保留 referer 的降级路径。 */
function postTarget(post: FeedCard) {
  return {
    guildId: post.guildId,
    feedId: post.id,
    ...(post.channelId ? { channelId: post.channelId } : {}),
    ...(post.authorTinyId ? { authorTinyId: post.authorTinyId } : {}),
    ...(post.timestamp ? { createTime: String(Math.floor(post.timestamp / 1000)) } : {}),
  };
}

function postUrl(post: FeedCard) {
  const url = `${officialUrl(post.guild)}/post/${encodeURIComponent(post.id)}`;
  return post.channelId ? `${url}?subc=${encodeURIComponent(post.channelId)}` : url;
}

function singleImageStyle({ width, height }: FeedImage): CSSProperties | undefined {
  if (!width || !height) return undefined;
  const ratio = Math.min(Math.max(width / height, 1 / 2), 3);
  return {
    width: Math.round(Math.min(SINGLE_IMAGE.width, SINGLE_IMAGE.height * ratio)),
    aspectRatio: ratio,
  };
}

/** 单图保持比例，多图排成统一方格；超出展示上限的张数叠在最后一格。 */
function FeedImages({ post }: { post: FeedCard }) {
  const { images } = post;
  if (!images.length) return null;
  const hidden = post.imageCount - images.length;
  const open = (initialIndex: number) =>
    openMediaPreview({
      items: images.map(({ url }) => ({ key: url, kind: 'image' as const, src: url })),
      initialIndex,
    });
  return (
    <div className="weq-channel-post-images" data-count={images.length}>
      {images.map((image, index) => (
        <button
          key={image.url}
          type="button"
          aria-label={`查看第 ${index + 1} 张图片`}
          style={images.length === 1 ? singleImageStyle(image) : undefined}
          onClick={() => open(index)}
        >
          <img
            src={image.url}
            alt=""
            loading="lazy"
            draggable={false}
            referrerPolicy="no-referrer"
          />
          {hidden > 0 && index === images.length - 1 && (
            <span className="weq-channel-post-more" aria-hidden>
              +{hidden}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** 帖子标题和正文共用的片段渲染：QQ 系统表情、@ 和普通文字。 */
function FeedSegments({ parts, idPrefix }: { parts: FeedCard['content']; idPrefix: string }) {
  return (
    <>
      {parts.map((part, index) => {
        const key = `${idPrefix}:${index}`;
        if (part.type === 'emoji')
          return <FaceEmoji key={key} element={{ faceId: part.id }} size="1.2em" />;
        if (part.type === 'mention')
          return (
            <span key={key} className="weq-channel-mention">
              {part.text}
            </span>
          );
        return <span key={key}>{part.text}</span>;
      })}
    </>
  );
}

function FeedPost({
  post,
  binding,
  openGuild,
  onOpenComments,
}: {
  post: FeedCard;
  binding: QQWriteBinding | null;
  openGuild?: (id: string) => void;
  onOpenComments?: () => void;
}) {
  const toast = useToast((state) => state.push);
  // 帖子接口不返回「我是否赞过」，这里按本次会话的点击状态显示；计数同步乐观更新。
  const [liked, setLiked] = useState(false);
  const [likeCount, setLikeCount] = useState(post.likeCount);
  const [likePending, setLikePending] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [shared, setShared] = useState(false);
  const actionable = Boolean(binding) && Boolean(post.guildId);
  // 用户点过之后以本地状态为准，避免刷新把乐观计数冲掉；未操作时跟随服务端。
  useEffect(() => {
    if (!liked) setLikeCount(post.likeCount);
  }, [liked, post.likeCount]);

  async function toggleLike() {
    if (!binding || !post.guildId || likePending) return;
    const next = !liked;
    setLiked(next);
    setLikeCount((count) => (count == null ? count : Math.max(0, count + (next ? 1 : -1))));
    setLikePending(true);
    try {
      await client.account.guild.like.mutate({ ...binding, target: postTarget(post), liked: next });
    } catch (error) {
      setLiked(!next);
      setLikeCount((count) => (count == null ? count : Math.max(0, count + (next ? -1 : 1))));
      toast({
        tone: 'error',
        title: next ? '点赞失败' : '取消点赞失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setLikePending(false);
    }
  }

  async function sharePost() {
    if (!binding || !post.guildId || sharing) return;
    setSharing(true);
    try {
      const { url } = await client.account.guild.share.query({
        ...binding,
        target: postTarget(post),
      });
      await navigator.clipboard.writeText(url);
      setShared(true);
      window.setTimeout(() => setShared(false), 1600);
      toast({ tone: 'success', title: '分享链接已复制', message: url });
    } catch (error) {
      toast({
        tone: 'error',
        title: '分享失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSharing(false);
    }
  }

  return (
    <article className="weq-channel-post">
      <header>
        <div className="weq-channel-post-author">
          <QqAvatar url={post.authorAvatarUrl} size={28} className="weq-channel-avatar" />
          {post.author && <strong>{post.author}</strong>}
        </div>
        {post.guildName &&
          (openGuild && post.guild ? (
            <button
              className="weq-channel-text-button"
              type="button"
              onClick={() => openGuild(post.guild)}
            >
              {post.guildName}
            </button>
          ) : (
            <span>{post.guildName}</span>
          ))}
        {post.timestamp && (
          <TimeLabel value={post.timestamp} precision="minute">
            {formatListTimestamp(post.timestamp)}
          </TimeLabel>
        )}
      </header>
      {post.title.length > 0 && (
        <h3>
          <FeedSegments parts={post.title} idPrefix={`${post.id}:title`} />
        </h3>
      )}
      {post.content.length > 0 && (
        <p className="weq-channel-post-text">
          <FeedSegments parts={post.content} idPrefix={post.id} />
        </p>
      )}
      <FeedImages post={post} />
      <footer className="weq-channel-post-footer">
        <button
          type="button"
          className="weq-channel-post-action"
          title={liked ? '取消点赞' : '点赞'}
          aria-label={liked ? '取消点赞' : '点赞'}
          aria-pressed={liked}
          disabled={!actionable || likePending}
          onClick={() => void toggleLike()}
        >
          {likePending ? (
            <Loader2 size={14} className="weq-spin" aria-hidden />
          ) : (
            <ThumbsUp size={14} fill={liked ? 'currentColor' : 'none'} aria-hidden />
          )}
          {likeCount != null ? countFormat.format(likeCount) : '赞'}
        </button>
        {post.commentCount != null &&
          (onOpenComments && post.guildId ? (
            <button
              type="button"
              className="weq-channel-comment-button"
              title="查看评论"
              onClick={onOpenComments}
            >
              <MessageCircle size={14} aria-hidden />
              <span className="sr-only">评论 </span>
              {countFormat.format(post.commentCount)}
            </button>
          ) : (
            <span title="评论数">
              <MessageCircle size={14} aria-hidden />
              <span className="sr-only">评论 </span>
              {countFormat.format(post.commentCount)}
            </span>
          ))}
        <button
          type="button"
          className="weq-channel-post-action"
          title={shared ? '链接已复制' : '分享链接'}
          aria-label={shared ? '分享链接已复制' : '分享链接'}
          disabled={!actionable || sharing}
          onClick={() => void sharePost()}
        >
          {sharing ? (
            <Loader2 size={14} className="weq-spin" aria-hidden />
          ) : (
            <Share2 size={14} aria-hidden />
          )}
          {shared ? '已复制' : '分享'}
        </button>
        {post.guild && (
          <button
            className="weq-channel-text-button"
            type="button"
            onClick={() => void openExternalLink(postUrl(post))}
          >
            查看原帖
          </button>
        )}
      </footer>
    </article>
  );
}

function Subchannels({
  info,
  channelId,
  onSelect,
}: {
  info: GuildInfo;
  channelId: string | undefined;
  onSelect: (id: string | undefined) => void;
}) {
  const channels = new Map(info.channels.map((channel) => [channel.id, channel]));
  const listed = new Set<string>();
  const groups = info.categories.map((category) => ({
    id: category.id,
    name: category.name,
    channels: category.channelIds.flatMap((id) => {
      const channel = channels.get(id);
      if (!channel || listed.has(id)) return [];
      listed.add(id);
      return [channel];
    }),
  }));
  const remaining = info.channels.filter(({ id }) => !listed.has(id));

  return (
    <div className="weq-channel-subchannels" role="group" aria-label="子频道列表">
      <button
        type="button"
        className="weq-channel-subchannel-entry"
        aria-pressed={!channelId}
        onClick={() => onSelect(undefined)}
      >
        频道动态
      </button>
      {[...groups, { id: 'remaining', name: '', channels: remaining }].map((group) =>
        group.channels.length ? (
          <div className="weq-channel-subchannel-group" key={group.id}>
            {group.name && <h3>{group.name}</h3>}
            {group.channels.map((channel) => (
              <button
                type="button"
                className="weq-channel-subchannel-entry"
                key={channel.id}
                aria-pressed={channelId === channel.id}
                onClick={() => onSelect(channel.id)}
              >
                <Hash size={14} aria-hidden />
                {channel.name}
              </button>
            ))}
          </div>
        ) : null,
      )}
    </div>
  );
}

export function ChannelView({
  active = true,
  initialDirectOpen = false,
  binding,
  nickname,
  avatarUrl,
  online,
  onOpenDirect,
}: {
  active?: boolean;
  initialDirectOpen?: boolean;
  binding: QQWriteBinding | null;
  nickname: string;
  avatarUrl?: string | null;
  online: boolean | undefined;
  onOpenDirect: () => void;
}): ReactElement {
  useEffect(() => {
    if (active && initialDirectOpen) onOpenDirect();
  }, [active, initialDirectOpen, onOpenDirect]);

  const [tab, setTab] = useState<'hot' | 'latest'>('hot');
  const [guild, setGuild] = useState<string>();
  const [channelId, setChannelId] = useState<string>();
  const [findGuild, setFindGuild] = useState(false);
  const [guildNumber, setGuildNumber] = useState('');
  const [guildNumberInvalid, setGuildNumberInvalid] = useState(false);
  const [commentsTarget, setCommentsTarget] = useState<GuildCommentsTarget | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [searchKeyword, setSearchKeyword] = useState('');
  // 面板被切走时收起浮层，避免遮罩留在别的页面之上。
  useEffect(() => {
    if (!active) {
      setCommentsTarget(null);
      setComposerOpen(false);
      setMembersOpen(false);
    }
  }, [active]);
  const contentRef = useRef<HTMLDivElement>(null);
  const channelViewKey = `${guild ?? ''}:${channelId ?? ''}:${tab}:${searchKeyword}`;
  const previousChannelViewKey = useRef(channelViewKey);
  useLayoutEffect(() => {
    if (previousChannelViewKey.current === channelViewKey) return;
    previousChannelViewKey.current = channelViewKey;
    const motion = fadeInSurface(contentRef.current);
    return () => motion?.cancel();
  }, [channelViewKey]);
  const moreRef = useRef<HTMLButtonElement>(null);
  const olderRef = useRef<HTMLDivElement>(null);
  // 往前翻页前记录滚动高度，插到顶部后按增量补回视口，阅读位置不跳。
  const olderAnchor = useRef<number | null>(null);
  // 已停靠到最新消息的视图键；文字子频道只在首次进入时跳到底部。
  const messageViewMarker = useRef('');
  // 列表不满一屏时哨兵一开头就可见；只有用户真向上滚过才自动续旧消息。
  const messagesScrolledUp = useRef(false);
  const settingsReady = Boolean(binding) && online === true;
  const { enabled } = useQQReadActivity(active && !initialDirectOpen && settingsReady);
  const utils = trpc.useUtils();
  const input = binding ?? emptyBinding;
  const memberships = trpc.account.guild.memberships.useQuery(input, { ...queryOptions, enabled });
  const info = trpc.account.guild.info.useQuery(
    { ...input, guild: guild ?? '' },
    { ...queryOptions, enabled: enabled && !!guild },
  );
  const subchannel = info.data?.channels.find(({ id }) => id === channelId);
  const joinedGuild = memberships.data?.find(({ id }) => id === info.data?.id);
  // 1 文字、2 语音、7 论坛都能在本地看；论坛走帖子列表，文字走消息流，语音走成员面板。
  const subchannelKind =
    channelId && subchannel
      ? subchannel.type === 1
        ? ('text' as const)
        : subchannel.type === 2
          ? ('voice' as const)
          : subchannel.type === 7
            ? ('forum' as const)
            : ('other' as const)
      : null;
  // 帖子、语音等视图从顶部开始；文字子频道停在最新消息（见下方消息列表）。
  const viewKey = `${guild ?? ''}:${channelId ?? ''}:${tab}`;
  const lastViewKey = useRef('');
  useEffect(() => {
    if (lastViewKey.current === viewKey) return;
    lastViewKey.current = viewKey;
    messagesScrolledUp.current = false;
    if (subchannelKind !== 'text') contentRef.current?.scrollTo(0, 0);
  }, [subchannelKind, viewKey]);
  useEffect(() => {
    const root = contentRef.current;
    if (subchannelKind !== 'text' || !root) return;
    const onScroll = () => {
      if (root.scrollTop > 0) messagesScrolledUp.current = true;
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => root.removeEventListener('scroll', onScroll);
  }, [subchannelKind, viewKey]);
  const canShowFeed = !guild || (!!info.data && (!channelId || subchannelKind === 'forum'));
  // 消息和语音接口只认内部数字频道 ID，不能用频道短号。
  const channelGuild = info.data?.id;
  const messages = trpc.account.guild.messages.useInfiniteQuery(
    { ...input, guild: channelGuild ?? '', channelId: channelId ?? '' },
    {
      ...queryOptions,
      staleTime: Infinity,
      enabled: enabled && subchannelKind === 'text',
      getNextPageParam: (page) => page.next ?? undefined,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );
  const voice = trpc.account.guild.voice.useQuery(
    { ...input, guild: channelGuild ?? '', channelId: channelId ?? '' },
    {
      ...queryOptions,
      enabled: enabled && subchannelKind === 'voice',
      // 房间成员会变化，前台可见时每 10s 刷新一次。
      refetchInterval: active ? 10_000 : false,
      refetchOnWindowFocus: true,
    },
  );
  // 和聊天窗口一致：最新的消息在底部，向上滚动加载更早的。
  // 每页内部按 seq 升序，但页是「最新 → 更早」的顺序返回的，因此要按页倒序
  // 拼接；不能再翻转整个数组，否则最新消息会跑到顶部、旧消息堆在下面。
  const messageItems = useMemo(() => {
    const seen = new Set<string>();
    const pages = messages.data?.pages ?? [];
    const items: GuildMessage[] = [];
    for (let index = pages.length - 1; index >= 0; index -= 1) {
      for (const message of pages[index]!.items) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        items.push(message);
      }
    }
    return items;
  }, [messages.data]);
  /** 手动「加载更早的消息」：同样先记锚点，失败时位置不动。 */
  function loadOlderMessages() {
    if (!messages.hasNextPage || messages.isFetchingNextPage) return;
    olderAnchor.current = contentRef.current?.scrollHeight ?? null;
    void messages.fetchNextPage({ cancelRefetch: false });
  }
  const loadOlderOnScroll = useEffectEvent(loadOlderMessages);
  // 新进入文字子频道（含从别的页面切回）时停在最新消息，之后的翻页不再跳底。
  const messageViewKey = `${guild ?? ''}:${channelId ?? ''}`;
  useLayoutEffect(() => {
    if (subchannelKind !== 'text' || messageItems.length === 0) return;
    const marker = `${messageViewKey}:${active}`;
    if (messageViewMarker.current === marker) return;
    messageViewMarker.current = marker;
    const root = contentRef.current;
    if (root) root.scrollTop = root.scrollHeight;
  }, [active, messageItems, messageViewKey, subchannelKind]);
  // 更早的一页插到顶部后，把新增高度补进 scrollTop，视口继续停在原来那条消息。
  useLayoutEffect(() => {
    const root = contentRef.current;
    const anchor = olderAnchor.current;
    if (!root || anchor === null || messages.isFetchingNextPage) return;
    olderAnchor.current = null;
    const grown = root.scrollHeight - anchor;
    if (grown > 0) root.scrollTop += grown;
  }, [messages.data, messages.isFetchingNextPage]);
  const feedInput = { ...input, guild, channelId, tab: channelId ? ('latest' as const) : tab };
  const feed = trpc.account.guild.feed.useInfiniteQuery(feedInput, {
    ...queryOptions,
    staleTime: Infinity,
    enabled: enabled && canShowFeed,
    getNextPageParam: (page) => page.next ?? undefined,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { posts, canContinueAutomatically } = useMemo(() => {
    const pages = feed.data?.pages ?? [];
    const unique = new Map<string, FeedCard>();
    let previousCount = 0;
    for (const page of pages) {
      previousCount = unique.size;
      for (const post of page.items) unique.set(post.id, post);
    }
    // 服务端有时只返回重复项。保留手动入口，避免列表高度不变时一直请求。
    return {
      posts: [...unique.values()],
      canContinueAutomatically: pages.length === 1 || unique.size > previousCount,
    };
  }, [feed.data]);

  // 频道全局搜索：帖子、频道和用户混排，结果在内容区取代频道正文。
  const search = trpc.account.guild.search.useInfiniteQuery(
    { ...input, keyword: searchKeyword },
    {
      ...queryOptions,
      staleTime: Infinity,
      enabled: enabled && searchKeyword.length > 0,
      getNextPageParam: (page) => page.next ?? undefined,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );
  const searchHits = useMemo(() => {
    const seen = new Set<string>();
    return (search.data?.pages ?? []).flatMap((page) =>
      page.items.filter((hit) => {
        if (seen.has(hit.id)) return false;
        seen.add(hit.id);
        return true;
      }),
    );
  }, [search.data]);

  // 文字子频道滚到顶部附近就自动续旧消息；滚动位置由上面的锚点补偿。
  const canAutoLoadOlder =
    subchannelKind === 'text' &&
    messageItems.length > 0 &&
    messages.hasNextPage &&
    !messages.isFetchingNextPage;
  useEffect(() => {
    const root = contentRef.current;
    const sentinel = olderRef.current;
    const Observer = root?.ownerDocument.defaultView?.IntersectionObserver;
    if (!canAutoLoadOlder || !root || !sentinel || !Observer) return;
    const observer = new Observer(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        if (messagesScrolledUp.current) loadOlderOnScroll();
      },
      { root, rootMargin: '160px 0px 0px' },
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
      observer.takeRecords();
    };
  }, [canAutoLoadOlder, messages.data]);

  const autoPage =
    enabled &&
    canShowFeed &&
    feed.hasNextPage &&
    !feed.isFetching &&
    !feed.isError &&
    canContinueAutomatically;
  const loadNextOnScroll = useEffectEvent(() => {
    if (autoPage) void feed.fetchNextPage({ cancelRefetch: false });
  });
  useEffect(() => {
    const root = contentRef.current;
    const more = moreRef.current;
    const Observer = root?.ownerDocument.defaultView?.IntersectionObserver;
    if (!autoPage || !root || !more || !Observer) return;
    const observer = new Observer(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        loadNextOnScroll();
      },
      { root, rootMargin: '0px 0px 240px' },
    );
    observer.observe(more);
    return () => {
      observer.disconnect();
      observer.takeRecords();
    };
  }, [autoPage, feed.data]);

  function openGuild(id: string | undefined) {
    setGuild(id);
    setChannelId(undefined);
    setFindGuild(false);
    setCommentsTarget(null);
    setComposerOpen(false);
    setMembersOpen(false);
    setKeyword('');
    setSearchKeyword('');
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    if (!enabled) return;
    const value = keyword.trim();
    if (!value) {
      setSearchKeyword('');
      return;
    }
    if (value === searchKeyword) void search.refetch();
    else setSearchKeyword(value);
  }

  function openSearchHit(hit: SearchHit) {
    const target = hit.guildNumber || hit.guildId;
    if (!target) return;
    openGuild(target);
    if (hit.channelId) setChannelId(hit.channelId);
  }

  function openComments(post: FeedCard) {
    if (!post.guildId) return;
    const plain = (parts: FeedCard['content']) =>
      parts
        .map((part) => ('text' in part ? part.text : ''))
        .join('')
        .trim();
    setCommentsTarget({
      guildId: post.guildId,
      feedId: post.id,
      ...(post.channelId ? { channelId: post.channelId } : {}),
      ...(post.authorTinyId ? { authorTinyId: post.authorTinyId } : {}),
      ...(post.timestamp ? { createTime: String(Math.floor(post.timestamp / 1000)) } : {}),
      title: plain(post.title) || plain(post.content),
      webUrl: post.guild ? postUrl(post) : undefined,
    });
  }

  function refreshAfterPost() {
    utils.account.guild.feed.setInfiniteData(
      feedInput,
      (data) =>
        data && {
          pages: data.pages.slice(0, 1),
          pageParams: data.pageParams.slice(0, 1),
        },
    );
    void feed.refetch();
  }

  function findChannel(event: FormEvent) {
    event.preventDefault();
    const value = guildNumber.trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
      setGuildNumberInvalid(true);
      return;
    }
    openGuild(value);
  }

  return (
    <section
      className="weq-channel-workspace weq-channel-native"
      aria-label="QQ 频道"
      hidden={!active}
    >
      <header className="weq-channel-bar">
        <div className="weq-channel-identity">
          <QqAvatar uin={binding?.expectedAccountUin} url={avatarUrl} size={36} />
          <div>
            <h1>QQ 频道</h1>
            <span>{nickname}</span>
          </div>
        </div>
        <form className="weq-channel-search" role="search" onSubmit={submitSearch}>
          <Search size={14} aria-hidden />
          <input
            aria-label="搜索频道内容"
            placeholder="搜索频道内容"
            maxLength={64}
            disabled={!enabled}
            value={keyword}
            onChange={(event) => setKeyword(event.currentTarget.value)}
          />
          {keyword && (
            <button
              type="button"
              className="weq-channel-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => {
                setKeyword('');
                setSearchKeyword('');
              }}
            >
              <X size={13} aria-hidden />
            </button>
          )}
        </form>
        <div className="weq-channel-account">
          <button
            type="button"
            className="weq-channel-button"
            aria-label="频道私聊"
            onClick={onOpenDirect}
          >
            <MessagesSquare size={15} aria-hidden /> 频道私聊
          </button>
        </div>
      </header>

      {online === false ? (
        <EmptyState
          title="QQ 未在线，无法使用频道"
          body="请登录当前账号的 QQ 并启用在线能力。"
          icon={<WifiOff />}
          role="status"
        />
      ) : !settingsReady ? (
        <EmptyState title="正在检查 QQ 在线状态…" role="status" />
      ) : (
        <div className="weq-channel-layout">
          <aside className="weq-channel-sidebar">
            <nav className="weq-channel-memberships" aria-label="我的频道">
              <button
                type="button"
                className="weq-channel-guild-entry"
                aria-pressed={!guild}
                onClick={() => openGuild(undefined)}
              >
                <Compass size={15} aria-hidden />
                首页动态
              </button>
              <div className="weq-channel-sidebar-heading">
                <h2>我的频道</h2>
                <button
                  type="button"
                  title="加入频道"
                  aria-label="加入频道"
                  aria-expanded={findGuild}
                  onClick={() => setFindGuild(!findGuild)}
                >
                  <Plus size={15} aria-hidden />
                </button>
              </div>
              {findGuild && (
                <form className="weq-channel-find" onSubmit={findChannel}>
                  <input
                    aria-label="频道号"
                    placeholder="输入频道号"
                    aria-invalid={guildNumberInvalid}
                    required
                    maxLength={128}
                    value={guildNumber}
                    onChange={(event) => {
                      setGuildNumber(event.currentTarget.value);
                      setGuildNumberInvalid(false);
                    }}
                  />
                  <button className="weq-channel-button" type="submit">
                    查找
                  </button>
                  {guildNumberInvalid && <small role="status">请输入有效的频道号</small>}
                </form>
              )}
              {memberships.isInitialLoading && <small role="status">正在加载我的频道…</small>}
              {memberships.isError && (
                <button
                  type="button"
                  onClick={() => void memberships.refetch()}
                  title={memberships.error.message}
                >
                  频道加载失败 · 重试
                </button>
              )}
              {memberships.data?.length === 0 && <small>还没有加入频道</small>}
              {memberships.data?.map((item) => {
                const expanded = item.number === guild || item.id === info.data?.id;
                return (
                  <div className="weq-channel-guild" key={item.id}>
                    <button
                      type="button"
                      className="weq-channel-guild-entry"
                      aria-pressed={expanded}
                      aria-expanded={expanded}
                      onClick={() => openGuild(item.number)}
                    >
                      <QqAvatar
                        url={item.avatarUrl}
                        size={22}
                        className="weq-channel-avatar weq-channel-guild-avatar"
                      />
                      <span className="weq-channel-guild-name">{item.name}</span>
                      <ChevronRight className="weq-channel-guild-chevron" size={14} aria-hidden />
                    </button>
                    {expanded && info.data && (
                      <Subchannels info={info.data} channelId={channelId} onSelect={setChannelId} />
                    )}
                  </div>
                );
              })}
              {guild && info.data && !joinedGuild && (
                <div className="weq-channel-guild">
                  <button
                    type="button"
                    className="weq-channel-guild-entry"
                    aria-pressed
                    aria-expanded
                  >
                    <QqAvatar
                      url={info.data.avatarUrl}
                      size={22}
                      className="weq-channel-avatar weq-channel-guild-avatar"
                    />
                    <span className="weq-channel-guild-name">{info.data.name}</span>
                    <ChevronRight className="weq-channel-guild-chevron" size={14} aria-hidden />
                  </button>
                  <Subchannels info={info.data} channelId={channelId} onSelect={setChannelId} />
                </div>
              )}
            </nav>
          </aside>
          <div className="weq-channel-content" ref={contentRef}>
            <div className="weq-channel-heading">
              <div className="weq-channel-heading-identity">
                {info.data && (
                  <QqAvatar
                    url={joinedGuild?.avatarUrl || info.data.avatarUrl}
                    size={36}
                    className="weq-channel-avatar weq-channel-guild-avatar"
                  />
                )}
                <div>
                  <h2>
                    {searchKeyword
                      ? `搜索「${searchKeyword}」`
                      : (subchannel?.name ?? info.data?.name ?? (guild ? '频道' : '首页动态'))}
                  </h2>
                  {!searchKeyword && !subchannel && info.data?.profile && (
                    <p>{info.data.profile}</p>
                  )}
                </div>
              </div>
              {info.data && (
                <div className="weq-channel-heading-actions">
                  {!searchKeyword && (
                    <button
                      type="button"
                      className="weq-channel-button"
                      aria-haspopup="dialog"
                      title="查看成员列表"
                      disabled={!enabled}
                      onClick={() => setMembersOpen(true)}
                    >
                      <UsersRound size={15} aria-hidden /> 成员
                    </button>
                  )}
                  {memberships.data && !joinedGuild && (
                    <button
                      type="button"
                      className="weq-channel-button"
                      onClick={() => {
                        if (info.data) void openExternalLink(officialUrl(info.data.number));
                      }}
                    >
                      在 QQ 网页加入
                    </button>
                  )}
                </div>
              )}
            </div>
            {searchKeyword ? (
              <section className="weq-channel-search-results" aria-label="频道搜索结果">
                <div className="weq-channel-feed-tools">
                  <span className="weq-channel-subchannel-kind">
                    频道全局搜索{searchHits.length > 0 ? ` · ${searchHits.length} 条` : ''}
                  </span>
                  <button
                    type="button"
                    className="weq-channel-button"
                    onClick={() => {
                      setKeyword('');
                      setSearchKeyword('');
                    }}
                  >
                    <X size={14} aria-hidden /> 退出搜索
                  </button>
                </div>
                {search.isInitialLoading ? (
                  <EmptyState title="正在搜索…" role="status" />
                ) : search.isError && searchHits.length === 0 ? (
                  <EmptyState
                    title="搜索失败"
                    body={search.error.message}
                    action={
                      <button
                        className="weq-channel-button"
                        type="button"
                        onClick={() => void search.refetch()}
                      >
                        重试
                      </button>
                    }
                  />
                ) : search.isSuccess && searchHits.length === 0 ? (
                  <EmptyState
                    title="没有找到相关内容"
                    body={`换一个关键词，或在 QQ 网页搜索「${searchKeyword}」。`}
                  />
                ) : (
                  searchHits.map((hit) => {
                    const target = hit.guildNumber || hit.guildId;
                    const webUrl = target
                      ? `${officialUrl(target)}${hit.feedId ? `/post/${encodeURIComponent(hit.feedId)}` : ''}${hit.channelId ? `?subc=${encodeURIComponent(hit.channelId)}` : ''}`
                      : '';
                    return (
                      <article className="weq-channel-search-hit" key={hit.id}>
                        {hit.image && (
                          <img src={hit.image} alt="" loading="lazy" referrerPolicy="no-referrer" />
                        )}
                        <div className="weq-channel-search-hit-body">
                          <h3>{hit.title || hit.snippet || '未命名内容'}</h3>
                          {hit.title && hit.snippet && <p>{hit.snippet}</p>}
                          <footer>
                            {hit.guildName && <span>{hit.guildName}</span>}
                            {hit.author && <span>@{hit.author}</span>}
                            {webUrl && (
                              <button
                                type="button"
                                className="weq-channel-text-button"
                                onClick={() => void openExternalLink(webUrl)}
                              >
                                在 QQ 网页查看
                              </button>
                            )}
                          </footer>
                        </div>
                        {target && (
                          <button
                            type="button"
                            className="weq-channel-button"
                            onClick={() => openSearchHit(hit)}
                          >
                            打开
                          </button>
                        )}
                      </article>
                    );
                  })
                )}
                {search.hasNextPage && (
                  <div className="weq-channel-pagination">
                    <button
                      type="button"
                      className="weq-channel-button"
                      disabled={search.isFetchingNextPage}
                      onClick={() => void search.fetchNextPage({ cancelRefetch: false })}
                    >
                      {search.isFetchingNextPage ? '正在加载…' : '加载更多结果'}
                    </button>
                  </div>
                )}
              </section>
            ) : info.isError ? (
              <EmptyState
                title="频道加载失败"
                body={info.error.message}
                action={
                  <div className="weq-channel-feed-tools">
                    <button
                      className="weq-channel-button"
                      type="button"
                      onClick={() => void info.refetch()}
                    >
                      重试
                    </button>
                    {guild && (
                      <button
                        className="weq-channel-button"
                        type="button"
                        onClick={() => void openExternalLink(officialUrl(guild))}
                      >
                        打开 QQ 网页
                      </button>
                    )}
                  </div>
                }
              />
            ) : guild && !info.data ? (
              <EmptyState title="正在加载频道…" role="status" />
            ) : subchannelKind === 'voice' ? (
              <GuildVoiceRoomView
                room={voice.data}
                loading={voice.isInitialLoading || voice.isFetching}
                failed={voice.isError}
                onRetry={() => void voice.refetch()}
              />
            ) : subchannelKind === 'text' ? (
              <>
                <div className="weq-channel-feed-tools">
                  <span className="weq-channel-subchannel-kind">文字子频道 · 只读</span>
                  <button
                    type="button"
                    className="weq-channel-icon-button"
                    title="刷新消息"
                    aria-label="刷新消息"
                    disabled={messages.isFetching}
                    onClick={() => void messages.refetch()}
                  >
                    <RefreshCw
                      size={15}
                      aria-hidden
                      className={messages.isFetching ? 'weq-spin' : undefined}
                    />
                  </button>
                </div>
                {/* 顶部是更早的消息入口，底部是最新消息（和聊天窗口一致）。 */}
                <div ref={olderRef} className="weq-channel-messages-top" aria-hidden />
                {messageItems.length > 0 && messages.hasNextPage && (
                  <div className="weq-channel-pagination">
                    {messages.isError && <small role="status">更早的消息加载失败</small>}
                    <button
                      type="button"
                      className="weq-channel-button"
                      disabled={messages.isFetchingNextPage}
                      onClick={loadOlderMessages}
                    >
                      {messages.isFetchingNextPage ? '正在加载更早的消息…' : '加载更早的消息'}
                    </button>
                  </div>
                )}
                {messages.isInitialLoading ? (
                  <EmptyState title="正在加载消息…" role="status" />
                ) : messages.isError && messageItems.length === 0 ? (
                  <EmptyState
                    title="消息加载失败"
                    body={messages.error.message}
                    action={
                      <button
                        className="weq-channel-button"
                        type="button"
                        onClick={() => void messages.refetch()}
                      >
                        重试
                      </button>
                    }
                  />
                ) : messageItems.length === 0 ? (
                  <EmptyState title="暂无消息" role="status" />
                ) : (
                  <GuildMessageList messages={messageItems} />
                )}
              </>
            ) : !canShowFeed ? (
              <EmptyState
                title={subchannel?.name ?? '子频道'}
                body="可在 QQ 网页打开这个子频道。"
                action={
                  <button
                    className="weq-channel-button"
                    type="button"
                    onClick={() =>
                      void openExternalLink(
                        `${officialUrl(info.data?.number ?? guild ?? '')}?subc=${channelId}`,
                      )
                    }
                  >
                    打开 QQ 网页
                  </button>
                }
              />
            ) : (
              <>
                <div className="weq-channel-feed-tools">
                  {!channelId && (
                    <div className="weq-channel-tabs" aria-label="动态排序">
                      <button
                        type="button"
                        aria-pressed={tab === 'hot'}
                        onClick={() => setTab('hot')}
                      >
                        <Flame size={14} aria-hidden />
                        最热
                      </button>
                      <button
                        type="button"
                        aria-pressed={tab === 'latest'}
                        onClick={() => setTab('latest')}
                      >
                        <Clock size={14} aria-hidden />
                        最新
                      </button>
                    </div>
                  )}
                  {guild && (
                    <button
                      type="button"
                      className="weq-channel-button weq-channel-compose-open"
                      disabled={!enabled || !info.data}
                      onClick={() => setComposerOpen(true)}
                    >
                      <PenLine size={14} aria-hidden /> 发帖
                    </button>
                  )}
                  <button
                    type="button"
                    className="weq-channel-icon-button"
                    title="刷新频道"
                    aria-label="刷新频道"
                    disabled={feed.isFetching || !enabled}
                    onClick={() => {
                      void memberships.refetch();
                      if (guild) void info.refetch();
                      utils.account.guild.feed.setInfiniteData(
                        feedInput,
                        (data) =>
                          data && {
                            pages: data.pages.slice(0, 1),
                            pageParams: data.pageParams.slice(0, 1),
                          },
                      );
                      void feed.refetch();
                    }}
                  >
                    <RefreshCw
                      size={15}
                      aria-hidden
                      className={feed.isFetching ? 'weq-spin' : undefined}
                    />
                  </button>
                </div>
                {posts.map((post) => (
                  <FeedPost
                    key={post.id}
                    post={post}
                    binding={enabled ? binding : null}
                    openGuild={guild ? undefined : openGuild}
                    onOpenComments={() => openComments(post)}
                  />
                ))}
                {feed.isInitialLoading && <EmptyState title="正在加载动态…" role="status" />}
                {feed.isError && !feed.hasNextPage && (
                  <EmptyState title="动态加载失败" body={feed.error.message} role="status" />
                )}
                {feed.isSuccess && posts.length === 0 && !feed.hasNextPage && (
                  <EmptyState title="暂无动态" role="status" />
                )}
                {feed.hasNextPage && (
                  <div className="weq-channel-pagination">
                    {feed.isError && <small role="status">下一页加载失败</small>}
                    <button
                      ref={moreRef}
                      type="button"
                      className="weq-channel-button"
                      disabled={feed.isFetching || !enabled}
                      onClick={() => void feed.fetchNextPage({ cancelRefetch: false })}
                    >
                      {feed.isFetchingNextPage ? '正在加载…' : feed.isError ? '重试' : '加载更多'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {commentsTarget && binding && (
        <GuildCommentsDialog
          target={commentsTarget}
          binding={binding}
          onClose={() => setCommentsTarget(null)}
        />
      )}
      {membersOpen && active && binding && info.data && (
        <GuildMembersDialog
          key={`${binding.expectedAccountConfigId}:${binding.expectedAccountUin}:${info.data.id}:${channelId ?? ''}`}
          binding={binding}
          guildId={info.data.id}
          guildName={info.data.name}
          channelId={subchannel?.id}
          channelName={subchannel?.name}
          enabled={enabled}
          onClose={() => setMembersOpen(false)}
        />
      )}
      {composerOpen && binding && info.data && (
        <GuildPostComposer
          binding={binding}
          guildId={info.data.id}
          {...(subchannelKind === 'forum' && channelId ? { channelId } : {})}
          {...(subchannelKind === 'forum' && subchannel ? { channelName: subchannel.name } : {})}
          onClose={() => setComposerOpen(false)}
          onPublished={refreshAfterPost}
        />
      )}
    </section>
  );
}
