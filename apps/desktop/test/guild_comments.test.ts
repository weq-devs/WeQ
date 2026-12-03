import { beforeEach, describe, expect, it, vi } from 'vitest';
import { guildRouter } from '../src/main/ipc/routers/guild';
import { guildFeedCard } from '../src/main/ipc/routers/guild_feed_card';

const fixture = vi.hoisted(() => ({
  comments: vi.fn(),
  replies: vi.fn(),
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
  getGuildPostCommentPage: fixture.comments,
  getGuildPostReplyPage: fixture.replies,
}));
vi.mock('../src/main/ipc/trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  return initTRPC.create();
});
vi.mock('../src/main/context/app_context', () => {
  const context = {
    account: {},
    bootstrap: { userConfig: { getSettings: () => ({ autoAttachQq: true }) } },
    platform: { native: { ntHelper: {} } },
    services: {
      accountConfig: {
        getRecord: () => fixture.record,
        setLoginPskey: (tickets: Record<string, string>) => {
          fixture.record.loginPskey = tickets;
        },
        clearLoginPskey: (domain: string) => {
          delete fixture.record.loginPskey[domain];
        },
      },
    },
  };
  return { getAppContext: () => context };
});

const account = { expectedAccountUin: '12345', expectedAccountConfigId: 'test-source' };
const post = { guild: '591386364031612875', feed: 'B_c0cb016b610402001441152208654972650X60' };
const caller = guildRouter.createCaller({});

const comment = {
  id: 'c_root',
  replyCount: 12,
  raw: {
    createTime: '1795006401',
    postUser: { id: '144', nick: '冷语枫', icon: { iconUrl: 'https://thirdqq.qlogo.cn/a' } },
    richContents: {
      contents: [
        { text_content: { text: '你好' } },
        { at_content: { user: { nick: '频道助手' } } },
        { emoji_content: { type: '1', id: '325' } },
      ],
      images: [{ picUrl: 'https://channel.qpic.cn/a/0' }],
      sticker: { custom_face: { origin_image_url: 'https://evil.example/x.png' } },
    },
  },
  replies: [
    {
      id: 'r_one',
      createTime: '1795006500',
      targetUser: { nick: '冷语枫' },
      postUser: { id: '145', nick: '凡' },
      richContents: { contents: [{ text_content: { text: '收到' } }] },
    },
  ],
  nextReplyPage: {
    commentId: 'c_root',
    attachInfo: 'author_order=1',
    previousIds: ['r_one'],
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  fixture.comments.mockResolvedValue({ items: [comment], totalCount: 42, next: null });
  fixture.replies.mockResolvedValue({ items: [], totalCount: 12, next: null });
});

it('评论按前端字段整理，只放行频道 CDN 图片', async () => {
  const result = await caller.comments({ ...account, ...post });
  const [first] = result.items;
  expect(first?.author).toEqual({
    id: '144',
    name: '冷语枫',
    avatarUrl: 'https://thirdqq.qlogo.cn/a',
  });
  expect(first?.time).toBe(1_795_006_401_000);
  // 正文取自 richContents；自定义表情的域名不在白名单，被丢弃。
  expect(first?.content).toEqual([
    { type: 'text', text: '你好' },
    { type: 'mention', text: '@频道助手' },
    { type: 'emoji', id: 325 },
    { type: 'image', url: 'https://channel.qpic.cn/a/0' },
  ]);
  expect(first?.replies[0]?.targetName).toBe('冷语枫');
  expect(first?.nextReply).toEqual({
    commentId: 'c_root',
    attachInfo: 'author_order=1',
    previousIds: ['r_one'],
  });
  expect(result.total).toBe(42);
});

it('回复分页透传游标并保留被回复者昵称', async () => {
  await caller.replies({
    ...account,
    ...post,
    cursor: { commentId: 'c_root', attachInfo: 'author_order=1', previousIds: ['r_one'] },
  });
  expect(fixture.replies).toHaveBeenCalledWith(
    { uin: '12345', pskey: 'test-pskey' },
    { guildId: post.guild, feedId: post.feed },
    {
      guildId: post.guild,
      feedId: post.feed,
      commentId: 'c_root',
      attachInfo: 'author_order=1',
      previousIds: ['r_one'],
    },
  );
});

describe('帖子标题的富文本', () => {
  it('标题对象里的文字、表情和 @ 都按片段交给前端', () => {
    const card = guildFeedCard({
      id: 'B_post',
      title: {
        contents: [
          { text_content: { text: '本周' } },
          { emoji_content: { type: '1', id: '314' } },
          { at_content: { user: { nick: '频道助手' } } },
        ],
      },
      // 正文仍兼容裸数组结构。
      rich_text: { contents: [{ text_content: { text: '正文' } }] },
    });
    expect(card.title).toEqual([
      { type: 'text', text: '本周' },
      { type: 'emoji', id: 314 },
      { type: 'mention', text: '@频道助手' },
    ]);
    expect(card.content).toEqual([{ type: 'text', text: '正文' }]);
  });

  it('标题是纯字符串时退化成单个文字片段', () => {
    const card = guildFeedCard({ id: 'B_post', title: '旧结构标题' });
    expect(card.title).toEqual([{ type: 'text', text: '旧结构标题' }]);
  });
});
