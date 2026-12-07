import { stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { ExportTask, MediaElement } from '@weq/service';
import type { AccountServices } from './context/app_context';
import { getAppContext } from './context/app_context';
import type {
  MessageMediaTarget,
  MessageMediaLocation,
  MessageMediaLocationKind,
} from '../shared/message_media';
import type { MediaSaveSource } from '../shared/media_save';
import { exportTaskResult } from '../shared/export_task_result';
import { findMediaElement } from './media_protocol';

export interface FileIdentityMeta {
  md5?: string;
  sha1?: string;
  size?: number;
  originalFileId?: string;
}

type SavedMediaTask = Pick<
  ExportTask,
  'id' | 'status' | 'save' | 'filePath' | 'createdAt' | 'updatedAt' | 'resource'
>;

type GroupFileOrigin = {
  originalFileId?: (groupCode: string, fileId: string) => string | undefined;
};

const isGroupCode = (value?: string): value is string => Boolean(value && /^\d+$/.test(value));

export function hexWithLength(input: unknown, length: number): string {
  const hex = input instanceof Uint8Array ? Buffer.from(input).toString('hex') : input;
  return typeof hex === 'string' && hex.length === length && /^[a-f0-9]+$/i.test(hex)
    ? hex.toLowerCase()
    : '';
}

export function elementFileMeta(element?: MediaElement | null): FileIdentityMeta {
  if (!element) return {};
  const md5 =
    hexWithLength(element.md5Bytes2, 32) ||
    hexWithLength(element.md5Bytes, 32) ||
    hexWithLength(element.md5, 32) ||
    hexWithLength(element.contentHash, 32);
  const sha1 = hexWithLength(element.contentHash, 40);
  const size =
    typeof element.fileSize === 'number' &&
    Number.isSafeInteger(element.fileSize) &&
    element.fileSize >= 0
      ? element.fileSize
      : undefined;
  return {
    ...(md5 ? { md5 } : {}),
    ...(sha1 ? { sha1 } : {}),
    ...(size !== undefined ? { size } : {}),
  };
}

export function savedGroupFileKey(groupCode: string, fileId: string): string {
  return JSON.stringify(['group-file', groupCode, fileId]);
}

export function savedChatFileKey(source: Extract<MediaSaveSource, { kind: 'chat-file' }>): string {
  // 私聊文件在卡片（ConvContext）与右键菜单（conversationId）里的 conv 口径不同，统一归一为空。
  const conv = isGroupCode(source.conv) ? source.conv : '';
  return JSON.stringify([
    'chat-file',
    source.fwdResId && !/^\d+$/.test(source.msgId) ? '0' : source.msgId,
    source.fwdMsgId ?? '',
    source.fwdKind ?? '',
    ...(source.fwdResId ? [source.fwdResId] : []),
    conv,
    source.token ?? '',
    source.name ?? '',
  ]);
}

function normalizeLegacySourceKey(sourceKey?: string): string | undefined {
  if (!sourceKey) return undefined;
  if (!sourceKey.startsWith('["chat-file",')) return sourceKey;
  try {
    const parts = JSON.parse(sourceKey) as unknown;
    if (!Array.isArray(parts) || (parts.length !== 7 && parts.length !== 8)) return sourceKey;
    const convIndex = parts.length === 8 ? 5 : 4;
    const rawConv = typeof parts[convIndex] === 'string' ? parts[convIndex] : '';
    if (!rawConv || isGroupCode(rawConv)) return sourceKey;
    const normalized = [...parts];
    normalized[convIndex] = '';
    return JSON.stringify(normalized);
  } catch {
    return sourceKey;
  }
}

export function savedMediaSourceKey(source: MediaSaveSource): string | undefined {
  if (source.kind === 'chat-file') return savedChatFileKey(source);
  if (source.kind === 'group-file') return savedGroupFileKey(source.groupCode, source.fileId);
  const url = new URL(source.url, 'http://weq.local');
  const path = url.protocol === 'weq-media:' ? `/_media/${url.host}${url.pathname}` : url.pathname;
  url.searchParams.sort();
  const identity = path.startsWith('/_media/') ? `${path}?${url.searchParams}` : url.href;
  return `media-url:${createHash('sha256').update(identity).digest('hex')}`;
}

function addGroupFileKeys(
  out: Set<string>,
  groupCode: string,
  fileId: string,
  originalFileId?: string,
  groupFile?: GroupFileOrigin,
): void {
  if (!groupCode || !fileId) return;
  out.add(`group-file:${groupCode}:${fileId}`);
  const origin = originalFileId ?? groupFile?.originalFileId?.(groupCode, fileId);
  if (origin && origin !== fileId) out.add(`group-file:${groupCode}:${origin}`);
}

function addUrlIdentityKeys(out: Set<string>, rawUrl: string, groupFile?: GroupFileOrigin): void {
  let url: URL;
  try {
    url = new URL(rawUrl, 'http://weq.local');
  } catch {
    return;
  }
  const host =
    url.protocol === 'weq-media:'
      ? url.host
      : url.pathname.startsWith('/_media/')
        ? (url.pathname.slice('/_media/'.length).split('/')[0] ?? '')
        : '';
  if (!host) return;
  const token = url.searchParams.get('token') ?? '';
  const md5 = hexWithLength(url.searchParams.get('md5'), 32);
  const v = url.searchParams.get('v') ?? '';
  if (host === 'pic' && v !== 'thumb') {
    if (token) out.add(`media-pic-token:${token}`);
    if (md5) out.add(`media-pic-md5:${md5}`);
  } else if (host === 'video' && v !== 'thumb') {
    if (token) out.add(`media-video-token:${token}`);
  } else if (host === 'ptt') {
    if (token) out.add(`media-ptt-token:${token}`);
  } else if (host === 'mface') {
    const pack = url.searchParams.get('pack') ?? '';
    const hash = url.searchParams.get('hash') ?? '';
    if (pack && hash) out.add(`media-mface:${pack}:${hash.toLowerCase()}`);
  } else if (host === 'file' && token) {
    const conv = url.searchParams.get('conv') ?? '';
    if (isGroupCode(conv)) addGroupFileKeys(out, conv, token, undefined, groupFile);
    else out.add(`c2c-file:${token}`);
  }
}

export function mediaIdentityKeys(
  source: MediaSaveSource,
  meta?: FileIdentityMeta,
  groupFile?: GroupFileOrigin,
): string[] {
  const out = new Set<string>();
  if (source.kind === 'group-file') {
    addGroupFileKeys(out, source.groupCode, source.fileId, meta?.originalFileId, groupFile);
  } else if (source.kind === 'chat-file') {
    if (source.token) {
      if (isGroupCode(source.conv)) {
        addGroupFileKeys(out, source.conv, source.token, meta?.originalFileId, groupFile);
      } else {
        out.add(`c2c-file:${source.token}`);
      }
    }
  } else if (source.kind === 'url') {
    addUrlIdentityKeys(out, source.url, groupFile);
  }
  if (meta?.size !== 0) {
    const md5 = hexWithLength(meta?.md5, 32);
    const sha1 = hexWithLength(meta?.sha1, 40);
    if (md5) out.add(`md5:${md5}`);
    if (sha1) out.add(`sha1:${sha1}`);
  }
  return [...out];
}

export function taskIdentityKeys(task: SavedMediaTask, groupFile?: GroupFileOrigin): Set<string> {
  const out = new Set<string>();
  const resource = task.resource;
  if (!resource) return out;
  for (const key of resource.fileKeys ?? []) {
    if (key) out.add(key);
    if (key.startsWith('group-file:')) {
      const sepIndex = key.indexOf(':', 'group-file:'.length);
      if (sepIndex > 0) {
        const groupCode = key.slice('group-file:'.length, sepIndex);
        const fileId = key.slice(sepIndex + 1);
        addGroupFileKeys(out, groupCode, fileId, undefined, groupFile);
      }
    }
  }
  if (resource.resume?.type === 'media-file') {
    for (const key of mediaIdentityKeys(resource.resume.source, undefined, groupFile)) out.add(key);
  }
  const sourceKey = resource.sourceKey;
  if (sourceKey?.startsWith('["group-file",')) {
    try {
      const parts = JSON.parse(sourceKey) as unknown;
      if (
        Array.isArray(parts) &&
        parts.length >= 3 &&
        typeof parts[1] === 'string' &&
        typeof parts[2] === 'string'
      ) {
        addGroupFileKeys(out, parts[1], parts[2], undefined, groupFile);
      }
    } catch {
      /* 忽略旧格式异常 */
    }
  } else if (sourceKey?.startsWith('["chat-file",')) {
    try {
      const parts = JSON.parse(sourceKey) as unknown;
      if (Array.isArray(parts) && (parts.length === 7 || parts.length === 8)) {
        const convIndex = parts.length === 8 ? 5 : 4;
        const conv = typeof parts[convIndex] === 'string' ? parts[convIndex] : '';
        const token = typeof parts[convIndex + 1] === 'string' ? parts[convIndex + 1] : '';
        if (token) {
          if (isGroupCode(conv)) addGroupFileKeys(out, conv, token, undefined, groupFile);
          else out.add(`c2c-file:${token}`);
        }
      }
    } catch {
      /* 忽略旧格式异常 */
    }
  }
  return out;
}

async function firstFile(paths: (string | null | undefined)[]): Promise<string | null> {
  for (const path of paths) if (path && (await stat(path).catch(() => null))?.isFile()) return path;
  return null;
}

async function verifyDiskFile(
  path: string | null | undefined,
  expectedSize?: number,
  recordedSize?: number,
): Promise<boolean> {
  if (!path) return false;
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return false;
  if (typeof expectedSize === 'number' && expectedSize > 0 && info.size !== expectedSize)
    return false;
  if (typeof recordedSize === 'number' && recordedSize > 0 && info.size !== recordedSize)
    return false;
  return true;
}

function completedMediaTasks(services: AccountServices): SavedMediaTask[] {
  return (services.exportManager?.listTasks?.() ?? [])
    .filter((task) => task.status === 'completed' && task.resource?.kind === 'media')
    .sort((a, b) => (b.save?.savedAt ?? b.createdAt) - (a.save?.savedAt ?? a.createdAt));
}

function isExactTaskMatch(task: SavedMediaTask, exactKey: string): boolean {
  const raw = task.resource?.sourceKey;
  if (!raw) return false;
  return raw === exactKey || normalizeLegacySourceKey(raw) === exactKey;
}

export async function resolveSavedMediaFile(
  services: AccountServices,
  source: MediaSaveSource,
  meta?: FileIdentityMeta,
): Promise<{ path: string; name?: string; task?: SavedMediaTask } | null> {
  const exactKey = savedMediaSourceKey(source);
  const matchKeys = new Set(mediaIdentityKeys(source, meta, services.groupFile));
  const tasks = completedMediaTasks(services);

  const checkTask = async (task: SavedMediaTask) => {
    const candidates = [task.save?.path, task.filePath];
    for (const candidate of candidates) {
      if (await verifyDiskFile(candidate, meta?.size, task.resource?.savedSize)) {
        return {
          path: candidate!,
          name: source.kind === 'group-file' ? source.fileName : source.name,
          task,
        };
      }
    }
    return null;
  };

  if (exactKey) {
    for (const task of tasks) {
      if (!isExactTaskMatch(task, exactKey)) continue;
      const hit = await checkTask(task);
      if (hit) return hit;
    }
  }
  if (matchKeys.size > 0) {
    for (const task of tasks) {
      if (exactKey && isExactTaskMatch(task, exactKey)) continue;
      const keys = taskIdentityKeys(task, services.groupFile);
      let matched = false;
      for (const key of matchKeys) {
        if (keys.has(key)) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      const hit = await checkTask(task);
      if (hit) return hit;
    }
  }

  if (source.kind === 'group-file') {
    const ids = [source.fileId];
    const origin =
      meta?.originalFileId ?? services.groupFile?.originalFileId?.(source.groupCode, source.fileId);
    if (origin && origin !== source.fileId) ids.push(origin);
    for (const id of ids) {
      const sent = services.mediaDownload?.sentMedia?.find('file', id, '', source.fileName);
      if (await verifyDiskFile(sent, meta?.size)) return { path: sent!, name: source.fileName };
      const original = await services.fileResource?.resolveSentFile?.(id, source.fileName);
      if (await verifyDiskFile(original, meta?.size))
        return { path: original!, name: source.fileName };
    }
  }

  return null;
}

export async function resolveRecordedChatFile(
  services: AccountServices,
  source: Extract<MediaSaveSource, { kind: 'chat-file' }>,
  selected?: Awaited<ReturnType<typeof findMediaElement>>,
  options: { exact?: boolean } = {},
) {
  if (!source.fwdKind && !source.fwdMsgId && !source.fwdResId && /^\d+$/.test(source.msgId)) {
    const sent = services.mediaDownload?.sentMedia?.find(
      'file',
      source.token ?? '',
      '',
      source.name,
    );
    if (sent) return { path: sent, name: source.name, cached: true };
    const original = await services.fileResource.resolveSentFile(
      source.token ?? '',
      source.name ?? '',
    );
    if (original) return { path: original, name: source.name };
    // File Assistant may fall back to a neighboring row, not the selected element.
    const info = options.exact
      ? null
      : await services.fileAssistant.getFileInfoByMsgId(BigInt(source.msgId)).catch(() => null);
    if (info && (!source.name || info.fileName === source.name)) {
      const path = info.localPath.replace(/^::NTOSFull::/, '');
      if (isAbsolute(path) && (await firstFile([path]))) return { path, name: info.fileName };
    }
  }
  if (getAppContext().services !== services) return null;
  const found =
    selected === undefined
      ? await findMediaElement(
          source.msgId,
          'file',
          source.token ?? '',
          source.fwdMsgId,
          source.fwdKind,
          source.fwdResId,
        )
      : selected;
  const file = found?.element;
  if (
    !file?.filePath ||
    (source.token && source.token !== file.fileToken) ||
    (source.name && source.name !== file.fileName) ||
    getAppContext().services !== services
  )
    return null;
  const rawPath = file.filePath.replace(/^::NTOSFull::/, '');
  const path = isAbsolute(rawPath) ? await services.fileResource.resolveLocalFile(rawPath) : null;
  return path ? { path, name: file.fileName || source.name || '文件' } : null;
}

export interface LocalMediaLocation extends MessageMediaLocation {
  path: string;
  download?: { taskId: string; result: string };
}

export interface GroupFileLocalLocation {
  fileId: string;
  path: string;
  key: string;
  download?: { taskId: string; result: string };
}

/** 批量定位群文件目录内已保存在本机的文件，一次扫描导出任务索引。 */
export async function groupFileLocalLocations(
  services: AccountServices,
  groupCode: string,
  files: readonly { fileId: string; fileName: string; fileSize?: number }[],
): Promise<GroupFileLocalLocation[]> {
  if (!files.length) return [];
  const tasks = completedMediaTasks(services);
  const byKey = new Map<string, SavedMediaTask[]>();
  for (const task of tasks) {
    const keys = taskIdentityKeys(task, services.groupFile);
    for (const key of keys) {
      let list = byKey.get(key);
      if (!list) {
        list = [];
        byKey.set(key, list);
      }
      list.push(task);
    }
  }

  const out: GroupFileLocalLocation[] = [];
  for (const file of files) {
    const keys = mediaIdentityKeys(
      { kind: 'group-file', groupCode, fileId: file.fileId, fileName: file.fileName },
      { size: file.fileSize },
      services.groupFile,
    );
    let matchedPath: string | null = null;
    let matchedTask: SavedMediaTask | undefined;
    const seen = new Set<string>();
    for (const key of keys) {
      for (const task of byKey.get(key) ?? []) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        const candidates = [task.save?.path, task.filePath];
        for (const candidate of candidates) {
          if (await verifyDiskFile(candidate, file.fileSize, task.resource?.savedSize)) {
            matchedPath = candidate!;
            matchedTask = task;
            break;
          }
        }
        if (matchedPath) break;
      }
      if (matchedPath) break;
    }

    if (!matchedPath) {
      const ids = [file.fileId];
      const origin = services.groupFile?.originalFileId?.(groupCode, file.fileId);
      if (origin && origin !== file.fileId) ids.push(origin);
      for (const id of ids) {
        const sent = services.mediaDownload?.sentMedia?.find('file', id, '', file.fileName);
        if (await verifyDiskFile(sent, file.fileSize)) {
          matchedPath = sent!;
          break;
        }
        const original = await services.fileResource?.resolveSentFile?.(id, file.fileName);
        if (await verifyDiskFile(original, file.fileSize)) {
          matchedPath = original!;
          break;
        }
      }
    }

    if (!matchedPath) continue;
    const saveStatus = matchedTask?.save?.status;
    const download =
      matchedTask && (!saveStatus || saveStatus === 'saved' || saveStatus === 'pending')
        ? { taskId: matchedTask.id, result: exportTaskResult(matchedTask).result }
        : undefined;
    out.push({
      fileId: file.fileId,
      path: matchedPath,
      key: createHash('sha256')
        .update(JSON.stringify(['group-file', groupCode, file.fileId, matchedPath]))
        .digest('hex'),
      ...(download ? { download } : {}),
    });
  }
  return out;
}

/** 仅定位现成文件；另存记录与缓存独立，绝不下载、解密或复制资源。 */
export async function messageMediaLocations(
  services: AccountServices,
  target: MessageMediaTarget,
  exactFile = false,
): Promise<LocalMediaLocation[]> {
  const context = getAppContext();
  const locations: LocalMediaLocation[] = [];
  const add = (
    kind: MessageMediaLocationKind,
    path: string,
    available = true,
    task?: Pick<ExportTask, 'id' | 'status' | 'save' | 'updatedAt'>,
  ) => {
    const saveStatus = task?.save?.status;
    const download =
      exactFile &&
      target.kind === 'file' &&
      available &&
      task &&
      (!saveStatus || saveStatus === 'saved' || saveStatus === 'pending')
        ? { taskId: task.id, result: exportTaskResult(task).result }
        : undefined;
    const samePath = locations.find((location) => location.path === path);
    if (samePath) {
      if (download && !samePath.download) samePath.download = download;
      return;
    }
    locations.push({
      kind,
      path,
      available,
      ...(download ? { download } : {}),
      key: createHash('sha256')
        .update(JSON.stringify([kind, path]))
        .digest('hex'),
    });
  };

  let foundFileElement: Awaited<ReturnType<typeof findMediaElement>> | undefined;
  let meta: FileIdentityMeta = {
    ...(hexWithLength(target.md5, 32) ? { md5: hexWithLength(target.md5, 32) } : {}),
    ...(hexWithLength(target.sha1, 40) ? { sha1: hexWithLength(target.sha1, 40) } : {}),
    ...(typeof target.fileSize === 'number' && target.fileSize >= 0
      ? { size: target.fileSize }
      : {}),
  };

  const savedSource: MediaSaveSource | undefined =
    target.kind === 'file'
      ? { ...target, kind: 'chat-file' }
      : target.url
        ? { kind: 'url', url: target.url }
        : undefined;
  const savedKey = savedSource ? savedMediaSourceKey(savedSource) : undefined;
  const allMediaTasks = completedMediaTasks(services);
  const exactTasks = savedKey
    ? allMediaTasks.filter((task) => isExactTaskMatch(task, savedKey))
    : [];
  const exactSaved = exactTasks.find((task) => task.save?.path);

  if (exactSaved?.save?.path) {
    const path = exactSaved.save.path;
    add('saved', path, Boolean(await firstFile([path])), exactSaved);
  } else if (savedSource && allMediaTasks.length > 0) {
    // 若前端未带文件哈希且数据库里存在当前元素，顺手补齐哈希以便跨消息／跨会话复用。
    if (target.kind === 'file' && !meta.md5 && !meta.sha1 && context.services === services) {
      foundFileElement = await findMediaElement(
        target.msgId,
        'file',
        target.token,
        target.fwdMsgId,
        target.fwdKind,
        target.fwdResId,
      );
      if (foundFileElement?.element) {
        const fromElement = elementFileMeta(foundFileElement.element);
        meta = {
          md5: meta.md5 ?? fromElement.md5,
          sha1: meta.sha1 ?? fromElement.sha1,
          size: meta.size ?? fromElement.size,
        };
      }
    }
    const matchKeys = new Set(mediaIdentityKeys(savedSource, meta, services.groupFile));
    if (matchKeys.size > 0) {
      for (const task of allMediaTasks) {
        if (savedKey && isExactTaskMatch(task, savedKey)) continue;
        const keys = taskIdentityKeys(task, services.groupFile);
        let matched = false;
        for (const key of matchKeys) {
          if (keys.has(key)) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
        if (
          task.save?.path &&
          (await verifyDiskFile(task.save.path, meta.size, task.resource?.savedSize))
        ) {
          add('saved', task.save.path, true, task);
          break;
        }
        if (
          task.filePath &&
          (await verifyDiskFile(task.filePath, meta.size, task.resource?.savedSize))
        ) {
          add('cache', task.filePath, true, task);
          break;
        }
      }
    }
  }

  const taskCache = async () => {
    for (const task of exactTasks) {
      const path = await firstFile([task.filePath]);
      if (path) return { path, task };
    }
    return null;
  };
  if (target.kind === 'mface') {
    if (!/^\d+$/.test(target.pack) || !/^[a-f\d]{1,128}$/i.test(target.hash)) return locations;
    const root = context.platform?.appDataRoot();
    const record = services.accountConfig.getRecord();
    const qq = record?.uin ? context.platform?.marketFaceDir(record.uin) : null;
    const path =
      (await firstFile([
        ...(root
          ? ['gif', 'png'].flatMap((ext) => [
              join(root, 'cache', 'marketface', `${target.hash}.${ext}`),
              join(root, 'cache', 'marketpack', target.pack, `${target.hash}.${ext}`),
            ])
          : []),
        ...(qq
          ? [
              target.hash,
              `${target.hash}_aio.png`,
              `${target.hash}.png`,
              `${target.hash}_thu.png`,
            ].map((name) => join(qq, target.pack, name))
          : []),
      ])) ?? (await taskCache())?.path;
    if (path) add('cache', path);
    return locations;
  }
  if (target.kind === 'file') {
    const resolved = await resolveRecordedChatFile(
      services,
      { ...target, kind: 'chat-file' },
      foundFileElement,
    );
    if (resolved) {
      const path = resolved.path;
      const record = services.accountConfig.getRecord();
      const root = record?.uin ? context.platform?.fileDir(record.uin) : null;
      const sub = root ? relative(root, path) : null;
      const cached =
        resolved.cached ||
        (sub !== null && sub !== '..' && !sub.startsWith(`..${sep}`) && !isAbsolute(sub));
      add(cached ? 'cache' : 'local', path);
    }
    // 按文件名找到的缓存可定位核对，但不能直接当成该消息的文件打开。
    if (target.fwdKind || target.fwdMsgId || target.fwdResId || exactFile) {
      const cached = await taskCache();
      if (cached) add('cache', cached.path, true, cached.task);
      return locations;
    }
  }
  const found = await services.fileSearch.findFile(
    target.t,
    target.name,
    target.kind,
    target.md5 || undefined,
  );
  const media = context.bootstrap?.userConfig.cacheDir('media');
  const ext = target.kind === 'video' ? '.mp4' : target.kind === 'ptt' ? '.silk' : '';
  const path =
    (await firstFile([
      found.source,
      // emoji 的 thumb 实际是可显示的完整表情；file 的 thumb 只是通用图标。
      target.kind === 'emoji' ? found.thumb : null,
      target.kind === 'pic' || target.kind === 'emoji'
        ? services.mediaDownload.sentMedia?.find('pic', target.token, target.md5)
        : null,
      services.mediaDownload.cachedFile(target.token, ext),
      ...(media && ext && target.token
        ? [
            join(
              media,
              target.kind,
              `${createHash('sha1').update(target.token).digest('hex')}${ext}`,
            ),
          ]
        : []),
    ])) ?? (await taskCache())?.path;
  if (path)
    add(
      target.kind === 'ptt' && /\.(wav|mp3|ogg|m4a)$/i.test(extname(path)) ? 'transcoded' : 'cache',
      path,
    );
  else if (target.kind === 'pic' || target.kind === 'video') {
    const thumb = await firstFile([
      found.thumb,
      target.kind === 'video' ? services.mediaDownload.cachedFile(target.token, '.jpg') : null,
    ]);
    if (thumb) add(target.kind === 'pic' ? 'thumbnail' : 'cover', thumb);
  }
  return locations;
}
