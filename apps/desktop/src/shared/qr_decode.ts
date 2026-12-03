import jsQR from 'jsqr';

export interface QrBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QrWifiPayload {
  ssid: string;
  password: string;
  security: string;
  hidden: boolean;
}

export type QrContentKind = 'url' | 'wifi' | 'mailto' | 'tel' | 'text';

export interface DecodedQrCode {
  data: string;
  kind: QrContentKind;
  /** 仅当 kind === 'url' 时存在，确保是合法的 http/https 链接。 */
  url?: string;
  /** 仅当 kind === 'wifi' 时存在。 */
  wifi?: QrWifiPayload;
  /** 二维码在解码所用图像坐标系里的包围框。 */
  bounds: QrBounds;
}

export interface QrDecodeResult {
  codes: DecodedQrCode[];
  imageWidth: number;
  imageHeight: number;
}

const MAX_QR_PER_IMAGE = 8;
/** 局部网格扫描单格最大边长，超过该尺寸时对子块等比降采样以控制耗时。 */
const TILE_MAX_SIDE = 480;

function unescapeWifiField(value: string): string {
  return value.replace(/\\([\\;,:"])/g, '$1');
}

export function parseWifiQr(raw: string): QrWifiPayload | null {
  if (!/^WIFI:/i.test(raw)) return null;
  const body = raw.slice(5);
  const fields: Record<string, string> = {};
  let key = '';
  let value = '';
  let inValue = false;
  let escaped = false;
  const flush = () => {
    if (key) fields[key.toUpperCase()] = unescapeWifiField(value);
    key = '';
    value = '';
    inValue = false;
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (escaped) {
      if (inValue) value += `\\${ch}`;
      else key += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inValue && ch === ':') {
      inValue = true;
      continue;
    }
    if (ch === ';') {
      flush();
      continue;
    }
    if (inValue) value += ch;
    else key += ch;
  }
  flush();
  const ssid = fields.S ?? '';
  if (!ssid) return null;
  return {
    ssid,
    password: fields.P ?? '',
    security: fields.T ?? '',
    hidden: /^(true|1)$/i.test(fields.H ?? ''),
  };
}

export function classifyQrContent(raw: string): Pick<DecodedQrCode, 'kind' | 'url' | 'wifi'> {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { kind: 'url', url: parsed.href };
      }
    } catch {
      // 不是合法 URL，回退为普通文本。
    }
  }
  const wifi = parseWifiQr(trimmed);
  if (wifi) return { kind: 'wifi', wifi };
  if (/^mailto:[^\s]+$/i.test(trimmed)) return { kind: 'mailto' };
  if (/^tel:[+\d().\-\s]+$/i.test(trimmed)) return { kind: 'tel' };
  return { kind: 'text' };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function boundsFromLocation(
  location: NonNullable<ReturnType<typeof jsQR>>['location'],
  width: number,
  height: number,
): QrBounds {
  const xs = [
    location.topLeftCorner.x,
    location.topRightCorner.x,
    location.bottomRightCorner.x,
    location.bottomLeftCorner.x,
  ];
  const ys = [
    location.topLeftCorner.y,
    location.topRightCorner.y,
    location.bottomRightCorner.y,
    location.bottomLeftCorner.y,
  ];
  const minX = clamp(Math.floor(Math.min(...xs)), 0, Math.max(0, width - 1));
  const minY = clamp(Math.floor(Math.min(...ys)), 0, Math.max(0, height - 1));
  const maxX = clamp(Math.ceil(Math.max(...xs)), minX + 1, width);
  const maxY = clamp(Math.ceil(Math.max(...ys)), minY + 1, height);
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

/** 遮蔽已命中的二维码区域，避免重复命中并允许继续发现同一张图里的其他二维码。 */
function maskRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  bounds: QrBounds,
): void {
  const pad = Math.max(4, Math.round(Math.min(bounds.width, bounds.height) * 0.04));
  const x0 = clamp(bounds.x - pad, 0, width);
  const y0 = clamp(bounds.y - pad, 0, height);
  const x1 = clamp(bounds.x + bounds.width + pad, 0, width);
  const y1 = clamp(bounds.y + bounds.height + pad, 0, height);
  for (let y = y0; y < y1; y += 1) {
    let offset = (y * width + x0) * 4;
    for (let x = x0; x < x1; x += 1) {
      pixels[offset] = 255;
      pixels[offset + 1] = 255;
      pixels[offset + 2] = 255;
      pixels[offset + 3] = 255;
      offset += 4;
    }
  }
}

function cropRgba(
  rgba: Uint8ClampedArray,
  width: number,
  region: QrBounds,
  maxSide = TILE_MAX_SIDE,
): { data: Uint8ClampedArray; width: number; height: number; scaleX: number; scaleY: number } {
  const longest = Math.max(region.width, region.height);
  const ratio = longest > maxSide ? maxSide / longest : 1;
  const outWidth = Math.max(1, Math.round(region.width * ratio));
  const outHeight = Math.max(1, Math.round(region.height * ratio));
  const data = new Uint8ClampedArray(outWidth * outHeight * 4);
  const scaleX = region.width / outWidth;
  const scaleY = region.height / outHeight;
  for (let y = 0; y < outHeight; y += 1) {
    const srcY = region.y + Math.min(region.height - 1, Math.floor(y * scaleY));
    for (let x = 0; x < outWidth; x += 1) {
      const srcX = region.x + Math.min(region.width - 1, Math.floor(x * scaleX));
      const si = (srcY * width + srcX) * 4;
      const di = (y * outWidth + x) * 4;
      data[di] = rgba[si]!;
      data[di + 1] = rgba[si + 1]!;
      data[di + 2] = rgba[si + 2]!;
      data[di + 3] = rgba[si + 3]!;
    }
  }
  return { data, width: outWidth, height: outHeight, scaleX, scaleY };
}

function isDuplicate(codes: readonly DecodedQrCode[], data: string, bounds: QrBounds): boolean {
  return codes.some((existing) => {
    if (existing.data !== data) return false;
    const cxA = existing.bounds.x + existing.bounds.width / 2;
    const cyA = existing.bounds.y + existing.bounds.height / 2;
    const cxB = bounds.x + bounds.width / 2;
    const cyB = bounds.y + bounds.height / 2;
    const tol = Math.max(16, Math.min(existing.bounds.width, bounds.width) * 0.4);
    return Math.abs(cxA - cxB) <= tol && Math.abs(cyA - cyB) <= tol;
  });
}

function buildFallbackRegions(width: number, height: number): QrBounds[] {
  const regions: QrBounds[] = [];
  if (width >= height * 1.25) {
    // 横版图（如并排两张码）：左右半区 + 居中半区。
    const half = Math.ceil(width * 0.56);
    regions.push(
      { x: 0, y: 0, width: half, height },
      { x: Math.max(0, width - half), y: 0, width: half, height },
      { x: Math.floor((width - half) / 2), y: 0, width: half, height },
    );
  } else if (height >= width * 1.25) {
    // 竖版海报 / 长图：按上下重叠窗口切段，覆盖四角与底部小码。
    const slice = Math.min(height, Math.max(width, Math.ceil(height * 0.42)));
    const step = Math.max(1, Math.floor(slice * 0.65));
    for (let y = 0; y < height && regions.length < 6; y += step) {
      const top = Math.min(y, Math.max(0, height - slice));
      regions.push({ x: 0, y: top, width, height: slice });
      if (top + slice >= height) break;
    }
  } else {
    // 近方形图：四象限（带少量重叠），覆盖并列多码或边角码。
    const halfW = Math.ceil(width * 0.58);
    const halfH = Math.ceil(height * 0.58);
    regions.push(
      { x: 0, y: 0, width: halfW, height: halfH },
      { x: Math.max(0, width - halfW), y: 0, width: halfW, height: halfH },
      { x: 0, y: Math.max(0, height - halfH), width: halfW, height: halfH },
      {
        x: Math.max(0, width - halfW),
        y: Math.max(0, height - halfH),
        width: halfW,
        height: halfH,
      },
    );
  }
  return regions;
}

/**
 * 从 RGBA 像素缓冲区中识别一个或多个二维码。
 *
 * 1. 先做全图扫描，命中后局部遮蔽再继续，常规单码与单图多码直接收工；
 * 2. 若全图首轮未命中（典型如两张等大二维码并排、6 个定位符互相干扰，或长图角落里的小码），
 *    再按纵横比对局部重叠窗口做降采样补充扫描。
 */
export function decodeQrFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): QrDecodeResult {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { codes: [], imageWidth: Math.max(0, width), imageHeight: Math.max(0, height) };
  }
  const codes: DecodedQrCode[] = [];
  let working: Uint8ClampedArray | null = null;

  for (let attempt = 0; attempt < MAX_QR_PER_IMAGE; attempt += 1) {
    const buffer = working ?? rgba;
    const hit = jsQR(buffer, width, height, { inversionAttempts: 'attemptBoth' });
    if (!hit?.data) break;
    const bounds = boundsFromLocation(hit.location, width, height);
    if (!isDuplicate(codes, hit.data, bounds)) {
      codes.push({
        data: hit.data,
        ...classifyQrContent(hit.data),
        bounds,
      });
    }
    if (attempt + 1 >= MAX_QR_PER_IMAGE) break;
    if (!working) working = new Uint8ClampedArray(rgba);
    maskRegion(working, width, height, bounds);
  }

  if (codes.length === 0 && Math.max(width, height) >= 160) {
    for (const region of buildFallbackRegions(width, height)) {
      if (codes.length >= MAX_QR_PER_IMAGE) break;
      const cropped = cropRgba(rgba, width, region);
      const hit = jsQR(cropped.data, cropped.width, cropped.height, {
        inversionAttempts: 'attemptBoth',
      });
      if (!hit?.data) continue;
      const localBounds = boundsFromLocation(hit.location, cropped.width, cropped.height);
      const mapped: QrBounds = {
        x: clamp(Math.floor(region.x + localBounds.x * cropped.scaleX), 0, width - 1),
        y: clamp(Math.floor(region.y + localBounds.y * cropped.scaleY), 0, height - 1),
        width: Math.max(1, Math.round(localBounds.width * cropped.scaleX)),
        height: Math.max(1, Math.round(localBounds.height * cropped.scaleY)),
      };
      if (!isDuplicate(codes, hit.data, mapped)) {
        codes.push({
          data: hit.data,
          ...classifyQrContent(hit.data),
          bounds: mapped,
        });
      }
    }
  }

  return { codes, imageWidth: width, imageHeight: height };
}

/** 透明像素在白底上合成，避免黑底透明二维码在二值化时完全丢失对比度。 */
export function flattenAlphaOnWhite(rgba: Uint8ClampedArray): Uint8ClampedArray {
  let hasTransparency = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) {
      hasTransparency = true;
      break;
    }
  }
  if (!hasTransparency) return rgba;
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    if (a === 255) {
      out[i] = rgba[i]!;
      out[i + 1] = rgba[i + 1]!;
      out[i + 2] = rgba[i + 2]!;
      out[i + 3] = 255;
    } else if (a === 0) {
      out[i] = 255;
      out[i + 1] = 255;
      out[i + 2] = 255;
      out[i + 3] = 255;
    } else {
      const alpha = a / 255;
      const inv = 255 * (1 - alpha);
      out[i] = Math.min(255, Math.round(rgba[i]! * alpha + inv));
      out[i + 1] = Math.min(255, Math.round(rgba[i + 1]! * alpha + inv));
      out[i + 2] = Math.min(255, Math.round(rgba[i + 2]! * alpha + inv));
      out[i + 3] = 255;
    }
  }
  return out;
}
