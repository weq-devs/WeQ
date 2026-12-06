import { GuildRpcError } from '@weqbot/protocol/guild';
import { beforeEach, expect, it, vi } from 'vitest';
import { guildRouter, setLegacyGuildTicketStore } from '../src/main/ipc/routers/guild';

const fixture = vi.hoisted(() => ({
  getWebTokens: vi.fn(),
  feed: vi.fn(),
  home: vi.fn(),
  legacyRead: vi.fn(),
  legacyDiscard: vi.fn(),
  record: {
    configId: 'test-source',
    uin: '12345',
    qqOnline: true,
    qqPid: 100,
    loginPskey: {} as Record<string, string>,
  },
}));

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('@weq/service', async () => ({
  ...(await import('../../../packages/service/src/common/operation_error')),
}));
vi.mock('@weqbot/protocol/guild', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weqbot/protocol/guild')>()),
  getGuildDynamicPage: fixture.feed,
  getMyGuilds: fixture.home,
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
      webQuery: { getWebTokens: fixture.getWebTokens },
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

const domain = 'pd.qq.com';
const account = { expectedAccountConfigId: 'test-source', expectedAccountUin: '12345' };
const caller = guildRouter.createCaller({});

beforeEach(() => {
  vi.resetAllMocks();
  fixture.record.qqOnline = true;
  fixture.record.qqPid = 100;
  fixture.record.loginPskey = {};
  fixture.feed.mockResolvedValue({ items: [], next: null });
  fixture.home.mockResolvedValue([]);
  fixture.getWebTokens.mockResolvedValue({ pskey: 'fresh-test' });
  setLegacyGuildTicketStore({ read: fixture.legacyRead, discard: fixture.legacyDiscard });
});

it('复用旧 WebView 票据，QQ 进程变化后继续使用', async () => {
  fixture.legacyRead.mockResolvedValue('legacy-test');
  await caller.feed({ ...account, tab: 'hot' });
  fixture.record.qqPid = 200;
  await caller.feed({ ...account, tab: 'latest' });
  expect(fixture.legacyRead).toHaveBeenCalledOnce();
  expect(fixture.feed.mock.calls.map(([credential]) => credential.pskey)).toEqual([
    'legacy-test',
    'legacy-test',
  ]);
  expect(fixture.getWebTokens).not.toHaveBeenCalled();
});

it('SSR 解析失败后，只在 RPC 明确拒绝旧票据时换票', async () => {
  fixture.record.loginPskey[domain] = 'expired-test';
  const malformed = Object.assign(new Error('SSR 缺少频道列表'), { kind: 'decode' });
  fixture.home.mockRejectedValueOnce(malformed).mockRejectedValueOnce(malformed);
  await expect(caller.memberships(account)).rejects.toThrow('SSR 缺少频道列表');
  expect(fixture.getWebTokens).not.toHaveBeenCalled();
  expect(fixture.record.loginPskey[domain]).toBe('expired-test');

  fixture.feed.mockRejectedValueOnce(new GuildRpcError('test', 4003, undefined, 'invalid pskey'));
  await expect(caller.memberships(account)).resolves.toEqual([]);
  expect(fixture.legacyDiscard).toHaveBeenCalledWith(
    account.expectedAccountConfigId,
    'expired-test',
  );
  expect(fixture.getWebTokens).toHaveBeenCalledOnce();
  expect(fixture.home.mock.lastCall?.[0].pskey).toBe('fresh-test');
});

it('QQ 离线时停止频道读取，包括还有缓存票据的情况', async () => {
  fixture.record.qqOnline = false;
  fixture.record.loginPskey[domain] = 'cached-test';
  await expect(caller.feed({ ...account, tab: 'hot' })).rejects.toThrow('QQ 未在线');
  expect(fixture.feed).not.toHaveBeenCalled();
  expect(fixture.getWebTokens).not.toHaveBeenCalled();
});
