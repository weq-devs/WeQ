import { describe, expect, it, vi } from 'vitest';
import { WebCredentialProvider, type WebNative } from '../src/account/web/credential';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function result(pskey: string) {
  return { success: true, msg: 'ok', skey: '', pskey, cookie: '' };
}

function native(overrides: Partial<WebNative> = {}): WebNative {
  return {
    ptFetchOidbPskey: vi.fn(async () => result('p')),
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
    ptFetchPskey: vi.fn(async () => ({ ...result('pt-p'), skey: 'pt-s', cookie: '' })),
    ...overrides,
  };
}

describe('account Web credential concurrency and invalidation', () => {
  it('shares one in-flight OIDB read for the same native, account, pid, and domain', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({ ptFetchOidbPskey: vi.fn(() => pending.promise) });
    const first = new WebCredentialProvider(nt, '10001', () => 42);
    const second = new WebCredentialProvider(nt, '10001', () => 42);
    const requests = [first.forDomain('vip.qq.com'), second.forDomain('vip.qq.com')];
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledOnce();
    pending.resolve(result('shared-p'));
    await expect(Promise.all(requests)).resolves.toMatchObject([
      { pskey: 'shared-p' },
      { pskey: 'shared-p' },
    ]);
  });

  it('separates account, pid, domain, and native, then retries a failed OIDB read', async () => {
    const nt = native();
    const other = native();
    const providers = [
      new WebCredentialProvider(nt, '10001', () => 42),
      new WebCredentialProvider(nt, '10002', () => 42),
      new WebCredentialProvider(nt, '10001', () => 43),
      new WebCredentialProvider(other, '10001', () => 42),
    ];
    await Promise.all([
      providers[0]!.forDomain('vip.qq.com'),
      providers[1]!.forDomain('vip.qq.com'),
      providers[2]!.forDomain('vip.qq.com'),
      providers[3]!.forDomain('vip.qq.com'),
      providers[0]!.forDomain('qzone.qq.com'),
    ]);
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(4);
    expect(other.ptFetchOidbPskey).toHaveBeenCalledOnce();
    nt.ptFetchOidbPskey = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic network error'))
      .mockResolvedValueOnce(result('retry-p'));
    const provider = new WebCredentialProvider(nt, '10001', () => 42);
    await expect(provider.forDomain('pd.qq.com')).rejects.toThrow('synthetic network error');
    await expect(provider.forDomain('pd.qq.com')).resolves.toMatchObject({ pskey: 'retry-p' });
  });

  it('does not keep credentials from a previous QQ pid', async () => {
    let pid = 42;
    const nt = native({
      ptFetchOidbPskey: vi.fn(async (current: number) => result(`p-${current}`)),
    });
    const provider = new WebCredentialProvider(nt, '10001', () => pid);
    expect((await provider.forDomain('vip.qq.com')).pskey).toBe('p-42');
    pid = 43;
    expect((await provider.forDomain('vip.qq.com')).pskey).toBe('p-43');
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  });

  it('does not cache an OIDB response that arrives after invalidate', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({
      ptFetchOidbPskey: vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(result('new-p')),
    });
    const provider = new WebCredentialProvider(nt, '10001', () => 42);
    const first = provider.forDomain('vip.qq.com');
    const rejected = expect(first).rejects.toThrow('失效');
    provider.invalidate('vip.qq.com');
    pending.resolve(result('old-p'));
    await rejected;
    await expect(provider.forDomain('vip.qq.com')).resolves.toMatchObject({ pskey: 'new-p' });
    expect(nt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  });

  it('keeps a login-seeded p_skey when an earlier live read finishes late', async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const nt = native({ ptFetchOidbPskey: vi.fn(() => pending.promise) });
    const provider = new WebCredentialProvider(nt, '10001', () => 42);
    const first = provider.forDomain('vip.qq.com');
    const rejected = expect(first).rejects.toThrow('失效');
    provider.seedPskey({ 'vip.qq.com': 'new-seed' });
    pending.resolve(result('old-p'));
    await rejected;
    await expect(provider.forDomain('vip.qq.com')).resolves.toMatchObject({ pskey: 'new-seed' });
  });
});
