// @vitest-environment node
/**
 * MCP 侧的图片文字识别工具（`ocr_image_text` / `get_ocr_status`）。
 *
 * 这里盯的是**调用者能看到的那个约定**：这次识别到底走了在线接口还是本地离线模型，
 * 以及「在线优先、本地兜底」这套排腿逻辑在四种处境下的行为 —— 在线可用、在线失败、
 * 在线不可用（QQ 离线 / 物料不全）、两条腿都没有。取图与真模型都 mock 掉（真跑推理
 * 要 fork onnxruntime，那是 `ocr_pipeline.test.ts` 与真机的事）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Record0 {
  qqOnline: boolean;
  qqPid?: number;
  guid?: string;
  session?: { a2?: string; d2?: string; d2Key?: string };
}

const mocks = vi.hoisted(() => ({
  record: null as Record0 | null,
  autoAttachQq: true,
  localModel: null as { modelId: string; paths: Record<string, string> } | null,
  /** 识别结果缓存的根目录（每个用例一个临时目录）。 */
  cacheRoot: '',
  recognize: vi.fn(),
  findFile: vi.fn(),
  runLocalOcr: vi.fn(),
  getGroupMessageById: vi.fn(),
  getC2cMessageById: vi.fn(),
  pic: null as unknown,
  /** 平台能力：本机有没有可用的本地识别引擎（null = 有）。 */
  localOcrBlocker: null as string | null,
  prefilterEnabled: true,
  autoDownloadOriginal: false,
  filterModel: null as { modelId: string } | null,
  runFilter: vi.fn(),
  retrieveImage: vi.fn(),
}));

// 只换掉平台能力判定：真模块里的注册表 / 缓存照旧（下面还直接 import 了 OcrResultCache）。
vi.mock('@weq/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/service')>()),
  localOcrBlocker: () => mocks.localOcrBlocker,
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    services: {
      accountConfig: { getRecord: () => mocks.record },
      msgs: {
        getGroupMessageById: mocks.getGroupMessageById,
        getC2cMessageById: mocks.getC2cMessageById,
      },
      profile: {
        getProfileByUin: async (uin: bigint) =>
          uin === 123456n ? { uid: 'u_peer', uin: 123456n, nick: 'Peer' } : null,
      },
      fileSearch: { findFile: mocks.findFile },
      chatImageOcr: { recognize: mocks.recognize },
    },
    bootstrap: {
      userConfig: {
        getSettings: () => ({
          autoAttachQq: mocks.autoAttachQq,
          ocr: {
            prefilterEnabled: mocks.prefilterEnabled,
            autoDownloadOriginal: mocks.autoDownloadOriginal,
          },
        }),
        cacheDir: (category: string) => join(mocks.cacheRoot, category),
      },
    },
  }),
}));

vi.mock('../src/main/ocr/local', () => ({
  resolveLocalOcrModel: () => mocks.localModel,
  runLocalOcr: mocks.runLocalOcr,
  resolveLocalOcrFilterModel: () => mocks.filterModel,
  runLocalOcrFilterFile: mocks.runFilter,
}));
vi.mock('../src/main/media_protocol', () => ({ resolveOcrChatImageFile: mocks.retrieveImage }));

import { AI_TOOLS } from '../src/main/mcp/tools';
import { withToolExecutionOptions } from '../src/main/mcp/account_scope';
import { OcrResultCache } from '@weq/service';

function tool(name: string) {
  const found = AI_TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`没有这个工具：${name}`);
  return found;
}

/** 一次 `ocr_image_text` 调用（参数不经过 zod，默认值由调用方自己给全）。 */
async function ocr(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await tool('ocr_image_text').run({
    engine: 'auto',
    includeBoxes: false,
    ...args,
  })) as Record<string, unknown>;
}

const ocrBlock = (text: string) => ({
  text,
  rect: { x: 1, y: 2, width: 30, height: 10 },
  quad: [],
  parag: '{"Parag":{"ParagNo":1}}',
  field2: 99,
});

const readyRecord: Record0 = {
  qqOnline: true,
  qqPid: 4321,
  guid: 'guid',
  session: { a2: 'a2', d2: 'd2', d2Key: 'd2key' },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cacheRoot = mkdtempSync(join(tmpdir(), 'weq-ocr-mcp-'));
  mocks.record = { ...readyRecord };
  mocks.autoAttachQq = true;
  mocks.localModel = null;
  mocks.localOcrBlocker = null;
  mocks.prefilterEnabled = true;
  mocks.autoDownloadOriginal = false;
  mocks.filterModel = null;
  mocks.runFilter.mockResolvedValue({ ok: true, hasText: false, modelId: 'filter' });
  mocks.retrieveImage.mockResolvedValue({ path: null, variant: 'unknown' });
  mocks.pic = {
    type: 'pic',
    data: {
      fileName: 'a.jpg',
      fileToken: 'token-1',
      imgWidth: 800,
      imgHeight: 600,
      fileSize: 12345,
      subType: 0,
    },
  };
  mocks.getGroupMessageById.mockResolvedValue({ sendTime: 1_700_000_000n, elements: [mocks.pic] });
  mocks.findFile.mockResolvedValue({ source: '/tmp/pic/a.jpg', thumb: null });
  mocks.recognize.mockResolvedValue({
    status: 'succ',
    srcLang: 'zh',
    blocks: [ocrBlock('在线结果')],
    imageWidth: 800,
    imageHeight: 600,
    sessionId: 'sid',
  });
  mocks.runLocalOcr.mockResolvedValue({
    blocks: [ocrBlock('本地结果')],
    imageWidth: 800,
    imageHeight: 600,
    elapsedMs: 1234,
    modelId: 'ppocr-v5-mobile',
  });
});

afterEach(() => {
  if (mocks.cacheRoot) rmSync(mocks.cacheRoot, { recursive: true, force: true });
});

describe('ocr_image_text', () => {
  it('QQ 离线且本机无缓存时仍调用完整取图链路，再使用本地 OCR', async () => {
    mocks.autoDownloadOriginal = true;
    mocks.record = { ...readyRecord, qqOnline: false };
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    mocks.findFile.mockResolvedValue({ source: null, thumb: null });
    mocks.retrieveImage.mockResolvedValueOnce({
      path: '/synthetic/downloaded.png',
      variant: 'downloaded',
    });
    const result = await ocr({ kind: 'group', conv: '123', msgId: '1' });
    expect(result).toMatchObject({ ok: true, source: 'local', text: '本地结果' });
    expect(mocks.retrieveImage).toHaveBeenCalledWith(expect.any(URLSearchParams), true);
    expect(mocks.runLocalOcr).toHaveBeenCalledWith('/synthetic/downloaded.png', mocks.localModel);
    expect(mocks.recognize).not.toHaveBeenCalled();
  });
  it('全局开启时先筛图，无文字不发起在线或本地 OCR', async () => {
    mocks.pic = {
      type: 'pic',
      data: { md5: 'a'.repeat(32), fileName: 'a.jpg', fileToken: 'token' },
    };
    mocks.getGroupMessageById.mockResolvedValue({
      sendTime: 1_700_000_000n,
      elements: [mocks.pic],
    });
    mocks.filterModel = { modelId: 'filter' };
    const result = await ocr({ kind: 'group', conv: '123', msgId: '1' });
    expect(result).toMatchObject({ ok: true, skipped: true, source: 'filter', text: '' });
    expect(mocks.runFilter).toHaveBeenCalledOnce();
    expect(mocks.recognize).not.toHaveBeenCalled();
    expect(mocks.runLocalOcr).not.toHaveBeenCalled();
    const cached = await ocr({ kind: 'group', conv: '123', msgId: '1' });
    expect(cached.skipped).toBe(true);
    expect(mocks.runFilter).toHaveBeenCalledOnce();
  });

  it('全局关闭时绕过筛图和无文字筛图缓存，直接识别', async () => {
    mocks.pic = {
      type: 'pic',
      data: { md5: 'a'.repeat(32), fileName: 'a.jpg', fileToken: 'token' },
    };
    mocks.getGroupMessageById.mockResolvedValue({
      sendTime: 1_700_000_000n,
      elements: [mocks.pic],
    });
    mocks.filterModel = { modelId: 'filter' };
    await ocr({ kind: 'group', conv: '123', msgId: '1' });
    mocks.prefilterEnabled = false;
    expect(await ocr({ kind: 'group', conv: '123', msgId: '1' })).toMatchObject({
      source: 'online',
      text: '在线结果',
    });
    expect(mocks.runFilter).toHaveBeenCalledOnce();
    expect(mocks.recognize).toHaveBeenCalledOnce();
  });

  it.each(['unavailable', 'failed', 'throws'])('筛图 %s 时记录原因并继续 OCR', async (failure) => {
    mocks.filterModel = { modelId: 'filter' };
    if (failure === 'unavailable') mocks.filterModel = null;
    else if (failure === 'throws') mocks.runFilter.mockRejectedValueOnce(new Error('引擎异常'));
    else mocks.runFilter.mockResolvedValueOnce({ ok: false, error: '筛图失败' });
    const result = await ocr({ kind: 'group', conv: '123', msgId: '1' });
    expect(result.source).toBe('online');
    expect(result.notes).toEqual(expect.arrayContaining([expect.stringContaining('继续 OCR')]));
    expect(mocks.recognize).toHaveBeenCalledOnce();
  });

  it('在线可用时走在线，并标出来', async () => {
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(out.ok).toBe(true);
    expect(out.source).toBe('online');
    expect(out.offline).toBe(false);
    expect(out.engine).toContain('在线接口');
    expect(out.text).toBe('在线结果');
    expect(out.srcLang).toBe('zh');
    expect(mocks.runLocalOcr).not.toHaveBeenCalled();
  });

  it('在线失败时回退本地，并说清楚为什么', async () => {
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    mocks.recognize.mockRejectedValue(new Error('服务端已经取不到这张图了'));
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(out.source).toBe('local');
    expect(out.offline).toBe(true);
    expect(out.engine).toContain('本地离线模型');
    expect(out.modelId).toBe('ppocr-v5-mobile');
    expect(out.text).toBe('本地结果');
    const notes = out.notes as string[];
    expect(notes.some((n) => n.includes('在线接口没成'))).toBe(true);
  });

  it('QQ 离线时不碰在线那条腿，notes 里给出原因', async () => {
    mocks.record = { ...readyRecord, qqOnline: false };
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(out.source).toBe('local');
    expect(mocks.recognize).not.toHaveBeenCalled();
    expect((out.notes as string[]).some((n) => n.includes('QQ 未在线'))).toBe(true);
  });

  it('engine=local 时只走本地，哪怕在线可用', async () => {
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456', engine: 'local' });
    expect(out.source).toBe('local');
    expect(mocks.recognize).not.toHaveBeenCalled();
  });

  it('本机路径的图只能走本地模型', async () => {
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    const out = await ocr({ path: '/tmp/shot.png' });
    expect(out.source).toBe('local');
    expect(mocks.runLocalOcr).toHaveBeenCalledWith('/tmp/shot.png', mocks.localModel);
    await expect(ocr({ path: '/tmp/shot.png', engine: 'online' })).rejects.toThrow(/fileToken/);
  });

  it('外部 MCP 与沙箱模式禁止通过 path 读取本机图片，并支持私聊 QQ 号解析', async () => {
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    await expect(
      withToolExecutionOptions({ externalMcp: true }, () => ocr({ path: '/tmp/shot.png' })),
    ).rejects.toThrow('不支持识别本机路径文件');
    await expect(
      withToolExecutionOptions({ permissionMode: 'sandbox' }, () => ocr({ path: '/tmp/shot.png' })),
    ).rejects.toThrow('不支持识别本机路径文件');
    mocks.getC2cMessageById.mockResolvedValueOnce({
      sendTime: 1_700_000_000n,
      elements: [mocks.pic],
    });
    const out = await withToolExecutionOptions({ externalMcp: true }, () =>
      ocr({ kind: 'c2c', conv: '123456', msgId: '789' }),
    );
    expect(mocks.getC2cMessageById).toHaveBeenCalledWith('u_peer', 789n);
    expect(out).toMatchObject({ ok: true, source: 'online', text: '在线结果' });
  });

  it('两条腿都没有时返回 ok=false，而不是抛错', async () => {
    mocks.record = { ...readyRecord, qqOnline: false };
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(out.ok).toBe(false);
    expect(out.source).toBeNull();
    expect(out.notes).toBeTruthy();
    expect(String(out.hint)).toContain('get_ocr_status');
  });

  it('本地腿取不到图时，报的就是那条原因（不是泛泛的一句失败）', async () => {
    mocks.record = { ...readyRecord, qqOnline: false };
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    mocks.findFile.mockResolvedValue({ source: null, thumb: null });
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(out.ok).toBe(false);
    expect(String(out.error)).toContain('本机媒体缓存里没有这张图');
    expect(mocks.runLocalOcr).not.toHaveBeenCalled();
  });

  it('可以带出每段文字的像素坐标框', async () => {
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456', includeBoxes: true });
    const boxes = out.boxes as Array<Record<string, unknown>>;
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toMatchObject({ text: '在线结果', width: 30, confidence: 99 });
  });
});

describe('get_ocr_status', () => {
  it('两条腿都可用时都说 available', async () => {
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };
    const out = (await tool('get_ocr_status').run({})) as Record<string, never>;
    expect(out.online).toEqual({ available: true });
    expect(out.local).toEqual({ available: true, modelId: 'ppocr-v5-mobile' });
  });

  it('缺料 / 缺模型时各带原因', async () => {
    mocks.record = { qqOnline: true, qqPid: 4321, guid: 'guid', session: { a2: 'a2' } };
    const out = (await tool('get_ocr_status').run({})) as Record<string, { available: boolean }>;
    expect(out.online.available).toBe(false);
    expect(out.local.available).toBe(false);
  });

  it('本机没有推理引擎时报的是平台原因，而不是「还没选模型」', async () => {
    // macOS Intel：模型下得再好也没引擎可跑，别把用户指去下载。
    mocks.localOcrBlocker = '当前平台（macOS Intel）没有本地识别引擎：……';
    const out = (await tool('get_ocr_status').run({})) as Record<string, { reason?: string }>;
    expect(out.local.reason).toContain('macOS Intel');
    expect(out.local.reason).not.toContain('还没选本地识别模型');
  });
});

describe('ocr_image_text + 结果缓存', () => {
  /** 把这张图的元素 md5 设成指定值 —— 缓存键就是它。 */
  function setPicMd5(md5: string): void {
    (mocks.pic as { data: Record<string, unknown> }).data.md5 = md5;
  }

  it('本机缓存里已经有这张图 → 直接给结果，两条腿都不跑', async () => {
    const md5 = 'd'.repeat(32);
    setPicMd5(md5);
    const cache = new OcrResultCache(join(mocks.cacheRoot, 'ocr'));
    await cache.putText(md5, 'oidb', {
      text: '缓存里的文字',
      blocks: [ocrBlock('缓存里的文字')],
      frame: { width: 800, height: 600, variant: 'original' },
      lang: 'zh',
    });

    const out = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(out).toMatchObject({
      ok: true,
      cached: true,
      source: 'online',
      text: '缓存里的文字',
      offline: false,
      lineCount: 1,
    });
    expect(String(out.engine)).toContain('本机缓存');
    expect(mocks.recognize).not.toHaveBeenCalled();
    expect(mocks.runLocalOcr).not.toHaveBeenCalled();
  });

  it('本地模型跑完写进缓存：下一次调用直接命中，不再动模型', async () => {
    const md5 = 'e'.repeat(32);
    setPicMd5(md5);
    mocks.record = { ...readyRecord, qqOnline: false };
    mocks.localModel = { modelId: 'ppocr-v5-mobile', paths: {} };

    const first = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(first).toMatchObject({ ok: true, source: 'local', text: '本地结果' });
    expect(first.cached).toBeUndefined();

    const second = await ocr({ kind: 'group', conv: '123', msgId: '456' });
    expect(second).toMatchObject({ ok: true, cached: true, source: 'local', text: '本地结果' });
    expect(mocks.runLocalOcr).toHaveBeenCalledTimes(1);

    const refreshed = await ocr({ kind: 'group', conv: '123', msgId: '456', refresh: true });
    expect(refreshed).toMatchObject({ ok: true, source: 'local', text: '本地结果' });
    expect(refreshed.cached).toBeUndefined();
    expect(mocks.runLocalOcr).toHaveBeenCalledTimes(2);
    expect(mocks.runLocalOcr).toHaveBeenLastCalledWith(
      expect.any(String),
      mocks.localModel,
      undefined,
      true,
    );
  });

  it('engine 明确要某一腿时不拿另一条腿的缓存顶替', async () => {
    const md5 = 'f'.repeat(32);
    setPicMd5(md5);
    const cache = new OcrResultCache(join(mocks.cacheRoot, 'ocr'));
    await cache.putText(md5, 'local:ppocr-v5-mobile', {
      text: '只有本地的那份',
      frame: { width: 800, height: 600, variant: 'original' },
      modelId: 'ppocr-v5-mobile',
    });

    // 明确要在线：本地缓存不作数，照走在线
    const out = await ocr({ kind: 'group', conv: '123', msgId: '456', engine: 'online' });
    expect(out).toMatchObject({ source: 'online', text: '在线结果' });
    expect(out.cached).toBeUndefined();
    expect(mocks.recognize).toHaveBeenCalledTimes(1);
  });
});
