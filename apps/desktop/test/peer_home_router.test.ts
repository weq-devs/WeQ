// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HostBridge } from '@weq/service';

/**
 * `dressup.peerHome` 的数据源优先级：
 *  1. SSO 成功 → 直接返回（不再打 SSR，保证毫秒级）；
 *  2. SSO 抛错 → 回退 SSR；
 *  3. SSO 成功但一条装扮都没有 → **不回退**（对方确实没设）。
 */

const state = vi.hoisted(() => ({
  using: vi.fn(),
  friendDress: vi.fn(),
  online: true,
}));

const network = vi.hoisted(() => ({ fetch: vi.fn(async () => ({ ok: true })) }));
vi.mock('@weq/network', () => ({ networkFetch: network.fetch }));

vi.mock('../src/main/context/app_context', () => {
  const services = {
    accountConfig: {
      getRecord: () => ({
        configId: 'synthetic',
        qqOnline: state.online,
        qqPid: state.online ? 123 : undefined,
      }),
    },
    peerDress: { getUsingDress: state.using },
    webQuery: { getFriendDress: state.friendDress },
  };
  return {
    getAppContext: () => ({ services, bootstrap: {} }),
    requireAttachEnabled: () => {},
  };
});

const { dressupRouter } = await import('../src/main/ipc/routers/dressup');

const host = { isPackaged: () => true } as HostBridge;
const call = () => dressupRouter.createCaller({ host });

beforeEach(() => {
  // 必须 reset：上一个用例的 mockResolvedValue 会留在实现里，clear 只清调用记录。
  state.using.mockReset();
  state.friendDress.mockReset();
  state.online = true;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('SSO 成功时不调用 SSR 回退', async () => {
  state.using.mockResolvedValue({
    targetUin: 1914401338,
    items: [
      {
        appId: 15,
        itemId: 160,
        name: '自定义名片',
        key: 'k',
        previewUrl: 'https://cdn.test/card/item/160/preview.png',
      },
    ],
  });

  const snapshot = await call().peerHome({ uin: '1914401338' });

  expect(snapshot.source).toBe('sso');
  expect(snapshot.cardUrl).toBe('https://cdn.test/card/item/160/preview.png');
  expect(snapshot.cardName).toBe('自定义名片');
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('SSO 抛错时回退 SSR', async () => {
  state.using.mockRejectedValue(new Error('QQ account is not online.'));
  state.friendDress.mockResolvedValue({
    targetUin: '1914401338',
    isSvip: true,
    avatarUrl: 'https://cdn.test/avatar.png',
    items: [
      {
        appId: 15,
        itemId: 160,
        name: '自定义名片',
        kind: '名片',
        previewUrl: 'https://cdn.test/card/item/160/preview.png',
      },
    ],
  });

  const snapshot = await call().peerHome({ uin: '1914401338' });

  expect(snapshot.source).toBe('ssr');
  expect(snapshot.isSvip).toBe(true);
  expect(snapshot.avatarUrl).toBe('https://cdn.test/avatar.png');
  expect(state.friendDress).toHaveBeenCalledWith('1914401338');
});

it('SSO 成功但为空时不回退 SSR', async () => {
  state.using.mockResolvedValue({ targetUin: 1914401338, items: [] });

  const snapshot = await call().peerHome({ uin: '1914401338' });

  expect(snapshot).toMatchObject({ cardUrl: '', widgetUrl: '', screenUrl: '', source: 'sso' });
  expect(state.friendDress).not.toHaveBeenCalled();
});

it('SSO 与 SSR 都不可用时给出在线提示', async () => {
  state.using.mockRejectedValue(new Error('offline'));
  state.friendDress.mockResolvedValue(null);

  await expect(call().peerHome({ uin: '1914401338' })).rejects.toThrow(
    '个性主页要拿该账号的 QQ 会员票据',
  );
});
