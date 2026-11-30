// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  graphAvatarImage,
  observeGraphAvatarLoads,
} from '../src/renderer/src/components/relationGraph/graphAvatarImages';

class AvatarImage {
  static requests: AvatarImage[] = [];
  complete = false;
  naturalWidth = 0;
  src = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    AvatarImage.requests.push(this);
  }

  finish(ok: boolean) {
    this.complete = true;
    this.naturalWidth = ok ? 100 : 0;
    (ok ? this.onload : this.onerror)?.();
  }

  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }
}

beforeEach(() => {
  AvatarImage.requests = [];
  vi.useFakeTimers();
  vi.stubGlobal('Image', AvatarImage);
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('可见头像分批启动，加载完成后沿用原图，后台只复用已有图片', () => {
  const images = new Map<string, HTMLImageElement>();
  const urls = Array.from({ length: 30 }, (_, i) => `/_media/avatar?uin=${i}&v=big`);
  const frame = () => urls.map((url) => graphAvatarImage(images, url, true));

  frame();
  expect(AvatarImage.requests).toHaveLength(8);
  expect(frame().every((image) => image === null)).toBe(true);
  expect(AvatarImage.requests).toHaveLength(8);

  const first = AvatarImage.requests[0]!;
  first.finish(true);
  expect(first.src).toBe(urls[0]);
  expect(graphAvatarImage(images, urls[0]!, false)).toBe(first);
  expect(graphAvatarImage(images, urls[8]!, false)).toBeNull();
  expect(AvatarImage.requests).toHaveLength(8);
  frame();
  expect(AvatarImage.requests).toHaveLength(9);
  expect(AvatarImage.requests.at(-1)?.src).toBe(urls[8]);
});

it('关掉旧图后仍计入已发出的请求，失败释放额度并唤醒当前图', () => {
  const oldImages = new Map<string, HTMLImageElement>();
  const newImages = new Map<string, HTMLImageElement>();
  const oldDraw = vi.fn();
  const newDraw = vi.fn();
  const closeOld = observeGraphAvatarLoads(oldDraw);
  for (let i = 0; i < 8; i++) graphAvatarImage(oldImages, `/old/${i}`, true);
  closeOld();
  const closeNew = observeGraphAvatarLoads(newDraw);
  try {
    graphAvatarImage(newImages, '/new/0', true);
    expect(AvatarImage.requests).toHaveLength(8);
    AvatarImage.requests[0]?.finish(false);
    expect(oldDraw).not.toHaveBeenCalled();
    expect(newDraw).toHaveBeenCalledOnce();
    graphAvatarImage(newImages, '/new/0', true);
    expect(AvatarImage.requests.at(-1)?.src).toBe('/new/0');
  } finally {
    closeNew();
  }
});

it('超时头像腾出额度，后续头像可以继续加载', () => {
  const images = new Map<string, HTMLImageElement>();
  for (let i = 0; i < 8; i++) graphAvatarImage(images, `/slow/${i}`, true);
  vi.runOnlyPendingTimers();
  expect(AvatarImage.requests.every((image) => !image.src)).toBe(true);
  graphAvatarImage(images, '/slow/8', true);
  expect(AvatarImage.requests.at(-1)?.src).toBe('/slow/8');
});
