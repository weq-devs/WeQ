import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PicType, type Element } from '@weq/codec';
import {
  DEFAULT_APP_SETTINGS,
  OcrResultCache,
  ocrCacheFor,
  type NewMessages,
  type OcrModelsConfig,
  type RenderElement,
} from '@weq/service';
import { formatResetValue } from '../src/renderer/src/lib/settingsResetPreview';
import { elementsToAiTextWithOcr, mediaForElement } from '../src/main/mcp/msg_rich';

const mocks = vi.hoisted(() => ({
  session: null as { context: { uin: string } } | null,
  onlineAvailable: false,
  localModel: { modelId: 'ppocr-v5-mobile' } as { modelId: string } | null,
  runLocalOcr: vi.fn(),
  prefilterAutomaticOcr: vi.fn(),
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({ account: mocks.session }),
}));

vi.mock('../src/main/account_resource_exports', () => ({
  albumAccessState: () => ({
    qqOnline: mocks.onlineAvailable,
    attachEnabled: mocks.onlineAvailable,
    hasA2: mocks.onlineAvailable,
    hasD2: mocks.onlineAvailable,
    hasD2Key: mocks.onlineAvailable,
    hasGuid: mocks.onlineAvailable,
  }),
}));

vi.mock('../src/main/ocr/local', () => ({
  resolveLocalOcrModel: () => mocks.localModel,
  runLocalOcr: (...args: unknown[]) => mocks.runLocalOcr(...args),
}));

vi.mock('../src/main/ocr/prefilter', () => ({
  prefilterAutomaticOcr: (...args: unknown[]) => mocks.prefilterAutomaticOcr(...args),
}));

import {
  AutoOcrController,
  extractPicAutoOcrMeta,
  shouldAutoOcrOnReceived,
  shouldRunAutoOcrForCache,
} from '../src/main/ocr/auto_ocr';

const MD5_A = 'a'.repeat(32);
const MD5_B = 'b'.repeat(32);

function picElement(overrides: Partial<Extract<Element, { kind: 'pic' }>> = {}): Element {
  return {
    kind: 'pic',
    fileName: `${MD5_A}.jpg`,
    fileSize: 2048,
    md5Bytes: new Uint8Array(),
    contentHash: new Uint8Array(),
    imgWidth: 1080,
    imgHeight: 720,
    imgType: PicType.JPEG,
    isOriginal: true,
    md5: MD5_A,
    fileToken: 'tok-a',
    uploadTime: 0,
    uploadTimestamp: 0,
    fileTTL: 0,
    thumbnailUrl: '',
    previewUrl: '',
    originalUrl: '',
    summary: [],
    cdnHost: '',
    ...overrides,
  };
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('等待异步 OCR 任务超时');
}

describe('auto_ocr 纯逻辑', () => {
  it('extractPicAutoOcrMeta 正确提取 codec 图片和图片表情元数据', () => {
    const normal = extractPicAutoOcrMeta(picElement(), 'group', 1796740000000);
    expect(normal).toMatchObject({
      key: MD5_A,
      md5: MD5_A,
      fileName: `${MD5_A}.jpg`,
      isSticker: false,
      sendTimeMs: 1796740000000,
      online: { peerType: 'group', fileToken: 'tok-a', width: 1080, height: 720, md5: MD5_A },
    });

    const sticker = extractPicAutoOcrMeta(picElement({ subType: 1 }), 'c2c', 1796740000000);
    expect(sticker?.isSticker).toBe(true);

    expect(
      extractPicAutoOcrMeta({ kind: 'text', textContent: 'hello' } as Element, 'c2c', 1),
    ).toBeNull();
  });

  it('shouldAutoOcrOnReceived 按全局 received 或指定会话生效', () => {
    const base: Pick<OcrModelsConfig, 'autoMode' | 'autoReceivedTargets'> = {
      autoMode: 'off',
      autoReceivedTargets: [
        {
          accountUin: '10001',
          accountConfigId: 'cfg-1',
          kind: 'group',
          id: '90001',
          name: '重点群',
        },
      ],
    };
    expect(shouldAutoOcrOnReceived(base, '10001', 'cfg-1', 'group', '90001')).toBe(true);
    expect(shouldAutoOcrOnReceived(base, '10001', 'cfg-1', 'group', '90002')).toBe(false);
    expect(shouldAutoOcrOnReceived(base, '10002', 'cfg-1', 'group', '90001')).toBe(false);
    expect(
      shouldAutoOcrOnReceived(
        { ...base, autoMode: 'received' },
        '10002',
        'cfg-2',
        'c2c',
        'u_anyone',
      ),
    ).toBe(true);
  });

  it('shouldRunAutoOcrForCache 支持原图覆盖缩略图并阻止降级', () => {
    const thumbHit = {
      source: 'local' as const,
      frame: { width: 320, height: 200, variant: 'thumb' as const },
    };
    const origHit = {
      source: 'local' as const,
      frame: { width: 1280, height: 800, variant: 'original' as const },
    };
    const oidbHit = {
      source: 'oidb' as const,
      frame: { width: 1280, height: 800, variant: 'original' as const },
    };

    expect(shouldRunAutoOcrForCache(null, 'thumb', false, 'local')).toBe(true);
    expect(shouldRunAutoOcrForCache(oidbHit, 'original', true, 'qq')).toBe(false);
    expect(shouldRunAutoOcrForCache(origHit, 'thumb', false, 'local')).toBe(false);
    expect(shouldRunAutoOcrForCache(thumbHit, 'thumb', false, 'local')).toBe(false);
    expect(shouldRunAutoOcrForCache(thumbHit, 'thumb', true, 'qq')).toBe(true);
    expect(shouldRunAutoOcrForCache(thumbHit, 'original', false, 'local')).toBe(true);
  });
});

describe('AutoOcrController 运行链路', () => {
  let cacheDir: string;
  let controller: AutoOcrController;
  let ocrSettings: OcrModelsConfig;

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'weq-auto-ocr-'));
    controller = new AutoOcrController();
    mocks.session = { context: { uin: '10001' } };
    mocks.onlineAvailable = false;
    mocks.localModel = { modelId: 'ppocr-v5-mobile' };
    mocks.runLocalOcr.mockReset();
    mocks.prefilterAutomaticOcr.mockReset().mockResolvedValue({ skip: false, notes: [] });
    ocrSettings = {
      ...DEFAULT_APP_SETTINGS.ocr,
      priority: 'local',
      autoDownloadOriginal: false,
      autoMode: 'off',
      autoIncludeStickers: false,
      autoReceivedTargets: [],
    };
  });

  afterEach(() => {
    controller.dispose();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  function startController(findFile = vi.fn(async () => ({ source: null, thumb: null }))) {
    const services = {
      accountConfig: { getConfigId: () => 'cfg-1' },
      fileSearch: { findFile },
      mediaDownload: { cachedFile: () => null, download: vi.fn(async () => null) },
      chatImageOcr: { recognize: vi.fn() },
    };
    const bootstrap = {
      userConfig: {
        getSettings: () => ({ ocr: ocrSettings }),
        cacheDir: () => cacheDir,
      },
    };
    const platform = {
      picDir: () => null,
      emojiRecvDir: () => null,
    };
    controller.start(mocks.session as never, services as never, bootstrap as never, platform);
    return { findFile };
  }

  it('指定会话收到新消息时把秒时间戳转为毫秒查本地图并写入缓存，且按开关跳过表情', async () => {
    ocrSettings.autoMode = 'off';
    ocrSettings.autoReceivedTargets = [
      {
        accountUin: '10001',
        accountConfigId: 'cfg-1',
        kind: 'group',
        id: '90001',
        name: '重点群',
      },
    ];
    const findFile = vi.fn(async () => ({ source: '/tmp/ori.jpg', thumb: null }));
    mocks.runLocalOcr.mockResolvedValue({
      modelId: 'ppocr-v5-mobile',
      imageWidth: 1080,
      imageHeight: 720,
      elapsedMs: 12,
      blocks: [
        { parag: 0, text: '群公告：周五开会', rect: { x: 0, y: 0, width: 100, height: 20 } },
      ],
    });
    startController(findFile);

    const sendTimeSec = 1796740000n;
    controller.observeNewMessages({
      file: {} as never,
      c2c: [],
      group: [
        {
          targetGroupCode: '90001',
          sendTime: sendTimeSec,
          elements: [picElement({ md5: MD5_A }), picElement({ md5: MD5_B, subType: 1 })],
        } as never,
      ],
    } as NewMessages);

    const cache = ocrCacheFor(cacheDir);
    await waitUntil(async () => (await cache.getText(MD5_A)) !== null);
    expect(findFile).toHaveBeenCalledWith(1796740000000, `${MD5_A}.jpg`, 'pic', MD5_A);
    expect((await cache.getText(MD5_A))?.text).toBe('群公告：周五开会');
    // 未开启「包含图片表情」，sticker 不会触发。
    expect(await cache.getText(MD5_B)).toBeNull();
  });

  it('cached 模式下先识别缩略图，原图到达后覆盖升级', async () => {
    ocrSettings.autoMode = 'cached';
    mocks.runLocalOcr.mockImplementation(async (path: string) => ({
      modelId: 'ppocr-v5-mobile',
      imageWidth: path.includes('Ori') ? 1600 : 400,
      imageHeight: path.includes('Ori') ? 1000 : 250,
      elapsedMs: 10,
      blocks: [
        {
          parag: 0,
          text: path.includes('Ori') ? '清晰原图文字' : '模糊缩略图',
          rect: { x: 0, y: 0, width: 100, height: 20 },
        },
      ],
    }));
    startController();
    const cache = ocrCacheFor(cacheDir);

    controller.observeCachedImage({
      path: `/qq/Pic/2026-12/Thumb/${MD5_A}_720.jpg`,
      variant: 'thumb',
      isSticker: false,
      fileName: `${MD5_A}_720.jpg`,
    });
    await waitUntil(async () => (await cache.getText(MD5_A))?.text === '模糊缩略图');
    expect((await cache.getText(MD5_A))?.frame.variant).toBe('thumb');

    controller.observeCachedImage({
      path: `/qq/Pic/2026-12/Ori/${MD5_A}.jpg`,
      variant: 'original',
      isSticker: false,
      fileName: `${MD5_A}.jpg`,
    });
    await waitUntil(async () => (await cache.getText(MD5_A))?.text === '清晰原图文字');
    expect((await cache.getText(MD5_A))?.frame.variant).toBe('original');
  });

  it('enqueuePreview 仅在非 off 时入队', () => {
    startController();
    const payload = {
      peerType: 'c2c' as const,
      fileToken: 'tok-p',
      width: 800,
      height: 600,
      md5: MD5_A,
    };
    expect(controller.enqueuePreview(payload)).toBe(false);
    ocrSettings.autoMode = 'preview';
    expect(controller.enqueuePreview(payload)).toBe(true);
  });
});

describe('MCP OCR 缓存读取与恢复默认预览', () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'weq-mcp-ocr-'));
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it('elementsToAiTextWithOcr 附带截断摘要，mediaForElement 返回完整文本', async () => {
    const cache = new OcrResultCache(cacheDir);
    const longText = '正文'.repeat(120); // 240 字
    await cache.putText(MD5_A, 'oidb', {
      text: longText,
      frame: { width: 1000, height: 800, variant: 'original' },
    });
    const pic: RenderElement = {
      type: 'pic',
      data: {
        fileName: `${MD5_A}.png`,
        fileSize: 100,
        imgWidth: 1000,
        imgHeight: 800,
        imgType: PicType.PNG,
        isOriginal: true,
        md5: MD5_A,
        fileToken: 'tok',
        uploadTime: 0,
        uploadTimestamp: 0,
        fileTTL: 0,
        thumbnailUrl: '',
        previewUrl: '',
        originalUrl: '',
        summary: [],
        cdnHost: '',
      },
    };
    const preview = await elementsToAiTextWithOcr([pic], cache);
    expect(preview).toContain('| OCR: ');
    expect(preview).toContain('共 240 字');

    const media = await mediaForElement(
      { findFile: async () => ({ source: null, thumb: null }) },
      1796740000,
      pic,
      cache,
    );
    expect(media?.ocrText).toBe(longText);
    expect(media?.ocrSource).toBe('oidb');
    expect(media?.ocrVariant).toBe('original');
  });

  it('formatResetValue 为图片自动 OCR 字段输出中文标签', () => {
    expect(formatResetValue('off', 'ocr-online:autoMode')).toBe('关闭');
    expect(formatResetValue('preview', 'ocr-online:autoMode')).toBe('预览时');
    expect(formatResetValue('cached', 'ocr-online:autoMode')).toBe('缓存时');
    expect(formatResetValue('received', 'ocr-online:autoMode')).toBe('收到时');
    expect(formatResetValue([{ id: '1' }], 'ocr-online:autoReceivedTargets')).toBe(
      '已选择 1 个会话',
    );
    expect(formatResetValue([], 'ocr-online:autoReceivedTargets')).toBe('未选择会话');
  });
});
