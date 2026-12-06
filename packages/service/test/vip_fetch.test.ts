/** Offline tests for the VIP badge's seeded and live OIDB p_skey sources. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAccountVipInfo } from '../src/account/vip';
import { WebAuthError } from '../src/account/web/credential';
import type { WebNative } from '../src/account/web/credential';

const DATA = { isVip: true, isSvip: true, isBvip: false, vipLevel: 5 };

function okResponse() {
  return new Response(JSON.stringify({ code: 0, data: DATA }));
}

function authFailure() {
  return new Response(JSON.stringify({ code: -3000, message: 'expired' }));
}

function native(
  oidb = vi.fn(async () => ({
    success: true,
    msg: 'ok',
    skey: '',
    pskey: 'live-p',
    cookie: '',
  })),
): WebNative {
  return {
    ptFetchOidbPskey: oidb,
    ptFetchWebSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 's', cookie: '' })),
    ptFetchClientKey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      clientKey: 'ck',
      keyIndex: '1',
      ttlSeconds: 1800,
    })),
    probePtLoginPort: vi.fn(() => ({ success: true, msg: 'ok', port: 4301 })),
    ptFetchSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 'pt-s' })),
    ptFetchPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'pt-s',
      pskey: 'pt-p',
      cookie: '',
    })),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('VIP info Web ticket resolution', () => {
  it('stops before native and network work when the account runtime is disabled', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const nt = native();
    const invalidated = vi.fn();
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        seedPskey: { 'vip.qq.com': 'seed' },
        onSeedInvalidated: invalidated,
        beforeRequest: () => {
          throw new Error('runtime disabled');
        },
      }),
    ).rejects.toThrow('runtime disabled');
    expect(fetch).not.toHaveBeenCalled();
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
    expect(invalidated).not.toHaveBeenCalled();
  });

  it('checks the runtime again after the native OIDB request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    let allowed = true;
    const nt = native(
      vi.fn(async () => {
        allowed = false;
        return { success: true, msg: 'ok', skey: '', pskey: 'late-p', cookie: '' };
      }),
    );
    await expect(
      fetchAccountVipInfo({
        nt,
        uin: '10001',
        pid: 4242,
        beforeRequest: () => {
          if (!allowed) throw new Error('runtime changed');
        },
      }),
    ).rejects.toThrow('runtime changed');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses an offline login-seeded p_skey without native calls', async () => {
    vi.stubGlobal('fetch', async () => okResponse());
    const nt = native();
    const info = await fetchAccountVipInfo({
      nt,
      uin: '10001',
      pid: 0,
      seedPskey: { 'vip.qq.com': 'seed-p' },
      now: 10,
    });
    expect(info).toMatchObject({ tier: 'svip', level: 5, fetchedAt: 10 });
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  });

  it('does not refresh an invalid seed while offline', async () => {
    vi.stubGlobal('fetch', async () => authFailure());
    const nt = native();
    await expect(
      fetchAccountVipInfo({ nt, uin: '10001', pid: 0, seedPskey: { 'vip.qq.com': 'stale' } }),
    ).rejects.toBeInstanceOf(WebAuthError);
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  });

  it('does not request a ticket when offline without a seed', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const nt = native();
    await expect(fetchAccountVipInfo({ nt, uin: '10001', pid: 0 })).rejects.toThrow('QQ 未在线');
    expect(fetch).not.toHaveBeenCalled();
    expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  });

  it('drops an invalid seed and retries with OIDB only', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => (calls++ === 0 ? authFailure() : okResponse()));
    const nt = native();
    const invalidated: string[] = [];
    const info = await fetchAccountVipInfo({
      nt,
      uin: '10001',
      pid: 4242,
      seedPskey: { 'vip.qq.com': 'stale' },
      onSeedInvalidated: (domain) => invalidated.push(domain),
      now: 20,
    });
    expect(info).toMatchObject({ tier: 'svip', fetchedAt: 20 });
    expect(invalidated).toEqual(['vip.qq.com']);
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledOnce();
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledWith(4242, 'vip.qq.com');
    expect(nt.probePtLoginPort).not.toHaveBeenCalled();
    expect(nt.ptFetchPskey).not.toHaveBeenCalled();
  });

  it('reads a live VIP p_skey through OIDB without requesting the jump skey', async () => {
    vi.stubGlobal('fetch', async () => okResponse());
    const nt = native();
    await fetchAccountVipInfo({ nt, uin: '10001', pid: 4242 });
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledOnce();
    expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
    expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  });
});
