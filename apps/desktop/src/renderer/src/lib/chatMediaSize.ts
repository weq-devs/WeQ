type MediaKind = 'pic' | 'video' | 'mface';
type MediaData = Record<string, unknown>;
export type MediaSize = { width: number; height: number };

type MediaElement = { type?: string; data?: MediaData };
export const CHAT_IMAGE_GRID_WIDTH = 240;
export const CHAT_IMAGE_GRID_GAP = 4;
const IMAGE_EMOJI_MAX_EDGE = 96;

export function isChatGalleryImage(data: MediaData): boolean {
  return Number(data.subType) !== 1 && data.isFlash !== true;
}

function isGridImage(element: MediaElement | undefined): boolean {
  return element?.type === 'pic' && isChatGalleryImage(element.data ?? {});
}

/** 只合并相邻的普通图片，QQ 自动插入的单个换行随图片行折叠。 */
export function chatImageGridAt(elements: readonly MediaElement[], start: number) {
  if (!isGridImage(elements[start])) return undefined;
  let end = start + 1;
  let count = 1;
  while (end < elements.length) {
    if (isGridImage(elements[end])) end++;
    else if (
      elements[end]?.type === 'text' &&
      ['', '\n'].includes(String(elements[end]?.data?.textContent ?? '')) &&
      isGridImage(elements[end + 1])
    )
      end += 2;
    else break;
    count++;
  }
  return count > 1 ? { end, count, columns: count === 2 ? 2 : 3 } : undefined;
}

export function intrinsicMediaSize(width: number, height: number): MediaSize | undefined {
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)
    return { width, height };
}

export function messageMediaSize(kind: MediaKind, data: MediaData, decoded?: MediaSize): MediaSize {
  const image = kind === 'pic';
  const marketFace = kind === 'mface';
  const emoji = marketFace || (image && Number(data.subType) === 1);
  const flash = image && !data.localPreviewUrl && data.isFlash === true;
  const intrinsic = marketFace
    ? intrinsicMediaSize(Number(data.previewWidth), Number(data.previewHeight))
    : (intrinsicMediaSize(
        Number(image ? data.imgWidth : data.videoWidth),
        Number(image ? data.imgHeight : data.videoHeight),
      ) ?? decoded);
  if (!intrinsic) {
    if (emoji) return { width: IMAGE_EMOJI_MAX_EDGE, height: IMAGE_EMOJI_MAX_EDGE };
    if (flash) return { width: 140, height: 190 };
    return image ? { width: 120, height: 96 } : { width: 200, height: 120 };
  }
  const scale = Math.min(
    (emoji ? IMAGE_EMOJI_MAX_EDGE : 200) / intrinsic.width,
    (emoji ? IMAGE_EMOJI_MAX_EDGE : 400) / intrinsic.height,
    1,
  );
  return {
    width: Math.max(1, Math.round(intrinsic.width * scale)),
    height: Math.max(
      1,
      Math.min(Math.round(intrinsic.height * scale), image && !flash && !emoji ? 360 : 400),
    ),
  };
}
