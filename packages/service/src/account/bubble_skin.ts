/**
 * 气泡装扮的本地九宫格解析（local-only）。
 *
 * 所有气泡资源一律以 Android `.9.png`（npTc 私有 chunk 存切片几何）为最终产物，
 * 由共享缓存的**唯一一条下载链**（本地离线 bundle zip → 在线 protocol zip）解出来
 * 落盘后，这里负责从磁盘 png 算出渲染参数：
 *
 *  - slice：使用 npTc 成对端点，不假设拉伸区恒为 2px，也不扩大拉伸源。
 *    Android QQ 9.3.85 的配置分支优先用 zoom_point 构造 1px 拉伸区。
 *  - 正文留白独立于图像切片；渲染侧使用手机普通装扮分支，不拿 npTc padding 推比例。
 *  - 文字色：优先 config.json 的权威 color（`0xAARRGGBB`）；没有就用主题正文色
 *    （本地 png 没有 CDN 那套 2×2 填充图可判明暗，从简交给主题色）。
 *
 * 历史上这里还维护过一条「CDN immersive 整图（static-all.png）」的解析链 —— 商城
 * material 直链 / 老式 itemId 拼路径探测 / 左上角切片量 zoom / 2×2 填充判色 /
 * APNG 动效层探测 —— 已整体移除：外链推不出来（新款目录段是服务端 nonce），
 * 而 zip 九宫格路径（bundle / protocol 共用）零依赖就够。渲染与导出只认
 * 本地九宫格 + bubbleframe 帧动画两种形态。
 */

import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { getLogger, logErrorContext } from '../common/logger';
import { pngSize } from '../common/zip';

/** border-image 的四边切片(单位:源图像素)。 */
export interface BubbleSlice {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 仅气泡几何派生号，不触发字体重解或修改产品版本。 */
export const BUBBLE_GEOMETRY_VERSION = 3;

export interface BubbleGeometry {
  slice: BubbleSlice;
  imageSize: { w: number; h: number };
  /** 由 zoom_point 生成，区别于有固有尺寸的 Android NinePatchDrawable。 */
  configuredPatch?: true;
}

/** 底图上下两端完全透明的源像素行数。null 表示没有可用的静态轮廓。 */
export interface BubbleTransparentInsets {
  top: number;
  bottom: number;
}

/** 动效前景帧上下连续不透明边框的源像素深度（画在文字上方，用于保护正文不被遮切）。 */
export interface BubbleFrameInsets {
  top: number;
  bottom: number;
}

export function readBubbleTransparentInsets(png: Buffer): BubbleTransparentInsets | null {
  const size = pngSize(png);
  // 旧缓存预热只解码常规尺寸的非隔行 PNG。隔行解压在解码器里没有输出上限。
  if (
    !size?.w ||
    !size.h ||
    size.w * size.h > 256 * 1024 ||
    png[28] !== 0 ||
    png.length > 512 * 1024
  )
    return null;
  try {
    const { data, width } = PNG.sync.read(png);
    let first = 3;
    let last = data.length - 1;
    while (first <= last && data[first] === 0) first += 4;
    if (first > last) return null;
    while (data[last] === 0) last -= 4;
    const stride = width * 4;
    return { top: Math.floor(first / stride), bottom: Math.floor((data.length - last) / stride) };
  } catch {
    return null;
  }
}

/**
 * 探测动效前景帧（`::after`，`z-index: 1`）上下连续不透明水平边框的源像素深度。
 *
 * 只统计中部 50% 宽度上至少 80% 像素不透明（`alpha >= 128`）的行，命中横贯正文区的
 * 实体边框及白色内边，避免把个别悬浮装饰像素误算成整行留白。
 */
export function readBubbleFrameInsets(
  png: Buffer,
  geometry: BubbleGeometry,
): BubbleFrameInsets | null {
  const size = pngSize(png);
  if (
    !size?.w ||
    !size.h ||
    size.w !== geometry.imageSize.w ||
    size.h !== geometry.imageSize.h ||
    size.w * size.h > 256 * 1024 ||
    png[28] !== 0 ||
    png.length > 512 * 1024
  )
    return null;
  try {
    const { data, width, height } = PNG.sync.read(png);
    const x0 = Math.floor(width / 4);
    const x1 = Math.max(x0 + 1, Math.floor((width * 3) / 4));
    const span = x1 - x0;
    const threshold = Math.ceil(span * 0.8);
    const isSolidRow = (y: number) => {
      let opaque = 0;
      const rowStart = y * width * 4;
      for (let x = x0; x < x1; x += 1) {
        if (data[rowStart + x * 4 + 3]! >= 128) opaque += 1;
      }
      return opaque >= threshold;
    };

    const topLimit = Math.min(geometry.slice.top, Math.floor(height * 0.45));
    let top = 0;
    for (let y = 0; y < topLimit; y += 1) {
      if (isSolidRow(y)) top = y + 1;
    }

    const botStart = Math.max(height - geometry.slice.bottom, Math.ceil(height * 0.55));
    let bottom = 0;
    for (let y = height - 1; y >= botStart; y -= 1) {
      if (isSolidRow(y)) bottom = height - y;
    }

    return top > 0 || bottom > 0 ? { top, bottom } : null;
  } catch {
    return null;
  }
}

export function bubbleConfigMetadata(json: unknown): {
  color?: string;
  linkColor?: string;
  zoomPoint?: [number, number];
} {
  if (!json || typeof json !== 'object') return {};
  const config = json as Record<string, unknown>;
  const color = (value: unknown) =>
    typeof value === 'string' && /^0x[0-9a-f]{8}$/i.test(value) ? value : undefined;
  // 官方 JSON 可用十进制字符串；Android 用 JSONArray.getInt 读取。
  const point = Array.isArray(config.zoom_point) ? config.zoom_point : [];
  const coordinate = (value: unknown) =>
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  const x = coordinate(point[0]);
  const y = coordinate(point[1]);
  return {
    color: color(config.color),
    linkColor: color(config.link_color),
    ...(point.length === 2 &&
    typeof x === 'number' &&
    Number.isSafeInteger(x) &&
    x >= 0 &&
    typeof y === 'number' &&
    Number.isSafeInteger(y) &&
    y >= 0
      ? { zoomPoint: [x, y] }
      : {}),
  };
}

/** 一款气泡渲染所需的全部参数。 */
export interface BubbleSkin extends BubbleGeometry {
  itemId: number;
  transparentInsets?: BubbleTransparentInsets | null;
  frameInsets?: BubbleFrameInsets | null;
  /**
   * 商城里的款名(如「橘子汽水」)。装的时候由调用方从商城条目带进来 —— 商城只有
   * 排行榜和搜索两个查询、没有「按 itemId 查详情」，装的那一刻不记下来就补不回来。
   * 渲染这款气泡本身用不到它，存下来纯粹为了「我的装扮」列表能显示人话。
   */
  name?: string;
  /** 商城的预览图外链。同 {@link name}，给「我的装扮」列表复用商城卡片。 */
  previewUrl?: string;
  /** 气泡内文字色(CSS 颜色串)。来源见 {@link buildLocalBubbleSkin}。 */
  textColor: string;
  /** config.json 的 link_color；未声明时沿用正文色与现有下划线。 */
  linkColor?: string;
  /**
   * 本地九宫格 PNG 的绝对路径。local-only 模型下恒有值 —— 渲染一律走
   * `weq-media://dressbubble?id=`（主进程按 itemId 从共享缓存取文件），不再有
   * CDN 直链分支。
   */
  localFile: string;
  /**
   * 整泡帧动画的帧数(0/undefined = 没有)。每帧是独立的九宫格 PNG
   * (`bubbleframe/0001.9.png`…)，渲染侧生成 CSS `@keyframes` 逐帧切换
   * `border-image-source`(见 msgDecorationStyle.ts / dressSkin.ts)。
   */
  animationFrameCount?: number;
  /** 每帧停留时长(ms)。仅 {@link animationFrameCount} 有值时有意义。 */
  animationFrameTimeMs?: number;
  /** 循环次数,0 视为无限循环。仅 {@link animationFrameCount} 有值时有意义。 */
  animationRepeat?: number;
}

/** 消息首帧使用的静态底图；动画仍走独立资源链。 */
export type MessageBubbleSkin = BubbleSkin & { baseImage?: string };

/** {@link buildLocalBubbleSkin} 的入参 —— 全部来自共享缓存的 zip 下载链。 */
export interface LocalBubbleInput {
  itemId: number;
  /** 已落盘的 .9.png 绝对路径。 */
  pngPath: string;
  /** 权威文字色(`0xAARRGGBB`)，来自 zip 侧 config.json。没给则主题正文色。 */
  color?: string;
  linkColor?: string;
  zoomPoint?: readonly [number, number];
  /** 整泡帧动画(由 config.json 的 animation_sets + other.zip 解出的帧数)。 */
  animation?: { frameCount: number; frameTimeMs: number; repeat: number };
  /** 动效前景首帧路径，用于探测覆盖文字的顶底边框深度。 */
  framePngPath?: string;
}

/**
 * 从本地 .9.png + npTc 几何构建一款气泡的完整渲染参数。
 *
 * 纯本地文件操作,零网络零探测。九宫格不合法返回 null ——
 * 宁可不渲染,也别渲染出一个切错的气泡。
 */
export function buildLocalBubbleSkin(input: LocalBubbleInput): BubbleSkin | null {
  const logger = getLogger().child({ scope: 'bubble-skin' });
  try {
    const png = readFileSync(input.pngPath);
    const geometry = readBubbleGeometry(png, input.zoomPoint);
    if (!geometry) {
      logger.warn('bubble skin: invalid nine-patch geometry', {
        event: 'bubble-skin-bad-slice',
        itemId: input.itemId,
      });
      return null;
    }

    // 文字色:config.json 的权威色优先;没有就从简交给主题正文色(理由见模块头)。
    const textColor = input.color ? argbToCss(input.color) : 'var(--weq-fg-primary, #111111)';
    let frameInsets: BubbleFrameInsets | null = null;
    if (input.animation?.frameCount && input.framePngPath) {
      try {
        frameInsets = readBubbleFrameInsets(readFileSync(input.framePngPath), geometry);
      } catch {
        frameInsets = null;
      }
    }

    return {
      itemId: input.itemId,
      ...geometry,
      transparentInsets: input.animation?.frameCount ? null : readBubbleTransparentInsets(png),
      ...(input.animation?.frameCount ? { frameInsets } : {}),
      textColor,
      ...(input.linkColor ? { linkColor: argbToCss(input.linkColor) } : {}),
      localFile: input.pngPath,
      ...(input.animation?.frameCount
        ? {
            animationFrameCount: input.animation.frameCount,
            animationFrameTimeMs: input.animation.frameTimeMs,
            animationRepeat: input.animation.repeat,
          }
        : {}),
    };
  } catch (e) {
    logger.warn('bubble skin resolve failed', {
      event: 'bubble-skin-resolve-failed',
      itemId: input.itemId,
      ...logErrorContext(e),
    });
    return null;
  }
}

/** 磁盘 npTc 为大端；与 Android 在内存中自建 chunk 的 nativeOrder 不同。 */
export function readBubbleGeometry(
  png: Buffer,
  zoomPoint?: readonly [number, number],
): BubbleGeometry | null {
  const imageSize = pngSize(png);
  if (!imageSize) return null;
  const fromDivs = (x0: number, x1: number, y0: number, y1: number): BubbleGeometry | null => {
    if (
      ![x0, x1, y0, y1].every(Number.isInteger) ||
      x0 < 0 ||
      y0 < 0 ||
      x1 <= x0 ||
      y1 <= y0 ||
      x1 > imageSize.w ||
      y1 > imageSize.h
    )
      return null;
    return {
      imageSize,
      slice: { left: x0, right: imageSize.w - x1, top: y0, bottom: imageSize.h - y1 },
    };
  };
  if (zoomPoint) {
    const geometry = fromDivs(zoomPoint[0], zoomPoint[0] + 1, zoomPoint[1], zoomPoint[1] + 1);
    if (geometry) return { ...geometry, configuredPatch: true };
  }
  let i = 8;
  while (i + 12 <= png.length) {
    const len = png.readUInt32BE(i);
    if (i + 12 + len > png.length) return null;
    const type = png.toString('latin1', i + 4, i + 8);
    if (type === 'npTc') {
      const b = png.subarray(i + 8, i + 8 + len);
      if (b.length < 32) return null;
      const numXDivs = b.readUInt8(1);
      const numYDivs = b.readUInt8(2);
      // 当前 CSS border-image 仅表达单段拉伸；不能把多段端点静默压成一个点。
      if (numXDivs !== 2 || numYDivs !== 2 || b.length < 48 + b[3]! * 4) return null;
      return fromDivs(b.readInt32BE(32), b.readInt32BE(36), b.readInt32BE(40), b.readInt32BE(44));
    }
    if (type === 'IEND') break;
    i += 12 + len;
  }
  return null;
}

/** QQ 的 `0xAARRGGBB` 色串 → CSS。解析不了时回退主题正文色。 */
export function argbToCss(argb: string): string {
  const m = argb.trim().match(/^0x([0-9a-f]{8})$/i);
  if (!m) return 'var(--weq-fg-primary, #111111)';
  const n = Number.parseInt(m[1]!, 16);
  const a = (n >>> 24) & 0xff;
  const r = (n >>> 16) & 0xff;
  const g = (n >>> 8) & 0xff;
  const b = n & 0xff;
  return a === 0xff ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${(a / 255).toFixed(3)})`;
}
