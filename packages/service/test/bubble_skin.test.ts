import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import {
  bubbleConfigMetadata,
  buildLocalBubbleSkin,
  readBubbleFrameInsets,
  readBubbleGeometry,
} from '../src/account/bubble_skin';
import { readSfntFileLineHeightEm, readSfntLineHeightEm } from '../src/common/zip';
import { ninePatch } from './support/nine_patch';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('手机气泡几何', () => {
  it.each([
    // 真实 npTc 几何：149 和 2179288；预期值不从旧切片公式产生。
    [[76, 77], [49, 50], { left: 76, right: 51, top: 49, bottom: 62 }],
    [[63, 65], [55, 57], { left: 63, right: 63, top: 55, bottom: 55 }],
  ] as const)('保留完整 1px / 2px 拉伸区：%j %j', (x, y, slice) => {
    expect(readBubbleGeometry(ninePatch(128, 112, x, y))).toEqual({
      imageSize: { w: 128, h: 112 },
      slice,
    });
  });

  it('配置 zoom_point 分支构造 1px 中段，无效配置回退原图端点', () => {
    const png = ninePatch(128, 112, [63, 65], [55, 57]);
    expect(readBubbleGeometry(png, [64, 56])?.slice).toEqual({
      left: 64,
      right: 63,
      top: 56,
      bottom: 55,
    });
    expect(readBubbleGeometry(png, [128, -1])).toEqual(readBubbleGeometry(png));
  });

  it('拒绝截断、倒序、越界、奇数或多段端点，不用恒等式自证几何', () => {
    const png = ninePatch(128, 112, [63, 65], [55, 57]);
    expect(readBubbleGeometry(png.subarray(0, 60))).toBeNull();
    for (const [x, y] of [
      [
        [65, 63],
        [55, 57],
      ],
      [
        [63, 129],
        [55, 57],
      ],
      [[63], [55]],
      [
        [20, 21, 60, 61],
        [55, 57],
      ],
    ])
      expect(readBubbleGeometry(ninePatch(128, 112, x!, y!))).toBeNull();
  });

  it('解析官方正文色、链接色与配置拉伸点并进入完整 skin', () => {
    const config = bubbleConfigMetadata({
      color: '0xFF112233',
      link_color: '0xFF445566',
      zoom_point: ['63', 55],
    });
    const dir = mkdtempSync(join(tmpdir(), 'weq-bubble-skin-'));
    dirs.push(dir);
    const pngPath = join(dir, 'bubble.png');
    writeFileSync(pngPath, ninePatch(128, 112, [63, 65], [55, 57]));
    expect(buildLocalBubbleSkin({ itemId: 1, pngPath, ...config })).toMatchObject({
      configuredPatch: true,
      textColor: 'rgb(17 34 51)',
      linkColor: 'rgb(68 85 102)',
      slice: { left: 63, right: 64, top: 55, bottom: 56 },
    });
    expect(
      buildLocalBubbleSkin({ itemId: 1, pngPath, zoomPoint: [128, 55] })?.configuredPatch,
    ).toBeUndefined();
    expect(
      bubbleConfigMetadata({ link_color: 'invalid', zoom_point: [-1, 2] }).linkColor,
    ).toBeUndefined();
    expect(bubbleConfigMetadata({ zoom_point: ['', '55'] }).zoomPoint).toBeUndefined();
  });

  it('探测动效前景帧连续不透明边框深度，忽略孤立装饰像素', () => {
    const png = new PNG({ width: 128, height: 112 });
    const fill = (x0: number, x1: number, y: number, alpha = 255) => {
      for (let x = x0; x < x1; x += 1) {
        const idx = (y * 128 + x) * 4;
        png.data[idx] = 255;
        png.data[idx + 1] = 255;
        png.data[idx + 2] = 255;
        png.data[idx + 3] = alpha;
      }
    };
    // 顶部 y=33..38 连续边框 + 底部 y=76..87 连续边框（模拟 2100561）
    for (let y = 33; y <= 38; y += 1) fill(10, 118, y, y === 38 ? 191 : 255);
    for (let y = 76; y <= 87; y += 1) fill(10, 118, y, 255);
    // y=49 仅放一小段局部装饰（覆盖不足 80%），不应抬高顶边深度
    fill(58, 70, 49, 255);
    const buf = PNG.sync.write(png);
    const geometry = {
      imageSize: { w: 128, h: 112 },
      slice: { left: 64, right: 63, top: 59, bottom: 52 },
      configuredPatch: true as const,
    };
    expect(readBubbleFrameInsets(buf, geometry)).toEqual({ top: 39, bottom: 36 });
    expect(readBubbleFrameInsets(buf, { ...geometry, imageSize: { w: 64, h: 56 } })).toBeNull();
  });

  it('读取 SFNT head/hhea 行高比，兼容低行高与无效输入', () => {
    const buildSfnt = (upem: number, asc: number, desc: number, gap: number) => {
      const head = Buffer.alloc(54);
      head.writeUInt16BE(upem, 18);
      const hhea = Buffer.alloc(36);
      hhea.writeInt16BE(asc, 4);
      hhea.writeInt16BE(desc, 6);
      hhea.writeInt16BE(gap, 8);
      const header = Buffer.alloc(12 + 2 * 16);
      header.writeUInt32BE(0x00010000, 0);
      header.writeUInt16BE(2, 4);
      header.write('head', 12, 'latin1');
      header.writeUInt32BE(header.length, 20);
      header.writeUInt32BE(head.length, 24);
      header.write('hhea', 28, 'latin1');
      header.writeUInt32BE(header.length + head.length, 36);
      header.writeUInt32BE(hhea.length, 40);
      return Buffer.concat([header, head, hhea]);
    };
    const low = buildSfnt(256, 227, -45, 0);
    expect(readSfntLineHeightEm(low)).toBe(1.0625);
    expect(readSfntLineHeightEm(buildSfnt(256, 220, -59, 48))).toBe(1.2773);
    expect(readSfntLineHeightEm(Buffer.from('not-a-font'))).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'weq-sfnt-'));
    dirs.push(dir);
    const fontPath = join(dir, 'sample.ttf');
    writeFileSync(fontPath, low);
    expect(readSfntFileLineHeightEm(fontPath)).toBe(1.0625);
    expect(readSfntFileLineHeightEm(join(dir, 'missing.ttf'))).toBeNull();
  });
});
