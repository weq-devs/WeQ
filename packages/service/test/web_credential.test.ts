import { describe, expect, it, vi } from 'vitest';
import { getLogger } from '../src/common/logger';
import {
  computeBkn,
  cookieHeader,
  WebCredentialProvider,
  type WebCredential,
  type WebNative,
} from '../src/account/web/credential';

function native(overrides: Partial<WebNative> = {}): WebNative {
  return {
    ptFetchOidbPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: '',
      pskey: 'oidb-p',
      cookie: '',
    })),
    ptFetchWebSkey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'global-s',
      cookie: 'uin=o10001; p_uin=o10001; skey=jump-s; p_skey=jump-p; RK=qzone-rk; ptcz=qzone-ptcz',
    })),
    ptFetchClientKey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      clientKey: 'ck',
      keyIndex: '9',
      ttlSeconds: 1800,
    })),
    probePtLoginPort: vi.fn(() => ({ success: true, msg: 'ok', port: 4301 })),
    ptFetchSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 'pt-s' })),
    ptFetchPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'pt-domain-s',
      pskey: 'pt-p',
      cookie: 'uin=o10001; p_uin=o10001; skey=pt-domain-s; p_skey=pt-p; RK=pt-rk',
    })),
    ...overrides,
  };
}

describe('computeBkn', () => {
  it.each([
    ['empty', '', 5381],
    ['common skey', '@abcDEF123', 890803408],
  ])('%s', (_label, key, want) => {
    expect(computeBkn(key)).toBe(want);
  });

  it('matches the djb2 variant and stays in the non-negative 31-bit range', () => {
    const key = 'test';
    let hash = 5381;
    for (const char of key) hash += (hash << 5) + char.charCodeAt(0);
    expect(computeBkn(key)).toBe(hash & 0x7fffffff);
    expect(computeBkn('很长的一串中文skey')).toBeGreaterThanOrEqual(0);
  });
});

it('domain p_skey uses only OIDB in online mode', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  expect(await provider.forDomain('vip.qq.com')).toMatchObject({
    uin: '10001',
    skey: '',
    pskey: 'oidb-p',
    cookie: 'uin=o10001; p_uin=o10001; p_skey=oidb-p',
  });
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledWith(42, 'vip.qq.com');
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  expect(nt.ptFetchPskey).not.toHaveBeenCalled();
});

it('primes one global skey and keeps the jump CookieJar scoped to QZone', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await provider.primeSkey(42);
  await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  const vip = await provider.forDomain('vip.qq.com');
  expect(vip.skey).toBe('global-s');
  expect(nt.ptFetchWebSkey).toHaveBeenCalledOnce();
  expect(nt.ptFetchWebSkey).toHaveBeenCalledWith('10001', 'cached-ck', '4');
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  expect(nt.ptFetchOidbPskey).toHaveBeenCalledWith(42, 'qzone.qq.com');
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
});

it('QZone full-cookie operation uses the QZone jar and replaces only its domain p_skey', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    resolveClientKey: () => ({
      clientKey: 'cached-ck',
      keyIndex: '4',
      ttlSeconds: 1800,
      fetchedAt: Date.now(),
    }),
  });
  await provider.primeSkey(42);
  const qzone = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(qzone).toEqual({
    uin: '10001',
    skey: 'global-s',
    pskey: 'oidb-p',
    cookie: 'uin=o10001; p_uin=o10001; RK=qzone-rk; ptcz=qzone-ptcz; skey=global-s; p_skey=oidb-p',
  });
  const vip = await provider.forDomain('vip.qq.com');
  expect(vip.cookie).toBe('uin=o10001; skey=global-s; p_uin=o10001; p_skey=oidb-p');
  expect(nt.ptFetchWebSkey).toHaveBeenCalledOnce();
});

it('online OIDB failure does not probe or call the local pt_login port', async () => {
  const nt = native({
    ptFetchOidbPskey: vi.fn(async () => ({
      success: false,
      msg: 'OIDB unavailable',
      skey: '',
      pskey: '',
      cookie: '',
    })),
  });
  const provider = new WebCredentialProvider(nt, '10001', () => 42);
  await expect(provider.forDomain('pd.qq.com')).rejects.toThrow('OIDB unavailable');
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  expect(nt.ptFetchPskey).not.toHaveBeenCalled();
});

it('low capability mode with the option disabled does not probe pt_login', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    getCapabilityMode: () => 'local',
    isPtLoginEnabled: () => false,
  });
  await expect(provider.forDomain('pd.qq.com')).rejects.toThrow('未开启');
  expect(nt.probePtLoginPort).not.toHaveBeenCalled();
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

it('low capability mode uses only direct pt_login and retains that domain CookieJar', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 42, undefined, {
    getCapabilityMode: () => 'local',
    isPtLoginEnabled: () => true,
  });
  const credential = await provider.forDomain('qzone.qq.com', { requireFullCookie: true });
  expect(credential).toEqual({
    uin: '10001',
    skey: 'pt-domain-s',
    pskey: 'pt-p',
    cookie: 'uin=o10001; p_uin=o10001; RK=pt-rk; skey=pt-domain-s; p_skey=pt-p',
  });
  expect(nt.probePtLoginPort).toHaveBeenCalledOnce();
  expect(nt.ptFetchPskey).toHaveBeenCalledWith(4301, '10001', 'qzone.qq.com');
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
  expect(nt.ptFetchWebSkey).not.toHaveBeenCalled();
});

it('invalidate drops only the selected seeded domain', () => {
  const dropped: string[] = [];
  const provider = new WebCredentialProvider(
    native(),
    '10001',
    () => 0,
    (domain) => dropped.push(domain),
  );
  provider.seedPskey({ 'vip.qq.com': 'vip-seed', 'pd.qq.com': 'channel-seed' });
  provider.invalidate('pd.qq.com');
  expect(dropped).toEqual(['pd.qq.com']);
});

it('offline seeded p_skey remains usable without calling native', async () => {
  const nt = native();
  const provider = new WebCredentialProvider(nt, '10001', () => 0);
  provider.seedPskey({ 'vip.qq.com': 'vip-seed' });
  await expect(provider.forDomain('vip.qq.com')).resolves.toMatchObject({
    uin: '10001',
    skey: '',
    pskey: 'vip-seed',
  });
  expect(nt.ptFetchOidbPskey).not.toHaveBeenCalled();
});

describe('cookieHeader', () => {
  it('passes through a domain CookieJar when supplied', () => {
    const credential: WebCredential = {
      uin: '12345',
      skey: 's',
      pskey: 'p',
      cookie: 'uin=o12345; RK=xyz; ptcz=abc',
    };
    expect(cookieHeader(credential)).toBe('uin=o12345; RK=xyz; ptcz=abc');
  });

  it('assembles base credentials when no CookieJar exists', () => {
    const credential: WebCredential = { uin: '12345', skey: 'SK', pskey: 'PSK' };
    expect(cookieHeader(credential)).toBe('uin=o12345; skey=SK; p_uin=o12345; p_skey=PSK');
  });

  it('drops empty tokens', () => {
    const credential: WebCredential = { uin: '12345', skey: 'SK', pskey: '' };
    expect(cookieHeader(credential)).toBe('uin=o12345; skey=SK; p_uin=o12345');
  });
});

it('logs expected credential unavailability at debug and unexpected errors at error', async () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  const spy = vi.spyOn(getLogger(), 'child').mockReturnValue(logger);
  try {
    const unavailable = native({
      ptFetchOidbPskey: vi.fn(async () => ({
        success: false,
        msg: 'OIDB unavailable',
        skey: '',
        pskey: '',
        cookie: '',
      })),
    });
    const provider = new WebCredentialProvider(unavailable, '10000', () => 1);
    await expect(provider.forDomain('vip.qq.com')).rejects.toThrow('OIDB unavailable');
    expect(logger.debug).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
    const broken = native({
      ptFetchOidbPskey: async () => {
        throw new TypeError('bug');
      },
    });
    await expect(
      new WebCredentialProvider(broken, '10000', () => 2).forDomain('vip.qq.com'),
    ).rejects.toThrow('bug');
    expect(logger.error).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
  }
});
