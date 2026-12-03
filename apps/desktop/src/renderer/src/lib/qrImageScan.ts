import type { QrDecodeResult } from '../../../shared/qr_decode';
import { client } from '../trpc/client';

const MAX_CANVAS_SIDE = 2048;

function drawToImageData(
  source: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  ownerDocument: Document,
): { width: number; height: number; data: Uint8ClampedArray } {
  const longest = Math.max(naturalWidth, naturalHeight);
  const scale = longest > MAX_CANVAS_SIDE ? MAX_CANVAS_SIDE / longest : 1;
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));
  const canvas = ownerDocument.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('浏览器画布不可用');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.drawImage(source, 0, 0, width, height);
  const imageData = context.getImageData(0, 0, width, height);
  return { width, height, data: imageData.data };
}

async function decodeRgbaLazily(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<QrDecodeResult> {
  // 按需加载 jsQR，避免增加首屏和普通图片浏览的脚本体积。
  const { decodeQrFromRgba, flattenAlphaOnWhite } = await import('../../../shared/qr_decode');
  return decodeQrFromRgba(flattenAlphaOnWhite(data), width, height);
}

async function tryDecodeElement(
  image: HTMLImageElement,
  ownerDocument: Document,
): Promise<QrDecodeResult | null> {
  if (!image.complete || !image.naturalWidth || !image.naturalHeight) return null;
  try {
    const { width, height, data } = drawToImageData(
      image,
      image.naturalWidth,
      image.naturalHeight,
      ownerDocument,
    );
    return await decodeRgbaLazily(data, width, height);
  } catch {
    // 跨源未带 CORS 头的图片会导致 canvas 污染（SecurityError），回退服务端识别。
    return null;
  }
}

async function tryDecodeBlob(blob: Blob, ownerDocument: Document): Promise<QrDecodeResult | null> {
  if (typeof createImageBitmap !== 'function') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const { width, height, data } = drawToImageData(
      bitmap,
      bitmap.width,
      bitmap.height,
      ownerDocument,
    );
    return await decodeRgbaLazily(data, width, height);
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

/**
 * 识别一张图片里的二维码。
 *
 * 1. 先尝试直接从已解码的 `<img>` 读像素在当前端离线解（0 网络往返、支持 `blob:`）；
 * 2. 若画布因跨源受限或未传元素，则对 `blob:` / `data:` 在渲染端走 fetch + ImageBitmap；
 * 3. 其余来源交由 `qrScan.scanImage` 服务端兜底（可复用主进程自定义协议与受信任请求）。
 */
export async function scanImageQrCodes(source: {
  src: string;
  previewImage?: HTMLImageElement | null;
  ownerDocument?: Document;
}): Promise<QrDecodeResult> {
  const ownerDocument = source.ownerDocument ?? document;
  if (source.previewImage) {
    const local = await tryDecodeElement(source.previewImage, ownerDocument);
    if (local) return local;
  }

  if (source.src.startsWith('blob:') || source.src.startsWith('data:')) {
    const response = await fetch(source.src);
    if (!response.ok) throw new Error('图片读取失败');
    const blob = await response.blob();
    const decoded = await tryDecodeBlob(blob, ownerDocument);
    if (decoded) return decoded;
    if (source.src.startsWith('blob:')) throw new Error('无法读取这张本地图片的像素');
  }

  const scanMutation = client.qrScan?.scanImage?.mutate;
  if (!scanMutation) throw new Error('二维码识别服务暂不可用');
  return scanMutation({ src: source.src });
}
