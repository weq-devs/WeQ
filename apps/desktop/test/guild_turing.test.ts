import { describe, expect, it, vi } from 'vitest';
import { parseChannelTuringCredential } from '../src/main/guild_turing';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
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
});
