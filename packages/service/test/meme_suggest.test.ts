/**
 * `MemeSuggestService` —— 输入框关键词联想梗图（`PicSearchSvr.PullPics`）的回归。
 *
 * 这里不碰真实网络：`@weqbot/protocol` 的 `searchMeme` 被替换成可计数的桩，
 * 覆盖三条约束：
 *   1. 同一关键词并发只发一包，5 分钟内重复调用走缓存；
 *   2. 离线 / 未登录返回 `unavailable`，不抛错、不缓存；
 *   3. 空关键词、超长、控制字符一律直接返回空结果。
 */
import { afterEach, expect, it, vi } from 'vitest';

const searchMeme = vi.fn();
vi.mock('@weqbot/protocol', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weqbot/protocol')>()),
  searchMeme: (...args: unknown[]) => searchMeme(...args),
}));

const { MemeSuggestService } = await import('../src/account/meme_suggest');

const sticker = {
  id: '593d8f38ab679770f84f1008e82e52ff',
  width: 300,
  height: 300,
  url: 'https://wa.qq.com/qgif-web/593d8f38ab679770f84f1008e82e52ff.jpg?sign=a&t=1',
  thumbUrl: 'https://wa.qq.com/qgif-web/thumb/593d8f38ab679770f84f1008e82e52ff.jpg?sign=b&t=1',
  thumbWidth: 300,
  thumbHeight: 300,
  size: 13497,
};

function create(resolvePid: () => number = () => 1234) {
  return new MemeSuggestService({ sendPacket: vi.fn() } as never, resolvePid);
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it('同一关键词并发只发一包，并按关键词缓存 5 分钟', async () => {
  searchMeme.mockResolvedValue({ items: [sticker], requestId: 'req-1' });
  const service = create();

  const [a, b] = await Promise.all([service.search('不明白'), service.search('不明白')]);
  expect(a).toEqual({ unavailable: false, items: [sticker], requestId: 'req-1' });
  expect(b).toBe(a);
  expect(searchMeme).toHaveBeenCalledTimes(1);
  expect(searchMeme).toHaveBeenCalledWith(expect.anything(), 1234, '不明白');

  // 仍然在 TTL 内：不再发包。
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 4 * 60 * 1000);
  await service.search('不明白');
  expect(searchMeme).toHaveBeenCalledTimes(1);

  // 超过 5 分钟：重新发包。
  vi.setSystemTime(Date.now() + 2 * 60 * 1000);
  await service.search('不明白');
  expect(searchMeme).toHaveBeenCalledTimes(2);
});

it('离线时不报错、不缓存', async () => {
  const service = create(() => {
    throw new Error('QQ 未在线');
  });
  const first = await service.search('不明白');
  expect(first).toEqual({ unavailable: true, items: [], requestId: '' });
  expect(searchMeme).not.toHaveBeenCalled();

  // QQ 上线后同一个服务实例立刻可以查。
  searchMeme.mockResolvedValue({ items: [sticker], requestId: 'req-2' });
  const online = new MemeSuggestService({ sendPacket: vi.fn() } as never, () => 42);
  await expect(online.search('不明白')).resolves.toMatchObject({ unavailable: false });
  expect(searchMeme).toHaveBeenCalledWith(expect.anything(), 42, '不明白');
});

it('空关键词 / 超长 / 控制字符直接返回空结果', async () => {
  const service = create();
  for (const keyword of ['   ', 'x'.repeat(65), 'a\nb', 'a\u0000b']) {
    await expect(service.search(keyword)).resolves.toEqual({
      unavailable: false,
      items: [],
      requestId: '',
    });
  }
  expect(searchMeme).not.toHaveBeenCalled();
});

it('缓存只保留最近的关键词（超出上限淘汰最旧）', async () => {
  searchMeme.mockImplementation(async (_nt: unknown, _pid: number, keyword: string) => ({
    items: [sticker],
    requestId: keyword,
  }));
  const service = create();
  for (let index = 0; index < 40; index++) await service.search(`词${index}`);
  expect(searchMeme).toHaveBeenCalledTimes(40);

  // 前 8 个已被淘汰，重新查询会再发一包；最近的关键词仍命中缓存。
  await service.search('词0');
  expect(searchMeme).toHaveBeenCalledTimes(41);
  await service.search('词39');
  expect(searchMeme).toHaveBeenCalledTimes(41);
});
