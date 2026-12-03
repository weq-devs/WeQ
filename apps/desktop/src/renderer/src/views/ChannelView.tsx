import {
  useEffect,
  useEffectEvent,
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
  MessageCircle,
  MessagesSquare,
  Plus,
  RefreshCw,
  ThumbsUp,
  WifiOff,
} from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import { formatListTimestamp } from '@weq/time';
import type { AppRouter } from '../../../shared/router';
import { EmptyState } from '../components/EmptyState';
import { FaceEmoji } from '../components/FaceEmoji';
import { GuildCommentsDialog, type GuildCommentsTarget } from '../components/GuildCommentsDialog';
import { GuildMessageList } from '../components/GuildMessageList';
import { GuildVoiceRoomView } from '../components/GuildVoiceRoom';
import { openMediaPreview } from '../components/mediaPreviewStore.shared';
import { QqAvatar } from '../components/QqAvatar';
import { TimeLabel } from '../components/TimeLabel';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { openExternalLink } from '../lib/openExternalLink';
import { trpc } from '../trpc/client';
import '../styles/channel.css';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
type GuildInfo = GuildOutput['info'];
type FeedCard = GuildOutput['feed']['items'][number];
type FeedImage = FeedCard['images'][number];

const countFormat = new Intl.NumberFormat();
const queryOptions = { staleTime: 30_000, cacheTime: 60_000, retry: false } as const;
const emptyBinding = { expectedAccountUin: '', expectedAccountConfigId: '' };

/** 单图按原比例缩进这个框；过长、过宽的图裁到 1:2 ~ 3:1。 */
const SINGLE_IMAGE = { width: 320, height: 240 } as const;

function officialUrl(guild: string) {
  return `https://pd.qq.com/g/${encodeURIComponent(guild)}`;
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
  openGuild,
  onOpenComments,
}: {
  post: FeedCard;
  openGuild?: (id: string) => void;
  onOpenComments?: () => void;
}) {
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
        {post.likeCount != null && (
          <span title="获赞数">
            <ThumbsUp size={14} aria-hidden />
            <span className="sr-only">获赞 </span>
            {countFormat.format(post.likeCount)}
          </span>
        )}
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
  // 面板被切走时收起评论弹窗，避免遮罩留在别的页面之上。
  useEffect(() => {
    if (!active) setCommentsTarget(null);
  }, [active]);
  const contentRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    contentRef.current?.scrollTo(0, 0);
  }, [guild, channelId, tab]);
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
  const messageItems = useMemo(() => {
    const seen = new Set<string>();
    const items = (messages.data?.pages ?? []).flatMap((page) =>
      page.items.filter((message) => {
        if (seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      }),
    );
    return items.reverse();
  }, [messages.data]);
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
      title: plain(post.title) || plain(post.content),
      webUrl: post.guild ? postUrl(post) : undefined,
    });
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
                  <h2>{subchannel?.name ?? info.data?.name ?? (guild ? '频道' : '首页动态')}</h2>
                  {!subchannel && info.data?.profile && <p>{info.data.profile}</p>}
                </div>
              </div>
              {info.data && memberships.data && !joinedGuild && (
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
            {info.isError ? (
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
                {messageItems.length > 0 && messages.hasNextPage && (
                  <div className="weq-channel-pagination">
                    {messages.isError && <small role="status">更早的消息加载失败</small>}
                    <button
                      type="button"
                      className="weq-channel-button"
                      disabled={messages.isFetchingNextPage}
                      onClick={() => void messages.fetchNextPage({ cancelRefetch: false })}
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
    </section>
  );
}
