import { act, createElement as h, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ShimmerImage } from '../src/renderer/src/components/ShimmerImage';
import { ChatImageCacheContext } from '../src/renderer/src/components/ChatImageCacheProvider.shared';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';
import { createChatImageCache } from '../src/renderer/src/lib/chatImageCache';
import { useDataSaver } from '../src/renderer/src/lib/dataSaver';
import { MessageImageContext } from '../src/renderer/src/lib/messageImageContext';
import { thumbnailPolicyRequest } from '../src/renderer/src/lib/resourceUrl';

const initialPolicy = useDataSaver.getState();
const remote = vi.hoisted(() => ({ active: false }));
vi.mock('../src/renderer/src/lib/remoteClient', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/lib/remoteClient')>()),
  isRemoteClient: () => remote.active,
}));
afterEach(() => {
  remote.active = false;
  useDataSaver.setState(initialPolicy);
  vi.unstubAllGlobals();
});

it('Remote 开启省流量后用同账号的已有图片，不向电脑或 QQ 请求', async () => {
  remote.active = true;
  useDataSaver.setState({ enabled: true });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const scope = '["12345","source-a"]';
  const seen: URL[] = [];
  const fetch = vi.fn(async (path: string) => {
    const url = new URL(path, location.origin);
    const header = { 'x-weq-data-cache': '1' };
    if (url.pathname === '/_weq-remote-local/cache')
      return Response.json({ generation: '0' }, { headers: header });
    if (url.pathname !== '/_weq-remote-local/cache/media')
      throw new Error('unexpected network request');
    const source = new URL(url.searchParams.get('source')!, location.origin);
    seen.push(source);
    return source.searchParams.has('ds')
      ? new Response(null, { status: 404 })
      : new Response(new Blob(['picture'], { type: 'image/png' }), { headers: header });
  });
  vi.stubGlobal('fetch', fetch);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(ShimmerImage, {
          src: `/_media/album?${new URLSearchParams({ src: 'https://a.qpic.cn/photo', weqCacheScope: scope, _weq_retry: '1' })}`,
          reuseRemoteCache: true,
        }),
      ),
    );
    expect(seen.map((url) => url.searchParams.has('ds'))).toEqual([true, false]);
    expect(seen.every((url) => url.searchParams.get('weqCacheScope') === scope)).toBe(true);
    expect(seen.every((url) => !url.searchParams.has('_weq_retry'))).toBe(true);
    expect(host.querySelector('img')?.src).toMatch(/^blob:/);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
  }
});

function stubVisibility(initial: DocumentVisibilityState) {
  let state = initial;
  const previous = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  return {
    set(next: DocumentVisibilityState) {
      state = next;
    },
    restore() {
      if (previous) Object.defineProperty(document, 'visibilityState', previous);
      else Reflect.deleteProperty(document, 'visibilityState');
    },
  };
}

it('聊天长图在隐藏文档里加载屏外图片，导出节点不留在日常缓存', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const visibility = stubVisibility('hidden');
  const host = document.createElement('div');
  const root = createRoot(host);
  const cache = createChatImageCache();
  try {
    act(() =>
      root.render(
        h(
          ChatImageCacheContext.Provider,
          { value: cache },
          h(
            MessageImageContext.Provider,
            { value: true },
            h(ShimmerImage, { src: '/fixture.png', loading: 'lazy', suspendOffscreen: true }),
          ),
        ),
      ),
    );
    const image = host.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/fixture.png');
    expect(image.loading).toBe('eager');
    expect(image.hasAttribute('data-weq-message-image-pending')).toBe(true);
    Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    act(() => image.dispatchEvent(new Event('load')));
    expect(image.hasAttribute('data-weq-message-image-pending')).toBe(false);
    expect(cache.stats().images).toBe(0);
  } finally {
    act(() => root.unmount());
    visibility.restore();
  }
});

it('无关下载设置不重挂缩略图，聊天参数、外站 URL 和主动意图保持原样', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useDataSaver.setState({ enabled: true });
  for (const src of [
    'weq-media://pic?recv=1&cacheOnly=1&v=thumb&intent=interactive',
    'https://other.invalid/_media/album?ds=1&src=fixture',
    'data:image/png;base64,fixture',
  ])
    expect(thumbnailPolicyRequest(src)).toEqual({ src, policyKey: '' });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(h(ShimmerImage, { src: 'weq-media://album?src=fixture' })));
    const image = host.querySelector('img')!;
    act(() => image.dispatchEvent(new Event('load')));
    act(() =>
      useDataSaver.setState({
        behavior: { ...useDataSaver.getState().behavior, dataSaverLargeMiB: 50 },
      }),
    );
    expect(host.querySelector('img')).toBe(image);
    expect(host.querySelector('.weq-image-placeholder')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('省流量下未加载的相册图保留静态占位，解除限制后恢复请求且旧事件不串源', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useDataSaver.setState({ enabled: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const error = vi.fn();
  try {
    act(() =>
      root.render(
        h(ShimmerImage, {
          src: 'weq-media://album?src=https%3A%2F%2Fugc.qpic.cn%2Ffixture&ds=1',
          alt: '精选图片',
          onError: error,
        }),
      ),
    );
    const deferred = host.querySelector('img')!;
    act(() => deferred.dispatchEvent(new Event('error')));
    expect(deferred.style.opacity).toBe('0');
    expect(host.querySelector('.weq-shimmer-block')).toBeNull();
    expect(host.querySelector('.weq-image-placeholder')?.getAttribute('aria-label')).toBe(
      '精选图片未加载',
    );
    act(() => useDataSaver.setState({ enabled: false }));
    const current = host.querySelector('img')!;
    expect(new URL(current.src).searchParams.has('ds')).toBe(false);
    expect(current).not.toBe(deferred);
    act(() => deferred.dispatchEvent(new Event('error')));
    expect(error).toHaveBeenCalledOnce();
    act(() => current.dispatchEvent(new Event('load')));
    expect(host.querySelector('.weq-image-placeholder')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('省流量允许装扮后重试失败图片，不把主动预览降回自动请求', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useDataSaver.setState({
    enabled: true,
    behavior: { ...initialPolicy.behavior, dataSaverDress: false },
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ShimmerImage, {
          src: 'weq-media://dress?src=https%3A%2F%2Ftianquan.gtimg.cn%2Ffixture&ds=1&intent=interactive',
        }),
      ),
    );
    const previous = host.querySelector('img')!;
    act(() => previous.dispatchEvent(new Event('error')));
    act(() =>
      useDataSaver.setState({
        behavior: { ...useDataSaver.getState().behavior, dataSaverDress: true },
      }),
    );
    const current = host.querySelector('img')!;
    expect(current).not.toBe(previous);
    expect(new URL(current.src).searchParams.get('intent')).toBe('interactive');
    expect(host.querySelector('.weq-shimmer-block')).not.toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('快速离屏再恢复后，旧加载的迟到事件不能污染当前图片', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let notify = (_visible: boolean) => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      disconnect = vi.fn();
      observe = vi.fn();
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        notify = (visible) => callback([{ isIntersecting: visible }]);
      }
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const error = vi.fn();
  const load = vi.fn();
  try {
    act(() =>
      root.render(
        h(ShimmerImage, {
          src: '/fixture.png',
          suspendOffscreen: true,
          onError: error,
          onLoad: load,
        }),
      ),
    );
    act(() => notify(true));
    const previous = host.querySelector('img')!;
    act(() => notify(false));
    const suspended = host.querySelector('img')!;
    act(() => notify(true));
    const current = host.querySelector('img')!;
    act(() => {
      previous.dispatchEvent(new Event('error'));
      suspended.dispatchEvent(new Event('error'));
      previous.dispatchEvent(new Event('load'));
    });
    expect(error).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(current.getAttribute('src')).toBe('/fixture.png');
    expect(host.querySelector('.weq-shimmer-block')).not.toBeNull();
    act(() => current.dispatchEvent(new Event('load')));
    expect(load).toHaveBeenCalledOnce();
    expect(host.querySelector('.weq-shimmer-block')).toBeNull();
    act(() => current.dispatchEvent(new Event('error')));
    expect(error).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('离屏、隐藏标签和隐藏文档释放图片源，恢复时不丢尺寸或触发失败回退', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const observers: Array<{ notify(visible: boolean): void; disconnect: ReturnType<typeof vi.fn> }> =
    [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      disconnect = vi.fn();
      observe = vi.fn();
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        observers.push({
          notify: (visible) => callback([{ isIntersecting: visible }]),
          disconnect: this.disconnect,
        });
      }
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const error = vi.fn();
  const render = (active: boolean) =>
    act(() =>
      root.render(
        h(
          StrictMode,
          null,
          h(
            TabActivity,
            { active },
            h(ShimmerImage, {
              src: '/fixture.png',
              srcSet: '/fixture-2.png 2x',
              suspendOffscreen: true,
              onError: error,
            }),
          ),
        ),
      ),
    );
  const visibility = stubVisibility('visible');
  try {
    render(true);
    let image = host.querySelector('img')!;
    expect(image.hasAttribute('src')).toBe(false);
    expect(image.hasAttribute('srcset')).toBe(false);
    act(() => observers.at(-1)!.notify(true));
    image = host.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/fixture.png');
    Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    act(() => image.dispatchEvent(new Event('load')));
    act(() => observers.at(-1)!.notify(false));
    image = host.querySelector('img')!;
    expect(image.hasAttribute('src')).toBe(false);
    expect(image.width).toBe(640);
    expect(image.height).toBe(480);
    act(() => image.dispatchEvent(new Event('error')));
    expect(error).not.toHaveBeenCalled();
    act(() => observers.at(-1)!.notify(true));
    render(false);
    image = host.querySelector('img')!;
    expect(image.hasAttribute('src')).toBe(false);
    render(true);
    act(() => observers.at(-1)!.notify(true));
    image = host.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/fixture.png');
    visibility.set('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    image = host.querySelector('img')!;
    expect(image.hasAttribute('src')).toBe(false);
    act(() => observers.at(-1)!.notify(true));
    visibility.set('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    image = host.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/fixture.png');
    act(() => image.dispatchEvent(new Event('error')));
    expect(error).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    visibility.restore();
  }
  expect(observers.every((observer) => observer.disconnect.mock.calls.length > 0)).toBe(true);
});

it('不启用离屏释放时保留原有图片行为', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(h(ShimmerImage, { src: '/fixture.png' })));
    expect(host.querySelector('img')!.getAttribute('src')).toBe('/fixture.png');
  } finally {
    act(() => root.unmount());
  }
});

it('聊天缩图离屏会取消读取，回到视口后才重试，HTTP 缺图只走一次回退', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let visibility = (_visible: boolean) => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        visibility = (isIntersecting) => notify([{ isIntersecting }]);
      }
    },
  );
  let firstSignal: AbortSignal | undefined;
  const fetchImage = vi
    .fn<(src: string, init?: RequestInit) => Promise<Response>>()
    .mockImplementationOnce((_src, init) => {
      firstSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        firstSignal?.addEventListener('abort', () => reject(firstSignal?.reason), { once: true });
      });
    })
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchImage);
  const unavailable = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ShimmerImage, {
          src: '/_media/pic?v=thumb',
          suspendOffscreen: true,
          abortableThumbnail: true,
          onThumbnailError: unavailable,
        }),
      ),
    );
    expect(fetchImage.mock.calls.length).toBe(0);
    await act(async () => visibility(true));
    expect(fetchImage.mock.calls.length).toBe(1);
    await act(async () => visibility(false));
    expect(firstSignal?.aborted).toBe(true);
    expect(unavailable).not.toHaveBeenCalled();
    await act(async () => visibility(true));
    expect(fetchImage.mock.calls.length).toBe(2);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(host.querySelector('img')!.hasAttribute('src')).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('换源与 srcSet 更新隔离旧事件，当前源失败仍可正常回退', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const error = vi.fn();
  const render = (src: string, srcSet?: string) =>
    act(() => root.render(h(ShimmerImage, { src, srcSet, onError: error })));
  try {
    render('/first.png');
    const first = host.querySelector('img')!;
    act(() => first.dispatchEvent(new Event('load')));
    render('/second.png');
    const second = host.querySelector('img')!;
    expect(host.querySelector('.weq-shimmer-block')).not.toBeNull();
    act(() => first.dispatchEvent(new Event('error')));
    expect(error).not.toHaveBeenCalled();
    render('/second.png', '/second-2x.png 2x');
    act(() => second.dispatchEvent(new Event('error')));
    expect(error).not.toHaveBeenCalled();
    act(() => host.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(error).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it('没有 IntersectionObserver 时仍遵守文档可见性和显式尺寸', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const visibility = stubVisibility('hidden');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ShimmerImage, { src: '/fallback.png', suspendOffscreen: true, width: 80, height: 60 }),
      ),
    );
    let image = host.querySelector('img')!;
    expect(image.hasAttribute('src')).toBe(false);
    visibility.set('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    image = host.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/fallback.png');
    Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    act(() => image.dispatchEvent(new Event('load')));
    expect(image.width).toBe(80);
    expect(image.height).toBe(60);
  } finally {
    act(() => root.unmount());
    visibility.restore();
  }
});
