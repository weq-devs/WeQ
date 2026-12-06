// @vitest-environment node
import {
  type AccountConfigService,
  type WebNative,
  fetchAccountVipInfo,
  WebAuthError,
} from '@weq/service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VipBadgeService } from '../src/main/vip_badge';

vi.mock('@weq/service', () => ({
  fetchAccountVipInfo: vi.fn(),
  getLogger: () => ({ child: () => ({ info: vi.fn(), warn: vi.fn() }) }),
  logErrorContext: () => ({}),
  VIP_PSKEY_DOMAIN: 'vip.qq.com',
  WebAuthError: class extends Error {},
}));

const fetchVip = vi.mocked(fetchAccountVipInfo);
const vip = { tier: 'svip', year: false, level: 5, fetchedAt: 1 } as const;

function fixture(seed?: string) {
  let readyPid: number | null = null;
  let notifyReady: (() => void) | undefined;
  const config = {
    getRecord: () => ({
      qqOnline: true,
      qqPid: 42,
      loginPskey: seed ? { 'vip.qq.com': seed } : undefined,
    }),
    clearLoginPskey: vi.fn(() => {
      seed = undefined;
    }),
    setVipInfo: vi.fn(),
  };
  const service = new VipBadgeService(
    '10001',
    {} as unknown as WebNative,
    config as unknown as AccountConfigService,
    () => readyPid,
    (handler) => {
      notifyReady = handler;
      return () => {
        notifyReady = undefined;
      };
    },
    vi.fn(),
  );
  return {
    service,
    config,
    credentialsReady(pid: number) {
      readyPid = pid;
      notifyReady?.();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchVip.mockReset().mockResolvedValue(vip);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('会员徽章后台刷新', () => {
  it('启动时跳过保存的旧进程，当前凭据就绪后立即刷新', async () => {
    const f = fixture();
    f.service.start();
    expect(fetchVip).not.toHaveBeenCalled();

    f.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVip.mock.calls).toEqual([[expect.objectContaining({ pid: 43 })]]);
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip]]);
  });

  it.each([false, true])('离线请求期间收到就绪事件，按票据结果补刷：有效=%s', async (valid) => {
    const f = fixture('saved-seed');
    const offline = Promise.withResolvers<typeof vip>();
    fetchVip.mockReturnValueOnce(offline.promise);
    f.service.start();
    expect(fetchVip).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 0, seedPskey: { 'vip.qq.com': 'saved-seed' } }),
    );

    f.credentialsReady(43);
    expect(fetchVip).toHaveBeenCalledTimes(1);
    if (valid) offline.resolve(vip);
    else offline.reject(new WebAuthError('expired'));
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchVip).toHaveBeenCalledTimes(valid ? 1 : 2);
    if (!valid) {
      expect(f.config.clearLoginPskey.mock.calls).toEqual([['vip.qq.com']]);
      expect(fetchVip).toHaveBeenLastCalledWith(
        expect.objectContaining({ pid: 43, seedPskey: undefined }),
      );
    }
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip]]);
  });

  it('在线刷新期间 QQ 更换进程，只接受新会话的结果', async () => {
    const f = fixture();
    const first = Promise.withResolvers<Awaited<ReturnType<typeof fetchAccountVipInfo>>>();
    fetchVip.mockReturnValueOnce(first.promise);
    f.service.start();
    f.credentialsReady(43);
    f.credentialsReady(44);
    first.resolve({ ...vip, level: 4 });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchVip.mock.calls.map(([options]) => options.pid)).toEqual([43, 44]);
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip]]);
  });
});
