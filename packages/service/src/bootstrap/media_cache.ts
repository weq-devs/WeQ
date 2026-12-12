import { networkFetch } from '@weq/network';
/**
 * MediaCacheService — disk cache for remote media (avatars, dress assets, etc).
 *
 * Provides a single interface for caching any HTTP(S) resource with per-type
 * subdirectory organization and configurable TTL.
 *
 * Flow:
 *   1. hash the URL → stable filename under `<cacheBase>/<subdir>/<hash>`
 *   2. serve cached bytes if present and not past TTL
 *   3. otherwise fetch upstream once, persist, and return the bytes
 *
 * Concurrent requests for the same URL share a single in-flight fetch.
 *
 * The transport (custom protocols) lives in the desktop app; this service is
 * transport-agnostic and just deals in URLs → bytes.
 */

import { createHash } from 'node:crypto';
import { readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UserConfigService } from './user_config';
import { networkScope, scopedNetworkAllowed } from '../common/network_scope';
import { writeFileAtomic } from '../common/atomic_write';

/** Cache subdirectory for organizing different media types. */
export type CacheSubdir =
  | 'avatar'
  | 'dress'
  | 'collection'
  | 'album'
  | 'linkpreview'
  | 'qqshow'
  | 'gift'
  /** 红包封面 / 弹层图（离线目录里的 URL，静态物料）。 */
  | 'redpack';

/** Bytes + content type for one resolved media resource. */
export interface MediaBlob {
  data: Buffer;
  contentType: string;
  /** Whether the bytes came off disk (true) or a fresh upstream fetch (false). */
  fromCache: boolean;
  /**
   * 内容弱版本键（`路径:mtimeMs:size`），仅当字节有确定的磁盘来源时存在。
   * 供 avatarResponse 按版本缓存内容 sha256 ETag：文件内容变化时 mtime/size 随之
   * 变化，键自然失效；省去每次请求都对全量字节重算哈希。
   */
  etagHint?: string;
}

/** Backward compatibility alias. */
export type AvatarBlob = MediaBlob;

/** Only http(s) avatars are cacheable; anything else is rejected up front. */
function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** 群幸运字符是会话标识，沿用装扮缓存但不受装扮自动下载开关限制。 */
function isGroupLuckyCharUrl(src: string): boolean {
  try {
    const url = new URL(src);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'tianquan.gtimg.cn' &&
      /^\/groupluckyword\/item\/\d+\/pic-\d+\.png$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** Map a Content-Type / URL to the file extension we persist under. */
function extFor(contentType: string | null, url: string): string {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('png')) return 'png';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  // Fall back to the URL's extension, else jpg (QQ serves JPEG by default).
  const m = url.split('?')[0]?.match(/\.(png|gif|webp|jpe?g)$/i);
  return m ? m[1]!.toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

/** Guess a content type from a cached file's extension. */
function contentTypeForExt(ext: string): string {
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    default:
      return 'image/jpeg';
  }
}

/** QQ 同一装扮的两档预览图，用较小或较大的已有副本就地兜底。 */
function otherDressPreview(url: string): string | undefined {
  const image =
    /^(https:\/\/tianquan\.gtimg\.cn\/(?:card|faceAddon|screen)\/item\/[\da-f]+\/newPreview)([12])(\.(?:png|apng|jpe?g|gif|webp))$/i.exec(
      url,
    );
  return image ? `${image[1]}${image[2] === '1' ? '2' : '1'}${image[3]}` : undefined;
}

/**
 * 各缓存子目录的磁盘 TTL。
 *
 * avatar（1 小时）：头像走「本地文件优先」——`nt_data/avatar` 里 QQ 自己就地覆盖同名
 * 文件，`media_protocol` 读它时无 TTL、只按 Last-Modified 回 304。这里的 URL 磁盘
 * 缓存只是本地文件缺失时的 CDN 兜底；QQ 头像 URL 不带版本号，sha1(url) 自身永远
 * 失效不了，所以 TTL 越短，换头像后兜底图跟上得越快。1 小时足够吸收重复请求，
 * 又不至于让旧头像挂上一周。
 *
 * collection / linkpreview（7 天）：图片与网页预览的 URL 本身可能长期不变，长缓存
 * 减少重复抓取；过期后重新拉一次即可。
 *
 * dress / qqshow（30 天）：URL 自带版本号，换装扮 / 形象即换 URL，长 TTL 不会出现旧图。
 *
 * gift（30 天）：礼物图是按 giftId 命名的静态物料，商城换了图就会换 URL，同理长 TTL。
 *
 * redpack（30 天）：红包封面同样是 `redpackSkin/<id>/…` 的静态物料，封面换了 URL 也会变。
 */
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ALBUM_IMAGE_MAX_BYTES = 32 * 1024 * 1024;
const ALBUM_CACHE_BUDGET = 512 * 1024 * 1024;

const TTL_BY_SUBDIR: Record<CacheSubdir, number> = {
  avatar: HOUR_MS,
  collection: 7 * DAY_MS,
  album: 7 * DAY_MS,
  linkpreview: 7 * DAY_MS,
  dress: 30 * DAY_MS,
  qqshow: 30 * DAY_MS,
  gift: 30 * DAY_MS,
  redpack: 30 * DAY_MS,
};

/** 某个子目录的默认磁盘 TTL（毫秒）；`get` 的显式 `ttl` 参数优先。 */
export function ttlForSubdir(subdir: CacheSubdir): number {
  return TTL_BY_SUBDIR[subdir];
}

export class MediaCacheService {
  /** De-dupe concurrent fetches of the same upstream URL. */
  private readonly inFlight = new Map<string, Promise<MediaBlob>>();
  private albumAddedBytes = ALBUM_IMAGE_MAX_BYTES;
  private albumTrim?: Promise<void>;

  constructor(private readonly userConfig: Pick<UserConfigService, 'cacheDir'>) {}

  /**
   * Cache directory for a specific media type.
   *
   * Shared `<cacheBase>/<subdir>` that the 清理缓存 UI enumerates and wipes
   * (`UserConfigService.clearCache`). It MUST be derived from `cacheBaseDir()`
   * so a user-set cache-dir override moves both writes and cleanup.
   */
  cacheDir(subdir: CacheSubdir = 'avatar'): string {
    return this.userConfig.cacheDir(subdir);
  }

  /**
   * Resolve one upstream URL to bytes, going through the disk cache.
   *
   * @param url - HTTP(S) URL to fetch
   * @param subdir - Cache subdirectory (default: 'avatar')
   * @param ttl - Time-to-live in ms (default: auto per subdir)
   *
   * Throws on a non-http URL or an upstream failure (the caller turns that
   * into a 4xx/5xx so the renderer falls back to its default glyph).
   */
  async get(url: string, subdir: CacheSubdir = 'avatar', ttl?: number): Promise<MediaBlob> {
    if (
      !(subdir === 'dress' && isGroupLuckyCharUrl(url)) &&
      !scopedNetworkAllowed(
        subdir === 'avatar'
          ? (networkScope.getStore()?.resource ?? 'avatar')
          : ['dress', 'qqshow', 'redpack'].includes(subdir)
            ? 'dress'
            : subdir === 'linkpreview'
              ? 'link-preview'
              : undefined,
      )
    ) {
      const local = await this.getLocal(url, subdir);
      if (local) return local;
      const alternate = subdir === 'dress' && otherDressPreview(url);
      if (alternate) {
        const preview = await this.getLocal(alternate, subdir);
        if (preview) return preview;
      }
      throw new Error('省流量模式已暂缓自动加载');
    }
    if (!isHttpUrl(url)) {
      throw new Error(`refusing to cache non-http url: ${url}`);
    }

    const effectiveTtl = ttl ?? ttlForSubdir(subdir);
    const hit = effectiveTtl === 0 ? null : await this.readFromDisk(url, subdir, effectiveTtl);
    if (hit) return hit;

    // Collapse concurrent misses onto a single fetch.
    const cacheKey = `${subdir}:${url}`;
    const existing = this.inFlight.get(cacheKey);
    if (existing) return existing;

    const promise = this.fetchAndStore(url, subdir, effectiveTtl === 0).finally(() => {
      this.inFlight.delete(cacheKey);
    });
    this.inFlight.set(cacheKey, promise);
    return promise;
  }

  /** 只读已有缓存，包括过期条目；导出不因 TTL 删图或隐式回源。 */
  async getLocal(url: string, subdir: CacheSubdir = 'avatar'): Promise<MediaBlob | null> {
    if (!isHttpUrl(url)) return null;
    const base = this.basePath(url, subdir);
    for (const ext of ['png', 'jpg', 'gif', 'webp']) {
      const path = `${base}.${ext}`;
      try {
        const st = await stat(path);
        if (!st.isFile()) continue;
        const data = await readFile(path);
        if (data.length)
          return {
            data,
            contentType: contentTypeForExt(ext),
            fromCache: true,
            etagHint: `${path}:${st.mtimeMs}:${st.size}`,
          };
      } catch {
        /* 未缓存或不可读时尝试下一种格式。 */
      }
    }
    return null;
  }

  /** 相册代理保留原始 Referer、状态码和视频 Range，只缓存完整且可识别的图片。 */
  async storeAlbumImage(url: string, bytes: Buffer, contentType: string): Promise<void> {
    if (!isHttpUrl(url) || !bytes.length || bytes.length > ALBUM_IMAGE_MAX_BYTES) return;
    const type = contentType.split(';', 1)[0]?.toLowerCase();
    if (
      !type ||
      !['image/png', 'image/apng', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)
    )
      return;
    const ext = extFor(type === 'image/apng' ? 'image/png' : type, url);
    const dir = this.cacheDir('album');
    try {
      await writeFileAtomic(`${this.basePath(url, 'album')}.${ext}`, bytes);
    } catch {
      // 磁盘不可写不影响这次显示。
      return;
    }
    this.albumAddedBytes += bytes.length;
    if (this.albumTrim || this.albumAddedBytes < ALBUM_IMAGE_MAX_BYTES) return;
    this.albumAddedBytes = 0;
    this.albumTrim = this.trimAlbumCache(dir)
      .catch(() => {})
      .finally(() => {
        this.albumTrim = undefined;
      });
  }

  private async trimAlbumCache(dir: string) {
    const entries: Array<{ path: string; size: number; mtime: number }> = [];
    let total = 0;
    for (const name of await readdir(dir)) {
      if (!/^[\da-f]{40}\.(?:png|jpg|gif|webp)$/.test(name)) continue;
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) continue;
      entries.push({ path, size: info.size, mtime: info.mtimeMs });
      total += info.size;
    }
    if (total <= ALBUM_CACHE_BUDGET) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const entry of entries) {
      if (total <= ALBUM_CACHE_BUDGET) break;
      if (
        await unlink(entry.path).then(
          () => true,
          () => false,
        )
      )
        total -= entry.size;
    }
  }

  /**
   * 缓存条目的落盘时间（ms），没有条目时返回 null。
   *
   * 头像 URL 不带版本号，光看「命中/未命中」分不出新旧；调用方拿到本地文件的
   * mtime 后可以用它判断「本地这张比缓存里的新」，从而决定是否强制回源。
   * 不看 TTL —— 这里只回答「磁盘上这份是什么时候写的」。
   */
  async cachedAt(url: string, subdir: CacheSubdir = 'avatar'): Promise<number | null> {
    const base = this.basePath(url, subdir);
    for (const ext of ['png', 'jpg', 'gif', 'webp']) {
      try {
        const st = await stat(`${base}.${ext}`);
        return st.mtimeMs;
      } catch {
        // 试下一个扩展名
      }
    }
    return null;
  }

  /** `<cacheDir(subdir)>/<sha1(url)>` (no extension — we glob on read). */
  private basePath(url: string, subdir: CacheSubdir): string {
    const hash = createHash('sha1').update(url).digest('hex');
    return join(this.cacheDir(subdir), hash);
  }

  /**
   * Return cached bytes for `url` if any extension variant exists on disk and
   * is still within TTL. Async (non-blocking) so dozens of concurrent requests
   * interleave on the event loop. An expired file is deleted so the refetch
   * below writes a clean entry.
   */
  private async readFromDisk(
    url: string,
    subdir: CacheSubdir,
    ttl: number,
  ): Promise<MediaBlob | null> {
    const base = this.basePath(url, subdir);
    for (const ext of ['png', 'jpg', 'gif', 'webp']) {
      const path = `${base}.${ext}`;
      try {
        const st = await stat(path);
        if (Date.now() - st.mtimeMs > ttl) {
          await unlink(path).catch(() => {});
          continue;
        }
        const data = await readFile(path);
        // A 0-byte file is a broken cache entry (e.g. an interrupted write);
        // treat it as a miss and clean it up so the caller refetches upstream.
        if (data.length === 0) {
          await unlink(path).catch(() => {});
          continue;
        }
        return {
          data,
          contentType: contentTypeForExt(ext),
          fromCache: true,
          etagHint: `${path}:${st.mtimeMs}:${st.size}`,
        };
      } catch {
        // Missing (ENOENT) or unreadable — try the next extension.
      }
    }
    return null;
  }

  private async fetchAndStore(
    url: string,
    subdir: CacheSubdir,
    refresh: boolean,
  ): Promise<MediaBlob> {
    const res = await networkFetch(url, {
      headers: { Referer: '', 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) {
      throw new Error(`media upstream ${res.status} for ${url}`);
    }
    const contentType = res.headers.get('content-type');
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length === 0) {
      throw new Error(`media upstream returned empty body for ${url}`);
    }

    const ext = extFor(contentType, url);
    let etagHint: string | undefined;
    try {
      const path = `${this.basePath(url, subdir)}.${ext}`;
      await writeFile(path, data);
      // 显式刷新失败时保留旧图；成功后再清理旧格式，避免优先命中旧扩展名。
      if (refresh)
        await Promise.all(
          ['png', 'jpg', 'gif', 'webp']
            .filter((other) => other !== ext)
            .map((other) => unlink(`${this.basePath(url, subdir)}.${other}`).catch(() => {})),
        );
      const st = await stat(path).catch(() => null);
      if (st) etagHint = `${path}:${st.mtimeMs}:${st.size}`;
    } catch {
      // A cache-write failure shouldn't fail the request — serve the bytes we
      // already fetched; the next request just re-fetches.
    }

    return { data, contentType: contentTypeForExt(ext), fromCache: false, etagHint };
  }
}

/** Backward compatibility type alias. */
export type AvatarCacheService = MediaCacheService;
