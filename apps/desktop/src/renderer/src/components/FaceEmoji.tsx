/**
 * Renders a single QQ `FaceElement` (elementType 6).
 *
 *   - The numeric `faceId` maps to a folder named after the id, served from the
 *     logged-in account's QQ NT emoji dir (`<id>/apng/<id>.png`,
 *     `<id>/lottie/<id>.json`) via `weq-asset://emoji/...` — see
 *     src/main/resource_protocol.ts.
 *   - Inline faces (small, `animated` unset) show the static APNG.
 *   - Big faces (`animated`) prefer the looping Lottie at `<id>/lottie/<id>.json`
 *     when present, falling back to the static APNG when the dir has none.
 *   - Any face carrying a non-empty, non-zero `innerId` (the per-faceId index
 *     behind the old "骰子点数") plays an intro Lottie then the result clip at
 *     `<id>/lottie/<id>_<innerId>.json`. Variant clips loop, while dice, RPS and
 *     basketball hold on their final result. Missing/invalid values use the base clip.
 *   - A face carrying `surpriseId` plays `<surpriseId>_padLandScape.json` once
 *     over the face on desktop. Touch screens use the portrait JSON.
 *   - subType=5 poke faces (戳一戳) render a static PNG from the bundled
 *     `resources/pokeemoji/<faceId>.png` set (ids 0-6; out-of-range → 0).
 *
 * Sizing/layout (inline vs. sticker) is the caller's concern — pass `size`
 * and/or `className`. Resources stream from disk via `weq-asset://`, so
 * nothing here is bundled into the renderer build.
 */

import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AnimationItem } from 'lottie-web';
import { Smile } from 'lucide-react';
import type { FaceElement } from '@weq/codec';
import { bundledSystemFaceText, suppliedSystemFaceText } from '@weq/service/system-face-text';
import { emojiUrl, resourceUrl } from '@renderer/lib/resourceUrl';
import {
  POKE_FACE_MAX_ID,
  POKE_FACE_SUBTYPE,
  pokeFaceMirror,
  pokeFaceSize,
} from '@renderer/lib/pokeFace';
import { cn } from '@renderer/lib/utils';
import { useLottieActive } from '../hooks/useLottiePlayback';
import { scheduleBackgroundLoad } from '../lib/backgroundLoad';
import { subscribeFaceLottie } from '../lib/faceLottie';
import { resolveUnicodeFaceGlyph } from './unicodeFaceMap';

/**
 * How many times the neutral intro clip (`<id>/lottie/<id>.json`) repeats
 * before the result clip. Everything defaults to once; QQ shuffles 石头剪刀布
 * twice before revealing.
 */
const INTRO_PLAYS: Record<number, number> = {
  359: 2, // 石头剪刀布
};

/** 这三类交互表情播完后保留结果，其余变体持续循环。 */
const HOLD_RESULT_FACES = new Set([114, 358, 359]);

export type FaceEmojiProps = {
  element: Pick<FaceElement, 'faceId' | 'innerId'> & {
    surpriseId?: Uint8Array<ArrayBufferLike>;
    faceText?: string;
    subType?: number;
    /** 贴表情类型（40062 列 tag 48302）：1 = QQ 系统表情，2 = Unicode 码点。 */
    emojiType?: number;
    /** 戳一戳的连击次数（本机库 47617）—— 决定显示尺寸，见 `lib/pokeFace.ts`。 */
    interactiveFaceCombo?: number;
  };
  /** Box size — number (px) or any CSS length string (e.g. "1.3em"). */
  size?: number | string;
  /** 大号动画以 size 为基础高度，按资源比例展开，宽度受此值和容器限制。 */
  maxWidth?: number;
  /**
   * Big/sticker rendering: prefer the looping Lottie animation when the emoji
   * dir has one, falling back to the static APNG. Inline faces leave this unset.
   */
  animated?: boolean;
  className?: string;
  fallbackText?: string;
  /** Whether the message sender is the current user (for mirroring poke faces). */
  isSender?: boolean;
  suppressSurprise?: boolean;
};

function toLength(size: number | string | undefined): string | undefined {
  if (size === undefined) return undefined;
  return typeof size === 'number' ? `${size}px` : size;
}

export function FaceEmoji({
  element,
  size,
  maxWidth,
  animated,
  className,
  fallbackText,
  isSender = true,
  suppressSurprise = false,
}: FaceEmojiProps) {
  const { faceId, faceText, innerId, surpriseId, subType, emojiType } = element;
  const fallbackLabel = `[表情${faceId}]`;
  const defaultName = subType === POKE_FACE_SUBTYPE ? undefined : bundledSystemFaceText(faceId);
  const label =
    suppliedSystemFaceText(faceId, faceText) ||
    (defaultName ? `[${defaultName.replace(/^\//, '')}]` : fallbackLabel);
  const dim = toLength(size);
  const boxStyle = dim ? { width: dim, height: dim } : undefined;

  const surprise = decodeSurpriseId(surpriseId);
  // 彩蛋只在独立的大表情上播放。
  if (surprise && !suppressSurprise && maxWidth !== undefined) {
    return (
      <FaceSurprise
        key={`${faceId}:${surprise}`}
        element={element}
        surpriseId={surprise}
        size={size}
        maxWidth={maxWidth}
        animated={animated}
        className={className}
        fallbackText={fallbackText}
        isSender={isSender}
      />
    );
  }

  // Unicode 字符表情（emoji.db base_sys_emoji_table 中 81214 非 0）：faceId 就是
  // emoji 的 Unicode code point，没有本地图片资源（`<id>/apng/<id>.png` 不存在），
  // 必须直接按字符渲染，否则只会回退成 `[表情xxx]`。faceElement 与贴表情
  // （SetEmojiReactions 复用本组件）都经此分支。
  const unicodeGlyph = resolveUnicodeFaceGlyph(faceId, emojiType);
  if (unicodeGlyph) {
    return (
      <span
        className={cn('face-emoji-unicode', className)}
        style={{
          fontSize: dim ?? '1.25em',
          lineHeight: 1,
          display: 'inline-block',
          verticalAlign: dim ? 'middle' : '-0.15em',
          userSelect: 'none',
        }}
        title={label}
        role="img"
        aria-label={label}
      >
        {unicodeGlyph}
      </span>
    );
  }

  const idStr = String(faceId);
  const apngSrc = emojiUrl(idStr, 'apng', `${faceId}.png`);

  // subType=5 poke faces: static PNG from the bundled pokeemoji set. Ids run
  // 0-6; anything out of range falls back to 0. The combo count (47617) drives the
  // shown size; records without it keep whatever `size` the caller passed.
  if (subType === POKE_FACE_SUBTYPE) {
    const pokeId =
      Number.isInteger(faceId) && faceId >= 0 && faceId <= POKE_FACE_MAX_ID ? faceId : 0;
    const combo = element.interactiveFaceCombo;
    const pokeDim = combo === undefined ? undefined : `${pokeFaceSize(combo)}px`;
    const style = pokeDim ? { width: pokeDim, height: pokeDim } : boxStyle;
    return (
      <FaceImage
        src={resourceUrl('pokeemoji', `${pokeId}.png`)}
        label={label}
        style={style}
        className={cn(className, pokeFaceMirror(pokeId, isSender) && 'face-poke-mirror')}
      />
    );
  }

  // innerId 选择结果或外观变体，先播放前奏，再按表情类型循环或停在结果帧。
  const innerNum = innerId ? Number(innerId) : 0;
  const useInner = innerId !== undefined && Number.isInteger(innerNum) && innerNum > 0;

  if (useInner) {
    const intro = emojiUrl(idStr, 'lottie', `${faceId}.json`);
    const sources = [
      ...Array.from({ length: INTRO_PLAYS[faceId] ?? 1 }, () => intro),
      emojiUrl(idStr, 'lottie', `${faceId}_${innerNum}.json`),
    ];
    return (
      <FaceLottie
        key={sources.join('|')}
        sources={sources}
        loop={!HOLD_RESULT_FACES.has(faceId)}
        fallbackSrc={apngSrc}
        label={label}
        style={boxStyle}
        className={className}
        maxWidth={maxWidth}
      />
    );
  }

  // Big faces prefer the looping Lottie when the dir has one; fetch failure
  // (no lottie for this face) falls back to the static APNG.
  if (animated) {
    return (
      <FaceLottie
        key={apngSrc}
        sources={[emojiUrl(idStr, 'lottie', `${faceId}.json`)]}
        loop
        fallbackSrc={apngSrc}
        label={label}
        style={boxStyle}
        className={className}
        maxWidth={maxWidth}
      />
    );
  }

  return (
    <FaceImage
      src={apngSrc}
      label={label}
      style={boxStyle}
      className={className}
      fallbackText={fallbackText}
    />
  );
}

function decodeSurpriseId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (!(value instanceof Uint8Array) || value.length === 0) return undefined;

  const text = new TextDecoder().decode(value).replaceAll('\0', '').trim();
  if (/^\d+$/.test(text)) return text;
  if (value.length > 4) return undefined;

  let number = 0;
  for (let index = 0; index < value.length; index++) {
    number += value[index]! * 2 ** (index * 8);
  }
  return number > 0 ? String(number) : undefined;
}

function FaceSurprise({
  element,
  surpriseId,
  size,
  maxWidth,
  animated,
  className,
  fallbackText,
  isSender,
}: {
  element: FaceEmojiProps['element'];
  surpriseId: string;
  size?: number | string;
  maxWidth: number;
  animated?: boolean;
  className?: string;
  fallbackText?: string;
  isSender: boolean;
}) {
  const faceId = String(element.faceId);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const overlayRef = useRef<HTMLSpanElement>(null);
  const playerRef = useRef<HTMLSpanElement>(null);
  const frame = useRef(0);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const [finished, setFinished] = useState(false);
  const active = useLottieActive(anchorRef, !finished, '0px');
  const anchorName = `--face-surprise-${useId().replaceAll(':', '')}`;
  const nativeAnchor = pane?.ownerDocument.defaultView?.CSS?.supports('top: anchor(center)');
  const anchorStyle =
    active && nativeAnchor
      ? ({ '--face-surprise-anchor': anchorName } as CSSProperties)
      : undefined;
  const touchScreen =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  const surpriseFile = touchScreen ? `${surpriseId}.json` : `${surpriseId}_padLandScape.json`;
  const source = emojiUrl(faceId, 'lottie', 'surprise', surpriseFile);

  useEffect(() => {
    setPane(anchorRef.current?.closest<HTMLElement>('.chat-pane') ?? null);
  }, []);

  useEffect(() => {
    const anchor = anchorRef.current;
    const overlay = overlayRef.current;
    const player = playerRef.current;
    if (!active || !anchor || !overlay || !player) return;

    const document = anchor.ownerDocument;
    const place = () => {
      const face = anchor.getBoundingClientRect();
      const area = overlay.getBoundingClientRect();
      player.style.left = `${face.left + face.width / 2 - area.left}px`;
      player.style.top = `${face.top + face.height / 2 - area.top}px`;
    };
    // 支持 CSS 锚点时，滚动位置由浏览器随表情布局更新。
    let resize: ResizeObserver | undefined;
    if (pane && !nativeAnchor) {
      place();
      document.addEventListener('scroll', place, { capture: true, passive: true });
      const Observer = document.defaultView?.ResizeObserver;
      resize = Observer && new Observer(place);
      resize?.observe(anchor);
      resize?.observe(overlay);
    }

    const controller = new AbortController();
    const { signal } = controller;
    let animation: AnimationItem | undefined;
    let cancelLoad: (() => void) | undefined;
    const finish = () => {
      if (!signal.aborted) setFinished(true);
    };
    void Promise.all([
      import('lottie-web/build/player/lottie_light'),
      fetch(source, { signal }).then((response) => {
        if (!response.ok) throw new Error(`Lottie fetch ${response.status}`);
        return response.text();
      }),
    ])
      .then(([{ default: lottie }, json]) => {
        if (signal.aborted) return;
        cancelLoad = scheduleBackgroundLoad(() => {
          if (signal.aborted) return;
          try {
            const data = JSON.parse(json);
            if (!(data.w > 0 && data.h > 0 && Number.isFinite(data.w + data.h))) {
              finish();
              return;
            }
            player.style.setProperty('--face-surprise-aspect', String(data.w / data.h));
            removeSurpriseBackdrop(data, faceId, surpriseId);
            // SVG 保留颜色和透明度使用不同停靠点的渐变。
            animation = lottie.loadAnimation({
              container: player,
              renderer: 'svg',
              animationData: data,
              autoplay: false,
              loop: false,
            });
            const play = () => animation?.goToAndPlay(frame.current, true);
            if (animation.isLoaded) play();
            else animation.addEventListener('DOMLoaded', play);
            animation.addEventListener('complete', finish);
            animation.addEventListener('data_failed', finish);
            animation.addEventListener('error', finish);
          } catch {
            finish();
          }
        }, 0);
      })
      .catch(finish);

    return () => {
      controller.abort();
      cancelLoad?.();
      if (animation) {
        frame.current = animation.currentFrame;
        animation.destroy();
      }
      if (pane && !nativeAnchor) document.removeEventListener('scroll', place, true);
      resize?.disconnect();
    };
  }, [active, pane, nativeAnchor, source, faceId, surpriseId]);

  const overlay = active ? (
    <span
      ref={overlayRef}
      className={cn(
        'face-surprise-overlay',
        pane && 'face-surprise-overlay-chat',
        nativeAnchor && 'face-surprise-overlay-anchored',
      )}
      style={anchorStyle}
      aria-hidden="true"
    >
      <span ref={playerRef} className="face-surprise-player" />
    </span>
  ) : null;

  return (
    <span ref={anchorRef} className={cn('face-surprise', className)} style={anchorStyle}>
      <FaceEmoji
        element={element}
        size={size}
        maxWidth={maxWidth}
        animated={animated}
        fallbackText={fallbackText}
        isSender={isSender}
        suppressSurprise
      />
      {pane ? createPortal(overlay, pane) : overlay}
    </span>
  );
}

function removeSurpriseBackdrop(
  data: { layers?: { ind?: number; ty?: number; hd?: boolean }[] },
  faceId: string,
  surpriseId: string,
) {
  if (faceId !== '534' || surpriseId !== '100' || !Array.isArray(data.layers)) return;
  // 「英雄大招」横竖版的铺底渐变。保留图层本身供子图层读取父级变换。
  const backdrop = new Set([1, 2, 3, 4, 73, 76, 89]);
  for (const layer of data.layers) {
    if (layer.ty === 4 && backdrop.has(layer.ind ?? 0)) layer.hd = true;
  }
}

function FaceImage({
  src,
  label,
  style,
  className,
  fallbackText,
}: {
  src: string;
  label: string;
  style?: { width: string; height: string };
  className?: string;
  fallbackText?: string;
}) {
  const [brokenSrc, setBrokenSrc] = useState<string>();

  // 图片加载失败 = 这个 faceId 超出了我们预设的所有表情范围（本地没有对应资源）。
  // 不回退成文字 `[表情xxx]`（丑且不像表情），而是回退到一个纯线条的默认笑脸，
  // 一眼能看出是「未知表情」的兜底占位。
  if (brokenSrc === src) {
    if (fallbackText !== undefined) return <span>{fallbackText}</span>;
    const glyphSize = style?.width ?? '1.25em';
    return (
      <span
        className={cn('face-emoji face-emoji-fallback', className)}
        title={label}
        role="img"
        aria-label={label}
        style={{ display: 'inline-flex', verticalAlign: style ? 'middle' : '-0.15em' }}
      >
        <Smile strokeWidth={1.5} style={{ width: glyphSize, height: glyphSize }} />
      </span>
    );
  }

  return (
    <img
      className={cn('face-emoji', className)}
      style={style}
      src={src}
      alt=""
      aria-label={label}
      title={label}
      draggable={false}
      onError={() => setBrokenSrc(src)}
    />
  );
}

function FaceLottie({
  sources,
  loop = false,
  fallbackSrc,
  label,
  style,
  className,
  maxWidth,
}: {
  /** 按顺序播放，最后一段由 loop 决定是否循环。 */
  sources: string[];
  /** 最后一段是否持续循环。 */
  loop?: boolean;
  fallbackSrc?: string;
  label: string;
  style?: { width: string; height: string };
  className?: string;
  maxWidth?: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(1);
  const active = useLottieActive(containerRef, !failed);
  const [index, setIndex] = useState(0);
  const position = useRef({ frame: 0, finished: false });
  const sourcesKey = sources.join('|');
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!active || !canvas || position.current.finished) return;
    // 每条消息只保留当前画面的像素，播放器按资源共享，离屏释放后从原进度恢复。
    if (!canvas.width || !canvas.height) {
      const size = containerRef.current?.getBoundingClientRect();
      const ratio = Math.min(3, canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1);
      canvas.width = Math.max(
        1,
        Math.min(512, Math.ceil((maxWidth || size?.width || 135) * ratio)),
      );
      canvas.height = maxWidth
        ? canvas.width
        : Math.max(1, Math.min(512, Math.ceil((size?.height || 135) * ratio)));
    }
    let cancelled = false;
    const release = subscribeFaceLottie(sourcesRef.current[index]!, {
      canvas,
      frame: position.current.frame,
      loop: loop && index === sourcesRef.current.length - 1,
      onLoad(width, height) {
        if (maxWidth === undefined) return;
        const aspect = width / height;
        const scale = Math.max(canvas.width, canvas.height) / Math.max(width, height);
        const canvasWidth = Math.max(1, Math.round(width * scale));
        const canvasHeight = Math.max(1, Math.round(height * scale));
        if (canvas.width !== canvasWidth) canvas.width = canvasWidth;
        if (canvas.height !== canvasHeight) canvas.height = canvasHeight;
        setAspectRatio(aspect);
      },
      onFrame(frame) {
        position.current.frame = frame;
      },
      onComplete() {
        if (cancelled) return;
        if (index < sourcesRef.current.length - 1) {
          position.current.frame = 0;
          setIndex(index + 1);
        } else {
          position.current.finished = true;
        }
      },
      onError() {
        if (!cancelled) setFailed(true);
      },
    });
    return () => {
      cancelled = true;
      release();
    };
  }, [active, sourcesKey, index, loop, maxWidth]);

  const fittedStyle =
    maxWidth === undefined
      ? style
      : {
          width: `min(${maxWidth}px, calc(${style?.height ?? '135px'} * ${aspectRatio}))`,
          maxWidth: '100%',
          height: 'auto',
          aspectRatio,
        };

  if (failed) {
    return fallbackSrc ? (
      <FaceImage src={fallbackSrc} label={label} style={style} className={className} />
    ) : null;
  }

  return (
    <div
      ref={containerRef}
      className={cn('face-emoji face-emoji-lottie', className)}
      style={fittedStyle}
      role="img"
      aria-label={label}
      title={label}
    >
      <canvas ref={canvasRef} width={0} height={0} aria-hidden="true" />
    </div>
  );
}
