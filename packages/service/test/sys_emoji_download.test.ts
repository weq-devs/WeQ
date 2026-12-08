import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveUnicodeFaceGlyph } from '../src/common/unicodeFaceMap';
import { SysEmojiDownloadService } from '../src/account/sys_emoji_download';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('@weq/network', () => ({
  networkFetch: (...args: unknown[]) => fetchMock(...args),
}));

/** 构造一个单文件无压缩（method=0）的最小有效 ZIP，用于测试解压逻辑。 */
function buildStoredZip(name: string, payload: Buffer): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const local = Buffer.alloc(30 + nameBuf.length + payload.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);
  payload.copy(local, 30 + nameBuf.length);

  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(payload.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length, 16);

  return Buffer.concat([local, central, eocd]);
}

function createService(
  cacheRoot: string,
  lookupOnline?: (
    faceId: number,
  ) => Promise<{ id: string; staticUrl: string; apngUrl: string } | null | undefined>,
) {
  const session = { context: { uin: '10001', dbKey: '' } } as never;
  const platform = {
    ntDbDir: () => null,
    emojiResourceDir: () => null,
    native: { ntHelper: {} },
  } as never;
  return new SysEmojiDownloadService(session, platform, cacheRoot, lookupOnline);
}

describe('SysEmojiDownloadService 在线 0x9155_1 回退', () => {
  let cacheRoot: string;

  beforeEach(() => {
    cacheRoot = mkdtempSync(join(tmpdir(), 'weq-sysemoji-dl-'));
    fetchMock.mockReset();
  });

  afterEach(() => {
    rmSync(cacheRoot, { recursive: true, force: true });
  });

  it('本地目录缺失时按需走在线查询拿到 advUrl 并解压落盘', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const zipBytes = buildStoredZip('434/apng/434.png', pngBytes);
    fetchMock.mockResolvedValue(
      new Response(new Uint8Array(zipBytes), {
        status: 200,
        headers: { 'content-length': String(zipBytes.length) },
      }),
    );
    const lookup = vi.fn(async (faceId: number) => ({
      id: String(faceId),
      staticUrl:
        'https://wa.qq.com/qgif-web-permanent/sysemoji/v1/singleres/434_base_1740541498.zip',
      apngUrl: 'https://wa.qq.com/qgif-web-permanent/sysemoji/v1/singleres/434_adv_1740541499.zip',
    }));
    const svc = createService(cacheRoot, lookup);

    await expect(svc.ensure('434')).resolves.toBe('downloaded');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(434);
    const outPath = join(cacheRoot, '434', 'apng', '434.png');
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath)).toEqual(pngBytes);
    await expect(svc.ensure('434')).resolves.toBe('cached');
  });

  it('服务端返回 OIDB 11000（cfg not found）后写入负缓存，不重复发包', async () => {
    const lookup = vi.fn(async () => {
      throw new Error(
        'OIDB error 11000: get emoji err:type:business, code:11000, msg:id 520 sysemojis cfg not found',
      );
    });
    const svc = createService(cacheRoot, lookup);

    await expect(svc.ensure('520')).resolves.toBe('unavailable');
    await expect(svc.ensure('520')).resolves.toBe('unavailable');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('离线模式跳过查询（返回 undefined）不写负缓存，恢复在线后可正常补全', async () => {
    let online = false;
    const pngBytes = Buffer.from([1, 2, 3, 4]);
    const zipBytes = buildStoredZip('525/apng/525.png', pngBytes);
    fetchMock.mockResolvedValue(new Response(new Uint8Array(zipBytes), { status: 200 }));
    const lookup = vi.fn(async () =>
      online
        ? {
            id: '525',
            staticUrl:
              'https://wa.qq.com/qgif-web-permanent/sysemoji/v1/singleres/525_base_1794304735.zip',
            apngUrl:
              'https://wa.qq.com/qgif-web-permanent/sysemoji/v1/singleres/525_adv_1794304735.zip',
          }
        : undefined,
    );
    const svc = createService(cacheRoot, lookup);

    await expect(svc.ensure('525')).resolves.toBe('unavailable');
    online = true;
    await expect(svc.ensure('525')).resolves.toBe('downloaded');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('Unicode 字符码点不触发系统表情在线查询', async () => {
    const lookup = vi.fn();
    const svc = createService(cacheRoot, lookup);

    await expect(svc.ensure('12951')).resolves.toBe('unavailable');
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('resolveUnicodeFaceGlyph', () => {
  it('emojiType=2 时支持任意合法 Unicode 字符贴表情，emojiType=1 不误判系统表情', () => {
    expect(resolveUnicodeFaceGlyph(12951, 2)).toBe('㊗');
    expect(resolveUnicodeFaceGlyph(127868, 2)).toBe('🍼');
    expect(resolveUnicodeFaceGlyph(9889, 2)).toBe('⚡');
    expect(resolveUnicodeFaceGlyph(128523, 2)).toBe('😋');
    expect(resolveUnicodeFaceGlyph(520, 1)).toBeUndefined();
    expect(resolveUnicodeFaceGlyph(520)).toBeUndefined();
    expect(resolveUnicodeFaceGlyph(12951)).toBe('㊗');
    expect(resolveUnicodeFaceGlyph(128522)).toBe('😊');
    expect(resolveUnicodeFaceGlyph(0xd800, 2)).toBeUndefined();
  });
});
