/**
 * 频道帖子的评论与楼中楼。
 *
 * 数据形状由主进程 `guild.comments` / `guild.replies` 整理：顶层评论自带
 * 首批回复，更多回复按「上一批 ID」去重后继续拉取。界面沿用 QQ 空间的
 * 评论节奏（头像 + 昵称 + 正文 + 时间/操作），回复缩进一级并用「回复 @某人」
 * 标出楼中楼的指向。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, MessageCircle, RefreshCw, Send, X } from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { client, trpc } from '../trpc/client';
import { openExternalLink } from '../lib/openExternalLink';
import { openMediaPreview } from './mediaPreviewStore.shared';
import { useToast } from './Toast.shared';
import { uploadGuildImages } from '../lib/guildUpload';
import { Modal } from './Dialog';
import { FaceEmoji } from './FaceEmoji';
import { GuildRichEditor, type GuildRichEditorHandle } from './GuildRichEditor';
import { LoadingIndicator, PanelLoading } from './LoadingIndicator';
import { QqAvatar } from './QqAvatar';
import { formatRelativeTime } from '@weq/time';
import '../styles/guild-comments.css';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
export type GuildComment = GuildOutput['comments']['items'][number];
export type GuildReply = GuildComment['replies'][number];

export interface GuildCommentsTarget {
  /** 内部频道 ID（数字）。 */
  guildId: string;
  feedId: string;
  title?: string;
  /** 帖子详情在网页上的地址。 */
  webUrl?: string;
  /** 以下三项用于评论时的 referer 降级，缺省也能提交。 */
  channelId?: string;
  authorTinyId?: string;
  createTime?: string;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
const countFormat = new Intl.NumberFormat();
const retryOptions = { retry: false, staleTime: 30_000 } as const;

function timeLabel(value: number | null): string {
  if (value === null) return '';
  const relative = formatRelativeTime(value);
  return relative || dateFormat.format(value);
}

/** 正文片段：文字、@、系统表情；图片单独排成网格，点开走统一灯箱。 */
function GuildCommentText({ content }: { content: GuildComment['content'] }) {
  const images = content.flatMap((part) => (part.type === 'image' ? [part.url] : []));
  const hasText = content.some((part) => part.type !== 'image');
  return (
    <>
      {hasText && (
        <p className="weq-guild-comment-text">
          {content.map((part, index) => {
            const key = `${index}:${part.type}`;
            if (part.type === 'emoji')
              return <FaceEmoji key={key} element={{ faceId: part.id }} size="1.2em" />;
            // 图片片段已单独渲染在下方网格里，正文只保留文字与 @。
            if (part.type === 'image') return null;
            if (part.type === 'mention')
              return (
                <span key={key} className="weq-guild-comment-mention">
                  {part.text}
                </span>
              );
            return <span key={key}>{part.text}</span>;
          })}
        </p>
      )}
      {images.length > 0 && (
        <div className="weq-guild-comment-images" data-count={images.length}>
          {images.map((url) => (
            <button
              key={url}
              type="button"
              className="weq-guild-comment-image"
              onClick={() => openMediaPreview({ items: [{ key: url, kind: 'image', src: url }] })}
            >
              <img src={url} alt="评论图片" loading="lazy" referrerPolicy="no-referrer" />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function GuildAvatar({ url }: { url: string }) {
  return <QqAvatar url={url} size={28} className="weq-guild-comment-avatar" />;
}

/** 一条回复：`回复 @某人` 只在服务端给出被回复者昵称时显示。 */
function GuildReplyRow({ reply }: { reply: GuildReply }) {
  return (
    <li className="weq-guild-reply">
      <GuildAvatar url={reply.author.avatarUrl} />
      <div className="weq-guild-reply-body">
        <div className="weq-guild-comment-line">
          <strong className="weq-guild-comment-author">{reply.author.name || '频道用户'}</strong>
          {reply.targetName && (
            <>
              <span className="weq-guild-comment-reply-to">回复</span>
              <span className="weq-guild-comment-mention">@{reply.targetName}</span>
            </>
          )}
          <time className="weq-guild-comment-time">{timeLabel(reply.time)}</time>
        </div>
        <GuildCommentText content={reply.content} />
      </div>
    </li>
  );
}

function GuildCommentRow({
  guildId,
  feedId,
  comment,
  binding,
}: {
  guildId: string;
  feedId: string;
  comment: GuildComment;
  binding: { expectedAccountUin: string; expectedAccountConfigId: string };
}) {
  const [expanded, setExpanded] = useState(false);
  // 首批回复由评论接口带出；展开后才继续按游标取剩余的楼中楼。
  const [extra, setExtra] = useState<GuildReply[]>([]);
  const [next, setNext] = useState(comment.nextReply);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const replies = useMemo(() => {
    const seen = new Set<string>();
    return [...comment.replies, ...extra].filter((reply) => {
      if (seen.has(reply.id)) return false;
      seen.add(reply.id);
      return true;
    });
  }, [comment.replies, extra]);
  const total = comment.replyCount ?? replies.length;
  const hiddenCount = Math.max(0, total - replies.length);

  async function loadMoreReplies() {
    if (!next || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const page = await client.account.guild.replies.query({
        ...binding,
        guild: guildId,
        feed: feedId,
        cursor: next,
      });
      if (!alive.current) return;
      setExtra((current) => [...current, ...page.items]);
      setNext(page.next);
    } catch {
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setLoading(false);
    }
  }

  return (
    <li className="weq-guild-comment">
      <GuildAvatar url={comment.author.avatarUrl} />
      <div className="weq-guild-comment-body">
        <div className="weq-guild-comment-line">
          <strong className="weq-guild-comment-author">{comment.author.name || '频道用户'}</strong>
          <time className="weq-guild-comment-time">{timeLabel(comment.time)}</time>
        </div>
        <GuildCommentText content={comment.content} />
        {(replies.length > 0 || total > 0) && (
          <div className="weq-guild-comment-replies">
            <ul className="weq-guild-reply-list">
              {(expanded ? replies : replies.slice(0, 1)).map((reply) => (
                <GuildReplyRow key={reply.id} reply={reply} />
              ))}
            </ul>
            {total > 1 && (
              <div className="weq-guild-comment-reply-actions">
                <button
                  type="button"
                  className="weq-guild-comment-link"
                  aria-expanded={expanded}
                  onClick={() => {
                    if (!expanded) {
                      setExpanded(true);
                      return;
                    }
                    setExpanded(false);
                  }}
                >
                  {expanded ? (
                    <>
                      <ChevronUp size={13} aria-hidden /> 收起回复
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} aria-hidden /> 展开 {countFormat.format(total)} 条回复
                    </>
                  )}
                </button>
                {expanded && next && (
                  <button
                    type="button"
                    className="weq-guild-comment-link"
                    disabled={loading}
                    onClick={() => void loadMoreReplies()}
                  >
                    {loading
                      ? '正在加载…'
                      : failed
                        ? '加载失败 · 重试'
                        : `继续加载回复${hiddenCount ? `（还有 ${countFormat.format(hiddenCount)} 条）` : ''}`}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

export function GuildCommentsDialog({
  target,
  binding,
  onClose,
}: {
  target: GuildCommentsTarget;
  binding: { expectedAccountUin: string; expectedAccountConfigId: string };
  onClose: () => void;
}) {
  const [cursor, setCursor] = useState<{ attchInfo: string } | null>(null);
  const [extra, setExtra] = useState<GuildComment[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const query = trpc.account.guild.comments.useQuery(
    { ...binding, guild: target.guildId, feed: target.feedId },
    retryOptions,
  );
  const comments = useMemo(() => {
    const seen = new Set<string>();
    return [...(query.data?.items ?? []), ...extra].filter((comment) => {
      if (seen.has(comment.id)) return false;
      seen.add(comment.id);
      return true;
    });
  }, [query.data, extra]);
  const total = query.data?.total ?? null;
  const draft = useRef<GuildRichEditorHandle>(null);
  const toast = useToast((state) => state.push);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');

  async function submitComment(): Promise<void> {
    if (busy) return;
    const body = draft.current?.read();
    if (!body) return;
    if (!body.contents.length && !body.images.length) {
      setError('写点内容再评论。');
      return;
    }
    if (body.text.length > 2000) {
      setError('评论不能超过 2000 字。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const images = await uploadGuildImages({
        binding,
        guildId: target.guildId,
        files: body.images,
        onProgress: (done, all) => setStage(`正在上传图片 ${done}/${all}`),
      });
      setStage('正在评论');
      await client.account.guild.comment.mutate({
        ...binding,
        guildId: target.guildId,
        feedId: target.feedId,
        ...(target.channelId ? { channelId: target.channelId } : {}),
        ...(target.authorTinyId ? { authorTinyId: target.authorTinyId } : {}),
        ...(target.createTime ? { createTime: target.createTime } : {}),
        contents: body.contents,
        images,
      });
      draft.current?.clear();
      toast({ tone: 'success', title: '评论已发布' });
      await query.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      setStage('');
    }
  }

  async function loadMoreComments() {
    if (loadingMore) return;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const page = await client.account.guild.comments.query({
        ...binding,
        guild: target.guildId,
        feed: target.feedId,
        cursor: cursor ?? query.data?.next ?? null,
      });
      if (!alive.current) return;
      setExtra((current) => [...current, ...page.items]);
      setCursor(page.next);
    } catch {
      if (alive.current) setMoreFailed(true);
    } finally {
      if (alive.current) setLoadingMore(false);
    }
  }

  return (
    <Modal
      width={620}
      centered
      labelledBy="weq-guild-comments-title"
      onClose={onClose}
      className="weq-guild-comments-modal"
    >
      <div className="weq-dialog weq-guild-comments">
        <header className="weq-guild-comments-head">
          <div className="weq-guild-comments-title">
            <MessageCircle size={17} aria-hidden />
            <h3 id="weq-guild-comments-title">评论</h3>
            {total != null && (
              <span className="weq-guild-comments-total">{countFormat.format(total)}</span>
            )}
          </div>
          <div className="weq-guild-comments-actions">
            {target.webUrl && (
              <button
                type="button"
                className="weq-guild-comments-link"
                onClick={() => void openExternalLink(target.webUrl!)}
              >
                在 QQ 网页查看
              </button>
            )}
            <button
              type="button"
              className="weq-guild-comments-close"
              title="关闭"
              aria-label="关闭评论"
              onClick={onClose}
            >
              <X size={17} aria-hidden />
            </button>
          </div>
        </header>
        {target.title && <p className="weq-guild-comments-subject">{target.title}</p>}
        <div className="weq-guild-comments-body">
          {query.isInitialLoading ? (
            <PanelLoading>正在加载评论…</PanelLoading>
          ) : query.isError ? (
            <div className="weq-guild-comments-status" role="status">
              <span>{query.error.message}</span>
              <button
                type="button"
                className="weq-guild-comment-link"
                onClick={() => void query.refetch()}
              >
                <RefreshCw size={13} aria-hidden /> 重试
              </button>
            </div>
          ) : comments.length === 0 ? (
            <div className="weq-guild-comments-status" role="status">
              还没有评论
            </div>
          ) : (
            <>
              <ul className="weq-guild-comment-list">
                {comments.map((comment) => (
                  <GuildCommentRow
                    key={comment.id}
                    guildId={target.guildId}
                    feedId={target.feedId}
                    comment={comment}
                    binding={binding}
                  />
                ))}
              </ul>
              {(cursor ?? query.data?.next) && (
                <div className="weq-guild-comments-more">
                  <button
                    type="button"
                    className="weq-guild-comments-load"
                    disabled={loadingMore}
                    onClick={() => void loadMoreComments()}
                  >
                    {loadingMore ? (
                      <LoadingIndicator>正在加载…</LoadingIndicator>
                    ) : moreFailed ? (
                      '加载失败 · 重试'
                    ) : (
                      '加载更多评论'
                    )}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
        <footer className="weq-guild-comments-composer">
          <GuildRichEditor
            ref={draft}
            binding={binding}
            guildId={target.guildId}
            maxImages={1}
            placeholder="写评论…"
            disabled={busy}
            onSubmit={() => void submitComment()}
          />
          {error && (
            <p className="weq-guild-compose-error" role="alert">
              {error}
            </p>
          )}
          <div className="weq-guild-comments-composer-bar">
            <span className="weq-guild-compose-stage" role="status">
              {stage}
            </span>
            <button
              type="button"
              className="weq-guild-comments-send"
              disabled={busy}
              onClick={() => void submitComment()}
            >
              {busy ? (
                <Loader2 size={14} className="weq-spin" aria-hidden />
              ) : (
                <Send size={14} aria-hidden />
              )}
              {busy ? '正在评论…' : '评论'}
            </button>
          </div>
        </footer>
      </div>
    </Modal>
  );
}
