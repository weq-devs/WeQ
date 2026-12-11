import type { AnimationConfigWithData, AnimationItem } from 'lottie-web';
import { scheduleBackgroundLoad } from './backgroundLoad';

const MAX_RENDERERS = 6;
const MAX_RESOURCES = 64;
const FRAME_SIZE = 512;
const RENDER_SLICE_MS = 2000;
const FRAME_BUDGET_MS = 8;

type Viewer = {
  canvas: HTMLCanvasElement;
  frame: number;
  loop: boolean;
  onLoad(width: number, height: number): void;
  onFrame(frame: number): void;
  onComplete(): void;
  onError(): void;
};

type Subscription = Viewer & {
  context: CanvasRenderingContext2D;
  timestamp?: number;
  drawnFrame?: number;
};

type Clip = {
  src: string;
  viewers: Set<Subscription>;
  controller: AbortController;
  started: boolean;
  ready: boolean;
  readyAt?: number;
  width?: number;
  height?: number;
  canvas?: HTMLCanvasElement;
  animation?: AnimationItem;
  cancelLoad?: () => void;
};

const pools = new WeakMap<Document, ReturnType<typeof createPool>>();
let player: Promise<typeof import('lottie-web/build/player/lottie_light_canvas')> | undefined;

/** 同一资源只展开一份 Lottie，按各消息的独立帧号绘制到轻量画布。 */
export function subscribeFaceLottie(src: string, viewer: Viewer): () => void {
  const document = viewer.canvas.ownerDocument;
  let pool = pools.get(document);
  if (!pool) {
    pool = createPool(document);
    pools.set(document, pool);
  }
  return pool.subscribe(src, viewer);
}

function createPool(document: Document) {
  const window = document.defaultView!;
  const clips = new Map<string, Clip>();
  let active = 0;
  let nextClip = 0;
  let frameRequest: number | undefined;

  const requestFrame = () => {
    if (frameRequest === undefined && [...clips.values()].some((clip) => clip.ready))
      frameRequest = window.requestAnimationFrame(render);
  };

  const dispose = (clip: Clip) => {
    if (clips.get(clip.src) !== clip) return;
    clips.delete(clip.src);
    clip.controller.abort();
    clip.cancelLoad?.();
    clip.animation?.destroy();
    clip.animation = undefined;
    if (clip.canvas) clip.canvas.width = clip.canvas.height = 0;
    clip.canvas = undefined;
    if (clip.started) active--;
    if (!clips.size && frameRequest !== undefined) {
      window.cancelAnimationFrame(frameRequest);
      frameRequest = undefined;
    }
    pump();
  };

  const fail = (clip: Clip) => {
    const viewers = [...clip.viewers];
    clip.viewers.clear();
    dispose(clip);
    for (const viewer of viewers) viewer.onError();
  };

  function render(timestamp: number) {
    frameRequest = undefined;
    let rotations = [...clips.values()].filter((clip) => !clip.started).length;
    const readyClips = [...clips.values()].filter((clip) => clip.ready);
    const started = performance.now();
    let visited = 0;
    while (visited < readyClips.length) {
      const clip = readyClips[nextClip % readyClips.length]!;
      nextClip++;
      visited++;
      const animation = clip.animation;
      if (!clip.ready || !animation || !clip.canvas) continue;
      clip.readyAt ??= timestamp;
      const frames = Math.max(1, animation.totalFrames);
      const groups = new Map<number, Subscription[]>();
      for (const viewer of clip.viewers) {
        const elapsed = viewer.timestamp === undefined ? 0 : timestamp - viewer.timestamp;
        viewer.timestamp = timestamp;
        viewer.frame += (elapsed * animation.frameRate) / 1000;
        if (viewer.loop) viewer.frame %= frames;
        const frame = Math.min(frames - 1, Math.floor(viewer.frame));
        const group = groups.get(frame) ?? [];
        group.push(viewer);
        groups.set(frame, group);
      }
      try {
        for (const [frame, viewers] of groups) {
          if (viewers.some((viewer) => viewer.drawnFrame !== frame)) {
            animation.goToAndStop(frame, true);
            for (const viewer of viewers) {
              if (viewer.drawnFrame === frame) continue;
              const { canvas, context } = viewer;
              context.clearRect(0, 0, canvas.width, canvas.height);
              const scale = Math.min(
                canvas.width / clip.canvas.width,
                canvas.height / clip.canvas.height,
              );
              const width = clip.canvas.width * scale;
              const height = clip.canvas.height * scale;
              context.drawImage(
                clip.canvas,
                (canvas.width - width) / 2,
                (canvas.height - height) / 2,
                width,
                height,
              );
              viewer.drawnFrame = frame;
            }
          }
          for (const viewer of viewers) {
            viewer.onFrame(viewer.frame);
            if (!viewer.loop && viewer.frame >= frames) {
              clip.viewers.delete(viewer);
              viewer.onComplete();
            }
          }
        }
      } catch {
        fail(clip);
      }
      if (!clip.viewers.size) dispose(clip);
      else if (timestamp - clip.readyAt >= RENDER_SLICE_MS && rotations > 0) {
        // 资源种类超过槽位时轮转，循环表情也会给排队资源让出位置。
        clip.animation?.destroy();
        clip.animation = undefined;
        if (clip.canvas) clip.canvas.width = clip.canvas.height = 0;
        clip.canvas = undefined;
        clip.ready = clip.started = false;
        clip.readyAt = undefined;
        for (const viewer of clip.viewers) viewer.timestamp = undefined;
        clips.delete(clip.src);
        clips.set(clip.src, clip);
        active--;
        rotations--;
        pump();
      }
      // 多种重动画轮流绘制，给输入和滚动留出任务间隙，进度仍按真实时间推进。
      if (performance.now() - started >= FRAME_BUDGET_MS) break;
    }
    requestFrame();
  }

  async function load(clip: Clip) {
    const { signal } = clip.controller;
    try {
      player ??= import('lottie-web/build/player/lottie_light_canvas');
      const [{ default: lottie }, response] = await Promise.all([
        player,
        fetch(clip.src, { signal }),
      ]);
      if (!response.ok) throw new Error(`lottie fetch ${response.status}`);
      const text = await response.text();
      if (signal.aborted) return;
      // 解析和初始化逐个让出主线程，沿用输入／滚动优先的后台队列。
      clip.cancelLoad = scheduleBackgroundLoad(() => {
        clip.cancelLoad = undefined;
        if (signal.aborted) return;
        try {
          const data = JSON.parse(text);
          const width = Number(data.w);
          const height = Number(data.h);
          if (!(width > 0 && height > 0 && Number.isFinite(width + height)))
            throw new Error('Invalid Lottie dimensions');
          clip.width = width;
          clip.height = height;
          for (const viewer of clip.viewers) viewer.onLoad(width, height);
          const canvas = document.createElement('canvas');
          const size = Math.min(
            FRAME_SIZE,
            Math.max(
              ...[...clip.viewers].map((viewer) =>
                Math.max(viewer.canvas.width, viewer.canvas.height),
              ),
            ),
          );
          canvas.width = Math.max(1, Math.round((size * width) / Math.max(width, height)));
          canvas.height = Math.max(1, Math.round((size * height) / Math.max(width, height)));
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Canvas 2D unavailable');
          clip.canvas = canvas;
          // Lottie 支持直接传入外部 context，此模式无需 container，声明仍将它列为必填。
          const animation = lottie.loadAnimation({
            renderer: 'canvas',
            autoplay: false,
            loop: false,
            animationData: data as unknown,
            // QQ 的结果片段使用轨道遮罩，需要先建立被引用的图层。
            rendererSettings: { context, dpr: 1 },
          } as AnimationConfigWithData<'canvas'>);
          clip.animation = animation;
          animation.setSubframe(false);
          const ready = () => {
            if (signal.aborted) return;
            clip.ready = true;
            requestFrame();
          };
          animation.addEventListener('DOMLoaded', ready);
          animation.addEventListener('data_failed', () => fail(clip));
          animation.addEventListener('error', () => fail(clip));
          if (animation.isLoaded) ready();
        } catch {
          fail(clip);
        }
      }, 0);
    } catch {
      if (!signal.aborted) fail(clip);
    }
  }

  function pump() {
    for (const clip of clips.values()) {
      if (active >= MAX_RENDERERS) break;
      if (clip.started) continue;
      clip.started = true;
      active++;
      void load(clip);
    }
  }

  return {
    subscribe(src: string, viewer: Viewer) {
      const context = viewer.canvas.getContext('2d');
      if (!context || (!clips.has(src) && clips.size >= MAX_RESOURCES)) {
        viewer.onError();
        return () => {};
      }
      let clip = clips.get(src);
      if (!clip) {
        clip = {
          src,
          viewers: new Set(),
          controller: new AbortController(),
          started: false,
          ready: false,
        };
        clips.set(src, clip);
      }
      const subscription: Subscription = { ...viewer, context };
      clip.viewers.add(subscription);
      if (clip.width && clip.height) subscription.onLoad(clip.width, clip.height);
      const size = Math.min(FRAME_SIZE, Math.max(viewer.canvas.width, viewer.canvas.height));
      if (clip.canvas && clip.animation && size > Math.max(clip.canvas.width, clip.canvas.height)) {
        const scale = size / Math.max(clip.canvas.width, clip.canvas.height);
        clip.animation.resize(
          Math.max(1, Math.round(clip.canvas.width * scale)),
          Math.max(1, Math.round(clip.canvas.height * scale)),
        );
        for (const current of clip.viewers) current.drawnFrame = undefined;
      }
      pump();
      requestFrame();
      return () => {
        clip.viewers.delete(subscription);
        if (!clip.viewers.size) dispose(clip);
      };
    },
  };
}
