import {
  putRemoteCachedMedia,
  readRemoteCachedMedia,
  remoteCachedResource,
  remoteDataCacheAccount,
  remoteDataCacheStatus,
} from './remoteDataCache';
import {
  publicDressImage,
  remoteAvatarSource,
  remoteDressImageSource,
  requestRemoteImage,
} from './remoteImage';
import { boundedBridgeRead, remoteCacheBridge, sharedAccountScope } from './remoteCacheBridge';

export interface StoredAvatar {
  key: string;
  blob: Blob;
  etag: string | null;
  updatedAt: number;
}
export interface AvatarStore {
  get(key: string, signal?: AbortSignal): Promise<StoredAvatar | undefined>;
  put(value: StoredAvatar): Promise<void>;
}
export const WEB_AVATAR_LIMITS = {
  freshMs: 5 * 60_000,
  retryMs: 30_000,
  maxImages: 192,
  maxBytes: 32 * 1024 * 1024,
  maxBlobBytes: 2 * 1024 * 1024,
  diskImages: 512,
  diskBytes: 24 * 1024 * 1024,
  localConcurrent: 8,
  concurrent: 4,
};
const LOCAL_HEAD_START_MS = 200;
const LOCAL_READ_TIMEOUT_MS = 2_000;
const MISSING_AVATAR_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;

let database: Promise<IDBDatabase> | undefined;
function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    let failed = false;
    const request = indexedDB.open('weq-avatar-cache', 1);
    request.onupgradeneeded = () => {
      request.result
        .createObjectStore('images', { keyPath: 'key' })
        .createIndex('updatedAt', 'updatedAt');
    };
    request.onsuccess = () => {
      const db = request.result;
      if (failed) {
        db.close();
        return;
      }
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
    request.onerror = request.onblocked = () => {
      failed = true;
      reject(new Error('头像缓存不可用'));
    };
  }).catch((error) => {
    database = undefined;
    throw error;
  });
  return database;
}
const localAvatarStore: AvatarStore = {
  async get(key) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction('images').objectStore('images').get(key);
      request.onsuccess = () => resolve(request.result as StoredAvatar | undefined);
      request.onerror = () => reject(new Error('头像缓存读取失败'));
    });
  },
  async put(value) {
    const db = await openDatabase();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction('images', 'readwrite');
      const store = tx.objectStore('images');
      store.put(value);
      let count = 0,
        bytes = 0;
      const cursor = store.index('updatedAt').openCursor(null, 'prev');
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        bytes += (row.value as StoredAvatar).blob.size;
        if (++count > WEB_AVATAR_LIMITS.diskImages || bytes > WEB_AVATAR_LIMITS.diskBytes)
          row.delete();
        row.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error('头像缓存保存失败'));
    });
  },
};

function bridgeAvatarKey(key: string): string | undefined {
  try {
    const [scope, path] = JSON.parse(key);
    const account = typeof scope === 'string' ? sharedAccountScope(scope) : undefined;
    return account && typeof path === 'string' && !path.startsWith('/_media/dress?')
      ? JSON.stringify([account, path])
      : undefined;
  } catch {
    return undefined;
  }
}

export const avatarStore: AvatarStore = {
  async get(key, signal) {
    const status = await remoteDataCacheStatus();
    if (signal?.aborted) return undefined;
    const [originScope, path] = JSON.parse(key) as [string, string];
    const account = sharedAccountScope(originScope);
    if (status && account) {
      if (account !== remoteDataCacheAccount()) return undefined;
      const cached = await readRemoteCachedMedia(path, signal);
      if (cached) return { key, blob: cached.blob, etag: null, updatedAt: cached.storedAt };
      if (status.cleared || signal?.aborted) return undefined;
    }
    const bridge = remoteCacheBridge();
    const scope = bridge && bridgeAvatarKey(key);
    if (!bridge || !scope) return localAvatarStore.get(key);
    const local = await localAvatarStore.get(key).catch(() => undefined);
    if (signal?.aborted || (local && Date.now() - local.updatedAt < WEB_AVATAR_LIMITS.freshMs))
      return local;
    const payload = await boundedBridgeRead(
      bridge.postMessage({
        action: 'get',
        kind: 'avatar',
        scope,
        newerThan: local?.updatedAt ?? 0,
      }),
    );
    if (!payload || signal?.aborted) return local;
    try {
      const { mime, base64, etag, updatedAt } = JSON.parse(payload);
      if (
        typeof mime !== 'string' ||
        !mime.startsWith('image/') ||
        typeof base64 !== 'string' ||
        !Number.isFinite(updatedAt) ||
        updatedAt <= (local?.updatedAt ?? 0)
      )
        return local;
      const restored = {
        key,
        blob: new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], {
          type: mime,
        }),
        etag: typeof etag === 'string' ? etag : null,
        updatedAt,
      };
      void localAvatarStore.put(restored).catch(() => undefined);
      return restored;
    } catch {
      return local;
    }
  },
  async put(value) {
    const status = await remoteDataCacheStatus();
    const [originScope, path] = JSON.parse(value.key) as [string, string];
    const account = sharedAccountScope(originScope);
    if (status && account) {
      const url = new URL(path, location.origin);
      url.searchParams.set('weqCacheScope', account);
      await putRemoteCachedMedia(url.pathname + url.search, value.blob, status);
      return;
    }
    const local = localAvatarStore.put(value);
    const bridge = remoteCacheBridge();
    const scope = bridge && bridgeAvatarKey(value.key);
    if (bridge && scope && value.blob.size <= 256 * 1024) {
      void value.blob
        .arrayBuffer()
        .then((buffer) => {
          const bytes = new Uint8Array(buffer);
          let binary = '';
          for (let i = 0; i < bytes.length; i += 8192)
            binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
          const payload = JSON.stringify({
            mime: value.blob.type,
            base64: btoa(binary),
            etag: value.etag,
            updatedAt: value.updatedAt,
          });
          return bridge.postMessage({
            action: 'put',
            kind: 'avatar',
            scope,
            savedAt: value.updatedAt,
            payload,
          });
        })
        .catch(() => undefined);
    }
    return local;
  },
};

/** 来源、账号、配置和图像规格隔离；刷新戳与客户端标识不是图片身份。 */
export function webAvatarKey(scope: string, source: string): string | null {
  if (!source.startsWith('/')) return null;
  const url = new URL(source, 'https://weq.invalid');
  const dress = url.searchParams.has('_weq_dress_direct') && publicDressImage(url);
  if (dress) return JSON.stringify([scope, `/_media/dress?${new URLSearchParams({ src: dress })}`]);
  if (!['/_media/avatar', '/_avatar/fetch'].includes(url.pathname)) return null;
  for (const key of ['cid', '_weq_avatar_refresh', '_weq_avatar_remote', 'weqCacheScope'])
    url.searchParams.delete(key);
  url.searchParams.sort();
  return JSON.stringify([scope, url.pathname + url.search]);
}

interface PreparedAvatar {
  src: string;
  bytes: number;
  dispose(): void;
}
export interface AvatarSnapshot {
  src: string | undefined;
  ready: boolean;
  failed: boolean;
}
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('头像读取已取消', 'AbortError'));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function prepareAvatar(blob: Blob): Promise<PreparedAvatar> {
  const src = URL.createObjectURL(blob);
  const image = new Image();
  try {
    image.src = src;
    await image.decode();
    const bytes = image.naturalWidth * image.naturalHeight * 4;
    if (!bytes || bytes > WEB_AVATAR_LIMITS.maxBytes) throw new Error('头像尺寸超出缓存预算');
    return {
      src,
      bytes,
      dispose() {
        image.removeAttribute('src');
        URL.revokeObjectURL(src);
      },
    };
  } catch (error) {
    image.removeAttribute('src');
    URL.revokeObjectURL(src);
    throw error;
  }
}

function avatarQueue(limit: number, backgroundLimit = limit) {
  const pending: { start: () => void; foreground: () => boolean }[] = [];
  let active = 0;
  let background = 0;
  const drain = () => {
    while (active < limit && pending.length) {
      const firstForeground = pending.findIndex((task) => task.foreground());
      if (firstForeground === -1 && background >= backgroundLimit) return;
      pending.splice(Math.max(0, firstForeground), 1)[0]!.start();
    }
  };
  return (work: () => Promise<void>, signal: AbortSignal, foreground = () => true): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return resolve();
      const cancel = () => {
        const index = pending.indexOf(task);
        if (index !== -1) pending.splice(index, 1);
        resolve();
      };
      const task = {
        foreground,
        start() {
          signal.removeEventListener('abort', cancel);
          const refreshing = !foreground();
          active++;
          if (refreshing) background++;
          void work()
            .then(resolve, reject)
            .finally(() => {
              active--;
              if (refreshing) background--;
              drain();
            });
        },
      };
      pending.push(task);
      signal.addEventListener('abort', cancel, { once: true });
      drain();
    });
}

/** 本机恢复和联网各自排队，旧图先发布，新图准备好后再替换。 */
export function createWebAvatarCache({
  store = avatarStore,
  fetchImage = (source: string, init: RequestInit) => fetch(source, init),
  prepare = prepareAvatar,
  now = Date.now,
} = {}) {
  type Entry = {
    value?: StoredAvatar;
    image?: PreparedAvatar;
    snapshot: AvatarSnapshot;
    request?: string;
    retryAt: number;
  };
  type Visibility = { count: number; retries: number; timer?: ReturnType<typeof setTimeout> };
  type Job = {
    source: string;
    controller: AbortController;
    promise: Promise<void>;
    retryView?: Visibility;
  };
  type LocalRead = { controller: AbortController; done: Promise<void> };
  const entries = new Map<string, Entry>();
  const listeners = new Map<string, Set<() => void>>();
  const visible = new Map<string, Visibility>();
  const jobs = new Map<string, Job>();
  const preloads = new Map<string, LocalRead>();
  const runLocal = avatarQueue(WEB_AVATAR_LIMITS.localConcurrent);
  // 给尚无头像的可见位置留一个名额，后台更新不能占满网络队列。
  const runNetwork = avatarQueue(WEB_AVATAR_LIMITS.concurrent, WEB_AVATAR_LIMITS.concurrent - 1);
  const notify = (key: string) => {
    for (const listener of listeners.get(key) ?? []) listener();
  };
  const trim = () => {
    let bytes = [...entries.values()].reduce((sum, entry) => sum + (entry.image?.bytes ?? 0), 0);
    for (const [key, entry] of entries) {
      if (entries.size <= WEB_AVATAR_LIMITS.maxImages && bytes <= WEB_AVATAR_LIMITS.maxBytes) break;
      if (visible.has(key) || jobs.has(key)) continue;
      entries.delete(key);
      bytes -= entry.image?.bytes ?? 0;
      entry.image?.dispose();
      notify(key);
    }
  };
  const publish = (key: string, entry: Entry) => {
    entries.delete(key);
    entries.set(key, entry);
    notify(key);
    trim();
  };
  const install = async (value: StoredAvatar, signal: AbortSignal, request?: string) => {
    const preparing = prepare(value.blob);
    const image = await abortable(preparing, signal).catch((error) => {
      void preparing.then(
        (image) => image.dispose(),
        () => {},
      );
      throw error;
    });
    const old = entries.get(value.key);
    if (signal.aborted || (!request && old?.value)) {
      image.dispose();
      return;
    }
    publish(value.key, {
      value,
      image,
      snapshot: { src: image.src, ready: true, failed: false },
      request,
      retryAt: 0,
    });
    old?.image?.dispose();
  };
  const readLocal = (key: string): LocalRead => {
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), LOCAL_READ_TIMEOUT_MS);
    const done = runLocal(async () => {
      if (entries.get(key)?.value) return;
      const value = await abortable(store.get(key, signal), signal);
      if (
        !signal.aborted &&
        value?.key === key &&
        value.blob?.size > 0 &&
        value.blob.size <= WEB_AVATAR_LIMITS.maxBlobBytes
      )
        await install(value, signal);
    }, signal)
      .catch(() => undefined)
      .finally(() => clearTimeout(timeout));
    return { controller, done };
  };
  const refresh = async (key: string, source: string, force: boolean, signal: AbortSignal) => {
    const directSource = source.startsWith('/_media/dress?')
      ? remoteDressImageSource
      : remoteAvatarSource;
    const direct = directSource(source);
    if (direct) {
      try {
        const blob = await requestRemoteImage(direct, signal);
        if (signal.aborted) return;
        if (blob && blob.size <= WEB_AVATAR_LIMITS.maxBlobBytes && directSource(source)) {
          const value = { key, blob, etag: null, updatedAt: now() };
          await install(value, signal, source);
          if (!signal.aborted) void store.put(value).catch(() => {});
          return;
        }
      } catch {
        // 手机未拿到可显示的头像，继续用电脑原来的加载路径。
      }
    }
    if (signal.aborted) return;
    const cached = entries.get(key);
    const response = await abortable(
      fetchImage(remoteCachedResource(source), {
        cache: 'no-store',
        signal,
        headers: !force && cached?.value?.etag ? { 'If-None-Match': cached.value.etag } : {},
      }),
      signal,
    );
    if (signal.aborted) return;
    let value: StoredAvatar;
    if (response.status === 304 && cached?.value) {
      value = { ...cached.value, updatedAt: now() };
      cached.value = value;
      cached.request = source;
      cached.retryAt = 0;
    } else {
      if (!response.ok) throw new Error('头像请求失败');
      if (Number(response.headers.get('content-length')) > WEB_AVATAR_LIMITS.maxBlobBytes)
        throw new Error('头像文件过大');
      const blob = await abortable(response.blob(), signal);
      if (
        !blob.size ||
        blob.size > WEB_AVATAR_LIMITS.maxBlobBytes ||
        !blob.type.startsWith('image/')
      )
        throw new Error('头像格式不可缓存');
      if (signal.aborted) return;
      value = { key, blob, etag: response.headers.get('etag'), updatedAt: now() };
      await install(value, signal, source);
    }
    void remoteDataCacheStatus()
      .then((status) => {
        if (!status && !signal.aborted && entries.get(key)?.value === value)
          return store.put(value);
      })
      .catch(() => {});
  };
  const cancelRetry = (view: Visibility) => {
    clearTimeout(view.timer);
    view.timer = undefined;
  };
  const scheduleRetry = (key: string, source: string, failed: Entry) => {
    const view = visible.get(key);
    if (!view || view.retries >= MISSING_AVATAR_RETRY_DELAYS_MS.length || view.timer !== undefined)
      return;
    view.timer = setTimeout(
      () => {
        view.timer = undefined;
        if (visible.get(key) !== view || entries.get(key) !== failed) return;
        view.retries++;
        void cache.load(key, source, view);
      },
      Math.max(0, failed.retryAt - now()),
    );
  };
  const cache = {
    activate(key: string) {
      const view = visible.get(key) ?? { count: 0, retries: 0 };
      visible.set(key, view);
      view.count++;
      return () => {
        if (--view.count === 0) {
          cancelRetry(view);
          const job = jobs.get(key);
          if (job?.retryView === view) job.controller.abort();
          visible.delete(key);
        }
        trim();
      };
    },
    peek(key: string, fallbackKey?: string | null) {
      const preferred = entries.get(key)?.snapshot;
      if (preferred?.ready || !fallbackKey) return preferred;
      const fallback = entries.get(fallbackKey)?.snapshot;
      return fallback?.ready ? fallback : preferred;
    },
    preload(key: string) {
      if (
        entries.get(key)?.value ||
        jobs.has(key) ||
        preloads.has(key) ||
        preloads.size >= WEB_AVATAR_LIMITS.maxImages
      )
        return;
      const read = readLocal(key);
      preloads.set(key, read);
      const release = () => {
        if (preloads.get(key) !== read) return;
        preloads.delete(key);
        read.controller.abort();
      };
      const expiry = setTimeout(release, LOCAL_READ_TIMEOUT_MS);
      return () => {
        clearTimeout(expiry);
        release();
      };
    },
    retryFailedVisible() {
      for (const [key, view] of visible) {
        const entry = entries.get(key);
        if (!entry?.snapshot.failed || !entry.request || jobs.has(key)) continue;
        entry.retryAt = 0;
        view.retries = 0;
        void cache.load(key, entry.request, view);
      }
    },
    subscribe(key: string, listener: () => void) {
      let group = listeners.get(key);
      if (!group) {
        group = new Set();
        listeners.set(key, group);
      }
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) {
          listeners.delete(key);
          jobs.get(key)?.controller.abort();
          trim();
        }
      };
    },
    load(key: string, source: string, retryView?: Visibility): Promise<void> {
      const existing = jobs.get(key);
      if (existing?.source === source && !existing.controller.signal.aborted)
        return existing.promise;
      const cached = entries.get(key);
      const preloaded = preloads.get(key);
      preloads.delete(key);
      const force = new URL(source, 'https://weq.invalid').searchParams.has('_weq_avatar_refresh');
      if (
        cached &&
        (!force || cached.request === source) &&
        (cached.retryAt > now() ||
          (cached.value && now() - cached.value.updatedAt < WEB_AVATAR_LIMITS.freshMs))
      ) {
        if (cached.snapshot.failed) scheduleRetry(key, source, cached);
        entries.delete(key);
        entries.set(key, cached);
        return Promise.resolve();
      }
      const view = visible.get(key);
      if (view) cancelRetry(view);
      existing?.controller.abort();
      const controller = new AbortController();
      const job: Job = { source, controller, promise: Promise.resolve(), retryView };
      jobs.set(key, job);
      const { signal } = controller;
      const needsRefresh = () => {
        const value = entries.get(key)?.value;
        const fresh = value && now() - value.updatedAt < WEB_AVATAR_LIMITS.freshMs;
        return force || !fresh;
      };
      const local = cached?.value ? undefined : (preloaded ?? readLocal(key));
      let timedOut = false;
      const load = async () => {
        if (local) {
          let timer: ReturnType<typeof setTimeout>;
          const headStart = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, LOCAL_HEAD_START_MS);
          });
          await abortable(Promise.race([local.done, headStart]), signal).finally(() =>
            clearTimeout(timer),
          );
        }
        if (!needsRefresh()) return;
        try {
          await runNetwork(
            async () => {
              if (!needsRefresh()) return;
              const timeout = setTimeout(() => {
                timedOut = true;
                controller.abort();
              }, 15_000);
              try {
                await refresh(key, source, force, signal);
              } finally {
                clearTimeout(timeout);
              }
            },
            signal,
            () => force || !entries.get(key)?.value,
          );
          if (timedOut) throw new Error('头像请求超时');
        } catch (error) {
          // 联网失败时，保留这次仍在读取的本机头像。
          if (!signal.aborted && local) await abortable(local.done, signal);
          throw error;
        }
      };
      job.promise = load()
        .catch(() => {
          if (jobs.get(key) !== job || (signal.aborted && !timedOut)) return;
          const entry = entries.get(key);
          if (entry?.value) {
            entry.request = source;
            entry.retryAt = now() + WEB_AVATAR_LIMITS.retryMs;
          } else {
            const retries = visible.get(key)?.retries ?? 0;
            const delay = MISSING_AVATAR_RETRY_DELAYS_MS[retries] ?? WEB_AVATAR_LIMITS.retryMs;
            const failed = {
              snapshot: { src: undefined, ready: false, failed: true },
              request: source,
              retryAt: now() + delay,
            };
            publish(key, failed);
            scheduleRetry(key, source, failed);
          }
        })
        .finally(() => {
          local?.controller.abort();
          if (jobs.get(key) === job) jobs.delete(key);
          trim();
        });
      return job.promise;
    },
  };
  return cache;
}

export const webAvatarCache = createWebAvatarCache();

export async function clearLegacyAvatarCache() {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('images', 'readwrite');
    tx.objectStore('images').clear();
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(new Error('旧头像缓存清理失败'));
  });
}
