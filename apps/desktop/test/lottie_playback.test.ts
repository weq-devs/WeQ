import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AnimationConfigWithData, AnimationItem } from 'lottie-web';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FaceEmoji } from '../src/renderer/src/components/FaceEmoji';
import { ScreenWidget } from '../src/renderer/src/components/ChatBackdrop';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';

const player = vi.hoisted(() => ({ loadAnimation: vi.fn() }));
vi.mock('lottie-web/build/player/lottie_light', () => ({ default: player }));
vi.mock('lottie-web/build/player/lottie_light_canvas', () => ({ default: player }));
vi.mock('../src/renderer/src/lib/backgroundLoad', () => ({
  scheduleBackgroundLoad(run: () => void) {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) run();
    });
    return () => {
      cancelled = true;
    };
  },
}));

type TestAnimation = {
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  complete(): void;
  frame: SVGSVGElement | HTMLCanvasElement;
  goToAndStop: ReturnType<typeof vi.fn>;
  playing: boolean;
};
const animations: TestAnimation[] = [];
const observers: Array<{ target?: Element; notify(near: boolean): void; disconnect: () => void }> =
  [];
let root: Root;
let node: HTMLDivElement;
let documentHidden = false;
let visibilityDescriptor: PropertyDescriptor | undefined;
let initiallyNear = true;
let timestamp = 0;
let nextFrame = 0;
const frames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  documentHidden = false;
  initiallyNear = true;
  timestamp = 0;
  frames.clear();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    return {
      canvas: this,
      clearRect: vi.fn(),
      drawImage: vi.fn((source: HTMLCanvasElement) => {
        this.dataset.frame = source.dataset.frame;
      }),
    } as unknown as CanvasRenderingContext2D;
  });
  visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (documentHidden ? 'hidden' : 'visible'),
  });
  animations.length = 0;
  observers.length = 0;
  player.loadAnimation
    .mockReset()
    .mockImplementation((config: AnimationConfigWithData<'svg' | 'canvas'>) => {
      const listeners = new Map<string, Set<() => void>>();
      const frame =
        config.renderer === 'canvas'
          ? (config.rendererSettings as { context: CanvasRenderingContext2D }).context.canvas
          : document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      config.container?.appendChild(frame);
      const animation: TestAnimation = {
        playing: config.autoplay !== false,
        frame,
        goToAndStop: vi.fn((value: number) => {
          frame.dataset.frame = String(value);
        }),
        play: vi.fn(() => {
          animation.playing = true;
        }),
        pause: vi.fn(() => {
          animation.playing = false;
        }),
        destroy: vi.fn(() => {
          animation.playing = false;
          frame.remove();
          listeners.clear();
        }),
        complete() {
          animation.pause();
          for (const listener of [...(listeners.get('complete') ?? [])]) listener();
        },
      };
      animations.push(animation);
      return {
        ...animation,
        isLoaded: true,
        currentFrame: 0,
        goToAndPlay: animation.play,
        totalFrames: 120,
        frameRate: 60,
        setSubframe: vi.fn(),
        addEventListener(event: string, callback: () => void) {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)!.add(callback);
        },
        removeEventListener(event: string, callback: () => void) {
          listeners.get(event)?.delete(callback);
        },
      } as unknown as AnimationItem;
    });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({}),
      text: async () => '{"w":512,"h":512}',
    }),
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      target?: Element;
      disconnect = vi.fn();
      constructor(private callback: IntersectionObserverCallback) {
        observers.push(this);
      }
      observe(target: Element) {
        this.target = target;
        this.notify(initiallyNear);
      }
      notify(near: boolean) {
        this.callback(
          [{ target: this.target, isIntersecting: near } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
    },
  );
  node = document.createElement('div');
  document.body.appendChild(node);
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  if (visibilityDescriptor)
    Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
  else Reflect.deleteProperty(document, 'visibilityState');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const face = (active = true, faceId = 358, innerId?: string) =>
  h(TabActivity, { active }, h(FaceEmoji, { element: { faceId, innerId }, animated: true }));

it('将彩蛋叠在聊天消息区前方并在播完后移除覆盖层', async () => {
  const layers = [
    { ind: 73, ty: 4 },
    { ind: 89, ty: 4 },
    { ind: 17, ty: 0 },
  ];
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    text: async () => JSON.stringify({ w: 550, h: 550, layers }),
  } as Response);

  await act(async () =>
    root.render(
      h(
        'div',
        { className: 'chat-pane' },
        h(
          'div',
          { className: 'message-scroll' },
          h(FaceEmoji, {
            element: { faceId: 534, surpriseId: new TextEncoder().encode('100') },
            size: 135,
            maxWidth: 256,
          }),
        ),
      ),
    ),
  );

  const overlay = node.querySelector('.chat-pane > .face-surprise-overlay-chat');
  expect(overlay?.querySelector('svg')).toBe(animations[0]?.frame);
  expect(node.querySelector('.message-scroll .face-surprise img')).not.toBeNull();
  expect(player.loadAnimation.mock.calls[0]?.[0].animationData.layers).toEqual([
    { ...layers[0], hd: true },
    { ...layers[1], hd: true },
    layers[2],
  ]);
  expect(animations[0]?.play).toHaveBeenCalledOnce();

  await act(async () => animations[0]?.complete());
  expect(node.querySelector('.face-surprise-overlay-chat')).toBeNull();
  expect(node.querySelector('.message-scroll .face-surprise img')).not.toBeNull();
  expect(animations[0]?.destroy).toHaveBeenCalledOnce();
});

async function visibility(hidden: boolean) {
  documentHidden = hidden;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
}

it.each([
  [0, '[惊讶]'],
  [14, '[微笑]'],
  [54, '[闪电]'],
  [324, '[吃糖]'],
])('回读恢复表情 %i 时重新加载图片，并用目录补齐名称', async (faceId, label) => {
  await act(async () => root.render(h(FaceEmoji, { element: { faceId: NaN, subType: 1 } })));
  const badImage = node.querySelector('img')!;
  await act(async () => badImage.dispatchEvent(new Event('error')));
  expect(node.querySelector('img')).toBeNull();

  await act(async () =>
    root.render(h(FaceEmoji, { element: { faceId, faceText: `[表情${faceId}]`, subType: 1 } })),
  );
  const recovered = node.querySelector('img');
  expect(recovered?.getAttribute('src')).toContain(`/${faceId}/apng/${faceId}.png`);
  expect(recovered?.getAttribute('aria-label')).toBe(label);
});

async function tick(elapsed = 0) {
  timestamp += elapsed;
  const callbacks = [...frames.values()];
  frames.clear();
  await act(async () => {
    for (const callback of callbacks) callback(timestamp);
  });
}

async function finishClip() {
  await tick();
  await tick(2001);
}

it.each([undefined, '2'])('普通与变体超级表情持续循环，innerId=%s', async (innerId) => {
  await act(async () => root.render(face(true, 534, innerId)));
  if (innerId) await finishClip();
  await tick();
  const animation = animations.at(-1)!;
  const canvas = node.querySelector('canvas')!;
  await tick(2100);
  expect(canvas.dataset.frame).toBe('6');
  await tick(2100);
  expect(canvas.dataset.frame).toBe('12');
  expect(animation.destroy).not.toHaveBeenCalled();
  await act(async () => observers[0]!.notify(false));
  await act(async () => observers[0]!.notify(true));
  await tick();
  expect(canvas.dataset.frame).toBe('12');
  await tick(200);
  expect(canvas.dataset.frame).toBe('24');
});

it('横向超级表情按原始比例展开，同资源后到消息也获得尺寸', async () => {
  vi.mocked(fetch).mockResolvedValue({
    ok: true,
    text: async () => '{"w":512,"h":245}',
  } as Response);
  const renderFaces = (count: number) =>
    h(
      'div',
      null,
      Array.from({ length: count }, (_, key) =>
        h(FaceEmoji, {
          key,
          element: { faceId: 534 },
          animated: true,
          size: 135,
          maxWidth: 256,
        }),
      ),
    );
  await act(async () => root.render(renderFaces(1)));
  await tick();
  expect((animations[0]!.frame as HTMLCanvasElement).width).toBe(256);
  expect((animations[0]!.frame as HTMLCanvasElement).height).toBe(123);
  await act(async () => root.render(renderFaces(2)));
  await tick();
  const canvases = [...node.querySelectorAll('canvas')];
  expect(canvases).toHaveLength(2);
  for (const canvas of canvases) {
    expect(canvas.width).toBe(256);
    expect(canvas.height).toBe(123);
    expect(Number.parseFloat(canvas.parentElement!.style.aspectRatio)).toBeCloseTo(512 / 245);
    expect(canvas.parentElement!.style.maxWidth).toBe('100%');
    expect(canvas.dataset.frame).toBe('0');
  }
  expect(animations).toHaveLength(1);
});

it('首次离屏不取 JSON，可见才展开，离屏释放并保留像素与进度', async () => {
  initiallyNear = false;
  await act(async () => root.render(face()));
  expect(fetch).not.toHaveBeenCalled();
  expect(animations).toHaveLength(0);
  await act(async () => observers[0]!.notify(true));
  await tick();
  await tick(100);
  const canvas = node.querySelector('canvas')!;
  expect(canvas.dataset.frame).toBe('6');
  await act(async () => observers[0]!.notify(false));
  expect(animations[0]!.destroy).toHaveBeenCalledTimes(1);
  expect(node.contains(canvas)).toBe(true);
  expect(canvas.dataset.frame).toBe('6');
  await act(async () => observers[0]!.notify(true));
  await tick();
  expect(canvas.dataset.frame).toBe('6');
  expect(animations).toHaveLength(2);
  await visibility(true);
  expect(animations[1]!.destroy).toHaveBeenCalledTimes(1);
  await visibility(false);
  await tick();
  expect(canvas.dataset.frame).toBe('6');
});

it('22 条相同动画共用一份资源与播放器，最后一个订阅离开才销毁', async () => {
  const renderFaces = (count: number) =>
    h(
      'div',
      null,
      Array.from({ length: count }, (_, key) =>
        h(FaceEmoji, { key, element: { faceId: 534 }, animated: true }),
      ),
    );
  await act(async () => root.render(renderFaces(22)));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(player.loadAnimation).toHaveBeenCalledTimes(1);
  expect(node.querySelectorAll('canvas')).toHaveLength(22);
  expect(animations[0]!.goToAndStop).toHaveBeenCalledTimes(1);
  await act(async () => root.render(renderFaces(1)));
  expect(animations[0]!.destroy).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(animations[0]!.destroy).toHaveBeenCalledTimes(1);
  expect(frames.size).toBe(0);
});

it('共享同一资源的后到消息从自己的首帧开始', async () => {
  const renderFaces = (second: boolean) =>
    h(
      'div',
      null,
      h(FaceEmoji, { key: 'first', element: { faceId: 534 }, animated: true }),
      second && h(FaceEmoji, { key: 'second', element: { faceId: 534 }, animated: true }),
    );
  await act(async () => root.render(renderFaces(false)));
  await tick();
  await tick(500);
  await act(async () => root.render(renderFaces(true)));
  await tick();
  const canvases = node.querySelectorAll('canvas');
  expect(canvases[0]!.dataset.frame).toBe('30');
  expect(canvases[1]!.dataset.frame).toBe('0');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(animations).toHaveLength(1);
});

it('共享加载保留剩余订阅，最后一条消息卸载才中止请求', async () => {
  let resolve!: (response: { ok: boolean; text(): Promise<string> }) => void;
  vi.mocked(fetch).mockImplementationOnce(
    () => new Promise((done) => (resolve = done)) as Promise<Response>,
  );
  const renderFaces = (count: number) =>
    h(
      'div',
      null,
      Array.from({ length: count }, (_, key) =>
        h(FaceEmoji, { key, element: { faceId: 534 }, animated: true }),
      ),
    );
  await act(async () => root.render(renderFaces(2)));
  const signal = vi.mocked(fetch).mock.calls[0]![1]?.signal;
  await act(async () => root.render(renderFaces(1)));
  expect(signal?.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve({ ok: true, text: async () => '{}' }));
  expect(player.loadAnimation).not.toHaveBeenCalled();
});

it('共享资源解析失败时所有消息回退，资源槽位可供新表情使用', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, text: async () => '{' } as Response);
  await act(async () =>
    root.render(
      h(
        'div',
        null,
        h(FaceEmoji, { element: { faceId: 534 }, animated: true }),
        h(FaceEmoji, { element: { faceId: 534 }, animated: true }),
      ),
    ),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(node.querySelectorAll('img')).toHaveLength(2);
  expect(player.loadAnimation).not.toHaveBeenCalled();
  expect(frames.size).toBe(0);
  await act(async () => root.render(face()));
  await tick();
  expect(animations).toHaveLength(1);
  expect(node.querySelector('canvas')?.dataset.frame).toBe('0');
});

it.each([114, 358, 359])('交互表情 %i 播放前奏与结果，末帧保留并释放播放器', async (faceId) => {
  await act(async () => root.render(face(true, faceId, '2')));
  expect(animations).toHaveLength(1);
  await finishClip();
  expect(animations).toHaveLength(2);
  expect(animations[0]!.destroy).toHaveBeenCalledTimes(1);
  const total = faceId === 359 ? 3 : 2;
  if (faceId === 359) await finishClip();
  expect(animations).toHaveLength(total);
  await finishClip();
  expect(animations[total - 1]!.destroy).toHaveBeenCalledTimes(1);
  const canvas = node.querySelector('canvas')!;
  expect(canvas.dataset.frame).toBe('119');
  await act(async () => observers[0]!.notify(false));
  await act(async () => observers[0]!.notify(true));
  await visibility(true);
  await visibility(false);
  expect(animations).toHaveLength(total);
  expect(canvas.dataset.frame).toBe('119');
  expect(frames.size).toBe(0);
});

it('资源到达前离屏中止请求，迟到响应释放后不展开', async () => {
  let resolve!: (response: { ok: boolean; text(): Promise<string> }) => void;
  vi.mocked(fetch).mockImplementationOnce(
    () => new Promise((done) => (resolve = done)) as Promise<Response>,
  );
  await act(async () => root.render(face()));
  const signal = vi.mocked(fetch).mock.calls[0]![1]?.signal;
  await act(async () => observers[0]!.notify(false));
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve({ ok: true, text: async () => '{}' }));
  expect(animations).toHaveLength(0);
  await act(async () => observers[0]!.notify(true));
  expect(animations).toHaveLength(1);
});

it('缺失动画回退图片，换表情重新加载', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error('合成资源不存在'));
  await act(async () => root.render(face()));
  expect(node.querySelector('.face-emoji-lottie')).toBeNull();
  expect(node.querySelector('img')?.getAttribute('src')).toContain('358.png');
  expect(observers[0]!.disconnect).toHaveBeenCalledTimes(1);
  await act(async () => root.render(face(true, 360)));
  await tick();
  expect(animations).toHaveLength(1);
  expect(observers).toHaveLength(2);
  expect(node.querySelector('canvas')?.dataset.frame).toBe('0');
});

it('没有 IntersectionObserver 仍可播放，隐藏标签和卸载释放资源', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  await act(async () => root.render(face()));
  await tick();
  expect(node.querySelector('canvas')?.dataset.frame).toBe('0');
  await act(async () => root.render(face(false)));
  expect(animations[0]!.destroy).toHaveBeenCalledTimes(1);
  await act(async () => root.render(face()));
  expect(animations).toHaveLength(2);
  await act(async () => root.render(null));
  expect(animations[1]!.destroy).toHaveBeenCalledTimes(1);
  expect(frames.size).toBe(0);
});

it('换表情和卸载中止旧请求，迟到结果不创建播放器', async () => {
  let resolve!: (response: { ok: boolean; text(): Promise<string> }) => void;
  vi.mocked(fetch).mockImplementationOnce(
    () => new Promise((done) => (resolve = done)) as Promise<Response>,
  );
  await act(async () => root.render(face()));
  const signal = vi.mocked(fetch).mock.calls[0]![1]?.signal;
  await act(async () => root.render(face(true, 360)));
  expect(signal?.aborted).toBe(true);
  expect(animations).toHaveLength(1);
  await act(async () => resolve({ ok: true, text: async () => '{}' }));
  expect(animations).toHaveLength(1);
  const nextSignal = vi.mocked(fetch).mock.calls[1]![1]?.signal;
  await act(async () => root.render(null));
  expect(nextSignal?.aborted).toBe(true);
  expect(animations[0]!.destroy).toHaveBeenCalledTimes(1);
});

it('不同资源最多同时展开六份，循环动画轮转给排队资源', async () => {
  await act(async () =>
    root.render(
      h(
        'div',
        null,
        Array.from({ length: 8 }, (_, key) =>
          h(FaceEmoji, { key, element: { faceId: 600 + key }, animated: true }),
        ),
      ),
    ),
  );
  expect(fetch).toHaveBeenCalledTimes(6);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(animations).toHaveLength(6);
  await tick();
  await tick(2001);
  expect(fetch).toHaveBeenCalledTimes(8);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(animations.filter((animation) => animation.destroy.mock.calls.length === 0)).toHaveLength(
    6,
  );
  await tick();
  expect(
    [...node.querySelectorAll('canvas')].every((canvas) => canvas.dataset.frame !== undefined),
  ).toBe(true);
  await act(async () => root.render(null));
  expect(animations.every((animation) => animation.destroy.mock.calls.length === 1)).toBe(true);
});

it('重动画用完绘制预算后让出，下一帧轮到后续资源', async () => {
  await act(async () =>
    root.render(
      h(
        'div',
        null,
        Array.from({ length: 3 }, (_, key) =>
          h(FaceEmoji, { key, element: { faceId: 534 + key }, animated: true }),
        ),
      ),
    ),
  );
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => {
    clock += 10;
    return clock;
  });
  await tick();
  expect(
    animations.filter((animation) => animation.goToAndStop.mock.calls.length > 0),
  ).toHaveLength(1);
  await tick();
  await tick();
  expect(animations.every((animation) => animation.goToAndStop.mock.calls.length === 1)).toBe(true);
});

it('浮屏挂件同样只暂停而不销毁重建，卸载中止资源并释放观察器', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        Object.defineProperties(target, {
          clientWidth: { value: 720 },
          clientHeight: { value: 1280 },
        });
        this.callback([], this as unknown as ResizeObserver);
      }
      disconnect() {}
    },
  );
  await act(async () => root.render(h(ScreenWidget, { widgetId: '1' })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 70)));
  expect(animations).toHaveLength(1);
  const animation = animations[0]!;
  await act(async () => observers[0]!.notify(false));
  expect(animation.playing).toBe(false);
  expect(node.contains(animation.frame)).toBe(true);
  await act(async () => observers[0]!.notify(true));
  expect(animation.playing).toBe(true);
  expect(player.loadAnimation).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  const signal = vi.mocked(fetch).mock.calls[0]![1]?.signal;
  await act(async () => root.render(null));
  expect(signal?.aborted).toBe(true);
  expect(animation.destroy).toHaveBeenCalledTimes(1);
  expect(observers[0]!.disconnect).toHaveBeenCalledTimes(1);
});
