// @ts-nocheck
/**
 * 待发送文件 / 视频托盘、超级表情卡片、拖拽落点与预览灯箱。
 * 图片不走这里 —— 图片像表情一样内联进输入框（见 chatPane 的 insertInlineImage）。
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { Flame, FolderOpen, Sparkles, X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { MediaPreview } from '../../components/lazyMainPanels';
import { allowsLayoutMotion, layoutMotionTiming } from '../../lib/layoutMotion';
import { cn } from './classNames';
import {
  attachmentKindText,
  attachmentMetaText,
  formatClipDuration,
  type ComposerAttachment,
} from './composerMedia';
import type { EmojiItem } from './emojiPacks';
import '../styles/composer-media-tray.css';

export function ComposerMediaStage({
  attachments,
  onRemove,
  panelRef,
}: {
  attachments: ComposerAttachment[];
  onRemove: (id: string) => void;
  panelRef?: RefObject<HTMLDivElement | null>;
}) {
  const tray = useRef<HTMLDivElement>(null);
  const tabActive = useTabActive();
  const seen = useRef(new Set<string>());
  const beforeRemove = useRef<Map<string, { left: number; visible: boolean }> | null>(null);
  const slides = useRef(new Map<HTMLElement, Animation>());
  const entrances = useRef(new Map<HTMLElement, Animation>());

  useLayoutEffect(() => {
    const root = tray.current;
    if (!root) return;
    const added = attachments.filter((item) => !seen.current.has(item.id));
    seen.current = new Set(attachments.map((item) => item.id));
    const previous = beforeRemove.current;
    beforeRemove.current = null;
    if (
      (!added.length && !previous) ||
      !tabActive ||
      !allowsLayoutMotion(root) ||
      !root.clientWidth
    )
      return;

    const cards = new Map(
      Array.from(
        root.querySelectorAll<HTMLElement>(':scope > [data-composer-attachment]'),
        (card) => [card.dataset.composerAttachment, card],
      ),
    );
    const bounds = root.getBoundingClientRect();
    const inView = ({ left, right }: DOMRect) => left < bounds.right && right > bounds.left;
    if (previous) {
      for (const animation of slides.current.values()) animation.cancel();
      slides.current.clear();
      // 删除靠近滚动末尾的卡片时，浏览器可能同时收窄可滚范围。
      const shifts = [...previous].flatMap(([id, old]) => {
        const card = cards.get(id);
        if (!card?.animate) return [];
        const rect = card.getBoundingClientRect();
        if (!old.visible && !inView(rect)) return [];
        const offset = old.left - (rect.left - bounds.left);
        return Math.abs(offset) >= 1 ? [{ card, offset }] : [];
      });
      for (const { card, offset } of shifts) {
        const animation = card.animate(
          [{ translate: `${offset}px 0` }, { translate: 'none' }],
          layoutMotionTiming,
        );
        slides.current.set(card, animation);
        animation.onfinish = () => slides.current.delete(card);
      }
    }

    const entering = added.flatMap((attachment) => {
      const card = cards.get(attachment.id);
      return card?.animate && inView(card.getBoundingClientRect()) ? [card] : [];
    });
    for (const [index, card] of entering.entries()) {
      const last = index === entering.length - 1;
      const animation = card.animate(
        last
          ? [
              { opacity: 0.65, transform: 'translateY(7px)', easing: layoutMotionTiming.easing },
              { opacity: 1, transform: 'translateY(-1.5px)', offset: 0.64, easing: 'ease-out' },
              { opacity: 1, transform: 'none' },
            ]
          : [
              { opacity: 0.72, transform: 'translateY(5px)' },
              { opacity: 1, transform: 'none' },
            ],
        {
          ...layoutMotionTiming,
          delay: Math.min(index, 3) * 24,
          duration: last ? 205 : layoutMotionTiming.duration,
          easing: last ? 'linear' : layoutMotionTiming.easing,
          fill: 'backwards',
        },
      );
      entrances.current.set(card, animation);
      animation.onfinish = () => entrances.current.delete(card);
    }
  }, [attachments, tabActive]);

  useLayoutEffect(() => {
    const activeSlides = slides.current;
    const activeEntrances = entrances.current;
    return () => {
      for (const animation of [...activeSlides.values(), ...activeEntrances.values()])
        animation.cancel();
      activeSlides.clear();
      activeEntrances.clear();
    };
  }, [tabActive]);

  function removeAttachment(id: string) {
    const root = tray.current;
    if (root && tabActive && allowsLayoutMotion(root)) {
      const bounds = root.getBoundingClientRect();
      const previous = new Map<string, { left: number; visible: boolean }>();
      for (const card of root.querySelectorAll<HTMLElement>(
        ':scope > [data-composer-attachment]',
      )) {
        const key = card.dataset.composerAttachment;
        if (!key || key === id) continue;
        const rect = card.getBoundingClientRect();
        previous.set(key, {
          left: rect.left - bounds.left,
          visible: rect.left < bounds.right && rect.right > bounds.left,
        });
      }
      beforeRemove.current = previous;
    }
    onRemove(id);
  }

  return (
    <div
      className={cn('composer-media-tray')}
      ref={(element) => {
        tray.current = element;
        if (panelRef) panelRef.current = element;
      }}
      aria-label={`待发送附件 ${attachments.length} 项`}
    >
      {attachments.map((attachment) => (
        <ComposerMediaItem
          key={attachment.id}
          attachment={attachment}
          onRemove={() => removeAttachment(attachment.id)}
        />
      ))}
    </div>
  );
}

function ComposerMediaItem({
  attachment,
  onRemove,
}: {
  attachment: ComposerAttachment;
  onRemove: () => void;
}) {
  const [preview, setPreview] = useState(false);
  const tabActive = useTabActive();
  const kindLabel = attachmentKindText(attachment.kind);
  const playable = attachment.kind === 'video' && Boolean(attachment.url);
  const AttachmentIcon =
    attachment.special === 'flashPhoto'
      ? Flame
      : attachment.special === 'bubbleVideo'
        ? Sparkles
        : FolderOpen;

  return (
    <>
      <ComposerSingleCard
        attachmentId={attachment.id}
        kind={attachment.kind}
        name={attachment.name}
        meta={attachmentMetaText(attachment)}
        thumbTitle={playable ? `预览${kindLabel} ${attachment.name}` : kindLabel}
        onThumbClick={playable ? () => setPreview(true) : undefined}
        onRemove={onRemove}
        thumb={
          playable ? (
            <>
              <video src={attachment.url ?? undefined} muted preload="metadata" />
              <span className={cn('composer-single-play')} aria-hidden="true" />
              {attachment.duration ? (
                <span className={cn('composer-single-duration')}>
                  <span className="weq-number weq-number-inherit">
                    {formatClipDuration(attachment.duration * 1000)}
                  </span>
                </span>
              ) : null}
            </>
          ) : (
            <AttachmentIcon size={46} strokeWidth={1.4} />
          )
        }
      />
      {preview && attachment.url ? (
        <MediaPreview
          active={tabActive}
          onClose={() => setPreview(false)}
          items={[
            { key: attachment.id, kind: 'video', src: attachment.url, title: attachment.name },
          ]}
          renderActions={() => <span>{attachmentMetaText(attachment)}</span>}
        />
      ) : null}
    </>
  );
}

/**
 * 超级表情卡片。形态和视频 / 文件一致（它也只能单独发）：大图在上、名称与说明在下。
 * 这里显示的是**小号**的那张静态图 —— 大号 lottie 只在消息气泡里播（表情包在输入框
 * 里不播动画，避免一挂卡片就烧掉一份 lottie）。
 */
export function ComposerSuperEmojiStage({
  item,
  onRemove,
  onSend,
}: {
  item: EmojiItem;
  onRemove: () => void;
  onSend: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => stage.current?.focus({ preventScroll: true }), [item]);
  return (
    <div
      className="composer-single-stage"
      ref={stage}
      tabIndex={-1}
      aria-label="待发送的超级表情"
      onKeyDown={(event) => {
        if (
          event.target !== event.currentTarget ||
          event.defaultPrevented ||
          event.key !== 'Enter' ||
          event.repeat ||
          event.shiftKey ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onSend();
      }}
    >
      <ComposerSingleCard
        kind="super-emoji"
        name={item.name}
        meta="超级表情"
        note="超级表情只能单独发送，不会带上输入框里的文字"
        thumbTitle={item.name}
        onRemove={onRemove}
        thumb={
          item.src ? (
            <img src={item.src} alt={item.name} draggable={false} />
          ) : (
            <span className={cn('composer-single-glyph')}>{item.glyph || item.name}</span>
          )
        }
      />
    </div>
  );
}

/**
 * 「只能单独发」的卡片本体：居中大图标 / 缩略图在上，名称 + 元信息 + 说明在下，
 * 右上角移除。视频 / 文件和超级表情共用这一张。
 */
function ComposerSingleCard({
  attachmentId,
  kind,
  thumb,
  name,
  meta,
  note,
  thumbTitle,
  onThumbClick,
  onRemove,
}: {
  attachmentId?: string;
  kind: string;
  thumb: ReactNode;
  name: string;
  meta: string;
  note?: string;
  thumbTitle: string;
  /** 缩略图可点开灯箱时给（目前只有视频）；文件类图标不可点。 */
  onThumbClick?: () => void;
  onRemove: () => void;
}) {
  const thumbClass = cn('composer-single-thumb');
  return (
    <div
      className={cn('composer-single-card', `is-${kind}`)}
      data-composer-attachment={attachmentId}
      title={name}
    >
      {onThumbClick ? (
        <button type="button" className={thumbClass} aria-label={thumbTitle} onClick={onThumbClick}>
          {thumb}
        </button>
      ) : (
        <span className={thumbClass} aria-hidden="true">
          {thumb}
        </span>
      )}
      <div className={cn('composer-single-info')}>
        <strong title={name}>{name}</strong>
        <em>{meta}</em>
        {note ? <span className={cn('composer-single-note')}>{note}</span> : null}
      </div>
      <button
        type="button"
        className={cn('composer-single-remove')}
        title="移除"
        aria-label={`移除 ${name}`}
        onClick={onRemove}
      >
        <X size={14} strokeWidth={2.6} />
      </button>
    </div>
  );
}

/**
 * 拖拽落点提示：整块输入区变成「松手即添加」的落点。
 *
 * `visible` 只在拖进来的确实是文件（dataTransfer 里带 Files）时才亮，避免拖一段
 * 文本进来也闪一片蓝。
 */
export function ComposerDropVeil({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div className={cn('composer-drop-veil')} aria-hidden="true">
      <div className={cn('composer-drop-veil-inner')}>
        <FolderOpen size={26} strokeWidth={1.6} />
        <strong>松开即可添加</strong>
        <span>图片、视频和文件</span>
      </div>
    </div>
  );
}
