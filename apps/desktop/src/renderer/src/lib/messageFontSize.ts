import type { MessageFontSizeEffect } from '@weq/codec';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const han = /\p{Unified_Ideograph}/u;

export type MessageFontSizing = { effect: MessageFontSizeEffect; seed: number };

export function mixedFontSizeApplies(text: string): boolean {
  if (text.length < 2 || !han.test(text)) return false;
  const characters = segmenter.segment(text)[Symbol.iterator]();
  characters.next();
  return !characters.next().done;
}

/** FNV-1a 按正文取种子，乐观消息与服务端记录使用同一分布。 */
export function messageFontSeed(text: string): number {
  const normalized = text.replace(/\r\n?/g, '\n');
  let seed = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    seed = Math.imul(seed ^ normalized.charCodeAt(i), 16777619);
  }
  return seed;
}

export function fontSeedAt(seed: number, offset: number): number {
  return (seed + Math.imul(offset, 0x9e3779b9)) | 0;
}

type FontSize = 'small' | 'large';
type FontSizeRun = { index: number; text: string; size?: FontSize };
const sizes = [undefined, 'small', 'large'] as const;

/** 连续同档文字合在一个行内节点里，保留浏览器的选择、基线和自动换行。 */
export function messageFontSizeRuns(
  text: string,
  effect: MessageFontSizeEffect | undefined,
  seed: number,
): FontSizeRun[] | undefined {
  if (!effect || !text) return undefined;
  if (effect === 'huge') return [{ index: 0, text, size: 'large' }];
  if (!han.test(text)) return undefined;

  const runs: FontSizeRun[] = [];
  let start = 0;
  let previous: FontSize | undefined;
  for (const { segment, index } of segmenter.segment(text)) {
    // 按消息和字符位置取档，滚出视口、重挂载或字体加载后保持相同分布。
    let size: FontSize | undefined;
    if (han.test(segment)) {
      const hash = Math.imul(fontSeedAt(seed, index + 1), 0x85ebca6b);
      size = sizes[((hash ^ (hash >>> 16)) >>> 0) % sizes.length];
    }
    if (size === previous) continue;
    if (index > start) runs.push({ index: start, text: text.slice(start, index), size: previous });
    start = index;
    previous = size;
  }
  if (!runs.length && !previous) return undefined;
  runs.push({ index: start, text: text.slice(start), size: previous });
  return runs;
}
