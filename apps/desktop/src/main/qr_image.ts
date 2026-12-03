/**
 * 服务端图片二维码识别 —— 服务于灯箱跨源/后端兜底、消息右键以及 MCP 工具。
 *
 * 取图复用现有协议与资源入口：`data:`、本机路径、`weq-media://`、`weq-avatar://`、
 * `weq-asset://`、同源 `/_media/` / `/_avatar/` / `/_asset/` 及 `http(s)://`。
 * 像素解码优先复用 `image_processor`（sharp 子进程，跨 Desktop 与 Web 一致可用），
 * 仅在 Electron 环境且 sharp 不可用时回退 `nativeImage`。
 */

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkFetch } from '@weq/network';
import { getHost } from '@weq/service';
import { decodeQrFromRgba, flattenAlphaOnWhite, type QrDecodeResult } from '../shared/qr_decode';
import { handleAvatarRequest } from './avatar_protocol';
import { readResponseBytes, waitWithSignal } from './bounded_response';
import { imageRgba, QR_DECODE_MAX_SIDE } from './image_processor';
import { handleMediaRequest } from './media_protocol';
import { decodeImageBytes } from './ocr/image';
import { toProtocolAssetUrl } from './protocol_asset_url';
import { handleResourceRequest } from './resource_protocol';

const IMAGE_MAX_BYTES = 32 * 1024 * 1024;
const IMAGE_MAX_PIXELS = 64 * 1024 * 1024;

function localPathOf(src: string): string | null {
  if (src.startsWith('file://')) {
    try {
      return fileURLToPath(src);
    } catch {
      return null;
    }
  }
  if (src.startsWith('~/')) return join(homedir(), src.slice(2));
  return isAbsolute(src) ? src : null;
}

function toLocalProtocolUrl(raw: string): string | null {
  const existing = toProtocolAssetUrl(raw);
  if (existing) return existing;
  if (raw.startsWith('weq-avatar://')) return raw;
  if (raw.startsWith('/_avatar/')) {
    const rest = raw.slice('/_avatar/'.length);
    if (!rest) return null;
    const qMark = rest.indexOf('?');
    const pathPart = qMark === -1 ? rest : rest.slice(0, qMark);
    const query = qMark === -1 ? '' : rest.slice(qMark);
    const slash = pathPart.indexOf('/');
    const host = slash === -1 ? pathPart : pathPart.slice(0, slash);
    const path = slash === -1 ? '' : pathPart.slice(slash);
    if (!host) return null;
    return `weq-avatar://${host}${path}${query}`;
  }
  return null;
}

function rgbToRgba(rgb: Uint8Array, width: number, height: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i += 1, j += 4) {
    rgba[j] = rgb[i * 3]!;
    rgba[j + 1] = rgb[i * 3 + 1]!;
    rgba[j + 2] = rgb[i * 3 + 2]!;
    rgba[j + 3] = 255;
  }
  return rgba;
}

/** 从图片原始字节解码并识别二维码。 */
export async function decodeQrFromImageBytes(bytes: Uint8Array): Promise<QrDecodeResult> {
  if (!bytes.byteLength) throw new Error('图片内容为空');
  if (bytes.byteLength > IMAGE_MAX_BYTES) throw new Error('图片超过大小上限');

  try {
    const decoded = await imageRgba(bytes, IMAGE_MAX_PIXELS, QR_DECODE_MAX_SIDE);
    const rgba = new Uint8ClampedArray(
      decoded.data.buffer,
      decoded.data.byteOffset,
      decoded.data.byteLength,
    );
    return decodeQrFromRgba(flattenAlphaOnWhite(rgba), decoded.width, decoded.height);
  } catch (error) {
    if (process.versions.electron) {
      const fallback = decodeImageBytes(Buffer.from(bytes));
      if (fallback) {
        const rgba = rgbToRgba(fallback.data, fallback.width, fallback.height);
        return decodeQrFromRgba(rgba, fallback.width, fallback.height);
      }
    }
    throw new Error(`图片解码失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readQrImageBytes(
  src: string,
  signal: AbortSignal,
  allowLocalPath: boolean,
): Promise<Buffer> {
  signal.throwIfAborted();
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',');
    if (comma < 0) throw new Error('图片数据地址无效');
    const header = src.slice(0, comma);
    const body = src.slice(comma + 1);
    if (body.length > Math.ceil(IMAGE_MAX_BYTES / 3) * 4) throw new Error('图片超过大小上限');
    const bytes = Buffer.from(body, header.includes(';base64') ? 'base64' : 'utf8');
    if (bytes.length > IMAGE_MAX_BYTES) throw new Error('图片超过大小上限');
    return bytes;
  }

  const protocolUrl = toLocalProtocolUrl(src);
  if (protocolUrl) {
    const parsed = new URL(protocolUrl);
    const request = new Request(parsed, { signal });
    const work =
      parsed.protocol === 'weq-media:'
        ? handleMediaRequest(request, () => signal.throwIfAborted())
        : parsed.protocol === 'weq-avatar:'
          ? handleAvatarRequest(request)
          : handleResourceRequest(request);
    void work.then(
      (response) => {
        if (signal.aborted) void response.body?.cancel().catch(() => {});
      },
      () => {},
    );
    const response = await waitWithSignal(work, signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`读取图片失败（HTTP ${response.status}）`);
    }
    return readResponseBytes(response, IMAGE_MAX_BYTES, signal);
  }

  if (allowLocalPath) {
    const localPath = localPathOf(src);
    if (localPath) {
      try {
        if ((await stat(localPath)).size > IMAGE_MAX_BYTES) throw new Error('图片超过大小上限');
        return await readFile(localPath, { signal });
      } catch (error) {
        throw new Error(
          `读不到这个本机文件（${localPath}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (/^https?:\/\//i.test(src)) {
    const parsed = new URL(src);
    if (parsed.username || parsed.password) throw new Error('图片地址无效');
    const host = getHost();
    const work = host.fetchMedia
      ? host.fetchMedia(parsed.href, { signal })
      : networkFetch(parsed.href, { signal });
    void work.then(
      (response) => {
        if (signal.aborted) void response.body?.cancel().catch(() => {});
      },
      () => {},
    );
    const response = await waitWithSignal(work, signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`下载图片失败（HTTP ${response.status}）`);
    }
    return readResponseBytes(response, IMAGE_MAX_BYTES, signal);
  }

  throw new Error('暂不支持读取该图片地址');
}

/** 从图片 URL 或本机路径识别二维码（默认拒绝直接传入任意本机路径，MCP/本机入口显式开启）。 */
export async function decodeQrFromImageSource(
  src: string,
  options: { signal?: AbortSignal; allowLocalPath?: boolean } = {},
): Promise<QrDecodeResult> {
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new Error('读取图片超时，请稍后重试')), 30_000);
  try {
    const bytes = await readQrImageBytes(src, controller.signal, options.allowLocalPath === true);
    controller.signal.throwIfAborted();
    return await decodeQrFromImageBytes(bytes);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
