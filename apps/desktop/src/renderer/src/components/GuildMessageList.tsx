/**
 * 频道文字子频道的消息流（只读）。
 *
 * 数据由主进程 `guild.messages` 解出：文字/@、系统表情、图片、markdown 卡片、
 * 引用回复和系统消息。图片点开走统一灯箱；markdown 只做「图片 + 链接 + 纯文本」
 * 的安全降级，不执行任何 HTML。
 */

import { Fragment, type ReactNode } from 'react';
import { MessageCircle, Quote } from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { formatRelativeTime } from '@weq/time';
import { bundledSystemFaceCatalog, bundledSystemFaceText } from '@weq/service/system-face-text';
import { openExternalLink } from '../lib/openExternalLink';
import { openMediaPreview } from './mediaPreviewStore.shared';
import { FaceEmoji } from './FaceEmoji';
import { QqAvatar } from './QqAvatar';
import '../styles/guild-messages.css';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
export type GuildMessage = GuildOutput['messages']['items'][number];
type Segment = GuildMessage['content'][number];

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

function timeLabel(value: number | null): string {
  if (value === null) return '';
  return formatRelativeTime(value) || dateFormat.format(value);
}

type MarkdownBlock =
  | { kind: 'text'; key: string; lines: string[] }
  | { kind: 'images'; key: string; urls: string[] };

/**
 * 频道表情在纯文本里写作 `/菜旺` 这类短名，据此定位系统表情图片。前后必须
 * 是行首/空白或常见中英标点，避免把 `/path/name` 之类普通文本当成表情。
 */
const FACE_NAME = /(^|\s)\/([一-龥A-Za-z][一-龥A-Za-z0-9]{0,5})(?=[\s，。！？、；：,.!?;:]|$)/g;
const FACE_ID_BY_NAME = new Map<string, number>();
for (const { id, desc } of bundledSystemFaceCatalog()) {
  if (desc.startsWith('/') && !FACE_ID_BY_NAME.has(desc)) FACE_ID_BY_NAME.set(desc, Number(id));
}
/**
 * 新版系统表情（`emoji_config`）覆盖不到的旧小黄脸只存在于 `classicPanelFaces`
 * 顺序表里，按 `bundledSystemFaceText` 的 id→名称再补一次反查。
 */
for (let id = 0; id < 400; id += 1) {
  const name = bundledSystemFaceText(id);
  if (name?.startsWith('/') && !FACE_ID_BY_NAME.has(name)) FACE_ID_BY_NAME.set(name, id);
}

/**
 * 把机器人 Markdown 降级成「按行分组的纯文本 + 图片块」。
 *
 * 频道里的 Markdown 只用于排版，不渲染 HTML；这里先抽图片（`![..](url)` 和
 * 裸图片链接），再按行收集文字，链接保留为文字、`**加粗**` 去符号、`***` 这类
 * 分隔线丢弃。连续图片合并成一个网格，避免一张图占一行。
 */
function parseMarkdown(source: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let textLines: string[] = [];
  const pushText = () => {
    const lines = textLines.join('\n').trim();
    if (lines) blocks.push({ kind: 'text', key: `t${blocks.length}`, lines: lines.split('\n') });
    textLines = [];
  };
  const pushImage = (url: string) => {
    if (!url) return;
    const last = blocks.at(-1);
    if (last?.kind === 'images') last.urls.push(url);
    else blocks.push({ kind: 'images', key: `i${blocks.length}`, urls: [url] });
  };

  for (const raw of source.split('\n')) {
    let line = raw;
    if (line.trim() === '***') {
      pushText();
      continue;
    }
    // 媒体标识行 `[](version)` 没有可展示内容。
    line = line.replace(/\[\]\([^)]*\)/g, '');

    // 行内可能有「图片 文字 图片 文字」，逐个媒体匹配，其余累积成文字。
    const rest = line;
    const media =
      /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)|(\[\]\()?(https?:\/\/[^\s)]+\.(?:png|jpe?g|gif|webp)(?:\?[^\s)]*)?)\)?/gi;
    let cursor = 0;
    let matched = false;
    for (const match of rest.matchAll(media)) {
      if (match.index === undefined) continue;
      matched = true;
      const before = rest.slice(cursor, match.index);
      if (before.trim()) textLines.push(before);
      const url = match[1] ?? match[3];
      // 纯图片链接单独成块；图片之间的文字仍然保留。
      pushImage(url ?? '');
      cursor = match.index + match[0].length;
    }
    if (matched) {
      const tail = rest.slice(cursor);
      if (tail.trim()) textLines.push(tail);
      continue;
    }
    textLines.push(line);
  }
  pushText();
  return blocks;
}

/** 去掉 Markdown 排版符号，保留链接文字与 `@昵称`。 */
function cleanMarkdownLine(line: string): string {
  return line
    .replace(/\[@([^\]]+)\]\([^)]*\)/g, '@$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*>\s?/, '')
    .trim();
}

/**
 * 一行 Markdown 文字：把 `/表情名` 还原成系统表情图片，其余按纯文本渲染。
 * 找不到对应表情的 `/xxx` 原样保留，避免误吞普通文本。
 */
function MarkdownLine({ line }: { line: string }) {
  const text = cleanMarkdownLine(line);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(FACE_NAME)) {
    if (match.index === undefined) continue;
    const name = `/${match[2]}`;
    const faceId = FACE_ID_BY_NAME.get(name);
    if (faceId === undefined) continue;
    // 前导空白属于分隔符，和表情名一起消费，不再单独输出空格。
    const before = text.slice(cursor, match.index);
    if (before) parts.push(before);
    parts.push(<FaceEmoji key={`${match.index}:${faceId}`} element={{ faceId }} size="1.8em" />);
    cursor = match.index + match[0].length;
  }
  if (cursor === 0) return <>{text}</>;
  const tail = text.slice(cursor);
  if (tail) parts.push(tail);
  return <>{parts}</>;
}

function SegmentView({ part }: { part: Segment }) {
  if (part.type === 'face')
    return (
      <FaceEmoji
        element={{ faceId: part.id, ...(part.name ? { faceText: part.name } : {}) }}
        size="1.8em"
      />
    );
  if (part.type === 'text') return <span>{part.text}</span>;
  if (part.type === 'image')
    return (
      <button
        type="button"
        className="weq-guild-message-image"
        onClick={() =>
          openMediaPreview({ items: [{ key: part.url, kind: 'image', src: part.url }] })
        }
      >
        <img src={part.url} alt="消息图片" loading="lazy" referrerPolicy="no-referrer" />
      </button>
    );
  if (part.type === 'markdown')
    return (
      <div className="weq-guild-message-markdown">
        {parseMarkdown(part.content).map((block) =>
          block.kind === 'text' ? (
            <p key={block.key}>
              {block.lines.map((line, lineIndex) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 文本行按位置渲染
                <Fragment key={`${block.key}:${lineIndex}`}>
                  {lineIndex > 0 && '\n'}
                  <MarkdownLine line={line} />
                </Fragment>
              ))}
            </p>
          ) : (
            <div
              key={block.key}
              className="weq-guild-message-images"
              data-count={Math.min(block.urls.length, 4)}
            >
              {block.urls.map((url) => (
                <button
                  type="button"
                  key={url}
                  className="weq-guild-message-image"
                  onClick={() =>
                    openMediaPreview({ items: [{ key: url, kind: 'image', src: url }] })
                  }
                >
                  <img src={url} alt="消息图片" loading="lazy" referrerPolicy="no-referrer" />
                </button>
              ))}
            </div>
          ),
        )}
      </div>
    );
  if (part.type === 'card') {
    return (
      <button
        type="button"
        className="weq-guild-message-card"
        onClick={() => {
          if (part.url) void openExternalLink(part.url);
        }}
      >
        {part.title}
      </button>
    );
  }
  return <span className="weq-guild-message-placeholder">{part.label}</span>;
}

function MessageRow({ message }: { message: GuildMessage }) {
  const { content } = message;
  const textParts = content.filter(
    (part): part is Extract<Segment, { type: 'text' }> => part.type === 'text',
  );
  const inline = content.filter((part) => part.type !== 'image');
  const images = content.flatMap((part) => (part.type === 'image' ? [part.url] : []));

  if (message.system) {
    return (
      <div className="weq-guild-message-system" role="note">
        <MessageCircle size={13} aria-hidden />
        <span>{textParts.map((part) => part.text).join('')}</span>
      </div>
    );
  }

  const recalled = message.visibility === 2 || message.visibility === 1;

  return (
    <article className="weq-guild-message" data-recalled={recalled || undefined}>
      <header className="weq-guild-message-head">
        <QqAvatar url={message.avatarUrl} size={28} className="weq-guild-message-avatar" />
        <strong>{message.memberName || message.author || '频道用户'}</strong>
        <time dateTime={message.time ? new Date(message.time).toISOString() : undefined}>
          {timeLabel(message.time)}
        </time>
      </header>
      {recalled ? (
        <p className="weq-guild-message-recalled">该消息已被撤回或删除</p>
      ) : (
        <>
          {message.quote && (
            <blockquote className="weq-guild-message-quote">
              <Quote size={12} aria-hidden />
              <strong>{message.quote.author}</strong>
              <span>{message.quote.text}</span>
            </blockquote>
          )}
          <div className="weq-guild-message-body">
            {inline.map((part, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 正文片段无稳定 id,按位置渲染
              <SegmentView key={`${message.id}:${index}`} part={part} />
            ))}
          </div>
          {images.length > 0 && (
            <div className="weq-guild-message-images" data-count={Math.min(images.length, 4)}>
              {images.map((url) => (
                <button
                  type="button"
                  key={url}
                  className="weq-guild-message-image"
                  onClick={() =>
                    openMediaPreview({ items: [{ key: url, kind: 'image', src: url }] })
                  }
                >
                  <img src={url} alt="消息图片" loading="lazy" referrerPolicy="no-referrer" />
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </article>
  );
}

export function GuildMessageList({ messages }: { messages: GuildMessage[] }) {
  return (
    <div className="weq-guild-messages" role="log" aria-live="polite">
      {messages.map((message) => (
        <MessageRow key={message.id} message={message} />
      ))}
    </div>
  );
}
