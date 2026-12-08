import { watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { AccountSession } from '@weq/account';
import type { Element } from '@weq/codec';
import type { Platform } from '@weq/platform';
import {
  isOriginalOcrVariant,
  ocrCacheFor,
  ocrCacheKey,
  type NewMessages,
  type OcrCacheFrameVariant,
  type OcrCacheTextHit,
  type OcrModelsConfig,
} from '@weq/service';
import { albumAccessState } from '../account_resource_exports';
import {
  getAppContext,
  type AccountServices,
  type BootstrapServices,
} from '../context/app_context';
import { resolveLocalOcrModel, runLocalOcr } from './local';
import { prefilterAutomaticOcr } from './prefilter';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);
const MAX_PENDING_JOBS = 256;
const MAX_RECENT_META = 512;
const WATCH_DEBOUNCE_MS = 300;
const MONTH_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export type AutoOcrQualityTier = 'thumb' | 'original';

export interface AutoOcrOnlineMeta {
  peerType: 'c2c' | 'group';
  fileToken: string;
  width: number;
  height: number;
  md5?: string;
  fileSize?: number;
  expiresAt?: number;
}

export interface AutoOcrJobInput {
  key: string;
  md5?: string;
  fileName?: string;
  isSticker: boolean;
  /** 是否允许在本地缺少原图且用户开启 autoDownloadOriginal 时自动补下原图（cached 触发为 false）。 */
  allowDownloadOriginal?: boolean;
  /** 本次触发能拿到的本地文件路径（若有）。 */
  path?: string;
  /** 本地路径对应的像素等级。 */
  variant?: OcrCacheFrameVariant;
  /** 用于本地找图时的消息时间（毫秒）。 */
  sendTimeMs?: number;
  /** 可用于在线 OCR 的消息元数据（若有）。 */
  online?: AutoOcrOnlineMeta;
}

export function shouldAutoOcrOnReceived(
  ocr: Pick<OcrModelsConfig, 'autoMode' | 'autoReceivedTargets'>,
  accountUin: string,
  accountConfigId: string,
  kind: 'c2c' | 'group',
  conv: string,
): boolean {
  if (ocr.autoMode === 'received') return true;
  if (!accountUin || !accountConfigId || !conv) return false;
  return ocr.autoReceivedTargets.some(
    (target) =>
      target.accountUin === accountUin &&
      target.accountConfigId === accountConfigId &&
      target.kind === kind &&
      target.id === conv,
  );
}

export function shouldRunAutoOcrForCache(
  hit: Pick<OcrCacheTextHit, 'source' | 'frame'> | null,
  incomingTier: AutoOcrQualityTier,
  canUseOnline: boolean,
  priority: OcrModelsConfig['priority'],
): boolean {
  if (!hit) return true;
  if (hit.source === 'oidb') return false;
  if (incomingTier === 'thumb') {
    return canUseOnline && priority === 'qq';
  }
  if (!isOriginalOcrVariant(hit.frame.variant)) return true;
  return false;
}

export function extractPicAutoOcrMeta(
  element: Element,
  peerType: 'c2c' | 'group',
  sendTimeMs: number,
): AutoOcrJobInput | null {
  if (element.kind !== 'pic') return null;
  const fileName = element.fileName.trim();
  const md5 = element.md5.trim().toLowerCase();
  const key = ocrCacheKey(md5) ?? ocrCacheKey(fileName);
  if (!key) return null;
  const isSticker = Number(element.subType ?? 0) === 1;
  const fileToken = element.fileToken.trim();
  const width = Number(element.imgWidth ?? 0);
  const height = Number(element.imgHeight ?? 0);
  const fileSize = Number(element.fileSize ?? 0);
  const ttlSeconds = Number(element.fileTTL ?? 0);
  const uploadedSeconds = Number(element.uploadTimestamp ?? 0);
  const expiresAt =
    ttlSeconds > 0 && uploadedSeconds > 0 ? (uploadedSeconds + ttlSeconds) * 1000 : undefined;
  const online: AutoOcrOnlineMeta | undefined =
    fileToken && width > 0 && height > 0
      ? {
          peerType,
          fileToken,
          width,
          height,
          md5: /^[0-9a-f]{32}$/.test(md5) ? md5 : undefined,
          fileSize: fileSize > 0 ? fileSize : undefined,
          expiresAt,
        }
      : undefined;
  return {
    key,
    md5: /^[0-9a-f]{32}$/.test(md5) ? md5 : undefined,
    fileName: fileName || undefined,
    isSticker,
    sendTimeMs,
    online,
  };
}

function toTimestampMs(sendTime: bigint | number): number {
  const value = Number(sendTime);
  if (!Number.isFinite(value) || value <= 0) return Date.now();
  return value > 1e12 ? value : value * 1000;
}

function currentMonthBucket(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function isImageFilename(name: string): boolean {
  if (!name || name.startsWith('.')) return false;
  return IMAGE_EXTENSIONS.has(extname(name).toLowerCase());
}

function canRunOnlineOcr(services: AccountServices, expiresAt?: number): boolean {
  if (expiresAt && expiresAt < Date.now()) return false;
  const state = albumAccessState(services);
  return Boolean(
    state.qqOnline &&
      state.attachEnabled &&
      state.hasA2 &&
      state.hasD2 &&
      state.hasD2Key &&
      state.hasGuid,
  );
}

export class AutoOcrController {
  private session: AccountSession | null = null;
  private services: AccountServices | null = null;
  private bootstrap: BootstrapServices | null = null;
  private platform: Pick<Platform, 'picDir' | 'emojiRecvDir'> | null = null;
  private abortController = new AbortController();

  private readonly pending = new Map<string, AutoOcrJobInput>();
  private readonly running = new Map<string, AutoOcrQualityTier>();
  private readonly recentMeta = new Map<string, AutoOcrOnlineMeta>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private activeOnline = 0;
  private activeLocal = 0;
  private watchedMonth = '';
  private desiredWatchCount = 0;
  private monthTimer: ReturnType<typeof setInterval> | null = null;

  start(
    session: AccountSession,
    services: AccountServices,
    bootstrap: BootstrapServices,
    platform: Pick<Platform, 'picDir' | 'emojiRecvDir'>,
  ): void {
    this.dispose();
    this.session = session;
    this.services = services;
    this.bootstrap = bootstrap;
    this.platform = platform;
    this.abortController = new AbortController();
    this.syncSettings();
  }

  dispose(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.clearWatchers();
    this.pending.clear();
    this.running.clear();
    this.recentMeta.clear();
    this.activeOnline = 0;
    this.activeLocal = 0;
    this.session = null;
    this.services = null;
    this.bootstrap = null;
    this.platform = null;
  }

  needsNewMessages(): boolean {
    if (!this.isCurrentSession() || !this.bootstrap || !this.services || !this.session)
      return false;
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    if (ocr.autoMode === 'received' || ocr.autoMode === 'cached') return true;
    const uin = String(this.session.context.uin);
    const configId = this.services.accountConfig.getConfigId();
    return ocr.autoReceivedTargets.some(
      (target) => target.accountUin === uin && target.accountConfigId === configId,
    );
  }

  syncSettings(): void {
    if (!this.session || !this.services || !this.bootstrap) {
      this.clearWatchers();
      return;
    }
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    if (ocr.autoMode !== 'cached') {
      this.clearWatchers();
      return;
    }
    this.ensureCacheWatchers(ocr.autoIncludeStickers);
  }

  observeNewMessages(change: NewMessages): void {
    if (!this.isCurrentSession() || !this.bootstrap || !this.services || !this.session) return;
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    const accountUin = String(this.session.context.uin);
    const accountConfigId = this.services.accountConfig.getConfigId();

    const groups: Array<{
      kind: 'c2c' | 'group';
      conv: string;
      sendTimeMs: number;
      elements: readonly Element[];
    }> = [
      ...change.c2c.map((row) => ({
        kind: 'c2c' as const,
        conv: row.targetUid,
        sendTimeMs: toTimestampMs(row.sendTime),
        elements: row.elements,
      })),
      ...change.group.map((row) => ({
        kind: 'group' as const,
        conv: row.targetGroupCode,
        sendTimeMs: toTimestampMs(row.sendTime),
        elements: row.elements,
      })),
    ];

    if (
      ocr.autoMode === 'cached' &&
      (this.watchedMonth !== currentMonthBucket() || this.watchers.size < this.desiredWatchCount)
    ) {
      this.ensureCacheWatchers(ocr.autoIncludeStickers);
    }

    for (const item of groups) {
      const shouldReceive = shouldAutoOcrOnReceived(
        ocr,
        accountUin,
        accountConfigId,
        item.kind,
        item.conv,
      );
      if (!shouldReceive && ocr.autoMode !== 'cached') continue;

      for (const element of item.elements) {
        const meta = extractPicAutoOcrMeta(element, item.kind, item.sendTimeMs);
        if (!meta) continue;
        if (ocr.autoMode === 'cached' && meta.online) {
          this.rememberMeta(meta.key, meta.online);
        }
        if (!shouldReceive) continue;
        if (meta.isSticker && !ocr.autoIncludeStickers) continue;
        this.enqueue({ ...meta, allowDownloadOriginal: true });
      }
    }
  }

  observeCachedImage(input: {
    path: string;
    variant: OcrCacheFrameVariant;
    isSticker: boolean;
    md5?: string | null;
    fileName?: string | null;
    online?: AutoOcrOnlineMeta;
  }): void {
    if (!this.isCurrentSession() || !this.bootstrap) return;
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    if (ocr.autoMode !== 'cached') return;
    if (input.isSticker && !ocr.autoIncludeStickers) return;
    const key =
      ocrCacheKey(input.md5) ?? ocrCacheKey(input.fileName) ?? ocrCacheKey(basename(input.path));
    if (!key) return;
    const online = input.online ?? this.recentMeta.get(key);
    this.enqueue({
      key,
      md5: input.md5?.trim().toLowerCase() || undefined,
      fileName: input.fileName?.trim() || basename(input.path),
      isSticker: input.isSticker,
      allowDownloadOriginal: false,
      path: input.path,
      variant: input.variant,
      online,
    });
  }

  enqueuePreview(input: {
    peerType: 'c2c' | 'group';
    fileToken: string;
    width: number;
    height: number;
    md5?: string;
    fileName?: string;
    fileSize?: number;
    expiresAt?: number;
    isSticker?: boolean;
    path?: string;
    variant?: OcrCacheFrameVariant;
    sendTimeMs?: number;
  }): boolean {
    if (!this.isCurrentSession() || !this.bootstrap) return false;
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    if (ocr.autoMode === 'off') return false;
    if (input.isSticker && !ocr.autoIncludeStickers) return false;
    const key =
      ocrCacheKey(input.md5) ??
      ocrCacheKey(input.fileName) ??
      (input.path ? ocrCacheKey(basename(input.path)) : null);
    if (!key) return false;
    this.enqueue({
      key,
      md5: input.md5?.trim().toLowerCase() || undefined,
      fileName: input.fileName?.trim() || undefined,
      isSticker: Boolean(input.isSticker),
      allowDownloadOriginal: true,
      path: input.path,
      variant: input.variant,
      sendTimeMs: input.sendTimeMs,
      online: {
        peerType: input.peerType,
        fileToken: input.fileToken,
        width: input.width,
        height: input.height,
        md5: input.md5,
        fileSize: input.fileSize,
        expiresAt: input.expiresAt,
      },
    });
    return true;
  }

  private isCurrentSession(): boolean {
    return Boolean(this.session && getAppContext().account === this.session);
  }

  private rememberMeta(key: string, meta: AutoOcrOnlineMeta): void {
    if (this.recentMeta.size >= MAX_RECENT_META && !this.recentMeta.has(key)) {
      const oldest = this.recentMeta.keys().next().value;
      if (oldest !== undefined) this.recentMeta.delete(oldest);
    }
    this.recentMeta.set(key, meta);
  }

  private clearWatchers(): void {
    if (this.monthTimer) {
      clearInterval(this.monthTimer);
      this.monthTimer = null;
    }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // 忽略已关闭的 watcher。
      }
    }
    this.watchers.clear();
    this.watchedMonth = '';
    this.desiredWatchCount = 0;
  }

  private ensureCacheWatchers(includeStickers: boolean): void {
    if (!this.session || !this.bootstrap || !this.platform) return;
    const uin = String(this.session.context.uin);
    const month = currentMonthBucket();
    const desired = new Map<string, { variant: OcrCacheFrameVariant; isSticker: boolean }>();

    const picDir = this.platform.picDir(uin);
    if (picDir) {
      desired.set(join(picDir, month, 'Ori'), { variant: 'original', isSticker: false });
      desired.set(join(picDir, month, 'Thumb'), { variant: 'thumb', isSticker: false });
    }
    if (includeStickers) {
      const emojiDir = this.platform.emojiRecvDir(uin);
      if (emojiDir) {
        desired.set(join(emojiDir, month, 'Ori'), { variant: 'original', isSticker: true });
        desired.set(join(emojiDir, month, 'Thumb'), { variant: 'thumb', isSticker: true });
      }
    }
    this.desiredWatchCount = desired.size;

    for (const [dir, watcher] of this.watchers) {
      if (!desired.has(dir)) {
        try {
          watcher.close();
        } catch {
          // 忽略关闭异常。
        }
        this.watchers.delete(dir);
      }
    }

    for (const [dir, meta] of desired) {
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, (_event, fileName) => {
          if (typeof fileName !== 'string' || !isImageFilename(fileName)) return;
          this.scheduleWatchedFile(join(dir, fileName), fileName, meta.variant, meta.isSticker);
        });
        watcher.on('error', () => {
          watcher.close();
          this.watchers.delete(dir);
        });
        this.watchers.set(dir, watcher);
      } catch {
        // 目录尚未创建时静默跳过，后续新消息或定时检查会自动补挂。
      }
    }

    this.watchedMonth = month;
    if (!this.monthTimer) {
      this.monthTimer = setInterval(() => {
        if (!this.isCurrentSession() || !this.bootstrap) return;
        const ocr = this.bootstrap.userConfig.getSettings().ocr;
        if (ocr.autoMode === 'cached') this.ensureCacheWatchers(ocr.autoIncludeStickers);
      }, MONTH_CHECK_INTERVAL_MS);
    }
  }

  private scheduleWatchedFile(
    fullPath: string,
    fileName: string,
    variant: OcrCacheFrameVariant,
    isSticker: boolean,
  ): void {
    const key = ocrCacheKey(fileName);
    if (!key) return;
    const timerKey = `${variant}:${key}`;
    const existing = this.debounceTimers.get(timerKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(timerKey);
      void this.enqueueWatchedFile(fullPath, fileName, key, variant, isSticker);
    }, WATCH_DEBOUNCE_MS);
    this.debounceTimers.set(timerKey, timer);
  }

  private async enqueueWatchedFile(
    fullPath: string,
    fileName: string,
    key: string,
    variant: OcrCacheFrameVariant,
    isSticker: boolean,
  ): Promise<void> {
    if (!this.isCurrentSession() || !this.bootstrap) return;
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    if (ocr.autoMode !== 'cached') return;
    if (isSticker && !ocr.autoIncludeStickers) return;
    try {
      const info = await stat(fullPath);
      if (!info.isFile() || info.size <= 0) return;
    } catch {
      return;
    }
    this.enqueue({
      key,
      fileName,
      isSticker,
      allowDownloadOriginal: false,
      path: fullPath,
      variant,
      online: this.recentMeta.get(key),
    });
  }

  private incomingTierOf(job: AutoOcrJobInput): AutoOcrQualityTier {
    if (isOriginalOcrVariant(job.variant)) return 'original';
    if (job.online && this.services && canRunOnlineOcr(this.services, job.online.expiresAt)) {
      return 'original';
    }
    if (
      job.allowDownloadOriginal &&
      this.bootstrap?.userConfig.getSettings().ocr.autoDownloadOriginal &&
      job.online?.fileToken
    ) {
      return 'original';
    }
    return 'thumb';
  }

  private enqueue(job: AutoOcrJobInput): void {
    const tier = this.incomingTierOf(job);
    const runningTier = this.running.get(job.key);
    if (runningTier === 'original' || (runningTier === 'thumb' && tier === 'thumb')) return;

    const existing = this.pending.get(job.key);
    if (existing) {
      const existingTier = this.incomingTierOf(existing);
      if (existingTier === 'original' && tier === 'thumb') return;
      this.pending.set(job.key, {
        ...existing,
        ...job,
        allowDownloadOriginal: Boolean(existing.allowDownloadOriginal || job.allowDownloadOriginal),
        path: isOriginalOcrVariant(job.variant) ? job.path : (job.path ?? existing.path),
        variant: isOriginalOcrVariant(job.variant)
          ? job.variant
          : (existing.variant ?? job.variant),
        online: job.online ?? existing.online,
      });
    } else {
      if (this.pending.size >= MAX_PENDING_JOBS) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.pending.delete(oldest);
      }
      this.pending.set(job.key, job);
    }
    this.drain();
  }

  private drain(): void {
    if (!this.isCurrentSession() || !this.bootstrap || !this.services) return;
    const ocr = this.bootstrap.userConfig.getSettings().ocr;
    const maxOnline = Math.max(1, ocr.onlineConcurrency);

    for (const [key, job] of this.pending) {
      if (this.running.has(key)) continue;
      const canOnline = Boolean(job.online && canRunOnlineOcr(this.services, job.online.expiresAt));
      const preferOnline = ocr.priority !== 'local' && canOnline;
      if (preferOnline) {
        if (this.activeOnline >= maxOnline) continue;
        this.pending.delete(key);
        this.launch(job, 'online');
      } else {
        if (this.activeLocal >= 1) continue;
        this.pending.delete(key);
        this.launch(job, 'local');
      }
    }
  }

  private launch(job: AutoOcrJobInput, lane: 'online' | 'local'): void {
    const tier = this.incomingTierOf(job);
    this.running.set(job.key, tier);
    if (lane === 'online') this.activeOnline++;
    else this.activeLocal++;

    void this.runJob(job)
      .catch(() => undefined)
      .finally(() => {
        this.running.delete(job.key);
        if (lane === 'online') this.activeOnline = Math.max(0, this.activeOnline - 1);
        else this.activeLocal = Math.max(0, this.activeLocal - 1);
        this.drain();
      });
  }

  private async runJob(job: AutoOcrJobInput): Promise<void> {
    if (!this.isCurrentSession() || !this.bootstrap || !this.services) return;
    const services = this.services;
    const bootstrap = this.bootstrap;
    const signal = this.abortController.signal;
    const ocr = bootstrap.userConfig.getSettings().ocr;
    const cache = ocrCacheFor(bootstrap.userConfig.cacheDir('ocr'));

    const canOnline = Boolean(job.online && canRunOnlineOcr(services, job.online.expiresAt));
    const incomingTier = this.incomingTierOf(job);
    const existing = await cache.getText(job.key).catch(() => null);
    if (!shouldRunAutoOcrForCache(existing, incomingTier, canOnline, ocr.priority)) return;

    let localFile = await this.resolveLocalFile(job, services);
    if (!this.isCurrentSession() || signal.aborted) return;

    let prefiltered = false;
    const runPrefilter = async (path: string): Promise<boolean> => {
      if (!ocr.prefilterEnabled || prefiltered) return false;
      prefiltered = true;
      const filter = await prefilterAutomaticOcr({
        enabled: true,
        path,
        cache,
        cacheKey: job.key,
      });
      return filter.skip;
    };

    if (localFile.path) {
      const skipped = await runPrefilter(localFile.path);
      if (!this.isCurrentSession() || signal.aborted) return;
      if (skipped) return;
    }

    const localModel = resolveLocalOcrModel();
    const order =
      ocr.priority === 'local' ? (['local', 'qq'] as const) : (['qq', 'local'] as const);
    for (const source of order) {
      if (!this.isCurrentSession() || signal.aborted) return;
      if (source === 'qq') {
        if (!canOnline || !job.online) continue;
        try {
          const result = await services.chatImageOcr.recognize(job.online, undefined, signal);
          if (!this.isCurrentSession() || signal.aborted) return;
          const text = result.blocks
            .map((block) => block.text)
            .join('\n')
            .trim();
          await cache.putText(job.key, 'oidb', {
            text,
            ...(result.blocks.length > 0 ? { blocks: result.blocks } : {}),
            frame: {
              width: result.imageWidth,
              height: result.imageHeight,
              variant: 'original',
            },
            lang: result.srcLang,
            ids: {
              ...(job.md5 ? { elementMd5: job.md5 } : {}),
              ...(job.fileName ? { fileName: job.fileName } : {}),
            },
          });
          return;
        } catch {
          continue;
        }
      }
      if (!localModel) continue;
      if (
        job.allowDownloadOriginal &&
        ocr.autoDownloadOriginal &&
        job.online?.fileToken &&
        (!localFile.path || !isOriginalOcrVariant(localFile.variant))
      ) {
        const downloaded = await services.mediaDownload
          .download(job.online.fileToken, { signal })
          .catch(() => null);
        if (!this.isCurrentSession() || signal.aborted) return;
        if (downloaded) {
          localFile = { path: downloaded, variant: 'downloaded' };
          const skipped = await runPrefilter(downloaded);
          if (!this.isCurrentSession() || signal.aborted) return;
          if (skipped) return;
        }
      }
      if (!localFile.path) continue;
      const localVariant = localFile.variant ?? 'unknown';
      if (
        existing &&
        localVariant === 'thumb' &&
        (existing.source === 'oidb' ||
          isOriginalOcrVariant(existing.frame.variant) ||
          existing.source === 'local')
      ) {
        continue;
      }
      try {
        const result = await runLocalOcr(localFile.path, localModel, signal);
        if (!this.isCurrentSession() || signal.aborted) return;
        const text = result.blocks
          .map((block) => block.text)
          .join('\n')
          .trim();
        await cache.putText(job.key, `local:${result.modelId}`, {
          text,
          ...(result.blocks.length > 0 ? { blocks: result.blocks } : {}),
          frame: {
            width: result.imageWidth,
            height: result.imageHeight,
            variant: localVariant,
          },
          modelId: result.modelId,
          elapsedMs: result.elapsedMs,
          ids: {
            ...(job.md5 ? { elementMd5: job.md5 } : {}),
            ...(job.fileName ? { fileName: job.fileName } : {}),
          },
        });
        return;
      } catch {}
    }
  }

  private async resolveLocalFile(
    job: AutoOcrJobInput,
    services: AccountServices,
  ): Promise<{ path: string | null; variant: OcrCacheFrameVariant }> {
    if (job.path) {
      return { path: job.path, variant: job.variant ?? 'unknown' };
    }
    if (!job.fileName && !job.md5) {
      return { path: null, variant: 'unknown' };
    }
    const found = await services.fileSearch
      .findFile(
        job.sendTimeMs ?? Date.now(),
        job.fileName ?? `${job.md5}.jpg`,
        job.isSticker ? 'emoji' : 'pic',
        job.md5,
      )
      .catch(() => ({ source: null, thumb: null }));
    if (found.source) return { path: found.source, variant: 'original' };
    if (found.thumb) return { path: found.thumb, variant: 'thumb' };
    if (job.online?.fileToken) {
      const cached = services.mediaDownload.cachedFile(job.online.fileToken);
      if (cached) return { path: cached, variant: 'downloaded' };
    }
    return { path: null, variant: 'unknown' };
  }
}

export const autoOcrController = new AutoOcrController();
