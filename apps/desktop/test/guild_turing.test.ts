import { describe, expect, it, vi } from 'vitest';
import { credentialMatchesSignKey, parseChannelTuringCredential } from '../src/main/guild_turing';

vi.mock('electron', () => ({ BrowserWindow: class {}, session: { fromPartition: () => ({}) } }));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: {},
    platform: { native: { ntHelper: {} } },
    services: undefined,
  }),
}));

describe('频道 turing 凭据', () => {
  it('解析 激活时间戳;SIGNKEY;SIGN_TOKEN', () => {
    expect(
      parseChannelTuringCredential(
        '1796202744079;77CF3B2DEEFA1843DB5740C913A29538;934488482:AWZUXgr/7izu2SJz=',
      ),
    ).toEqual({
      signKey: '77CF3B2DEEFA1843DB5740C913A29538',
      signToken: '934488482:AWZUXgr/7izu2SJz=',
    });
  });

  it('拒绝缺段、非 hex key 和空 token', () => {
    expect(parseChannelTuringCredential(null)).toBeNull();
    expect(parseChannelTuringCredential('1796202744079;77CF')).toBeNull();
    expect(parseChannelTuringCredential('1;not-hex;934488482:abc')).toBeNull();
    expect(parseChannelTuringCredential('1;77CF3B2DEEFA1843DB5740C913A29538;')).toBeNull();
    expect(parseChannelTuringCredential('1;77CF3B2DEEFA1843DB5740C913A29538;abc')).toBeNull();
  });

  it('接受负数前缀（服务端下发的是有符号 int32）', () => {
    expect(
      parseChannelTuringCredential(
        '1796123481558;AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA;-798918903:AWZUXgr/7izu2SJz=',
      ),
    ).toEqual({
      signKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      signToken: '-798918903:AWZUXgr/7izu2SJz=',
    });
  });
});

describe('signToken 与 signKey 的绑定', () => {
  it('前缀等于 murmur2_32(signKey) 的有符号值', () => {
    expect(
      credentialMatchesSignKey({
        signKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        signToken: '-798918903:AWZUXgr/7izu2SJz=',
      }),
    ).toBe(true);
    expect(
      credentialMatchesSignKey({
        signKey: '77CF3B2DEEFA1843DB5740C913A29538',
        signToken: '934488482:AWZUXgr/7izu2SJz=',
      }),
    ).toBe(true);
  });

  it('不配套的 key/token 判定失败', () => {
    expect(
      credentialMatchesSignKey({
        signKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        signToken: '-798918903:AWZUXgr/7izu2SJz=',
      }),
    ).toBe(false);
  });
});
