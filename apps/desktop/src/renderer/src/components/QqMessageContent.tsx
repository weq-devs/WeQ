import { ProfileChatShortcutContext } from '../lib/chatNavigation';
import { activateProfile } from '../lib/profileClick';
/**
 * Renders a QQ message's elements as React nodes, upgrading `face` elements to
 * <FaceEmoji>. Plugs into the im-template via a MessageRenderer.
 *
 * Sizing rules:
 *   - Face mixed with other elements → text-sized, inline with the text.
 *   - A lone face:
 *       · classic small yellow face (source 小黄脸表情) → text-sized, in bubble.
 *       · anything else (super emoji, dice, …) → larger square sticker box,
 *         no bubble background/border.
 *
 * The raw render-view elements are stashed on the template message under
 * `qqElements` (see MainView.messageToTemplate).
 */

import {
  useContext,
  useMemo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { ArrowUp } from 'lucide-react';
import type { UrlVerifyInfo } from '@weq/service';
import type { MessageFontSizeEffect } from '@weq/codec';
import { isChatVideoAttachment } from '@weq/service/message-filter';
import { FaceEmoji } from './FaceEmoji';
import { QqImage, QqVideo, QqFile, QqVoice, QqMarketFace, QqOnlineFile } from './QqMedia';
import {
  MediaItemKeyContext,
  MediaItemIndexContext,
  MediaMessageKeyContext,
  chatVideoAttachment,
  useChatMediaOpen,
} from './ChatMediaGallery.shared';
import { chatImageGridAt, CHAT_IMAGE_GRID_WIDTH, CHAT_IMAGE_GRID_GAP } from '../lib/chatMediaSize';
import { messageMediaKey } from '../lib/messageMediaTarget';
import { QqMarkdown } from './QqMarkdown';
import {
  autoTextMarkdownBody,
  TextMarkdownContext,
  textMarkdownBody,
  useTextMarkdownStore,
} from '../state/textMarkdown';
import { ForwardMultiMsgPreview } from './ForwardWindow';
import { isArkMultiMsg } from './ForwardWindow.shared';
import { QqArk } from './ark/QqArk';
import { QqFlashTransfer, QqFlashTransferLink } from './QqFlashTransfer';
import { QqWallet } from './QqWallet';
import { QqGroupReceipt } from './QqGroupReceipt';
import { QqCall } from './QqCall';
import { QqShareLocation } from './QqShareLocation';
import { QqDynamic } from './QqDynamic';
import { qqDynamicElementProps } from './QqDynamic.shared';
import { QqEmojiBounce } from './QqEmojiBounce';
import { QqLinkCard } from './QqLinkCard';
import { QqInlineKeyboard, type KeyboardButton } from './QqInlineKeyboard';
import { soleLink } from '../lib/linkify';
import { QqTextLinks } from './QqTextLinks';
import { MessageFontText } from './MessageFontText';
import {
  fontSeedAt,
  messageFontSeed,
  mixedFontSizeApplies,
  type MessageFontSizing,
} from '../lib/messageFontSize';
import { parseFlashShareCode } from '../lib/flashShare';
import { ProfileNavigationContext, profileTargetUser } from '../lib/profileNavigation';
import { cn } from '@renderer/lib/utils';
import { LinkPreviewContext } from '../state/messageAppearance';

import {
  ReplyJumpContext,
  ForwardKindContext,
  ConvContext,
  ForwardCarrierContext,
} from '../state/messageContext';
import type { RenderElement } from './QqMessageContent.shared';

export type { ReplyJumpTarget, ForwardCarrier } from '../state/messageContext';

/**
 * 当前消息所属的会话（kind + 会话标识），供通话气泡查「这通电话有没有录音」。
 *
 * 私聊的 conv 用会话 id（= 对方 uid），群聊用群号；两者都和主进程录音索引里记的
 * `conv` 对齐（见 `call_recording_store.ts`）。这里是显式传参而不是 context：
 * 本组件有多条 early return，套 Provider 得在每个分支重复一遍，传参更省事。
 */
export interface CallConv {
  kind: 'c2c' | 'group';
  conv: string;
}

/** Element kinds that render as standalone, borderless media (no bubble). */
const BORDERLESS_MEDIA = new Set(['pic', 'video', 'mface', 'bubbleVideo', 'emojiBounce']);
/** 文件卡：保留普通气泡，但不套个性装扮气泡（`.mov` 附件走上面的视频分支）。 */
const FILE_CARD_KINDS = new Set(['file', 'onlineFile', 'onlineFolder']);
/** Element kinds handled by a dedicated media component. */
const MEDIA_KINDS = new Set([
  'pic',
  'video',
  'file',
  'ptt',
  'mface',
  'onlineFile',
  'onlineFolder',
  'emojiBounce',
]);

/** 大表情基础高度，横向超级表情按资源比例展开，最大宽度 256px。 */
const STICKER_SIZE = 135;
/** Inline face size, tracking the surrounding text. */
const INLINE_SIZE = '1.8em';

/** FaceSubType values that render inline (QQ_BUILTIN_OLD=1, QQ_BUILTIN_NEW=2). */
const FACE_SUBTYPE_INLINE = new Set([1, 2]);

type FaceData = {
  faceId: number;
  faceText?: string;
  innerId?: string;
  surpriseId?: Uint8Array;
  subType?: number;
  /** 戳一戳的连击次数（47617）—— 决定显示尺寸。 */
  interactiveFaceCombo?: number;
};

/**
 * A `markdown` element is a QQ 闪传 (flash transfer) card iff it carries a
 * non-empty `flashTransferInfo` object. Returns that info (for the card) or null
 * (plain markdown → rendered as Markdown by ElementNode).
 */
function flashTransferInfoOf(element: RenderElement): Record<string, unknown> | null {
  if (element.type !== 'markdown') return null;
  const info = element.data?.flashTransferInfo;
  if (info && typeof info === 'object' && Object.keys(info as object).length > 0) {
    return info as Record<string, unknown>;
  }
  return null;
}

function isMeaningful(element: RenderElement): boolean {
  if (element.type === 'text') {
    return String(element.data?.textContent ?? '').length > 0;
  }
  return true;
}

/** A face renders inline (text-sized) when its subType is 1 or 2. */
function isInlineFace(data: Record<string, unknown> = {}): boolean {
  return FACE_SUBTYPE_INLINE.has(Number(data.subType));
}

function faceProps(data: Record<string, unknown> = {}): FaceData {
  return {
    faceId: Number(data.faceId),
    faceText: typeof data.faceText === 'string' ? data.faceText : undefined,
    innerId: typeof data.innerId === 'string' ? data.innerId : undefined,
    surpriseId: faceBytes(data.surpriseId),
    subType: typeof data.subType === 'number' ? data.subType : Number(data.subType) || undefined,
    interactiveFaceCombo:
      data.interactiveFaceCombo === undefined ? undefined : Number(data.interactiveFaceCombo),
  };
}

function faceBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    // messageElementsToWire serializes byte fields as hexadecimal strings.
    // Decode those bytes before FaceEmoji interprets the surprise id. An odd
    // length numeric string is kept as text for callers that already provide
    // the decoded ASCII id (for example, "100").
    if (/^[\da-f]+$/i.test(text) && text.length > 0 && text.length % 2 === 0) {
      const bytes = new Uint8Array(text.length / 2);
      for (let index = 0; index < bytes.length; index++) {
        bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
      }
      return bytes;
    }
    if (/^\d+$/.test(text)) return new TextEncoder().encode(text);
    return undefined;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    Array.isArray(value) &&
    value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)
  ) {
    return Uint8Array.from(value);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.type === 'Buffer' && Array.isArray(record.data)) {
      return Uint8Array.from(record.data as number[]);
    }
  }
  return undefined;
}

/** Best-effort inline text for a non-face element (matches the flattened body). */
function inlineLabel(element: RenderElement): string {
  const data = element.data ?? {};
  const text = data.textContent;
  if (typeof text === 'string' && text.length > 0) return text;
  const fileName = data.fileName;
  if (typeof fileName === 'string' && fileName.length > 0) return fileName;
  return '';
}

function FaceNode({
  data,
  size,
  animated,
  maxWidth,
  isSender = true,
}: {
  data: Record<string, unknown>;
  size: number | string;
  animated?: boolean;
  maxWidth?: number;
  isSender?: boolean;
}) {
  return (
    <FaceEmoji
      element={faceProps(data)}
      size={size}
      maxWidth={maxWidth}
      animated={animated}
      isSender={isSender}
    />
  );
}

/** Render a media element to its dedicated component, or null if unsupported. */
function MediaNode(props: Parameters<typeof MediaBody>[0]): ReactNode {
  const messageKey = useContext(MediaMessageKeyContext) || props.msgId;
  const mediaIndex = useContext(MediaItemIndexContext);
  const mediaKey = `${messageKey}:${mediaIndex}`;
  return (
    <MediaItemKeyContext.Provider value={mediaKey}>
      <span style={{ display: 'contents' }} data-message-media-key={messageMediaKey(props.element)}>
        <MediaBody {...props} />
      </span>
    </MediaItemKeyContext.Provider>
  );
}

function MediaBody({
  element,
  sendTimeMs,
  msgId,
  gridTile,
  isSender,
}: {
  element: RenderElement;
  sendTimeMs: number;
  msgId: string;
  gridTile?: boolean;
  isSender?: boolean;
}): ReactNode {
  const data = element.data ?? {};
  const conv = useContext(ConvContext);
  const carrier = useContext(ForwardCarrierContext);
  // Inside a forward window `msgId` is the sub-message; the download path needs
  // the carrier's id to reach the 40900 cache, and the sub-id to pick the row.
  const fwd = carrier
    ? { fwdMsgId: msgId, fwdKind: carrier.kind, fwdResId: carrier.resId }
    : undefined;
  const ownerMsgId = carrier ? carrier.msgId : msgId;
  switch (element.type) {
    case 'pic':
      return (
        <QqImage
          data={data}
          sendTimeMs={sendTimeMs}
          conv={conv}
          msgId={ownerMsgId}
          fwd={fwd}
          gridTile={gridTile}
          preferLocal={isSender && !fwd}
        />
      );
    case 'video':
      return (
        <QqVideo data={data} sendTimeMs={sendTimeMs} msgId={ownerMsgId} conv={conv} fwd={fwd} />
      );
    case 'bubbleVideo':
      return (
        <div
          style={{
            width: 120,
            height: 120,
            borderRadius: '50%',
            overflow: 'hidden',
            flexShrink: 0,
          }}
        >
          <QqVideo
            data={data}
            sendTimeMs={sendTimeMs}
            msgId={ownerMsgId}
            conv={conv}
            fwd={fwd}
            bubble
            templateName={(data as Record<string, unknown>).templateName as string | undefined}
          />
        </div>
      );
    case 'file': {
      const attachment = chatVideoAttachment(data, { msgId: ownerMsgId, conv, ...fwd });
      return attachment ? (
        <QqVideo
          data={data}
          sendTimeMs={sendTimeMs}
          msgId={ownerMsgId}
          conv={conv}
          fwd={fwd}
          attachment={attachment}
        />
      ) : (
        <QqFile data={data} sendTimeMs={sendTimeMs} msgId={ownerMsgId} conv={conv} fwd={fwd} />
      );
    }
    case 'ptt':
      return (
        <QqVoice
          data={data}
          sendTimeMs={sendTimeMs}
          msgId={msgId}
          mediaMsgId={ownerMsgId}
          conv={conv}
          fwd={fwd}
        />
      );
    case 'mface':
      return <QqMarketFace data={data} />;
    case 'emojiBounce':
      return (
        <QqEmojiBounce
          emojiBounceId={data.emojiBounceId as number | undefined}
          name={data.emojiBounceName as string | undefined}
          textSummary={data.emojiBounceTextSummary as string | undefined}
          pcText={data.emojiBouncePcText as string | undefined}
        />
      );
    case 'onlineFile':
      return <QqOnlineFile data={data} kind="file" />;
    case 'onlineFolder':
      return <QqOnlineFile data={data} kind="folder" />;
    default:
      return null;
  }
}

/**
 * Element kinds that behave as inline text — face, @-mention and plain text.
 * Consecutive elements of these kinds are coalesced into a single text-run
 * `<span>` so they share one inline flow (wrapping, baseline alignment,
 * `pre-wrap` line breaks) instead of being N independent siblings.
 */
const TEXT_LIKE_KINDS = new Set(['text', 'at', 'face']);

function isTextLike(element: RenderElement): boolean {
  return typeof element.type === 'string' && TEXT_LIKE_KINDS.has(element.type);
}

/**
 * 独占一行的媒体元素 kinds：图片 / 视频 / 表情包 / 文件卡。它们都会被包进一个块级
 * 容器（`.qq-media-line`），于是「图片和图片」「图片和文字」永远不会落在同一行。
 *
 * pic / mface 自身的根节点是 inline-block，不包就跟文字、跟别的图片挤在一行；
 * video / file 本来就是块级，一起包是为了把「独占一行」这条规则收在一处。
 * 语音（ptt）刻意不在内：它是跟在文字后面的条状气泡，和 QQ 的表现一致。
 */
const BLOCK_MEDIA_KINDS = new Set([
  'pic',
  'video',
  'bubbleVideo',
  'mface',
  'emojiBounce',
  'file',
  'onlineFile',
  'onlineFolder',
]);

function isBlockMedia(element: RenderElement): boolean {
  return typeof element.type === 'string' && BLOCK_MEDIA_KINDS.has(element.type);
}

/** text 元素是 run 里唯一带正文的 kind，剥换行只作用于它。 */
function plainTextOf(element: RenderElement): string {
  const text = element.data?.textContent;
  return typeof text === 'string' ? text : '';
}

function fontSizingText(element: RenderElement): string {
  if (element.type === 'text' || element.type === 'at') return plainTextOf(element);
  if (element.type === 'markdown') {
    return String(element.data?.markdownContent || element.data?.markdownTextSummary || '');
  }
  return '';
}

/**
 * 块级媒体自己就会换行，紧贴它的那个换行（QQ 常把 `\n` / `\r` / `\r\n` 写进相邻的
 * text 元素）再留着就会多冒一个空行。所以 run 开头紧跟前一个块级媒体、run 结尾紧跟
 * 下一个块级媒体时，各剥掉一个换行符；中间的换行符一律不动，用户自己敲的段落照旧保留。
 */
function trimBoundaryNewline(element: RenderElement, side: 'start' | 'end'): RenderElement {
  if (element.type !== 'text') return element;
  const text = plainTextOf(element);
  const trimmed =
    side === 'start' ? text.replace(/^(?:\r\n|\r|\n)/, '') : text.replace(/(?:\r\n|\r|\n)$/, '');
  if (trimmed === text) return element;
  return { ...element, data: { ...(element.data ?? {}), textContent: trimmed } };
}

function MentionNode({
  data = {},
  fontSizing,
}: {
  data?: Record<string, unknown>;
  fontSizing?: MessageFontSizing;
}) {
  const open = useContext(ProfileNavigationContext);
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const conv = useContext(ConvContext);
  const kind = useContext(ForwardKindContext);
  const text = String(data.textContent ?? '');
  const uid = typeof data.atTargetUid === 'string' ? data.atTargetUid.trim() : '';
  // 本地 codec 的 45103 与发送回显的 atTargetUin 都是明确的目标 QQ 号。
  const uin = String(data.atTargetUin ?? data.textEncodingFlag ?? '');
  const user =
    uid === 'all' || data.all === true
      ? null
      : profileTargetUser({ identity: uid || uin, uin, name: text.trim().replace(/^@/, '') });
  const clickable = Boolean(open && user);

  function openProfile(
    event: ReactMouseEvent<HTMLSpanElement> | ReactKeyboardEvent<HTMLSpanElement>,
  ) {
    if (!open || !user) return;
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const anchor =
      'key' in event || event.detail === 0
        ? { x: rect.right, y: rect.bottom, trigger: event.currentTarget }
        : { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
    const group =
      kind === 'group' && /^[1-9]\d*$/.test(conv) ? { code: conv, name: '' } : undefined;
    const show = () => open(user, anchor, group);
    activateProfile(
      event,
      show,
      chatShortcut?.({
        kind: 'direct',
        user,
        ...(group ? { pokeGroupCode: group.code, tempSourceGroupCode: group.code } : {}),
      }),
    );
  }

  return (
    <span
      className={cn('qq-at-element', clickable && 'cursor-pointer hover:underline')}
      data-weq-at-uid={uid || undefined}
      data-weq-at-uin={uin || undefined}
      title={`UID: ${uid || 'unknown'}`}
      role={clickable ? 'button' : undefined}
      data-weq-force-click={clickable ? 'profile' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? `查看 ${user?.displayName} 的名片` : undefined}
      onClick={clickable ? openProfile : undefined}
      onKeyDown={
        clickable
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              openProfile(event);
            }
          : undefined
      }
    >
      {fontSizing ? <MessageFontText text={text} {...fontSizing} /> : text}
    </span>
  );
}

/** Render one element inline (media component, face, @-mention or text). */
function ElementNode({
  element,
  sendTimeMs,
  msgId,
  isSender = true,
  callConv,
  fontSizing,
}: {
  element: RenderElement;
  sendTimeMs: number;
  msgId: string;
  isSender?: boolean;
  /** 会话身份：只有通话气泡用得上（查这通电话有没有录音）。 */
  callConv?: CallConv | null;
  fontSizing?: MessageFontSizing;
}): ReactNode {
  if (element.type && MEDIA_KINDS.has(element.type)) {
    return (
      <MediaNode element={element} sendTimeMs={sendTimeMs} msgId={msgId} isSender={isSender} />
    );
  }
  if (element.type === 'face') {
    return <FaceNode data={element.data ?? {}} size={INLINE_SIZE} isSender={isSender} />;
  }
  if (element.type === 'at') {
    return <MentionNode data={element.data} fontSizing={fontSizing} />;
  }
  if (element.type === 'markdown') {
    // QQ 原生 markdownElement。闪传卡片（带 flashTransferInfo）在 QqMessageContent
    // 主体里已被提前认领，走不到这里。
    const data = element.data ?? {};
    const text = String(data.markdownContent || data.markdownTextSummary || '');
    return text ? <QqMarkdown text={text} fontSizing={fontSizing} /> : null;
  }
  if (element.type === 'call') {
    const data = element.data ?? {};
    return (
      <QqCall
        callMethod={data.callMethod}
        subType={data.subType}
        callSummary={data.callSummary}
        sendTimeMs={sendTimeMs}
        msgId={msgId}
        conv={callConv ?? null}
      />
    );
  }
  const text = inlineLabel(element);
  if (!text) return null;
  return (
    <span>
      <QqTextLinks text={text} fontSize={fontSizing?.effect} fontSeed={fontSizing?.seed} />
    </span>
  );
}

/**
 * Render a list of elements, coalescing every run of text-like elements
 * (text / at / face) into a single inline `<span class="qq-text-run">` so they
 * share one inline flow. Media elements each get their own block wrapper
 * (`.qq-media-line`). 连续普通图片可以在同一媒体行合成网格。
 */
function renderElementNodes(
  elements: RenderElement[],
  sendTimeMs: number,
  msgId: string,
  isSender = true,
  {
    callConv,
    groupImages = false,
    fontSizing,
  }: { callConv?: CallConv | null; groupImages?: boolean; fontSizing?: MessageFontSizing } = {},
): ReactNode[] {
  const textSizing =
    fontSizing?.effect === 'mixed' &&
    !mixedFontSizeApplies(
      elements
        .map((element) =>
          element.type === 'text' || element.type === 'at' ? plainTextOf(element) : '',
        )
        .join(''),
    )
      ? undefined
      : fontSizing;
  const out: ReactNode[] = [];
  let runStart = -1;
  let runItems: RenderElement[] = [];
  let textOffset = 0;
  /** 上一个已渲染的元素是不是块级媒体：决定 run 开头那个换行符要不要剥掉。 */
  let prevBlock = false;

  const flushRun = (nextIsBlock: boolean) => {
    if (runItems.length === 0) return;
    const items = runItems;
    const start = runStart;
    runItems = [];
    runStart = -1;
    if (prevBlock) items[0] = trimBoundaryNewline(items[0]!, 'start');
    if (nextIsBlock) {
      const last = items.length - 1;
      items[last] = trimBoundaryNewline(items[last]!, 'end');
    }
    // 整段只由换行组成（例如两张图片之间那个 `\n`）→ 丢掉，别留一个空行。
    if (items.every((el) => el.type === 'text' && plainTextOf(el) === '')) return;
    out.push(
      <span key={`run-${start}`} className="qq-text-run">
        {items.map((el, i) => {
          const offset = textOffset;
          if (textSizing?.effect === 'mixed') {
            textOffset += fontSizingText(el).replace(/\r\n?/g, '\n').length;
          }
          return (
            <ElementNode
              // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
              key={`el-${start + i}`}
              element={el}
              sendTimeMs={sendTimeMs}
              msgId={msgId}
              isSender={isSender}
              callConv={callConv}
              fontSizing={
                textSizing && el.type !== 'face'
                  ? {
                      effect: textSizing.effect,
                      seed: fontSeedAt(textSizing.seed, offset),
                    }
                  : undefined
              }
            />
          );
        })}
      </span>,
    );
  };

  let mediaIndex = 0;
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index]!;
    const grid = groupImages ? chatImageGridAt(elements, index) : undefined;
    if (grid) {
      flushRun(true);
      prevBlock = true;
      const start = index;
      const tiles: ReactNode[] = [];
      for (; index < grid.end; index++) {
        const picture = elements[index]!;
        if (picture.type !== 'pic') continue;
        const mediaPosition = mediaIndex++;
        tiles.push(
          <MediaItemIndexContext.Provider key={mediaPosition} value={mediaPosition}>
            <div className="qq-image-grid-tile">
              <MediaNode
                element={picture}
                sendTimeMs={sendTimeMs}
                msgId={msgId}
                isSender={isSender}
                gridTile
              />
            </div>
          </MediaItemIndexContext.Provider>,
        );
      }
      index--;
      out.push(
        <div
          key={`grid-${start}`}
          className="qq-media-line qq-image-grid"
          data-columns={grid.columns}
          style={{ inlineSize: CHAT_IMAGE_GRID_WIDTH, gap: CHAT_IMAGE_GRID_GAP }}
        >
          {tiles}
        </div>,
      );
      continue;
    }
    const mediaPosition = mediaIndex;
    if (element.type === 'pic' || element.type === 'video' || isChatVideoAttachment(element))
      mediaIndex++;
    if (isTextLike(element)) {
      if (runStart === -1) runStart = index;
      runItems.push(element);
      continue;
    }
    const block = isBlockMedia(element);
    flushRun(block);
    prevBlock = block;
    const node = (
      <ElementNode
        key={`el-${index}`}
        element={element}
        sendTimeMs={sendTimeMs}
        msgId={msgId}
        isSender={isSender}
        callConv={callConv}
        fontSizing={element.type === 'markdown' ? fontSizing : undefined}
      />
    );
    out.push(
      block ? (
        <div key={`blk-${index}`} className="qq-media-line">
          <MediaItemIndexContext.Provider value={mediaPosition}>
            {node}
          </MediaItemIndexContext.Provider>
        </div>
      ) : (
        node
      ),
    );
  }
  flushRun(false);
  return out;
}

/** Bracket-tag fallback for a quoted element when no thumbnail is available. */
const REPLY_MEDIA_LABEL: Record<string, string> = {
  pic: '[图片]',
  video: '[视频]',
  file: '[文件]',
  ptt: '[语音]',
  mface: '[动画表情]',
  onlineFile: '[在线文件]',
  onlineFolder: '[在线文件夹]',
};

/** Resolve the wall-clock time the quoted message was sent. The reply element
 * carries `origMsgTime` in seconds (QQ NT proto); fall back to the host
 * message's send time so animated emoji / image URLs can still time-stamp the
 * media protocol request. Returns 0 when neither is usable. */
function quoteSendTimeMs(replyData: Record<string, unknown>, hostSendTimeMs: number): number {
  const origMs = Number(replyData.origMsgTime);
  if (Number.isFinite(origMs) && origMs > 0) {
    // origMsgTime is seconds in the proto — multiply unless it already looks
    // like milliseconds (post-2001 epoch in ms is > 1e12).
    return origMs > 1e12 ? origMs : origMs * 1000;
  }
  return hostSendTimeMs || 0;
}

/**
 * Render one quoted element. Image / video / animated-emoji / market-face /
 * face all render as small thumbnails — same components as the main bubble,
 * just sized down via CSS (`.qq-reply-preview-media`). File / voice / online
 * file keep the bracket-tag fallback. Plain text/@-mention render inline.
 */
function ReplyPreviewNode({
  element,
  sendTimeMs,
  interactive,
}: {
  element: RenderElement;
  sendTimeMs: number;
  interactive: boolean;
}): ReactNode {
  const conv = useContext(ConvContext);
  if (element.type === 'face') {
    return <FaceNode data={element.data ?? {}} size="1.4em" />;
  }
  if (element.type === 'pic') {
    return (
      <span className="qq-reply-preview-media qq-reply-preview-image">
        <QqImage data={element.data ?? {}} sendTimeMs={sendTimeMs} conv={conv} />
      </span>
    );
  }
  if (element.type === 'video') {
    return (
      <span className="qq-reply-preview-media">
        <QqVideo
          data={element.data ?? {}}
          sendTimeMs={sendTimeMs}
          conv={conv}
          interactive={interactive}
        />
      </span>
    );
  }
  if (element.type === 'mface') {
    return (
      <span className="qq-reply-preview-media">
        <QqMarketFace data={element.data ?? {}} interactive={interactive} />
      </span>
    );
  }
  if (element.type === 'at') {
    return <MentionNode data={element.data} />;
  }
  if (element.type && REPLY_MEDIA_LABEL[element.type]) {
    const name = inlineLabel(element);
    const label = REPLY_MEDIA_LABEL[element.type];
    return <span>{name && element.type === 'file' ? `${label} ${name}` : label}</span>;
  }
  const text = inlineLabel(element);
  return <span>{text || '引用消息'}</span>;
}

/**
 * Compute the best display name for the quoted message's original sender.
 * Tries (in order): the renderer-resolved nick stashed by the host
 * (`origSenderDisplayName`, from MainView's memberMap / self / otherUser
 * resolution), then any other nick-shaped field that might be present, then
 * the QQ uin number, then the uid. Returns null only if nothing is usable.
 */
function origSenderDisplay(data: Record<string, unknown>): string | null {
  const candidates = [
    data.origSenderDisplayName,
    data.origSenderNick,
    data.origSenderName,
    data.origSenderUin,
    data.origSenderUid,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && value > 0) return String(value);
  }
  return null;
}

/** 按原顺序预览图文内容，不因末尾元素类型丢弃图片或文字，也不嵌套上一层引用。 */
function replyPreviewElements(origElements: RenderElement[]): RenderElement[] {
  return origElements.filter((element) => element.type !== 'reply' && isMeaningful(element));
}

type LocalReply = { senderName?: string; onJump?: () => void };

/**
 * The darker quote box for a `reply` element. Two lines:
 *   line 1 — the original sender's nickname (resolved by the host),
 *   line 2 — a compact preview of the referenced message's elements
 *           with the jump-arrow tucked at its end.
 * 点击文字或箭头定位原消息；图片保留自身的加载、重试与预览操作。
 */
function ReplyQuote({
  data,
  sendTimeMs,
  localReply,
}: {
  data: Record<string, unknown>;
  sendTimeMs: number;
  localReply?: LocalReply;
}) {
  const jumpToSeq = useContext(ReplyJumpContext);
  const origElements = Array.isArray(data.origElements)
    ? (data.origElements as RenderElement[])
    : [];
  const previewEls = replyPreviewElements(origElements);
  const summary = typeof data.replyTextSummary === 'string' ? data.replyTextSummary.trim() : '';
  const senderName = localReply?.senderName || origSenderDisplay(data);
  const quoteTimeMs = quoteSendTimeMs(data, sendTimeMs);
  // Pass both 40003 candidates; the host picks by conversation kind. Verified
  // against the live DB: group → origMsgSeq(47402), c2c → origMsgIndex(47419).
  const seq = data.origMsgSeq as number | string | undefined;
  const index = data.origMsgIndex as number | string | undefined;
  const clientSeq = data.origClientSeq as number | string | undefined;
  const isUsable = (v: unknown): boolean =>
    (typeof v === 'number' || typeof v === 'string') && /^\d+$/.test(String(v)) && BigInt(v) > 0n;
  const canJump = localReply
    ? Boolean(localReply.onJump)
    : isUsable(seq) || isUsable(index) || isUsable(clientSeq);

  function handleJump(event: ReactMouseEvent | ReactKeyboardEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (localReply) localReply.onJump?.();
    else
      jumpToSeq({
        seq,
        index,
        // 本地库 c2c reply 只有 origMsgSeq (47402 = clientSeq) 而没有 origClientSeq；
        // 统一透传 clientSeq 候选，避免私聊在缺 origMsgIndex 时误把 47402 当成 40003。
        clientSeq: isUsable(clientSeq) ? clientSeq : isUsable(seq) ? seq : undefined,
        senderUid: typeof data.origSenderUid === 'string' ? data.origSenderUid : undefined,
        senderUin: data.origSenderUin as number | string | undefined,
        sendTime: data.origMsgTime as number | string | undefined,
      });
  }

  return (
    <div
      className="qq-reply-quote"
      role={canJump ? 'button' : undefined}
      tabIndex={canJump ? 0 : undefined}
      title={canJump ? '跳转到原消息' : undefined}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('.qq-reply-preview-image')) {
          event.stopPropagation();
          return;
        }
        if (canJump) handleJump(event);
      }}
      onKeyDown={(event) => {
        if (
          canJump &&
          event.target === event.currentTarget &&
          (event.key === 'Enter' || event.key === ' ')
        )
          handleJump(event);
      }}
    >
      <div className="qq-reply-quote-stack">
        <div className="qq-reply-quote-sender">{senderName ?? '原消息'}</div>
        <div className="qq-reply-quote-body">
          {previewEls.length > 0 ? (
            previewEls.map((element, i) => (
              <ReplyPreviewNode
                // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
                key={`rp-${i}`}
                element={element}
                sendTimeMs={quoteTimeMs}
                interactive={!canJump}
              />
            ))
          ) : (
            <span>{summary || '引用消息'}</span>
          )}
          {canJump ? (
            <ArrowUp className="qq-reply-quote-arrow" size={12} strokeWidth={2.4} aria-hidden />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function TextMarkdownDisplay({
  displayKey,
  text,
  renderRaw,
  renderDefault,
  fontSizing,
}: {
  displayKey?: string;
  text: string;
  renderRaw: () => ReactNode;
  renderDefault: () => ReactNode;
  fontSizing?: MessageFontSizing;
}) {
  const override = useTextMarkdownStore((state) =>
    displayKey ? state.modes.get(displayKey) : undefined,
  );
  if (override === undefined) return renderDefault();
  return (
    <div className="message-content qq-message-inline">
      {override ? <QqMarkdown text={text} fontSizing={fontSizing} /> : renderRaw()}
    </div>
  );
}

export function QqMessageContent({
  fontSize,
  textMarkdownDisplayKey,
  galleryKey,
  ...props
}: Omit<Parameters<typeof QqMessageContentBody>[0], 'fontSizing'> & {
  fontSize?: MessageFontSizeEffect;
  textMarkdownDisplayKey?: string;
  galleryKey?: string;
}) {
  const body = textMarkdownBody(props.elements);
  const fontSizing = useMemo(
    () =>
      fontSize
        ? {
            effect: fontSize,
            seed:
              fontSize === 'mixed'
                ? messageFontSeed(body ?? props.elements.map(fontSizingText).join(''))
                : 0,
          }
        : undefined,
    [fontSize, body, props.elements],
  );
  const content =
    body === null || !textMarkdownDisplayKey ? (
      <QqMessageContentBody {...props} fontSizing={fontSizing} />
    ) : (
      <TextMarkdownDisplay
        displayKey={textMarkdownDisplayKey}
        text={body}
        fontSizing={fontSizing}
        renderDefault={() => <QqMessageContentBody {...props} fontSizing={fontSizing} />}
        renderRaw={() =>
          renderElementNodes(props.elements, props.sendTimeMs, props.msgId, props.isSender, {
            fontSizing,
          })
        }
      />
    );
  return (
    <MediaMessageKeyContext.Provider value={galleryKey ?? props.msgId}>
      {content}
    </MediaMessageKeyContext.Provider>
  );
}

function QqMessageContentBody({
  elements,
  sendTimeMs,
  msgId,
  msgSeq,
  fontSizing,
  isSender = true,
  conversation,
  forwardSource,
  forwardRecord,
  preserveOrder,
}: {
  elements: RenderElement[];
  preserveOrder?: boolean;
  sendTimeMs: number;
  msgId: string;
  msgSeq?: string;
  fontSizing?: MessageFontSizing;
  isSender?: boolean;
  forwardSource?: Pick<
    NonNullable<import('../state/forwardWindow').ForwardWindowState['exportSource']>,
    'owner' | 'carrierId'
  >;
  forwardRecord?: {
    target: import('@weq/service').ForwardRecordTarget;
    children?: import('../state/forwardWindow').ForwardRecordWire[];
    reply?: LocalReply;
  };
  /**
   * 当前会话（渲染器注册表带进来的）—— 红包明细要拿 conv / 会话类型。
   * 不传时退回 `ConvContext`（转发窗口只有群号那一路）。
   */
  conversation?: {
    type?: string;
    id?: string;
    /** 私聊里 `otherUser.id` 就是对方 uid。 */
    otherUser?: { id?: string | null } | null;
  };
}) {
  // A `multiMsg` element (合并转发) always takes over the whole bubble: it
  // renders as the preview card (title + preview lines + "查看详情" footer).
  // Click → opens a floating ForwardWindow that does the actual sub-message
  // lookup. We pick the FIRST multiMsg element because a message never carries
  // more than one (the proto allows it but QQ NT never produces it).
  // An `ark` element (结构化卡片：图文/地图/小程序/一起听歌/名片/QQ收藏) likewise
  // takes over the whole bubble, rendering as its own self-contained card.
  const arkElement = elements.find((element) => element.type === 'ark');
  const forwardKind = useContext(ForwardKindContext);
  const groupCode = useContext(ConvContext);
  const textMarkdownOn = useContext(TextMarkdownContext);
  const { enabled: linkPreviewOn } = useContext(LinkPreviewContext);
  const openGallery = useChatMediaOpen();
  const groupImages = !preserveOrder && Boolean(openGallery);
  /**
   * 通话气泡查录音要用的会话身份。`conversation` 没传时（转发窗口 / 导出预览）
   * 退回 `ConvContext`（那里只有群号），再拿不到就干脆不查 —— 宁可没有播放按钮，
   * 也不要因为猜错会话把别人的录音挂到这条消息上。
   */
  const callConv: CallConv | null = (() => {
    const kind = conversation?.type === 'group' || forwardKind === 'group' ? 'group' : 'c2c';
    const conv =
      conversation?.id ?? (kind === 'group' ? groupCode : (conversation?.otherUser?.id ?? ''));
    return conv ? { kind, conv } : null;
  })();
  if (arkElement && isArkMultiMsg(arkElement.data?.arkData)) {
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-forward')}>
        <ForwardMultiMsgPreview
          data={{ arkData: arkElement.data?.arkData }}
          msgId={msgId}
          kind={forwardKind}
          elementIndex={elements.indexOf(arkElement)}
          source={forwardSource}
          parentRecord={forwardRecord?.target}
          nestedRecords={forwardRecord?.children}
        />
      </div>
    );
  }
  if (arkElement) {
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-ark')}>
        <QqArk arkData={arkElement.data?.arkData} />
      </div>
    );
  }

  // A `markdown` element carrying `flashTransferInfo` (QQ 闪传) renders as a flash
  // transfer file card; plain markdown is rendered as Markdown by ElementNode.
  const flashElement = elements.find((element) => flashTransferInfoOf(element) !== null);
  if (flashElement) {
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-flash')}>
        <QqFlashTransfer
          markdownContent={String(flashElement.data?.markdownContent ?? '')}
          info={flashElement.data?.flashTransferInfo}
        />
      </div>
    );
  }

  // Linux / 鸿蒙端 QQ 收不到闪传卡片：服务端把它降级成一条纯文本
  // （`对方通过QQ闪传发送文件给你…https://qfile.qq.com/q/<code>`）。把这段裸文本
  // 换成原生卡片外观 —— 短码解析出 filesetId 后仍走同一个文件浏览弹窗。
  const flashLinkCode = elements
    .map((element) =>
      element.type === 'text' ? parseFlashShareCode(String(element.data?.textContent ?? '')) : null,
    )
    .find((code): code is string => code !== null);
  if (flashLinkCode) {
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-flash')}>
        <QqFlashTransferLink code={flashLinkCode} />
      </div>
    );
  }

  // A `wallet` element (转账 / 红包 / 群收款) renders as its own card and takes
  // over the whole bubble - any trailing equivalent text copy is dropped, same
  // rule as the markdown / mface bot-card branch below.
  const walletElement = elements.find((element) => element.type === 'wallet');
  if (walletElement) {
    const redbagType = walletElement.data?.walletRedbagType;
    // 群收款 (walletRedbagType=16) 使用专门的组件
    if (redbagType === 16) {
      return (
        <div className={cn('message-content', 'qq-card-only', 'qq-has-wallet')}>
          <QqGroupReceipt detail={walletElement.data?.walletDetail} groupCode={groupCode} />
        </div>
      );
    }
    // 转账 / 红包 使用原有组件
    // 红包明细的会话标识：群 = 群号，私聊 = 对方 uid。
    const redbagKind = conversation?.type === 'group' || forwardKind === 'group' ? 'group' : 'c2c';
    const redbagConv =
      conversation?.type === 'group'
        ? (conversation.id ?? groupCode)
        : (conversation?.otherUser?.id ?? '');
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-wallet')}>
        <QqWallet
          detail={walletElement.data?.walletDetail}
          redbagType={redbagType}
          designatedUin={walletElement.data?.walletDesignatedUin}
          msgId={msgId}
          conv={redbagConv}
          kind={redbagKind}
          skinId={
            (
              (walletElement.data?.walletDetail as Record<string, unknown> | undefined)
                ?.receiptList as Record<string, unknown> | undefined
            )?.skinId as number | undefined
          }
        />
      </div>
    );
  }

  // 位置共享 (elementType=28) — a card with no coordinates to plot; see
  // QqShareLocation for why a real map is impossible.
  const shareLocationElement = elements.find((element) => element.type === 'shareLocation');
  if (shareLocationElement) {
    return (
      <div className={cn('message-content', 'qq-card-only')}>
        <QqShareLocation
          text={shareLocationElement.data?.shareLocationText as string | undefined}
        />
      </div>
    );
  }

  // QQ 动态分享卡 (elementType=26) — takes over the bubble like an ark card.
  const qqDynamicElement = elements.find((element) => element.type === 'qqDynamic');
  if (qqDynamicElement) {
    const d = (qqDynamicElement.data ?? {}) as Record<string, unknown>;
    return (
      <div className={cn('message-content', 'qq-card-only')}>
        <QqDynamic {...qqDynamicElementProps(d)} />
      </div>
    );
  }

  // 机器人卡片：QQ 把同一条消息同时写成 markdown 正文 + 一串等效的 text/at 元素
  // （给不支持 markdown 的老客户端降级用）。两个都渲染会出现重影，所以 markdown
  // 一旦在场就独占正文，纯文本副本整体丢弃。底部的内联键盘按钮跟在正文后面。
  // 商城表情（mface）也会携带等效 text 副本，按同一规则独占正文。
  //
  // 闪传卡片（markdown 带 flashTransferInfo）在上面已被认领，走不到这里。
  const keyboardElement = elements.find((element) => element.type === 'inlineKeyboard');
  const keyboardBotAppId =
    typeof keyboardElement?.data?.botAppId === 'string' ? keyboardElement.data.botAppId : undefined;
  const botMarkdown = elements.find(
    (element) => element.type === 'markdown' && String(element.data?.markdownContent ?? '') !== '',
  );
  const botMface = elements.find((element) => element.type === 'mface');
  if ((botMarkdown || botMface) && (keyboardElement || elements.some((el) => el.type === 'text'))) {
    const rows = (keyboardElement?.data?.rows ?? []) as KeyboardButton[][];
    const body = botMarkdown ? (
      <QqMarkdown text={String(botMarkdown.data?.markdownContent ?? '')} bot />
    ) : botMface ? (
      <MediaNode element={botMface} sendTimeMs={sendTimeMs} msgId={msgId} />
    ) : null;
    return (
      <div className={cn('message-content', 'qq-message-inline', 'qq-bot-card')}>
        {body}
        <QqInlineKeyboard
          rows={rows}
          groupId={conversation?.type === 'group' ? conversation.id : undefined}
          sequence={msgSeq}
          botAppid={keyboardBotAppId}
        />
      </div>
    );
  }
  // 只有键盘没有正文（未观测，但 proto 允许）——单渲染按钮组。
  if (keyboardElement) {
    return (
      <div className={cn('message-content', 'qq-message-inline', 'qq-bot-card')}>
        <QqInlineKeyboard
          rows={(keyboardElement.data?.rows ?? []) as KeyboardButton[][]}
          groupId={conversation?.type === 'group' ? conversation.id : undefined}
          sequence={msgSeq}
          botAppid={keyboardBotAppId}
        />
      </div>
    );
  }

  const multiMsgElement = elements.find((element) => element.type === 'multiMsg');
  if (multiMsgElement) {
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-forward')}>
        <ForwardMultiMsgPreview
          data={(multiMsgElement.data ?? {}) as Record<string, unknown>}
          msgId={msgId}
          kind={forwardKind}
          elementIndex={elements.indexOf(multiMsgElement)}
          source={forwardSource}
          parentRecord={forwardRecord?.target}
          nestedRecords={forwardRecord?.children}
        />
      </div>
    );
  }

  const structLongMsgElement = elements.find((element) => element.type === 'structLongMsg');
  if (structLongMsgElement) {
    return (
      <div className={cn('message-content', 'qq-card-only', 'qq-has-forward')}>
        <ForwardMultiMsgPreview
          data={
            { ...(structLongMsgElement.data ?? {}), _label: '长文本消息' } as Record<
              string,
              unknown
            >
          }
          msgId={msgId}
          kind={forwardKind}
        />
      </div>
    );
  }

  // A `reply` element renders as a quote box above the body; pull it out so the
  // body sizing rules below only consider the actual message content.
  const replyElement = elements.find((element) => element.type === 'reply');
  const bodyElements = replyElement
    ? elements.filter((element) => element.type !== 'reply')
    : elements;
  const meaningful = bodyElements.filter(isMeaningful);
  const first = meaningful[0];
  const lone = !replyElement && meaningful.length === 1 ? first : null;

  if (replyElement) {
    return (
      <div className={cn('message-content', 'qq-message-inline', 'qq-has-reply')}>
        <ReplyQuote
          data={replyElement.data ?? {}}
          sendTimeMs={sendTimeMs}
          localReply={forwardRecord?.reply}
        />
        {meaningful.length > 0 ? (
          <div className="qq-reply-body">
            {renderElementNodes(meaningful, sendTimeMs, msgId, isSender, {
              callConv,
              groupImages,
              fontSizing,
            })}
          </div>
        ) : null}
      </div>
    );
  }

  if (lone) {
    // A lone borderless media element (image/video/sticker/mface) renders with
    // no bubble background — same treatment as a sticker face.
    if ((lone.type && BORDERLESS_MEDIA.has(lone.type)) || isChatVideoAttachment(lone)) {
      return (
        <div className={cn('message-content', 'sticker-only')}>
          <MediaNode element={lone} sendTimeMs={sendTimeMs} msgId={msgId} isSender={isSender} />
        </div>
      );
    }
    if (lone.type === 'face') {
      const data = lone.data ?? {};
      if (isInlineFace(data)) {
        return (
          <div className={cn('message-content', 'qq-message-inline')}>
            <div className="qq-message-body">
              <FaceNode data={data} size={INLINE_SIZE} isSender={isSender} />
            </div>
          </div>
        );
      }
      return (
        <div className={cn('message-content', 'sticker-only')}>
          <FaceNode data={data} size={STICKER_SIZE} maxWidth={256} animated isSender={isSender} />
        </div>
      );
    }
    // A lone voice owns its own chrome: the play strip IS the bubble, so we
    // strip the surrounding message bubble (qq-voice-only) — that lets the
    // 转文字 button and transcript sit OUTSIDE the voice bubble.
    if (lone.type === 'ptt') {
      return (
        <div className={cn('message-content', 'qq-message-inline', 'qq-voice-only')}>
          <MediaNode element={lone} sendTimeMs={sendTimeMs} msgId={msgId} />
        </div>
      );
    }
    // 文件卡仍留在普通气泡里（是一张卡片，不是贴纸）。只是不再套个性气泡：
    // `qq-plain-bubble` 把文件卡从 BUBBLE_CONTENT 的装扮绘制里排除（见 dressSkin.ts），
    // 否则九宫格底图会压在卡片上，还带来自定义留白和文字色。
    if (lone.type && MEDIA_KINDS.has(lone.type)) {
      return (
        <div
          className={cn(
            'message-content',
            'qq-message-inline',
            FILE_CARD_KINDS.has(lone.type) && 'qq-plain-bubble',
          )}
        >
          <MediaNode element={lone} sendTimeMs={sendTimeMs} msgId={msgId} />
        </div>
      );
    }
  }

  // 整条消息**只是**一个链接 → 在气泡下方补一张预览卡（标题/封面/站点）。混了别的
  // 文字就不出卡，那种消息里链接只是句子的一部分，行内标蓝就够了。
  //
  // 卡片挂在气泡下面（而不是取代气泡）—— 同语音转录的处理：原文始终看得见，卡片只是
  // 附加信息。数据优先取 QQ 自己扫出来的 urlVerify（本地就有，不出网），没有才让
  // QqLinkCard 查询预览，并在补入卡片时保留聊天阅读位置。
  const soleLinkCard = ((): ReactNode => {
    if (!linkPreviewOn) return null;
    if (meaningful.length === 0 || !meaningful.every((element) => element.type === 'text'))
      return null;
    const body = meaningful.map((element) => String(element.data?.textContent ?? '')).join('');
    const only = soleLink(body);
    if (!only) return null;
    const verified = meaningful
      .map((element) => element.data?.urlVerify as UrlVerifyInfo | undefined)
      .find(Boolean);
    return <QqLinkCard url={only} info={verified} />;
  })();

  if (soleLinkCard) {
    return (
      <div className={cn('message-content', 'qq-message-inline', 'qq-has-linkcard')}>
        {renderElementNodes(meaningful, sendTimeMs, msgId, isSender, { callConv, fontSizing })}
        {soleLinkCard}
      </div>
    );
  }

  // 仅纯文本允许自动整段渲染，避免吞掉 @ 高亮和表情；显式选择在外层优先处理。
  const markdownBody = textMarkdownOn ? autoTextMarkdownBody(meaningful) : null;
  if (markdownBody !== null) {
    return (
      <div className={cn('message-content', 'qq-message-inline')}>
        <QqMarkdown text={markdownBody} fontSizing={fontSizing} />
      </div>
    );
  }

  const nodes = renderElementNodes(meaningful, sendTimeMs, msgId, isSender, {
    callConv,
    groupImages,
    fontSizing,
  });
  return (
    <div className="message-content qq-message-inline">
      <div className="qq-message-body">{nodes}</div>
    </div>
  );
}
