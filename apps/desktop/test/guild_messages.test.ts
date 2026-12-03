import { beforeEach, expect, it, vi } from 'vitest';
import { guildRouter } from '../src/main/ipc/routers/guild';

const fixture = vi.hoisted(() => ({
  messages: vi.fn(),
  voice: vi.fn(),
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
  getGuildMessages: fixture.messages,
  getGuildVoiceRoom: fixture.voice,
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

const account = { expectedAccountConfigId: 'test-source', expectedAccountUin: '12345' };
const caller = guildRouter.createCaller({});

const sampleMessage = {
  id: '12',
  seq: '12',
  time: 1_700_000_000_000,
  author: '频道用户',
  avatarUrl: 'https://thirdqq.qlogo.cn/g?b=oidb&k=abc&s=140&t=1',
  memberName: '频道用户',
  senderTinyId: '144115000000000001',
  content: [{ type: 'text' as const, text: '你好' }],
  quote: null,
  visibility: 0,
  system: false,
};

beforeEach(() => {
  vi.resetAllMocks();
  fixture.record.qqOnline = true;
  fixture.messages.mockResolvedValue({ items: [sampleMessage], next: { endSeq: '12' } });
  fixture.voice.mockResolvedValue({
    memberCount: 1,
    userNum: { players: 1, viewers: 0, openMic: 1, queue: 0, showThreshold: 500 },
    members: [
      {
        tinyId: '1',
        name: '在麦成员',
        avatarUrl: '',
        onMic: true,
        micState: 2,
        cameraOn: false,
        screenSharing: false,
        roleIds: [],
      },
    ],
  });
});

it('文字子频道按游标取消息，并原样返回分页信息', async () => {
  const result = await caller.messages({
    ...account,
    guild: 'hellogithub',
    channelId: '659745807',
    cursor: { endSeq: '20' },
  });
  expect(fixture.messages).toHaveBeenCalledWith(
    { uin: account.expectedAccountUin, pskey: 'test-pskey' },
    { guild: 'hellogithub', channelId: '659745807' },
    { endSeq: '20' },
  );
  expect(result.items).toEqual([sampleMessage]);
  expect(result.next).toEqual({ endSeq: '12' });
});

it('语音子频道返回只读成员面板数据', async () => {
  const result = await caller.voice({
    ...account,
    guild: 'DLCEchannel',
    channelId: '693883456',
  });
  expect(fixture.voice).toHaveBeenCalledWith(
    { uin: account.expectedAccountUin, pskey: 'test-pskey' },
    { guild: 'DLCEchannel', channelId: '693883456' },
  );
  expect(result.members[0]?.onMic).toBe(true);
  expect(result.userNum.openMic).toBe(1);
});

it('子频道 ID 必须是数字，拒绝短号', async () => {
  await expect(
    caller.messages({ ...account, guild: 'hellogithub', channelId: 'text' }),
  ).rejects.toThrow();
  expect(fixture.messages).not.toHaveBeenCalled();
});
