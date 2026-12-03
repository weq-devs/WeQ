import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GuildRpcError } from '@weqbot/protocol/guild';
import { guildRouter } from '../src/main/ipc/routers/guild';

const fixture = vi.hoisted(() => ({
  publish: vi.fn(),
  comment: vi.fn(),
  detail: vi.fn(),
  currentUser: vi.fn(),
  members: vi.fn(),
  searchMembers: vi.fn(),
  upload: vi.fn(),
  sign: vi.fn(),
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
  publishGuildPost: fixture.publish,
  createGuildPostComment: fixture.comment,
  getGuildPostDetail: fixture.detail,
  getGuildCurrentUserInfo: fixture.currentUser,
  listGuildMembers: fixture.members,
  searchGuildMembers: fixture.searchMembers,
  uploadGuildImage: fixture.upload,
}));
vi.mock('../src/main/guild_turing', () => ({ signChannelRequest: fixture.sign }));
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
const guildId = '591386364031612875';
const caller = guildRouter.createCaller({});
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const image = {
  taskId: '1000000000000001',
  url: 'https://gchat.qpic.cn/x',
  width: 100,
  height: 80,
};

beforeEach(() => {
  vi.resetAllMocks();
  fixture.currentUser.mockResolvedValue({ tinyId: '42' });
  fixture.detail.mockResolvedValue({ feed: { id: 'B_post' }, loginUser: { id: '42' }, raw: {} });
  fixture.sign.mockResolvedValue('signed-header');
  fixture.upload.mockResolvedValue(image);
});

describe('频道写接口', () => {
  it('发帖用服务端读到的作者 tinyId，并把协议 body 交给签名回调', async () => {
    fixture.publish.mockImplementation(
      async (
        _credential: unknown,
        _draft: unknown,
        options: { sign: (input: { method: string; body: string }) => Promise<string> },
      ) => {
        expect(await options.sign({ method: 'PublishFeed', body: '{"a":1}' })).toBe(
          'signed-header',
        );
        return { id: 'B_new' };
      },
    );

    await expect(
      caller.post({
        ...account,
        guild: guildId,
        channelId: '693883456',
        contents: [{ type: 'text', text: '你好' }],
        images: [image],
        aiDeclaration: true,
      }),
    ).resolves.toEqual({ feedId: 'B_new' });

    expect(fixture.publish).toHaveBeenCalledWith(
      { uin: '12345', pskey: 'test-pskey' },
      expect.objectContaining({
        guildId,
        channelId: '693883456',
        authorTinyId: '42',
        contents: [{ type: 'text', text: '你好' }],
        images: [image],
        aiDeclaration: true,
      }),
      expect.any(Object),
    );
    expect(fixture.sign).toHaveBeenCalledWith('{"a":1}');
  });

  it('评论先取帖子详情，再带签名提交', async () => {
    fixture.comment.mockResolvedValue({ id: 'c_new' });

    await expect(
      caller.comment({
        ...account,
        guildId,
        feedId: 'B_post',
        channelId: '693883456',
        contents: [{ type: 'face', id: '14' }],
        images: [],
      }),
    ).resolves.toEqual({ id: 'c_new' });

    expect(fixture.detail).toHaveBeenCalledWith(
      { uin: '12345', pskey: 'test-pskey' },
      { guildId, feedId: 'B_post', channelId: '693883456' },
    );
    expect(fixture.comment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ loginUser: { id: '42' } }),
      { contents: [{ type: 'face', id: '14' }], images: [] },
      expect.any(Object),
    );
  });

  it('成员列表按关键词走搜索，搜索不可用时回退本地过滤', async () => {
    fixture.members.mockResolvedValue([
      { tinyId: '1', name: '冷语枫', avatarUrl: '', role: 1, type: 1 },
      { tinyId: '2', name: '凡', avatarUrl: '', role: 1, type: 1 },
    ]);
    fixture.searchMembers.mockResolvedValue([
      { tinyId: '3', name: '冷月', avatarUrl: '', role: 1, type: 1 },
    ]);

    const listed = [
      { tinyId: '1', name: '冷语枫', avatarUrl: '', role: 1, type: 1 },
      { tinyId: '2', name: '凡', avatarUrl: '', role: 1, type: 1 },
    ];

    await expect(caller.members({ ...account, guild: guildId })).resolves.toEqual({
      items: listed,
    });
    await expect(caller.members({ ...account, guild: guildId, keyword: '冷' })).resolves.toEqual({
      items: [{ tinyId: '3', name: '冷月', avatarUrl: '', role: 1, type: 1 }],
    });

    fixture.searchMembers.mockRejectedValue(new GuildRpcError('search', 0, 500, ''));
    await expect(caller.members({ ...account, guild: guildId, keyword: '冷' })).resolves.toEqual({
      items: [{ tinyId: '1', name: '冷语枫', avatarUrl: '', role: 1, type: 1 }],
    });
  });

  it('图片上传按魔数拒绝非图片，并把有效 PNG 字节交给协议', async () => {
    await expect(
      caller.uploadImage({
        ...account,
        guild: guildId,
        base64: Buffer.from('not-an-image').toString('base64'),
      }),
    ).rejects.toThrow('图片格式无效');

    await expect(
      caller.uploadImage({ ...account, guild: guildId, base64: png.toString('base64') }),
    ).resolves.toEqual(image);
    expect(fixture.upload).toHaveBeenCalledWith(expect.anything(), guildId, png);
  });
});
