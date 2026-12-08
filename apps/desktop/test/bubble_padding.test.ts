// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  ANDROID_FONT_MIN_LINE_HEIGHT,
  bubbleMetrics,
  fontTextRules,
} from '../src/renderer/src/lib/dressSkin';

describe('手机装扮气泡的内容与图像几何分离', () => {
  it.each([
    { left: 76, right: 51, top: 49, bottom: 62 },
    { left: 63, right: 63, top: 55, bottom: 55 },
    { left: 1, right: 1, top: 1, bottom: 1 },
  ])('正文使用普通装扮分支留白，不随切片改变：%j', (slice) => {
    const metrics = bubbleMetrics(
      { itemId: 1, slice, imageSize: { w: 128, h: 112 }, textColor: '#111', localFile: null },
      true,
    );
    // APK padding.a$b：水平 10+12dp、竖直 8+9dp。
    expect([metrics.topPad, metrics.rightPad, metrics.bottomPad]).toEqual(['17px', '22px', '17px']);
  });

  it('图像仍按 density/2 映射缩放，完整端点独立控制固定区', () => {
    const metrics = bubbleMetrics(
      {
        itemId: 149,
        slice: { left: 76, right: 51, top: 49, bottom: 62 },
        imageSize: { w: 128, h: 112 },
        textColor: '#111',
        localFile: null,
      },
      true,
    );
    expect(metrics.slice).toBe('49 51 62 76 fill');
    expect(metrics.width).toBe('24.5px 25.5px 31px 38px');
    expect(metrics.minWidth).toBe('63.5px');
    expect(metrics.minHeight).toBe('55.5px');
  });
});

it('桌面气泡四边等比绘制，并按横向外扩后的范围量测', () => {
  const metrics = bubbleMetrics(
    {
      itemId: 149,
      slice: { left: 75, right: 51, top: 49, bottom: 62 },
      imageSize: { w: 128, h: 112 },
      textColor: '#111',
      localFile: null,
    },
    false,
  );
  expect(metrics.inlineOutset).toBe(6);
  expect(metrics.width).toBe('16.33px 17px 20.67px 25px');
  expect([metrics.topPad, metrics.rightPad, metrics.bottomPad]).toEqual(['11px', '10px', '11px']);
  expect(metrics.minWidth).toBe('30px');
  expect(metrics.minHeight).toBe('37px');
});

describe('动效前景帧净空与低行高装扮字体', () => {
  it('前景帧边框深于默认留白时抬高上下 padding，静态或薄框气泡不受影响', () => {
    const animated = {
      itemId: 2100561,
      slice: { left: 64, right: 63, top: 59, bottom: 52 },
      imageSize: { w: 128, h: 112 },
      configuredPatch: true as const,
      frameInsets: { top: 39, bottom: 36 },
      animationFrameCount: 24,
      animationFrameTimeMs: 100,
      animationRepeat: 100,
      textColor: 'rgb(75 127 151)',
      localFile: null,
    };
    const desktop = bubbleMetrics(animated, false);
    expect([desktop.topPad, desktop.bottomPad]).toEqual(['13px', '12px']);
    const mobile = bubbleMetrics(animated, true);
    expect([mobile.topPad, mobile.bottomPad]).toEqual(['19.5px', '18px']);

    const shallow = bubbleMetrics({ ...animated, frameInsets: { top: 24, bottom: 24 } }, false);
    expect([shallow.topPad, shallow.bottomPad]).toEqual(['11px', '11px']);

    const staticBubble = bubbleMetrics({ ...animated, animationFrameCount: undefined }, false);
    expect([staticBubble.topPad, staticBubble.bottomPad]).toEqual(['11px', '11px']);
  });

  it('低 hhea 行高字体按 Android 下限保底且不再上拉首行，高行高字体保留原有规则', () => {
    const low = fontTextRules('.msg', 'weq-dress-57103', 1.0625);
    expect(low).toContain(`line-height: ${ANDROID_FONT_MIN_LINE_HEIGHT};`);
    expect(low).not.toContain('margin-block-start');

    const high = fontTextRules('.msg', 'weq-dress-10014', 1.2773);
    expect(high).toContain('line-height: normal;');
    expect(high).toContain('margin-block-start: calc((1em - 1lh) / 2);');

    const unknown = fontTextRules('.msg', 'weq-dress-unknown');
    expect(unknown).toContain('line-height: normal;');
    expect(unknown).toContain('margin-block-start: calc((1em - 1lh) / 2);');
  });
});
