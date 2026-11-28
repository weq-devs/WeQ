import { bounded, networkFetch } from '@weq/network';
import { readZipEntries } from '@weq/service';
import { giftAssetUrl } from '@weq/service/ark-cards';

const MiB = 1024 ** 2;
const archiveLimit = 12 * MiB;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const cache = new Map<string, { json: string; expiresAt: number }>();
const inFlight = new Map<string, Promise<string>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function frameImage(bytes: Buffer): { mime: string; width: number; height: number } | undefined {
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(pngSignature) &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return { mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // QQ 的帧文件有 .png 后缀，真实类型以 RIFF/WebP 文件头为准。
  if (
    bytes.length < 30 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  )
    return undefined;
  const chunk = bytes.toString('ascii', 12, 16);
  const mime = 'image/webp';
  if (chunk === 'VP8X' && (bytes[20]! & 2) === 0)
    return { mime, width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const dimensions = bytes.readUInt32LE(21);
    return { mime, width: (dimensions & 0x3fff) + 1, height: ((dimensions >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ' && bytes.readUIntBE(23, 3) === 0x9d012a)
    return {
      mime,
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
    };
  return undefined;
}

/** Ark Lottie ZIP 自带贴图。以数据 URL 回传一次，Web／Remote 无需逐帧请求。 */
export function decodeGiftAnimation(archive: Buffer): Record<string, unknown> {
  const entries = readZipEntries(archive, {
    maxEntries: 160,
    maxEntryBytes: 4 * MiB,
    maxTotalBytes: 12 * MiB,
  });
  const json = entries.find((entry) => entry.name === 'data.json');
  if (!json || json.data.length > MiB) throw new Error('礼物动画缺少有效的 data.json');
  const animation: unknown = JSON.parse(json.data.toString('utf8'));
  if (!isRecord(animation) || !Array.isArray(animation.layers)) throw new Error('礼物动画格式无效');
  const { w, h, ip, op, fr } = animation;
  if (
    typeof w !== 'number' ||
    typeof h !== 'number' ||
    w < 1 ||
    h < 1 ||
    w > 2048 ||
    h > 2048 ||
    typeof ip !== 'number' ||
    typeof op !== 'number' ||
    typeof fr !== 'number' ||
    fr < 1 ||
    fr > 120 ||
    op <= ip ||
    (op - ip) / fr > 30
  )
    throw new Error('礼物动画尺寸或时长超限');

  const files = new Map(entries.map(({ name, data }) => [name, data]));
  const images = new Map<string, { uri: string; pixels: number }>();
  let pixels = 0;
  let encodedSize = 0;
  if (Array.isArray(animation.assets)) {
    if (animation.assets.length > 160) throw new Error('礼物动画素材数量超限');
    for (const asset of animation.assets) {
      if (!isRecord(asset) || typeof asset.p !== 'string') continue;
      const path = `${typeof asset.u === 'string' ? asset.u : ''}${asset.p}`;
      let image = images.get(path);
      if (!image) {
        const bytes = files.get(path);
        const format = bytes && frameImage(bytes);
        if (!bytes || !format) throw new Error('礼物动画缺少支持的包内贴图');
        const { mime, width, height } = format;
        if (!width || !height || width > 2048 || height > 2048)
          throw new Error('礼物动画贴图尺寸超限');
        image = {
          uri: `data:${mime};base64,${bytes.toString('base64')}`,
          pixels: width * height,
        };
        images.set(path, image);
      }
      pixels += image.pixels;
      encodedSize += image.uri.length;
      if (pixels > 56_000_000 || encodedSize > 17 * MiB) throw new Error('礼物动画贴图总量超限');
      asset.u = '';
      asset.p = image.uri;
      asset.e = 1;
    }
  }
  // 图片只从 ZIP 取，字体与分段等可触发外部路径的配置不交给播放器。
  delete animation.fonts;
  delete animation.segments;
  return animation;
}

async function downloadGiftAnimation(url: string): Promise<string> {
  const signal = AbortSignal.timeout(15_000);
  const response = await networkFetch(url, { signal, redirect: 'error' });
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get('content-length')) > archiveLimit
  ) {
    await response.body?.cancel();
    throw new Error('礼物动画下载失败或文件过大');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await bounded(reader.read(), signal);
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > archiveLimit) throw new Error('礼物动画文件过大');
      chunks.push(item.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return JSON.stringify(decodeGiftAnimation(Buffer.concat(chunks, bytes)));
}

export async function giftAnimationResponse(src: string, signal: AbortSignal): Promise<Response> {
  const url = giftAssetUrl(src);
  if (!url || !new URL(url).pathname.toLowerCase().endsWith('.zip'))
    return new Response('gift animation URL unavailable', { status: 404 });

  try {
    const now = Date.now();
    const hit = cache.get(url);
    cache.delete(url);
    if (hit && hit.expiresAt > now) {
      cache.set(url, hit);
      return animationResponse(hit.json);
    }

    let download = inFlight.get(url);
    if (!download) {
      if (inFlight.size >= 2) return new Response('gift animation busy', { status: 503 });
      download = downloadGiftAnimation(url)
        .then((json) => {
          cache.set(url, { json, expiresAt: Date.now() + 60 * 60_000 });
          while (cache.size > 2) cache.delete(cache.keys().next().value!);
          return json;
        })
        .finally(() => inFlight.delete(url));
      inFlight.set(url, download);
    }
    return animationResponse(await bounded(download, signal));
  } catch {
    return new Response('gift animation unavailable', { status: 404 });
  }
}

function animationResponse(json: string): Response {
  return new Response(json, {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
