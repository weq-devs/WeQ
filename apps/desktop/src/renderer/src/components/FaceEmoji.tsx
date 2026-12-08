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
 *     `<id>/lottie/<id>_<innerId>.json`. A missing/"0"/non-numeric value falls
 *     back to the static APNG.
 *   - subType=5 poke faces (戳一戳) render a static PNG from the bundled
 *     `resources/pokeemoji/<faceId>.png` set (ids 0-6; out-of-range → 0).
 *
 * Sizing/layout (inline vs. sticker) is the caller's concern — pass `size`
 * and/or `className`. Resources stream from disk via `weq-asset://`, so
 * nothing here is bundled into the renderer build.
 */

import { useEffect, useRef, useState } from 'react';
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
import { useLottiePlayback } from '../hooks/useLottiePlayback';
import { resolveUnicodeFaceGlyph } from './unicodeFaceMap';

/**
 * How many times the neutral intro clip (`<id>/lottie/<id>.json`) repeats
 * before the result clip. Everything defaults to once; QQ shuffles 石头剪刀布
 * twice before revealing.
 */
const INTRO_PLAYS: Record<number, number> = {
  359: 2, // 石头剪刀布
};

export type FaceEmojiProps = {
  element: Pick<FaceElement, 'faceId' | 'innerId'> & {
    faceText?: string;
    subType?: number;
    /** 贴表情类型（40062 列 tag 48302）：1 = QQ 系统表情，2 = Unicode 码点。 */
    emojiType?: number;
    /** 戳一戳的连击次数（本机库 47617）—— 决定显示尺寸，见 `lib/pokeFace.ts`。 */
    interactiveFaceCombo?: number;
  };
  /** Box size — number (px) or any CSS length string (e.g. "1.3em"). */
  size?: number | string;
  /**
   * Big/sticker rendering: prefer the looping Lottie animation when the emoji
   * dir has one, falling back to the static APNG. Inline faces leave this unset.
   */
  animated?: boolean;
  className?: string;
  fallbackText?: string;
  /** Whether the message sender is the current user (for mirroring poke faces). */
  isSender?: boolean;
};

function toLength(size: number | string | undefined): string | undefined {
  if (size === undefined) return undefined;
  return typeof size === 'number' ? `${size}px` : size;
}

export function FaceEmoji({
  element,
  size,
  animated,
  className,
  fallbackText,
  isSender = true,
}: FaceEmojiProps) {
  const { faceId, faceText, innerId, subType, emojiType } = element;
  const fallbackLabel = `[表情${faceId}]`;
  const defaultName = subType === POKE_FACE_SUBTYPE ? undefined : bundledSystemFaceText(faceId);
  const label =
    suppliedSystemFaceText(faceId, faceText) ||
    (defaultName ? `[${defaultName.replace(/^\//, '')}]` : fallbackLabel);
  const dim = toLength(size);
  const boxStyle = dim ? { width: dim, height: dim } : undefined;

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

  // Any face with a non-empty, non-zero innerId is an interactive result: play
  // the neutral intro (e.g. shuffle/tumble) a few times, then the result clip,
  // which holds on its final frame.
  const innerNum = innerId ? Number(innerId) : 0;
  const useInner = innerId !== undefined && Number.isInteger(innerNum) && innerNum > 0;

  if (useInner) {
    // Repeat the neutral intro (e.g. shuffle) introPlays times, then the result
    // clip, which holds on its final frame.
    const intro = emojiUrl(idStr, 'lottie', `${faceId}.json`);
    const sources = [
      ...Array.from({ length: INTRO_PLAYS[faceId] ?? 1 }, () => intro),
      emojiUrl(idStr, 'lottie', `${faceId}_${innerNum}.json`),
    ];
    return (
      <FaceLottie
        key={sources.join('|')}
        sources={sources}
        fallbackSrc={apngSrc}
        label={label}
        style={boxStyle}
        className={className}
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
}: {
  /** Animations played in order; the last one holds on its final frame. */
  sources: string[];
  /** Loop the (single) animation continuously instead of stopping at the end. */
  loop?: boolean;
  fallbackSrc: string;
  label: string;
  style?: { width: string; height: string };
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  const bindAnimation = useLottiePlayback(containerRef, !failed);
  const sourcesKey = sources.join('|');
  // sources 每次渲染都是新数组；用 join 出来的 key 作为唯一触发源，effect 内部读 ref
  // 拿最新值，避免父组件重渲染就重放动画。
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  useEffect(() => {
    let destroyed = false;
    const loading = new AbortController();
    let anim: import('lottie-web').AnimationItem | undefined;
    setFailed(false);

    void (async () => {
      try {
        // `lottie_light` drops the expression evaluator (which uses `eval`),
        // keeping us within CSP `script-src 'self'`. The dice/rps animations
        // carry no expressions, so nothing is lost.
        const [{ default: lottie }, ...payloads] = await Promise.all([
          import('lottie-web/build/player/lottie_light'),
          ...sourcesRef.current.map(async (src) => {
            const res = await fetch(src, { signal: loading.signal });
            if (!res.ok) throw new Error(`lottie fetch ${res.status}`);
            return (await res.json()) as unknown;
          }),
        ]);
        if (destroyed || !containerRef.current) return;

        // Play each clip in turn; the final clip stops on its last frame.
        const playAt = (index: number) => {
          if (destroyed || !containerRef.current) return;
          const isLast = index === payloads.length - 1;
          bindAnimation();
          anim?.destroy();
          const current = lottie.loadAnimation({
            container: containerRef.current,
            renderer: 'svg',
            // Only the final clip may loop (used by big animated stickers); the
            // intro→result interactive sequence never loops.
            loop: isLast ? loop : false,
            autoplay: false,
            animationData: payloads[index],
          });
          anim = current;
          bindAnimation(current);
          if (!isLast) {
            current.addEventListener('complete', () => playAt(index + 1));
          }
        };
        playAt(0);
      } catch {
        loading.abort();
        if (!destroyed) {
          bindAnimation();
          anim?.destroy();
          anim = undefined;
          setFailed(true);
        }
      }
    })();

    return () => {
      destroyed = true;
      loading.abort();
      bindAnimation();
      anim?.destroy();
    };
  }, [sourcesKey, loop, bindAnimation]);

  if (failed) {
    return <FaceImage src={fallbackSrc} label={label} style={style} className={className} />;
  }

  return (
    <div
      ref={containerRef}
      className={cn('face-emoji face-emoji-lottie', className)}
      style={style}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}
