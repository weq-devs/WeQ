import { beforeEach, describe, expect, it, vi } from 'vitest';
import { guildRouter } from '../src/main/ipc/routers/guild';
import { guildSearchCard } from '../src/main/ipc/routers/guild_feed_card';

const fixture = vi.hoisted(() => ({
  search: vi.fn(),
  like: vi.fn(),
  share: vi.fn(),
  record: {
    configId: 'test-source',
    uin: '12345',
    qqOnline: true,
    qqPid: 100,
    loginPskey: { 'pd.qq.com': 'test-pskey' } as Record<string, string>,
  },
}));

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('@weq/service', async () => ({
  ...(await import('../../../packages/service/src/common/operation_error')),
  fetchWebTokens: vi.fn(),
}));
vi.mock('@weqbot/protocol/guild', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weqbot/protocol/guild')>()),
  searchGuildGlobal: fixture.search,
  setGuildPostLiked: fixture.like,
  getGuildPostShareUrl: fixture.share,
}));
vi.mock('../src/main/ipc/trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  return initTRPC.create();
});
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: {},
    bootstrap: { userConfig: { getSettings: () => ({ autoAttachQq: true }) } },
    platform: { native: { ntHelper: {} } },
    services: {
      accountConfig: {
        getRecord: () => fixture.record,
        setLoginPskey: vi.fn(),
        clearLoginPskey: vi.fn(),
      },
    },
  }),
}));

const account = { expectedAccountUin: '12345', expectedAccountConfigId: 'test-source' };
const target = {
  guildId: '591386364031612875',
  feedId: 'B_c0cb016b610402001441152208654972650X60',
  channelId: '693883456',
};
const caller = guildRouter.createCaller({});

beforeEach(() => {
  vi.resetAllMocks();
  fixture.like.mockResolvedValue(undefined);
  fixture.share.mockResolvedValue('https://pd.qq.com/s/short');
});

describe('频道全局搜索', () => {
  it('按关键词和续页游标读取，并把布局树归一成卡片', async () => {
    fixture.search.mockResolvedValue({
      items: [
        {
          layout: {
            template_id: 5,
            data: {
              guild: { guild_id: '591386364031612875', guild_number: 'sample', name: '样本频道' },
              feed: {
                id: 'B_post',
                title: '帖子标题',
                contents: { contents: [{ text_content: { text: '帖子正文' } }] },
                poster: { nick: '冷语枫' },
                image: { url: 'https://channel.qpic.cn/a.png' },
              },
            },
          },
        },
        // 布局里没有任何文字时仍保留可辨识的占位，不抛错。
        { layout: null },
      ],
      next: { keyword: '标题', sessionInfo: 'next-session', extension: 'ext' },
    });
    const page = await caller.search({ ...account, keyword: '  标题  ' });
    expect(fixture.search).toHaveBeenCalledWith(
      { uin: '12345', pskey: 'test-pskey' },
      '标题',
      undefined,
    );
    expect(page.items[0]).toEqual({
      id: 'B_post',
      title: '帖子标题',
      snippet: '帖子正文',
      image: 'https://channel.qpic.cn/a.png',
      author: '冷语枫',
      guildName: '样本频道',
      guildNumber: 'sample',
      guildId: '591386364031612875',
      feedId: 'B_post',
      channelId: '',
    });
    expect(page.items[1]?.title).toBe('');
    expect(page.next).toEqual({ keyword: '标题', sessionInfo: 'next-session', extension: 'ext' });
  });

  it('续页把上一页原样交回协议层，空关键词被拒绝', async () => {
    fixture.search.mockResolvedValue({ items: [], next: null });
    await caller.search({
      ...account,
      keyword: '标题',
      cursor: { keyword: '标题', sessionInfo: 's', extension: '' },
    });
    expect(fixture.search).toHaveBeenLastCalledWith({ uin: '12345', pskey: 'test-pskey' }, '标题', {
      keyword: '标题',
      sessionInfo: 's',
      extension: '',
    });
    await expect(caller.search({ ...account, keyword: '   ' })).rejects.toThrow();
  });
});

describe('帖子互动', () => {
  it('点赞透传帖子定位并回显结果', async () => {
    const result = await caller.like({ ...account, target, liked: true });
    expect(fixture.like).toHaveBeenCalledWith(
      { uin: '12345', pskey: 'test-pskey' },
      {
        guildId: target.guildId,
        feedId: target.feedId,
        channelId: target.channelId,
      },
      true,
    );
    expect(result).toEqual({ feedId: target.feedId, liked: true });
  });

  it('分享返回短链，帖子 ID 必须是安全的 base64 风格串', async () => {
    await expect(caller.share({ ...account, target })).resolves.toEqual({
      url: 'https://pd.qq.com/s/short',
    });
    expect(fixture.share).toHaveBeenCalledWith(
      { uin: '12345', pskey: 'test-pskey' },
      { guildId: target.guildId, feedId: target.feedId, channelId: target.channelId },
    );
    await expect(
      caller.share({ ...account, target: { ...target, feedId: 'bad/id' } }),
    ).rejects.toThrow();
    expect(fixture.share).toHaveBeenCalledTimes(1);
  });

  it('搜索卡片不信任非图片域名，只保留 https 图片', () => {
    const card = guildSearchCard(
      {
        layout: {
          data: {
            title: '标题',
            images: [
              { url: 'https://evil.example/a.png' },
              { url: 'http://channel.qpic.cn/a.png' },
            ],
          },
        },
      },
      0,
    );
    expect(card.title).toBe('标题');
    expect(card.image).toBe('');
  });
});
