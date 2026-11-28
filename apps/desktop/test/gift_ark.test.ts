// @vitest-environment node
import { buildZip, elementToText } from '@weq/service';
import {
  giftArkDetail,
  giftArkSummary,
  parseArkData,
  resolveGiftArk,
} from '@weq/service/ark-cards';
import { arkClipboardText } from '@weq/service/card-clipboard';
import { describe, expect, it } from 'vitest';
import { decodeGiftAnimation } from '../src/main/gift_animation';
import { previewNodes, previewNodesToText } from '../src/renderer/src/lib/conversationPreview';

describe('QQ 礼物 Ark', () => {
  it('从私聊 Ark 共用礼物文案，保留图片并合并相同的动画地址', () => {
    const url = 'https://tianquan.gtimg.cn/gift/test.zip';
    const raw = JSON.stringify({
      app: 'com.tencent.giftmall.giftark',
      view: 'giftArk',
      meta: {
        giftData: {
          giftName: '花束',
          giftMsg: '祝你开心',
          desc: '花束简介',
          unopenIconUrl: '/aoi/box.png',
          openIconUrl: 'https://tianquan.gtimg.cn/gift/flower.png',
          lottieUrl: url,
          giftZipUrl: url,
        },
      },
    });

    expect(resolveGiftArk(parseArkData(raw))).toEqual({
      kind: 'direct',
      name: '花束',
      message: '祝你开心',
      closed: { image: 'https://qzonestyle.gtimg.cn/aoi/box.png' },
      preview: { image: 'https://tianquan.gtimg.cn/gift/flower.png' },
      animationUrls: [url],
    });
    expect(previewNodesToText(previewNodes({ kind: 'ark', arkData: raw }))).toBe('[礼物] 花束');
    expect(arkClipboardText(raw)).toBe('[礼物]\n花束\n祝你开心');
    expect(elementToText({ type: 'ark', data: { arkData: raw } })).toBe('[礼物] 花束 祝你开心');
  });

  it('识别群礼物的连送和全体成员，拒绝无关卡片以及外部素材地址', () => {
    const meta = {
      giftData: {
        giftName: '星星',
        receiverNick: '应当优先显示全体成员',
        count: '3',
        score: '8',
        giftImg: 'https://example.test/gift.png',
        dataForClient: { GiftType: '1' },
      },
    };
    expect(resolveGiftArk({ app: 'com.tencent.unrelated', meta })).toBeNull();
    const gift = resolveGiftArk({ app: 'com.tencent.qzone.qungift', meta });
    expect(gift).toMatchObject({ kind: 'group', art: { image: undefined }, score: 8 });
    expect(giftArkSummary(gift!)).toBe('[群礼物] 星星 ×3');
    expect(giftArkDetail(gift!)).toBe('送给 全体成员');
  });
});

describe('QQ 礼物动画包', () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOSUAAAAASUVORK5CYII=',
    'base64',
  );
  const manifest = {
    w: 200,
    h: 300,
    fr: 10,
    ip: 0,
    op: 50,
    layers: [],
    assets: [{ id: 'frame', u: 'images/', p: 'frame.png' }],
  };
  const archive = (animation: unknown, frame = png) =>
    buildZip([
      { name: 'data.json', data: Buffer.from(JSON.stringify(animation)) },
      { name: 'images/frame.png', data: frame },
    ]);

  it('将动画内的图片引用替换为包内贴图', () => {
    expect(decodeGiftAnimation(archive(manifest)).assets).toEqual([
      { id: 'frame', u: '', p: `data:image/png;base64,${png.toString('base64')}`, e: 1 },
    ]);
  });

  it('以贴图文件头识别使用 .png 路径的 WebP 帧', () => {
    const webp = Buffer.from('524946461600000057454250565038580a00000010000000ed0200350500', 'hex');
    expect(decodeGiftAnimation(archive(manifest, webp)).assets).toEqual([
      { id: 'frame', u: '', p: `data:image/webp;base64,${webp.toString('base64')}`, e: 1 },
    ]);
  });

  it('拒绝外链贴图和实际播放时长超限的动画', () => {
    expect(() =>
      decodeGiftAnimation(archive({ ...manifest, assets: [{ p: 'https://example.test/a.png' }] })),
    ).toThrow('包内贴图');
    expect(() => decodeGiftAnimation(archive({ ...manifest, op: 500 }))).toThrow('时长超限');
  });
});
