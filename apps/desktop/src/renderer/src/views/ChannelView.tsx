import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Hash, MessagesSquare, Plus, RefreshCw, WifiOff } from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { EmptyState } from '../components/EmptyState';
import { FaceEmoji } from '../components/FaceEmoji';
import { QqAvatar } from '../components/QqAvatar';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { openExternalLink } from '../lib/openExternalLink';
import { trpc } from '../trpc/client';
import '../styles/channel.css';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
type GuildInfo = GuildOutput['info'];
type FeedCard = GuildOutput['feed']['items'][number];

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
const queryOptions = { staleTime: 30_000, cacheTime: 60_000, retry: false } as const;
const emptyBinding = { expectedAccountUin: '', expectedAccountConfigId: '' };

function officialUrl(guild: string) {
  return `https://pd.qq.com/g/${encodeURIComponent(guild)}`;
}

function FeedPost({ post, openGuild }: { post: FeedCard; openGuild?: (id: string) => void }) {
  return (
    <article className="weq-channel-post">
      <header>
        {post.author && <strong>{post.author}</strong>}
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
          <time dateTime={new Date(post.timestamp).toISOString()}>
            {dateFormat.format(post.timestamp)}
          </time>
        )}
      </header>
      {post.title && <h3>{post.title}</h3>}
      {post.content.length > 0 && (
        <p className="weq-channel-post-text">
          {post.content.map((part, index) => {
            const key = `${post.id}:${index}`;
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
        </p>
      )}
      {post.images.length > 0 && (
        <div className="weq-channel-post-images">
          {post.images.map((image) => (
            <img
              key={image}
              src={image}
              alt="帖子图片"
              loading="lazy"
              referrerPolicy="no-referrer"
            />
          ))}
        </div>
      )}
      {post.guild && (
        <button
          className="weq-channel-text-button"
          type="button"
          onClick={() =>
            void openExternalLink(
              `${officialUrl(post.guild)}/post/${encodeURIComponent(post.id)}${post.channelId ? `?subc=${encodeURIComponent(post.channelId)}` : ''}`,
            )
          }
        >
          查看原帖
        </button>
      )}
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
    <nav className="weq-channel-subchannels" aria-label="子频道列表">
      <button type="button" aria-pressed={!channelId} onClick={() => onSelect(undefined)}>
        频道动态
      </button>
      {[...groups, { id: 'remaining', name: '', channels: remaining }].map((group) =>
        group.channels.length ? (
          <div className="weq-channel-subchannel-group" key={group.id}>
            {group.name && <h3>{group.name}</h3>}
            {group.channels.map((channel) => (
              <button
                type="button"
                key={channel.id}
                aria-pressed={channelId === channel.id}
                onClick={() => onSelect(channel.id)}
              >
                <Hash size={15} aria-hidden />
                {channel.name}
              </button>
            ))}
          </div>
        ) : null,
      )}
    </nav>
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
  const contentRef = useRef<HTMLDivElement>(null);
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
  const canShowFeed = !guild || (!!info.data && (!channelId || subchannel?.type === 7));
  const feedInput = { ...input, guild, channelId, tab: channelId ? ('latest' as const) : tab };
  const feed = trpc.account.guild.feed.useInfiniteQuery(feedInput, {
    ...queryOptions,
    staleTime: Infinity,
    enabled: enabled && canShowFeed,
    getNextPageParam: (page) => page.next ?? undefined,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const posts = useMemo(
    () => [
      ...new Map(
        feed.data?.pages.flatMap((page) => page.items.map((post) => [post.id, post] as const)),
      ).values(),
    ],
    [feed.data],
  );

  function openGuild(id: string | undefined) {
    setGuild(id);
    setChannelId(undefined);
    setFindGuild(false);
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
        <h1>QQ 频道</h1>
        <div className="weq-channel-account">
          <QqAvatar uin={binding?.expectedAccountUin} url={avatarUrl} size={30} />
          <span>{nickname}</span>
          <button
            type="button"
            className="weq-channel-button"
            aria-label="频道私聊"
            onClick={onOpenDirect}
          >
            <MessagesSquare size={17} aria-hidden /> 频道私聊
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
              <button type="button" aria-pressed={!guild} onClick={() => openGuild(undefined)}>
                首页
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
                  <Plus size={17} aria-hidden />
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
              {memberships.data?.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={item.number === guild || item.id === info.data?.id}
                  onClick={() => openGuild(item.number)}
                >
                  <Hash size={16} aria-hidden />
                  {item.name}
                </button>
              ))}
            </nav>
            {info.data && (
              <Subchannels info={info.data} channelId={channelId} onSelect={setChannelId} />
            )}
          </aside>
          <div className="weq-channel-content" ref={contentRef}>
            <div className="weq-channel-heading">
              <div>
                <h2>{subchannel?.name ?? info.data?.name ?? (guild ? '频道' : '首页动态')}</h2>
                {!subchannel && info.data?.profile && <p>{info.data.profile}</p>}
              </div>
              {info.data &&
                memberships.data &&
                !memberships.data.some(({ id }) => id === info.data?.id) && (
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
                        `${officialUrl(info.data?.number ?? guild ?? '')}${subchannel?.type === 1 ? `/text/${channelId}` : `?subc=${channelId}`}`,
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
                        最热
                      </button>
                      <button
                        type="button"
                        aria-pressed={tab === 'latest'}
                        onClick={() => setTab('latest')}
                      >
                        最新
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="weq-channel-button"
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
                    <RefreshCw size={16} aria-hidden />
                  </button>
                </div>
                {posts.map((post) => (
                  <FeedPost key={post.id} post={post} openGuild={guild ? undefined : openGuild} />
                ))}
                {feed.isInitialLoading && <EmptyState title="正在加载动态…" role="status" />}
                {feed.isError && (
                  <EmptyState title="动态加载失败" body={feed.error.message} role="status" />
                )}
                {feed.isSuccess && posts.length === 0 && !feed.hasNextPage && (
                  <EmptyState title="暂无动态" role="status" />
                )}
                {feed.hasNextPage && (
                  <button
                    type="button"
                    className="weq-channel-button weq-channel-more"
                    disabled={feed.isFetching || !enabled}
                    onClick={() => void feed.fetchNextPage()}
                  >
                    {feed.isFetchingNextPage ? '正在加载…' : '加载更多'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
