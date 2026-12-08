/**
 * Media export pipeline — the stages that run after messages + avatars, when
 * 导出媒体 is on. Each stage is independent and reports its own progress so the
 * task UI can show one bar per stage:
 *
 *   media  — copy locally-found pic / video / file into media/{image,video,file}
 *   record — SILK-decode locally-found voice clips into media/record/*.wav
 *   image  — CDN-complete the still-missing images into media/image/
 *
 * Destination paths are deterministic from each ref's original fileName (see
 * {@link mediaRelPath}), so the message file's injected `exportPath` values match
 * what these stages write — whether or not a given download succeeds.
 *
 * video / file / ptt CDN download is OIDB-backed: missing originals are
 * re-resolved and streamed into the bundle when the matching toggles are on.
 */

import { copyFile, mkdir, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { Element } from '@weq/codec';
import type { MsgService } from '../msg';
import type { GapHistoryService } from '../gap_history';
import type { MediaDownloadService } from '../media_download';
import {
  downloadUrlToFile,
  mediaElementFromRenderElement,
  type MediaUrlService,
  type MediaElement,
} from '../media_url';
import type { ConvKind } from './types';
import type { MediaRef, MediaScanResult } from './media_scan';

/** Decode a SILK voice file to a WAV at `destPath`. Injected (silk-wasm lives in the app). */
export type DecodeSilk = (silkPath: string, destPath: string) => Promise<boolean>;

/** Outcome of one voice transcription. */
export interface TranscribeOutcome {
  ok: boolean;
  text?: string;
  error?: string;
}

/**
 * Transcribe a SILK voice file to text. Injected from the app — the sherpa-onnx
 * recognition engine is native and lives in the Electron main process (the
 * service stays zero-native, mirroring the silk-wasm split). The closure resolves
 * the selected model + decodes the silk to 16 kHz WAV internally.
 */
export type TranscribeVoiceFn = (silkPath: string) => Promise<TranscribeOutcome>;

/**
 * 一条语音的在线转写请求（由导出阶段从 `MediaRef.online` + 消息字段拼出）。
 * 上层 app 用它发 `pttTrans` 请求并归集 push 结果。
 */
export interface OnlineTranscribeRequest {
  /** 语音文件名 —— 在线结果按它回填。 */
  fileName: string;
  /** 消息 id（与 push 里的 msgId 匹配）。 */
  msgId: string;
  /** 发送者 uin。 */
  senderUin: string;
  /** 私聊 = 对方 uin；群聊 = 群号。 */
  peerUin: string;
  isGroup: boolean;
  /** CDN download token（=fileToken）。 */
  uuid: string;
  /** 32 位小写 hex md5。 */
  md5: string;
  duration: number;
  size: number;
  format: number;
  eventType: number;
  fileId: number;
}

/** 一次在线转写的产出：成功的 `fileName → text` + 需要本地补全的文件名。 */
export function toOnlineVoiceRequest(ref: MediaRef): OnlineTranscribeRequest | null {
  const voice = ref.online;
  if (!voice?.md5 || !ref.fileToken || !voice.senderUin || !voice.peerUin || voice.peerUin === '0')
    return null;
  return { ...voice, fileName: ref.fileName, msgId: ref.msgId, uuid: ref.fileToken };
}

export interface OnlineTranscribeOutcome {
  /** 在线拿到文本的语音（键 = fileName）。 */
  texts: Record<string, string>;
  /** 在线失败 / 超时 / 过期，需回退本地模型的文件名。 */
  missing: string[];
}

/**
 * 在线转写（QQ 服务端 ASR）能力 —— 由 app 注入（native 发包 + 网卡抓 push）。
 * 抓包会话需在导出前先 arm；未就绪时抛错，导出阶段会整体回退本地模型。
 */
export type OnlineTranscribeFn = (
  reqs: OnlineTranscribeRequest[],
  /** 并发请求数。 */
  concurrency: number,
  onLog?: StageLog,
) => Promise<OnlineTranscribeOutcome>;

/** File name of the per-bundle voice transcript map written by the transcribe stage. */
export const TRANSCRIPTS_FILE = 'transcripts.json';

/** Per-stage progress tick. */
export type StageProgress = (done: number, total: number) => void;

/** 每项文件的详细日志（Docker TUI 风格，前端按 stage 滚动展示）。 */
export type StageLog = (text: string, level?: 'info' | 'warn' | 'error') => void;

/** Subdirectory names under the bundle's `media/` folder, by purpose. */
export const MEDIA_SUBDIRS = {
  image: 'image',
  video: 'video',
  file: 'file',
  record: 'record',
} as const;

/** Counts returned by each media stage. */
export interface MediaStageResult {
  total: number;
  ok: number;
  failed: number;
  /** Per-file failure detail for the stage (capped). Surfaced in the UI. */
  failures?: MediaFailure[];
}

/** One file that failed in a media stage — surfaced in the UI's failure lightbox. */
export interface MediaFailure {
  /** Stage the failure happened in. */
  stage:
    | 'image'
    | 'video'
    | 'file'
    | 'ptt'
    | 'media'
    | 'record'
    | 'transcribe'
    | 'ocrfilter'
    | 'ocr'
    | 'sticker'
    | 'emoji';
  fileName: string;
  /** Human-readable reason (HTTP status, OIDB error, decode failure, …). */
  error: string;
}

/** Drop a trailing extension: `AB.MP4` → `AB`. */
function dropExt(filename: string): string {
  const ext = extname(filename);
  return ext ? filename.slice(0, -ext.length) : filename;
}

/** Cap on per-stage failure entries kept for the UI (older entries dropped). */
const FAILURES_CAP = 200;

/** Append a failure, dropping the oldest entries when the cap is reached. */
function pushFailure(out: MediaFailure[] | undefined, f: MediaFailure): MediaFailure[] {
  const arr = out ?? [];
  arr.push(f);
  if (arr.length > FAILURES_CAP) arr.splice(0, arr.length - FAILURES_CAP);
  return arr;
}

/** Map a scanned media kind to its bundle subdirectory (null = not copied here). */
function copyKindDir(kind: MediaRef['kind']): string | null {
  switch (kind) {
    case 'pic':
    case 'emoji':
      return MEDIA_SUBDIRS.image;
    case 'video':
      return MEDIA_SUBDIRS.video;
    case 'file':
      return MEDIA_SUBDIRS.file;
    default:
      return null; // ptt is handled by the record stage
  }
}

/** Run `worker` over `items` with at most `concurrency` in flight. */
async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  async function run(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
}

/**
 * Stage `media`: copy every locally-found pic / video / file into the bundle's
 * media/{image,video,file} directories. Voice (ptt) is skipped — it's decoded
 * in the record stage. Returns copy counts.
 */
export async function copyFoundMedia(
  scan: MediaScanResult,
  mediaRoot: string,
  onProgress?: StageProgress,
  concurrency = 8,
  kinds?: { image?: boolean; video?: boolean; file?: boolean },
  onLog?: StageLog,
): Promise<MediaStageResult> {
  const items = scan.found.filter((ref) => {
    if (!ref.path) return false;
    const dir = copyKindDir(ref.kind);
    if (!dir) return false;
    if (dir === MEDIA_SUBDIRS.image && kinds && kinds.image === false) return false;
    if (dir === MEDIA_SUBDIRS.video && kinds && kinds.video === false) return false;
    if (dir === MEDIA_SUBDIRS.file && kinds && kinds.file === false) return false;
    return true;
  });
  const result: MediaStageResult = { total: items.length, ok: 0, failed: 0 };
  if (items.length === 0) return result;

  // Pre-create the destination dirs once.
  const subdirs = new Set(items.map((ref) => copyKindDir(ref.kind)!));
  await Promise.all([...subdirs].map((d) => mkdir(join(mediaRoot, d), { recursive: true })));

  let done = 0;
  await runWithConcurrency(items, concurrency, async (ref) => {
    const dir = copyKindDir(ref.kind)!;
    try {
      await copyFile(ref.path!, join(mediaRoot, dir, ref.fileName));
      result.ok += 1;
      onLog?.(`已搬运 ${dir}/${ref.fileName}（${done + 1}/${items.length}）`);
    } catch (e) {
      result.failed += 1;
      result.failures = pushFailure(result.failures, {
        stage: 'media',
        fileName: ref.fileName,
        error: e instanceof Error ? e.message : String(e),
      });
      onLog?.(`搬运失败 ${ref.fileName}：${e instanceof Error ? e.message : String(e)}`, 'warn');
    } finally {
      done += 1;
      onProgress?.(done, items.length);
    }
  });
  return result;
}

/**
 * Stage `record`: SILK-decode every locally-found voice clip into
 * media/record/<stem>.wav. Missing-but-downloadable voice is fetched by
 * {@link downloadMissingVoices} (stage `ptt`) instead. Returns decode counts.
 */
export async function decodeFoundVoices(
  scan: MediaScanResult,
  mediaRoot: string,
  decodeSilk: DecodeSilk,
  onProgress?: StageProgress,
  concurrency = 4,
  onLog?: StageLog,
): Promise<MediaStageResult> {
  const items = scan.found.filter((ref) => ref.kind === 'ptt' && ref.path);
  const result: MediaStageResult = { total: items.length, ok: 0, failed: 0 };
  if (items.length === 0) return result;

  const recordDir = join(mediaRoot, MEDIA_SUBDIRS.record);
  await mkdir(recordDir, { recursive: true });

  let done = 0;
  await runWithConcurrency(items, concurrency, async (ref) => {
    try {
      const dest = join(recordDir, `${dropExt(ref.fileName)}.wav`);
      const ok = await decodeSilk(ref.path!, dest);
      if (ok) {
        result.ok += 1;
        onLog?.(`已解码 ${dropExt(ref.fileName)}.wav（${done + 1}/${items.length}）`);
      } else {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'record',
          fileName: ref.fileName,
          error: 'silk decode returned false',
        });
        onLog?.(`解码失败 ${ref.fileName}：silk decode returned false`, 'warn');
      }
    } catch (e) {
      result.failed += 1;
      result.failures = pushFailure(result.failures, {
        stage: 'record',
        fileName: ref.fileName,
        error: e instanceof Error ? e.message : String(e),
      });
      onLog?.(`解码异常 ${ref.fileName}：${e instanceof Error ? e.message : String(e)}`, 'warn');
    } finally {
      done += 1;
      onProgress?.(done, items.length);
    }
  });
  return result;
}

/**
 * Stage `transcribe`: run the selected voice model over every locally-found
 * voice clip and write a single `transcripts.json` at the bundle root mapping
 * each voice file name → recognized text. Concurrency is kept low because each
 * call forks a native sherpa-onnx worker (CPU-heavy). The JSON is written even
 * when there are no voices (an empty map), so the artifact is always present.
 *
 * Clips that already carry a transcript on the element (wire tag 45923 — QQ's
 * own 转文字, or a previous WeQ run that wrote back) are reused as-is and never
 * re-recognized. `onTranscribed` persists a fresh result back onto the element
 * so the next export skips it too.
 *
 * 候选**不限于本机有本体的语音**：库里已经存过转写的（哪怕语音文件早被 QQ 清掉）
 * 直接白拿写进 `transcripts.json`；本机没本体但还能取回的（在线那条腿只吃元数据，
 * 或者 `fetchSilk` 现拉一次字节）也一并尝试 —— 不然「聊天里转过、导出里还是文件名」
 * 这种事会一直发生。
 */
export async function transcribeFoundVoices(
  scan: MediaScanResult,
  bundleDir: string,
  transcribe: TranscribeVoiceFn | undefined,
  onProgress?: StageProgress,
  concurrency = 2,
  onTranscribed?: (ref: MediaRef, text: string) => Promise<void>,
  onLog?: StageLog,
  /** 在线转写（可选）：优先向 QQ 服务端要文本，未拿到的回退本地模型。 */
  online?: OnlineTranscribeFn,
  /** 在线转写的并发请求数（默认 5）。 */
  onlineConcurrency = 5,
  /**
   * 本机没有 SILK 时现取一份（可选）：导出侧通常传「拿 fileToken 去 CDN 下」——语音
   * 的下载缓存按 token 存，重复调用不会重复下。返回 null 表示这条真取不到。
   */
  fetchSilk?: (ref: MediaRef) => Promise<string | null>,
  priority: 'local' | 'qq' = 'qq',
): Promise<MediaStageResult> {
  // 本机有的 + 本机没有的都要看：后者里可能有「已经转过文字」的白拿结果。
  const voices = [...scan.found, ...scan.missing].filter((ref) => ref.kind === 'ptt');
  const transcripts: Record<string, string> = {};
  let reused = 0;
  for (const ref of voices) {
    if (ref.transcript) {
      transcripts[ref.fileName] = ref.transcript;
      reused += 1;
    }
  }

  /** 在线那条腿只吃元数据（服务端自己去取图），本机有没有字节都一样能试。 */
  const hasOnlineMeta = (ref: MediaRef): boolean => toOnlineVoiceRequest(ref) !== null;
  /**
   * 这条语音还有没有指望：本机有本体 / 能在网上转 / 能现拉字节。
   *
   * 「能现拉」不看已过期的（CDN 直链都过期了，下也是白下）；在线那条腿照试 ——
   * 它只把元数据报给服务端，取不到图是服务端的事。
   */
  const canAttempt = (ref: MediaRef): boolean => {
    if (ref.path) return true;
    if (online && hasOnlineMeta(ref)) return true;
    return Boolean(fetchSilk && ref.fileToken && !ref.expired);
  };

  const items = voices.filter((ref) => !ref.transcript && canAttempt(ref));
  const hopeless = voices.filter((ref) => !ref.transcript && !canAttempt(ref));
  if (hopeless.length > 0) {
    onLog?.(`${hopeless.length} 条语音本机没有文件、也取不回来（没有可用的转写），已跳过`, 'warn');
  }

  const result: MediaStageResult = { total: voices.length, ok: reused, failed: 0 };

  const flush = async (): Promise<void> => {
    await writeFile(
      join(bundleDir, TRANSCRIPTS_FILE),
      JSON.stringify(transcripts, null, 2),
      'utf-8',
    );
  };
  if (items.length === 0) {
    await flush();
    onProgress?.(result.total, result.total);
    return result;
  }

  let done = reused + hopeless.length;
  onProgress?.(done, result.total);

  const succeed = async (ref: MediaRef, text: string, via: 'online' | 'local'): Promise<void> => {
    transcripts[ref.fileName] = text;
    result.ok += 1;
    onLog?.(`已转写 ${ref.fileName}（${via === 'online' ? '在线' : '本地'}）`);
    // Best-effort back-write; a DB failure must not fail the stage.
    if (onTranscribed) await onTranscribed(ref, text).catch(() => undefined);
    done += 1;
    onProgress?.(done, result.total);
  };
  const fail = (ref: MediaRef, error: string): void => {
    result.failed += 1;
    result.failures = pushFailure(result.failures, {
      stage: 'transcribe',
      fileName: ref.fileName,
      error,
    });
    onLog?.(`转写失败 ${ref.fileName}：${error}`, 'warn');
    done += 1;
    onProgress?.(done, result.total);
  };

  const recognizeOnline = async (candidates: MediaRef[]): Promise<MediaRef[]> => {
    if (!online) return candidates;
    const requests = candidates.flatMap((ref) => {
      const request = toOnlineVoiceRequest(ref);
      return request ? [request] : [];
    });
    if (!requests.length) return candidates;
    onLog?.(`在线转写：向 QQ 服务端请求 ${requests.length} 条语音`);
    let texts: Record<string, string>;
    try {
      ({ texts } = await online(requests, onlineConcurrency, onLog));
    } catch (error) {
      onLog?.(`在线转写不可用：${error instanceof Error ? error.message : String(error)}`, 'warn');
      return candidates;
    }
    const remaining = [];
    for (const ref of candidates) {
      const text = Object.hasOwn(texts, ref.fileName) ? texts[ref.fileName] : undefined;
      if (text !== undefined) await succeed(ref, text, 'online');
      else remaining.push(ref);
    }
    return remaining;
  };

  const localErrors = new Map<MediaRef, string>();
  const recognizeLocal = async (candidates: MediaRef[]): Promise<MediaRef[]> => {
    if (!transcribe) return candidates;
    await runWithConcurrency(candidates, concurrency, async (ref) => {
      try {
        const silk = ref.path ?? (await fetchSilk?.(ref).catch(() => null));
        if (!silk) {
          localErrors.set(ref, '本机没有这条语音的文件，也取不回来');
          return;
        }
        const result = await transcribe(silk);
        if (result.ok) await succeed(ref, result.text ?? '', 'local');
        else localErrors.set(ref, result.error ?? '本地转写失败');
      } catch (error) {
        localErrors.set(ref, error instanceof Error ? error.message : String(error));
      }
    });
    return candidates.filter((ref) => localErrors.has(ref));
  };

  const remaining =
    priority === 'local'
      ? await recognizeOnline(await recognizeLocal(items))
      : await recognizeLocal(await recognizeOnline(items));
  for (const ref of remaining) {
    fail(ref, localErrors.get(ref) ?? (online ? 'QQ 在线转写未返回结果' : '本地语音转写不可用'));
  }

  await flush();
  return result;
}

/**
 * Stage `image`: CDN-complete the still-missing images (pic + received emoji)
 * into media/image/<fileName>, using a live download rkey. Expired refs are
 * already excluded from `downloadList`. Video / file are deferred. Returns
 * download counts.
 */
export async function downloadMissingImages(
  scan: MediaScanResult,
  mediaRoot: string,
  mediaDownload: MediaDownloadService,
  onProgress?: StageProgress,
  concurrency = 6,
  onLog?: StageLog,
  signal?: AbortSignal,
): Promise<MediaStageResult> {
  const items = scan.downloadList.filter(
    (ref) => (ref.kind === 'pic' || ref.kind === 'emoji') && ref.fileToken,
  );
  const result: MediaStageResult = { total: items.length, ok: 0, failed: 0 };
  if (items.length === 0) return result;

  const imageDir = join(mediaRoot, MEDIA_SUBDIRS.image);
  await mkdir(imageDir, { recursive: true });

  let done = 0;
  await runWithConcurrency(items, concurrency, async (ref) => {
    if (signal?.aborted) return;
    try {
      const ext = extname(ref.fileName) || '.jpg';
      const cached = await mediaDownload.download(ref.fileToken, {
        ext,
        originalUrl: ref.originalUrl,
      });
      if (signal?.aborted) return;
      if (cached) {
        await copyFile(cached, join(imageDir, ref.fileName));
        result.ok += 1;
        onLog?.(`已补全图片 ${ref.fileName}（${done + 1}/${items.length}）`);
      } else {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'image',
          fileName: ref.fileName,
          error: 'rkey download returned no cached path',
        });
        onLog?.(`补全图片失败 ${ref.fileName}：rkey download returned no cached path`, 'warn');
      }
    } catch (e) {
      result.failed += 1;
      result.failures = pushFailure(result.failures, {
        stage: 'image',
        fileName: ref.fileName,
        error: e instanceof Error ? e.message : String(e),
      });
      onLog?.(
        `补全图片异常 ${ref.fileName}：${e instanceof Error ? e.message : String(e)}`,
        'warn',
      );
    } finally {
      done += 1;
      onProgress?.(done, items.length);
    }
  });
  return result;
}

/** Lowercased stem (no extension) — matches MediaRef.stem. */
function stemOf(filename: string): string {
  const ext = extname(filename);
  return (ext ? filename.slice(0, -ext.length) : filename).toLowerCase();
}

/**
 * Re-read a ref's message and find the raw codec element it refers to.
 * Roam-backfilled messages (缺失消息补全) live only in the roam cache, so when
 * the local msg tables miss we fall back to the gap-history cache by msgId.
 */
async function findRawElement(
  ctx: UrlDownloadCtx,
  ref: MediaRef,
  kind: 'video' | 'file' | 'ptt',
): Promise<Element | null> {
  ctx.msgs.exportSignal?.throwIfAborted();
  if (
    ref.forwardMsgId &&
    ctx.msgs.findForwardedMediaElement &&
    (ctx.kind === 'group' || ctx.kind === 'c2c')
  ) {
    const forwarded = await ctx.msgs.findForwardedMediaElement(
      ctx.kind,
      BigInt(ref.msgId),
      BigInt(ref.forwardMsgId),
      kind,
      ref.fileToken,
    );
    if (forwarded) return forwarded;
  }
  if (ref.forwardElement)
    return mediaElementFromRenderElement(ref.forwardElement) as unknown as Element;
  let raw: Awaited<ReturnType<MsgService['getRawElements']>>;
  try {
    raw = await ctx.msgs.getRawElements(BigInt(ref.msgId));
  } catch {
    raw = null;
  }
  if (raw) {
    const matches = raw.elements.filter((e) => e.kind === kind);
    // Match by stem when a message carries several of the same kind; else the one.
    const el =
      matches.find((e) => stemOf((e as { fileName?: string }).fileName ?? '') === ref.stem) ??
      matches[0] ??
      null;
    if (el) return el;
  }
  const gap = ctx.gapHistory;
  if (!gap) return null;
  const hit = await gap.findMediaElement(ref.msgId, kind, '');
  return hit ? (hit.element as unknown as Element) : null;
}

/** Shared context for the OIDB-backed video / file / ptt download stages. */
export interface UrlDownloadCtx {
  mediaUrl: MediaUrlService;
  msgs: Pick<MsgService, 'getRawElements'> &
    Partial<Pick<MsgService, 'findForwardedMediaElement' | 'exportSignal'>>;
  kind: ConvKind;
  /** Group code (群号) for group conversations; unused for c2c. */
  conv: string;
  /** 漫游缓存回退：缺失消息补全的消息不在本地 msg 表，需要按 msgId 定位媒体元素。 */
  gapHistory?: Pick<GapHistoryService, 'findMediaElement'>;
}

/**
 * Stage `video`: resolve each missing video's download URL via OIDB (needs an
 * online QQ) and stream it into media/video/<fileName>. TTL-expired videos are
 * already excluded from `downloadList`.
 */
export async function downloadMissingVideos(
  scan: MediaScanResult,
  mediaRoot: string,
  ctx: UrlDownloadCtx,
  onProgress?: StageProgress,
  concurrency = 3,
  onLog?: StageLog,
): Promise<MediaStageResult> {
  const items = scan.downloadList.filter((r) => r.kind === 'video');
  const result: MediaStageResult = { total: items.length, ok: 0, failed: 0 };
  if (items.length === 0) return result;
  const videoDir = join(mediaRoot, MEDIA_SUBDIRS.video);
  await mkdir(videoDir, { recursive: true });
  const groupId = ctx.kind === 'group' ? Number(ctx.conv) : 0;
  const tempGroupId =
    ctx.kind === 'c2c' && typeof ctx.mediaUrl.resolveTempGroupId === 'function'
      ? await ctx.mediaUrl.resolveTempGroupId(ctx.conv)
      : undefined;

  let done = 0;
  await runWithConcurrency(items, concurrency, async (ref) => {
    try {
      const el = await findRawElement(ctx, ref, 'video');
      if (!el) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'video',
          fileName: ref.fileName,
          error: `raw video element not found for msgId=${ref.msgId}`,
        });
        onLog?.(`补全视频失败 ${ref.fileName}：找不到原始视频元素`, 'warn');
        return;
      }
      const element = el as unknown as MediaElement;
      let url: string;
      try {
        url =
          ctx.kind === 'group'
            ? await ctx.mediaUrl.getGroupVideoUrlFromElement(groupId, element)
            : await ctx.mediaUrl.getPrivateVideoUrlFromElement(element, tempGroupId, ctx.conv);
      } catch (e) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'video',
          fileName: ref.fileName,
          error: `OIDB resolve failed: ${e instanceof Error ? e.message : String(e)}`,
        });
        onLog?.(`补全视频失败 ${ref.fileName}：OIDB 解析失败`, 'warn');
        return;
      }
      if (!url) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'video',
          fileName: ref.fileName,
          error: 'OIDB resolve returned empty url',
        });
        onLog?.(`补全视频失败 ${ref.fileName}：OIDB 返回空地址`, 'warn');
        return;
      }
      const outcome = await downloadUrlToFile(url, join(videoDir, ref.fileName), {
        signal: ctx.msgs.exportSignal,
      });
      if (outcome.ok) {
        result.ok += 1;
        onLog?.(`已补全视频 ${ref.fileName}（${done + 1}/${items.length}）`);
      } else {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'video',
          fileName: ref.fileName,
          error: outcome.reason,
        });
        onLog?.(`补全视频失败 ${ref.fileName}：${outcome.reason}`, 'warn');
      }
    } catch (e) {
      result.failed += 1;
      result.failures = pushFailure(result.failures, {
        stage: 'video',
        fileName: ref.fileName,
        error: `unexpected: ${e instanceof Error ? e.message : String(e)}`,
      });
      onLog?.(
        `补全视频异常 ${ref.fileName}：${e instanceof Error ? e.message : String(e)}`,
        'warn',
      );
    } finally {
      done += 1;
      onProgress?.(done, items.length);
    }
  });
  return result;
}

/**
 * Stage `file`: resolve each missing file's download URL via OIDB (needs an
 * online QQ) and stream it into media/file/<fileName>. Group files have no TTL,
 * so all referenced files are attempted.
 */
export async function downloadMissingFiles(
  scan: MediaScanResult,
  mediaRoot: string,
  ctx: UrlDownloadCtx,
  onProgress?: StageProgress,
  concurrency = 3,
  onLog?: StageLog,
): Promise<MediaStageResult> {
  const items = scan.downloadList.filter((r) => r.kind === 'file');
  const result: MediaStageResult = { total: items.length, ok: 0, failed: 0 };
  if (items.length === 0) return result;
  const fileDir = join(mediaRoot, MEDIA_SUBDIRS.file);
  await mkdir(fileDir, { recursive: true });
  const groupId = ctx.kind === 'group' ? Number(ctx.conv) : 0;

  let done = 0;
  await runWithConcurrency(items, concurrency, async (ref) => {
    try {
      const el = await findRawElement(ctx, ref, 'file');
      if (!el) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'file',
          fileName: ref.fileName,
          error: `raw file element not found for msgId=${ref.msgId}`,
        });
        onLog?.(`补全文件失败 ${ref.fileName}：找不到原始文件元素`, 'warn');
        return;
      }
      const element = el as unknown as MediaElement;
      let url: string;
      try {
        if (ctx.kind === 'group') {
          // composeGroupFileDownloadUrl leaves `?fname=` empty — append the name.
          const base = await ctx.mediaUrl.getGroupFileUrlFromElement(groupId, element);
          url = `${base}${encodeURIComponent(ref.fileName)}`;
        } else {
          url = await ctx.mediaUrl.getPrivateFileUrlFromElement(element);
        }
      } catch (e) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'file',
          fileName: ref.fileName,
          error: `OIDB resolve failed: ${e instanceof Error ? e.message : String(e)}`,
        });
        onLog?.(`补全文件失败 ${ref.fileName}：OIDB 解析失败`, 'warn');
        return;
      }
      if (!url) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'file',
          fileName: ref.fileName,
          error: 'OIDB resolve returned empty url',
        });
        onLog?.(`补全文件失败 ${ref.fileName}：OIDB 返回空地址`, 'warn');
        return;
      }
      const outcome = await downloadUrlToFile(url, join(fileDir, ref.fileName), {
        signal: ctx.msgs.exportSignal,
      });
      if (outcome.ok) {
        result.ok += 1;
        onLog?.(`已补全文件 ${ref.fileName}（${done + 1}/${items.length}）`);
      } else {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'file',
          fileName: ref.fileName,
          error: outcome.reason,
        });
        onLog?.(`补全文件失败 ${ref.fileName}：${outcome.reason}`, 'warn');
      }
    } catch (e) {
      result.failed += 1;
      result.failures = pushFailure(result.failures, {
        stage: 'file',
        fileName: ref.fileName,
        error: `unexpected: ${e instanceof Error ? e.message : String(e)}`,
      });
      onLog?.(
        `补全文件异常 ${ref.fileName}：${e instanceof Error ? e.message : String(e)}`,
        'warn',
      );
    } finally {
      done += 1;
      onProgress?.(done, items.length);
    }
  });
  return result;
}

/**
 * Stage `ptt`: resolve each missing voice's download URL via OIDB (needs an
 * online QQ), fetch the silk, then SILK-decode it into media/record/<stem>.wav
 * — the same path locally-found voices land on, so the message file's
 * `media/record/…` references resolve either way. The fetched silk is kept only
 * transiently and removed after decoding.
 */
export async function downloadMissingVoices(
  scan: MediaScanResult,
  mediaRoot: string,
  ctx: UrlDownloadCtx,
  decodeSilk: DecodeSilk,
  onProgress?: StageProgress,
  concurrency = 3,
  onLog?: StageLog,
): Promise<MediaStageResult> {
  const items = scan.downloadList.filter((r) => r.kind === 'ptt');
  const result: MediaStageResult = { total: items.length, ok: 0, failed: 0 };
  if (items.length === 0) return result;
  const recordDir = join(mediaRoot, MEDIA_SUBDIRS.record);
  await mkdir(recordDir, { recursive: true });
  const groupId = ctx.kind === 'group' ? Number(ctx.conv) : 0;
  const tempGroupId =
    ctx.kind === 'c2c' && typeof ctx.mediaUrl.resolveTempGroupId === 'function'
      ? await ctx.mediaUrl.resolveTempGroupId(ctx.conv)
      : undefined;

  let done = 0;
  await runWithConcurrency(items, concurrency, async (ref) => {
    const tmpSilk = join(recordDir, `${dropExt(ref.fileName)}.silk.tmp`);
    try {
      const el = await findRawElement(ctx, ref, 'ptt');
      if (!el) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'ptt',
          fileName: ref.fileName,
          error: `raw ptt element not found for msgId=${ref.msgId}`,
        });
        onLog?.(`补全语音失败 ${ref.fileName}：找不到原始语音元素`, 'warn');
        return;
      }
      const element = el as unknown as MediaElement;
      let url: string;
      try {
        url =
          ctx.kind === 'group'
            ? await ctx.mediaUrl.getGroupPttUrlFromElement(groupId, element)
            : await ctx.mediaUrl.getPrivatePttUrlFromElement(element, tempGroupId, ctx.conv);
      } catch (e) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'ptt',
          fileName: ref.fileName,
          error: `OIDB resolve failed: ${e instanceof Error ? e.message : String(e)}`,
        });
        onLog?.(`补全语音失败 ${ref.fileName}：OIDB 解析失败`, 'warn');
        return;
      }
      if (!url) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'ptt',
          fileName: ref.fileName,
          error: 'OIDB resolve returned empty url',
        });
        onLog?.(`补全语音失败 ${ref.fileName}：OIDB 返回空地址`, 'warn');
        return;
      }
      const outcome = await downloadUrlToFile(url, tmpSilk, { signal: ctx.msgs.exportSignal });
      if (!outcome.ok) {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'ptt',
          fileName: ref.fileName,
          error: outcome.reason,
        });
        onLog?.(`补全语音失败 ${ref.fileName}：${outcome.reason}`, 'warn');
        return;
      }
      const dest = join(recordDir, `${dropExt(ref.fileName)}.wav`);
      const ok = await decodeSilk(tmpSilk, dest);
      if (ok) {
        result.ok += 1;
        onLog?.(`已补全语音 ${dropExt(ref.fileName)}.wav（${done + 1}/${items.length}）`);
      } else {
        result.failed += 1;
        result.failures = pushFailure(result.failures, {
          stage: 'ptt',
          fileName: ref.fileName,
          error: 'silk decode returned false',
        });
        onLog?.(`补全语音解码失败 ${ref.fileName}：silk decode returned false`, 'warn');
      }
    } catch (e) {
      result.failed += 1;
      result.failures = pushFailure(result.failures, {
        stage: 'ptt',
        fileName: ref.fileName,
        error: `unexpected: ${e instanceof Error ? e.message : String(e)}`,
      });
      onLog?.(
        `补全语音异常 ${ref.fileName}：${e instanceof Error ? e.message : String(e)}`,
        'warn',
      );
    } finally {
      try {
        await unlink(tmpSilk);
      } catch {
        /* already gone / never written — nothing to clean */
      }
      done += 1;
      onProgress?.(done, items.length);
    }
  });
  return result;
}

/** Strip a directory off a path, for log lines. */
export function fileLabel(path: string): string {
  return basename(path);
}
