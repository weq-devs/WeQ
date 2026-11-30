const MAX_ACTIVE_AVATARS = 8;
const AVATAR_TIMEOUT_MS = 30_000;

// 共享在途额度，重建或重新打开图谱时仍计入上一张图发出的请求。
const active = new Set<HTMLImageElement>();
const listeners = new Set<() => void>();

export function observeGraphAvatarLoads(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function graphAvatarImage(
  images: Map<string, HTMLImageElement>,
  key: string,
  visible: boolean,
  resolveUrl?: (key: string) => string | null,
): HTMLImageElement | null {
  const cached = images.get(key);
  if (cached) return cached.complete && cached.naturalWidth > 0 ? cached : null;
  if (!visible || active.size >= MAX_ACTIVE_AVATARS) return null;

  const url = resolveUrl ? resolveUrl(key) : key;
  if (!url) return null;
  const image = new Image();
  image.referrerPolicy = 'no-referrer';
  images.set(key, image);
  active.add(image);
  const settle = () => {
    if (!active.delete(image)) return;
    clearTimeout(timeout);
    image.onload = null;
    image.onerror = null;
    for (const listener of listeners) listener();
  };
  const timeout = setTimeout(() => {
    image.removeAttribute('src');
    settle();
  }, AVATAR_TIMEOUT_MS);
  image.onload = settle;
  image.onerror = settle;
  image.src = url;
  return null;
}
