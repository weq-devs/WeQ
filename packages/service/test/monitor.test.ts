import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { Platform, QqSigningMode } from '@weq/platform';
import type { AccountConfig, AccountConfigService } from '../src/account/user_config';
import { createCachedAttachHook, type AttachHook } from '../src/bootstrap/attach';
import { AccountMonitorService } from '../src/account/monitor';
import {
  CredentialRepairRequiredError,
  DebugReadUnavailableError,
} from '../src/common/credential_repair';
import { registerSsoSession } from '../src/account/sso_session';
import { getLogger } from '../src/common/logger';

const tickets = vi.hoisted(() => ({ rkeys: vi.fn(), clientKey: vi.fn(), dress: vi.fn() }));
vi.mock('../src/account/online_ticket', () => ({
  fetchDownloadRkeys: tickets.rkeys,
  fetchClientKey: tickets.clientKey,
}));
vi.mock('../src/account/home_dress', () => ({ fetchHomeDress: tickets.dress }));
vi.mock('../src/account/user_config', () => ({
  rkeyExpiryMs: (key: { expiresAt: number }) => key.expiresAt,
  clientKeyExpiryMs: (key: { expiresAt: number }) => key.expiresAt,
}));

const material = { a2: 'aa', d2: 'bb', d2Key: 'cc'.repeat(16), secToken: 'g0Re+NHuibp5' };

function fixture(stored = false, onCredentialsReady?: () => void) {
  let pid: number | null = 42;
  let enabled = true;
  let registered = false;
  const record = {
    uid: 'u_fixture',
    guid: 'ab'.repeat(16),
    qqOnline: true,
    qqPid: 42,
    session: stored ? { ...material, pid: 42 } : null,
    rkeys: [] as Array<{ type: number; expiresAt: number }>,
    clientKey: null as null | { expiresAt: number },
    groupJoinEffects: undefined as AccountConfig['groupJoinEffects'],
  };
  const nt = {
    resetPacketSequence: vi.fn(() => 1),
    readDeviceGuid: vi.fn(() => record.guid),
    resolveAppidFromMajor: vi.fn(() => ({ appid: '123' })),
    setSsoSession: vi.fn(async () => {
      registered = true;
    }),
    hasSsoSession: vi.fn(async () => registered),
    clearSsoSession: vi.fn(async () => {
      registered = false;
      return true;
    }),
  };
  const config = {
    getRecord: () => record,
    setGuid: (guid: string) => {
      record.guid = guid;
    },
    setOnline: (online: boolean, currentPid: number) => {
      record.qqOnline = online;
      record.qqPid = currentPid;
    },
    setSessionMaterial: (value: typeof record.session) => {
      record.session = value;
    },
    setRkeys: vi.fn((value: typeof record.rkeys) => {
      record.rkeys = value;
    }),
    setClientKey: vi.fn((value: { expiresAt: number }) => {
      record.clientKey = value;
    }),
    setHomeDress: vi.fn(),
    setGroupJoinEffects: vi.fn((value: NonNullable<AccountConfig['groupJoinEffects']>) => {
      record.groupJoinEffects = value;
    }),
  };
  const hook = {
    attach: vi.fn<AttachHook['attach']>(async () => ({ ...material })),
    ensure: vi.fn<AttachHook['ensure']>(async () => ({ ...material })),
    reset: vi.fn(),
  };
  const platform = {
    native: { ntHelper: nt },
    resolveQqPid: () => pid,
    qqDataRoot: () => '/fixture',
    qqMajorNodePath: () => '/fixture/major.node',
    qqWrapperNodePath: () => '/fixture/wrapper.node',
  };
  const monitor = new AccountMonitorService(
    { context: { uin: '12345' } } as unknown as AccountSession,
    platform as unknown as Platform,
    config as unknown as AccountConfigService,
    () => enabled,
    hook as AttachHook,
    undefined,
    onCredentialsReady,
  );
  return {
    monitor,
    platform: platform as unknown as Platform,
    hook,
    nt,
    record,
    config,
    setPid: (value: number | null) => {
      pid = value;
    },
    setEnabled: (value: boolean) => {
      enabled = value;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-11T00:00:00Z'));
  vi.clearAllMocks();
  tickets.rkeys.mockResolvedValue([{ type: 10, expiresAt: Date.now() + 3_600_000 }]);
  tickets.clientKey.mockResolvedValue({ expiresAt: Date.now() + 3_600_000, ttlSeconds: 3600 });
  tickets.dress.mockResolvedValue({});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('account monitor authorization and SSO readiness', () => {
  it('仅在入群特效过期时重新查询，空列表也可缓存', async () => {
    const f = fixture();
    const sendPacket = vi
      .fn<Platform['native']['ntHelper']['sendPacket']>()
      .mockResolvedValueOnce(Buffer.from('08001a0e220c0a0608011007180112020807', 'hex'))
      .mockResolvedValueOnce(Buffer.from('08001a00', 'hex'));
    Object.assign(f.nt, { sendPacket });
    f.monitor.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sendPacket).toHaveBeenCalledOnce();
      expect(sendPacket.mock.calls[0]?.slice(0, 3)).toEqual([
        42,
        'Groupeffect.commop',
        Buffer.from('080210b960186d3200', 'hex'),
      ]);
      expect(f.record.groupJoinEffects?.groups).toEqual([
        { groupId: '1', effectId: 7, enabled: true, effectName: '' },
      ]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sendPacket).toHaveBeenCalledOnce();

      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sendPacket).toHaveBeenCalledTimes(2);
      expect(f.record.groupJoinEffects?.groups).toEqual([]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sendPacket).toHaveBeenCalledTimes(2);
    } finally {
      f.monitor.stop();
    }
  });

  it.each([true, false])('重复检查已登记的凭据不重复记录复用日志：stored=%s', async (stored) => {
    const logger = getLogger().child({});
    const info = vi.spyOn(logger, 'info');
    const child = vi.spyOn(getLogger(), 'child').mockReturnValueOnce(logger);
    const f = fixture(stored);
    child.mockRestore();
    const reuseLogs = () =>
      info.mock.calls.filter(([, context]) => context?.event === 'sso-session-reused');

    await f.monitor.ensureCredentialsReady(42);
    expect(reuseLogs()).toHaveLength(stored ? 1 : 0);
    await f.monitor.ensureCredentialsReady(42);
    await f.monitor.ensureCredentialsReady(42);
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    expect(f.hook.ensure).toHaveBeenCalledTimes(stored ? 0 : 1);
    expect(reuseLogs()).toHaveLength(stored ? 1 : 0);

    f.record.session = { ...material, d2: 'dd', pid: 42 };
    await f.monitor.ensureCredentialsReady(42);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    expect(reuseLogs()).toHaveLength(stored ? 2 : 1);
    f.monitor.stop();
  });

  it('复用登记失败不记录成功，重试成功后只记录一次', async () => {
    const logger = getLogger().child({});
    const info = vi.spyOn(logger, 'info');
    const child = vi.spyOn(getLogger(), 'child').mockReturnValueOnce(logger);
    const f = fixture(true);
    child.mockRestore();
    const reuseLogs = () =>
      info.mock.calls.filter(([, context]) => context?.event === 'sso-session-reused');
    f.nt.setSsoSession.mockRejectedValueOnce(new Error('登记失败'));

    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('登记失败');
    expect(reuseLogs()).toHaveLength(0);
    await f.monitor.ensureCredentialsReady(42);
    await f.monitor.ensureCredentialsReady(42);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    expect(reuseLogs()).toHaveLength(1);
    f.monitor.stop();
  });

  it('按需等待 SSO 登记，不等待或重复获取 rkey 等网络票据', async () => {
    const f = fixture(true);
    const registration = deferred<void>();
    f.nt.setSsoSession.mockImplementationOnce(async () => {
      await registration.promise;
    });
    const ready = vi.fn();
    const first = f.monitor.ensureCredentialsReady(42).then(ready);
    const second = f.monitor.ensureCredentialsReady(42);
    await flushPromises();
    expect(ready).not.toHaveBeenCalled();
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    registration.resolve();
    await Promise.all([first, second]);
    expect(ready).toHaveBeenCalledOnce();
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
    expect(tickets.clientKey).not.toHaveBeenCalled();
    f.monitor.stop();
  });

  it('按需登记失败不放行，关闭 QQ 在线能力或会话结束后也不发布凭据', async () => {
    const f = fixture(true);
    f.nt.setSsoSession.mockRejectedValueOnce(new Error('登记失败'));
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('登记失败');
    f.setEnabled(false);
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('自动读取已关闭');
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    f.monitor.stop();
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('账号会话');
  });

  it('按需查询复用已在途的后台登记，不重复读内存', async () => {
    const f = fixture();
    const read = deferred<typeof material>();
    f.hook.ensure.mockReturnValueOnce(read.promise);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    const ready = f.monitor.ensureCredentialsReady(42);
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    read.resolve(material);
    await ready;
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it.each(['stop', 'disable'])('等待期间会话结束或模式关闭，不放行业务查询：%s', async (action) => {
    const f = fixture();
    const read = deferred<typeof material>();
    f.hook.ensure.mockReturnValueOnce(read.promise);
    const ready = f.monitor.ensureCredentialsReady(42);
    const rejected = expect(ready).rejects.toThrow();
    if (action === 'stop') f.monitor.stop();
    else f.setEnabled(false);
    read.resolve(material);
    await rejected;
    expect(f.nt.setSsoSession).not.toHaveBeenCalled();
    f.monitor.stop();
  });

  it('按需查询不撤销用户取消读取的选择', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValueOnce(new Error('已取消授权，未读取 QQ 进程内存。'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('已取消');
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('按需登记被取消后，后续查询也不会重复请求读取', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValueOnce(new Error('已取消授权，未读取 QQ 进程内存。'));
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('已取消');
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('已取消');
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('调试权限被拒后结束进入中，保留后台重试及副本引导', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValue(new DebugReadUnavailableError('请启动 QQ 调试副本'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.monitor.credentialsPending).toBe(false);
    expect(f.monitor.credentialIssue).toBeNull();
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(f.hook.ensure.mock.calls.length).toBeGreaterThan(1);
    expect(f.monitor.credentialsPending).toBe(false);
    f.monitor.stop();
  });

  it('长期授权需要修复时不再显示进入中，并把可操作原因交给界面', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValue(
      new CredentialRepairRequiredError('长期授权需要修复：权限助手接口已更新，请修复后重试。'),
    );
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.monitor.credentialsPending).toBe(false);
    expect(f.monitor.credentialIssue).toEqual({
      title: '长期授权需要修复',
      message: '长期授权需要修复：权限助手接口已更新，请修复后重试。',
    });
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    f.monitor.stop();
    expect(f.monitor.credentialIssue).toBeNull();
  });

  it('长期授权修复后再次成功会清掉原因并恢复进入中判定', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValueOnce(
      new CredentialRepairRequiredError('长期授权需要修复：权限助手接口已更新，请修复后重试。'),
    );
    await expect(f.monitor.ensureCredentialsReady(42)).rejects.toThrow('长期授权需要修复');
    expect(f.monitor.credentialIssue).not.toBeNull();
    await f.monitor.ensureCredentialsReady(42);
    expect(f.monitor.credentialIssue).toBeNull();
    expect(f.monitor.credentialsPending).toBe(false);
    f.monitor.stop();
  });

  it('首次在线探测未完成时保持准备状态，成功后自动完成且不重读已有凭据', async () => {
    const ready = vi.fn();
    const f = fixture(true, ready);
    const probe = deferred<number>();
    f.platform.resolveQqPidAsync = () => probe.promise;
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.monitor.credentialsPending).toBe(true);
    expect(ready).not.toHaveBeenCalled();
    probe.resolve(42);
    await flushPromises();
    expect(f.monitor.credentialsPending).toBe(false);
    expect(ready).toHaveBeenCalledOnce();
    expect(f.hook.ensure).not.toHaveBeenCalled();
    f.monitor.stop();
  });
  it('单次未发现数据库持有者不清理凭据，连续两次未发现才下线', async () => {
    const f = fixture(true);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    f.setPid(null);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.record.qqOnline).toBe(true);
    expect(f.record.session).not.toBeNull();
    f.setPid(42);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.nt.clearSsoSession).not.toHaveBeenCalled();
    f.setPid(null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.record.qqOnline).toBe(false);
    expect(f.record.session).toBeNull();
    expect(f.nt.clearSsoSession).toHaveBeenCalledOnce();
    f.monitor.stop();
  });
  it('探测暂时失败保留在线凭据，持续失败超过宽限后不永久沿用在线状态', async () => {
    const f = fixture(true);
    const probe = vi.fn(async () => 42);
    f.platform.resolveQqPidAsync = probe;
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    probe.mockRejectedValue(new Error('探测超时'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.record.qqOnline).toBe(true);
    expect(f.record.session).not.toBeNull();
    expect(f.nt.clearSsoSession).not.toHaveBeenCalled();
    probe.mockResolvedValue(42);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.record.qqOnline).toBe(true);
    probe.mockRejectedValue(new Error('探测超时'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.record.qqOnline).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.record.qqOnline).toBe(false);
    expect(f.record.session).toBeNull();
    f.monitor.stop();
  });
  it('首次探测失败不信任残留在线状态，但确认同一进程后复用凭据自动恢复', async () => {
    const f = fixture(true);
    f.platform.resolveQqPidAsync = vi
      .fn()
      .mockRejectedValueOnce(new Error('探测超时'))
      .mockResolvedValue(42);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.record.qqOnline).toBe(false);
    expect(f.record.session).toMatchObject({ ...material, pid: 42 });
    expect(f.nt.setSsoSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.record.qqOnline).toBe(true);
    expect(f.record.session).toMatchObject({ ...material, pid: 42 });
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    f.monitor.stop();
  });
  it('首次探测异常后确认离线仍清理凭据，确认新进程则重新读取', async () => {
    for (const pid of [null, 43]) {
      const f = fixture(true);
      f.platform.resolveQqPidAsync = vi
        .fn()
        .mockRejectedValueOnce(new Error('探测超时'))
        .mockResolvedValue(pid);
      f.monitor.start();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      if (pid === null) {
        expect(f.record.session).toBeNull();
        expect(f.hook.ensure).not.toHaveBeenCalled();
      } else {
        expect(f.hook.ensure).toHaveBeenCalledOnce();
        expect(f.record.session?.pid).toBe(pid);
      }
      f.monitor.stop();
    }
  });
  it('空结果与探测异常交替出现也不会无限保留旧在线状态', async () => {
    const f = fixture(true);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    let attempts = 0;
    f.platform.resolveQqPidAsync = async () => {
      if (++attempts % 2 === 0) throw new Error('探测超时');
      return null;
    };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.record.qqOnline).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.record.qqOnline).toBe(false);
    expect(f.record.session).toBeNull();
    f.monitor.stop();
  });
  it('等待授权读取及原生登记完成后才通知，后续取票未结束也不延迟通知', async () => {
    const ready = vi.fn();
    const f = fixture(false, ready);
    const scan = deferred<typeof material>();
    const registration = deferred<void>();
    const rkeys = deferred<Array<{ type: number; expiresAt: number }>>();
    f.hook.ensure.mockReturnValueOnce(scan.promise);
    f.nt.setSsoSession.mockReturnValueOnce(registration.promise);
    tickets.rkeys.mockReturnValueOnce(rkeys.promise);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.monitor.credentialsPending).toBe(true);
    expect(f.monitor.credentialsReadyPid).toBeNull();
    expect(ready).not.toHaveBeenCalled();
    expect(f.record.session).toBeNull();
    scan.resolve(material);
    await flushPromises();
    expect(f.record.session).toMatchObject({ ...material, pid: 42 });
    expect(f.monitor.credentialsReadyPid).toBeNull();
    expect(ready).not.toHaveBeenCalled();
    registration.resolve();
    await flushPromises();
    expect(ready).toHaveBeenCalledOnce();
    expect(f.monitor.credentialsPending).toBe(false);
    expect(f.monitor.credentialsReadyPid).toBe(42);
    expect(tickets.rkeys).toHaveBeenCalledOnce();
    expect(f.config.setRkeys).not.toHaveBeenCalled();
    rkeys.resolve([]);
    await flushPromises();
    f.monitor.stop();
    expect(f.monitor.credentialsReadyPid).toBeNull();
  });
  it('凭据登记成功后立即通知后台服务，失败与停止后不通知', async () => {
    const ready = vi.fn();
    const f = fixture(false, ready);
    f.nt.setSsoSession.mockRejectedValueOnce(new Error('合成登记失败'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ready).toHaveBeenCalledOnce();
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    f.monitor.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ready).toHaveBeenCalledOnce();
  });
  it('登记完成后的网络取票失败不继续冒充正在准备凭据', async () => {
    const ready = vi.fn();
    const f = fixture(true, ready);
    tickets.rkeys.mockRejectedValue(new Error('合成取票失败'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledOnce();
    expect(f.monitor.credentialsPending).toBe(false);
    expect(await f.monitor.harvestRkeysNow()).toBe(false);
    expect(f.monitor.credentialsPending).toBe(false);
    f.monitor.stop();
  });
  it('uses the asynchronous account probe instead of the blocking native probe', async () => {
    const f = fixture();
    f.platform.resolveQqPidAsync = vi.fn(async () => 42);
    f.platform.resolveQqPid = vi.fn(() => {
      throw new Error('must not block main');
    });
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.platform.resolveQqPidAsync).toHaveBeenCalledWith('12345');
    expect(f.platform.resolveQqPid).not.toHaveBeenCalled();
    expect(f.hook.ensure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.platform.resolveQqPidAsync).toHaveBeenCalledTimes(2);
    f.monitor.stop();
  });

  it('ignores a late online result after the monitor is stopped', async () => {
    const f = fixture();
    let complete!: (pid: number) => void;
    f.platform.resolveQqPidAsync = vi.fn(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const write = vi.spyOn(f.config, 'setOnline');
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    f.monitor.stop();
    const writesAtStop = write.mock.calls.length;
    complete(42);
    await vi.advanceTimersByTimeAsync(10000);
    expect(write).toHaveBeenCalledTimes(writesAtStop);
    expect(f.hook.ensure).not.toHaveBeenCalled();
  });

  it('backs off failed scans from 30 seconds to a bounded five minutes', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValue(new Error('worker unavailable'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.hook.ensure).toHaveBeenCalledTimes(1);
    for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      const before = f.hook.ensure.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 5000);
      expect(f.hook.ensure).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.hook.ensure).toHaveBeenCalledTimes(before + 1);
    }
    f.monitor.stop();
  });

  it('keeps cancellation quiet until an explicit refresh', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValueOnce(new Error('已取消授权，未读取 QQ 进程内存。'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.hook.ensure).toHaveBeenCalledTimes(1);
    expect(f.monitor.credentialsPending).toBe(false);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.hook.ensure).toHaveBeenCalledTimes(2);
    f.monitor.stop();
  });

  it('clears cancellation when the QQ PID changes', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValueOnce(new Error('已取消授权，未读取 QQ 进程内存。'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    f.setPid(43);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.hook.ensure).toHaveBeenCalledTimes(2);
    expect(f.hook.ensure).toHaveBeenLastCalledWith(
      43,
      { uin: '12345', uid: 'u_fixture' },
      expect.any(AbortSignal),
    );
    f.monitor.stop();
  });

  it('lets an explicit refresh retry immediately during the background backoff', async () => {
    const f = fixture();
    f.hook.ensure.mockRejectedValueOnce(new Error('worker unavailable'));
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.hook.ensure).toHaveBeenCalledTimes(2);
    f.monitor.stop();
  });

  it('首次扫描不完整时自动重读并通知恢复，不被仍有效的在线票据阻止', async () => {
    const ready = vi.fn();
    const f = fixture(false, ready);
    f.record.rkeys = [{ type: 10, expiresAt: Date.now() + 3_600_000 }];
    f.record.clientKey = { expiresAt: Date.now() + 3_600_000 };
    const scan = vi
      .fn()
      .mockResolvedValueOnce({ a2: material.a2, d2: material.d2 })
      .mockResolvedValue(material);
    const cached = createCachedAttachHook(scan);
    f.hook.ensure.mockImplementation(cached.ensure);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).toHaveBeenCalledOnce();
    expect(f.monitor.credentialsPending).toBe(true);
    expect(ready).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(f.record.session).toMatchObject({ ...material, pid: 42 });
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    expect(f.monitor.credentialsPending).toBe(false);
    f.monitor.stop();
    expect(f.monitor.credentialsPending).toBe(false);
  });

  it('已有三项非空但无效的凭据时重新扫描，而不是永久重试登记旧值', async () => {
    const ready = vi.fn();
    const f = fixture(true, ready);
    f.record.session!.d2Key = 'zz'.repeat(16);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    expect(f.record.session).toMatchObject(material);
    expect(ready).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('重新启用自动读取后补齐凭据，不等旧票据过期', async () => {
    const f = fixture();
    f.record.rkeys = [{ type: 10, expiresAt: Date.now() + 3_600_000 }];
    f.record.clientKey = { expiresAt: Date.now() + 3_600_000 };
    f.setEnabled(false);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    f.setEnabled(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('reports an in-flight failure to the manual caller and retries after it settles', async () => {
    const f = fixture();
    let rejectScan!: (error: Error) => void;
    f.hook.ensure.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectScan = reject;
        }),
    );
    const first = f.monitor.harvestRkeysNow();
    const joined = f.monitor.harvestRkeysNow();
    await flushPromises();
    rejectScan(new Error('worker unavailable'));
    expect(await first).toBe(false);
    expect(await joined).toBe(false);
    expect(f.hook.ensure).toHaveBeenCalledTimes(1);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.hook.ensure).toHaveBeenCalledTimes(2);
  });

  it('does not ask for authorization or send tickets when identity is missing', async () => {
    const f = fixture();
    f.record.uid = '';
    expect(await f.monitor.harvestRkeysNow()).toBe(false);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
  });

  it('设备 guid 持续缺失时有界退避检查，不反复提权或发包', async () => {
    const f = fixture();
    f.record.guid = '';
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
    expect(f.nt.readDeviceGuid.mock.calls.length).toBeGreaterThan(1);
    expect(f.nt.readDeviceGuid.mock.calls.length).toBeLessThan(20);
    expect(await f.monitor.harvestRkeysNow()).toBe(false);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    f.monitor.stop();
  });

  it('设备身份启动时暂不可读，恢复后自动补齐并复用完整凭据，无需重开账号', async () => {
    const ready = vi.fn();
    const f = fixture(true, ready);
    f.record.guid = '';
    let guid = '';
    f.nt.readDeviceGuid.mockImplementation(() => guid);
    f.record.rkeys = [{ type: 10, expiresAt: Date.now() + 3_600_000 }];
    f.record.clientKey = { expiresAt: Date.now() + 3_600_000 };
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.nt.setSsoSession).not.toHaveBeenCalled();
    guid = 'ab'.repeat(16);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.record.guid).toBe(guid);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(f.nt.setSsoSession).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('缺失的账号身份补齐后自动恢复，不把身份暂缺当作用户取消授权', async () => {
    const ready = vi.fn();
    const f = fixture(false, ready);
    f.record.uid = '';
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    f.record.uid = 'u_fixture';
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.hook.ensure).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('propagates stored-material registration failure without rescanning', async () => {
    const f = fixture(true);
    f.nt.setSsoSession.mockRejectedValue(new Error('registration failed'));
    expect(await f.monitor.harvestRkeysNow()).toBe(false);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
  });

  it('does not fetch tickets after newly scanned material fails registration', async () => {
    const f = fixture();
    f.nt.setSsoSession.mockRejectedValue(new Error('registration failed'));
    expect(await f.monitor.harvestRkeysNow()).toBe(false);
    expect(f.hook.ensure).toHaveBeenCalledTimes(1);
    expect(tickets.rkeys).not.toHaveBeenCalled();
  });

  it('reuses a confirmed native registration but installs changed material and identity', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(1);
    f.record.session!.d2 = 'dd';
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    f.record.guid = 'ef'.repeat(16);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(3);
    await f.nt.clearSsoSession();
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(4);
    expect(f.hook.ensure).not.toHaveBeenCalled();
  });

  it('joins concurrent readiness checks instead of closing and registering twice', async () => {
    const f = fixture(true);
    await Promise.all([f.monitor.harvestRkeysNow(), f.monitor.harvestRkeysNow()]);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(1);
  });

  it('keeps the auto-attach gate effective for explicit refreshes', async () => {
    const f = fixture();
    f.setEnabled(false);
    expect(await f.monitor.harvestRkeysNow()).toBe(false);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushPromises() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

describe('account monitor closed-session isolation', () => {
  it('does not save or register a scan which returns after stop', async () => {
    const f = fixture();
    const scan = deferred<typeof material>();
    f.hook.ensure.mockReturnValueOnce(scan.promise);
    const request = f.monitor.harvestRkeysNow();
    f.monitor.stop();
    scan.resolve(material);
    expect(await request).toBe(false);
    expect(f.record.session).toBeNull();
    expect(f.nt.setSsoSession).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
  });

  it('does not save late tickets or schedule another poll after stop/start', async () => {
    const f = fixture(true);
    const keys = deferred<Array<{ type: number; expiresAt: number }>>();
    tickets.rkeys.mockReturnValueOnce(keys.promise);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    f.monitor.stop();
    f.setEnabled(false);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    keys.resolve([{ type: 10, expiresAt: Date.now() + 1000 }]);
    await flushPromises();
    expect(f.config.setRkeys).not.toHaveBeenCalled();
    expect(tickets.clientKey).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    f.monitor.stop();
  });

  it('ignores late dress results from an ended session', async () => {
    const f = fixture(true);
    const dress = deferred<object>();
    tickets.dress.mockReturnValueOnce(dress.promise);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    f.monitor.stop();
    dress.resolve({});
    await flushPromises();
    expect(f.config.setHomeDress).not.toHaveBeenCalled();
  });

  it('clears a registration that finishes after stop before installing the next one', async () => {
    const f = fixture(true);
    const registration = deferred<void>();
    f.nt.setSsoSession.mockReturnValueOnce(registration.promise);
    const first = f.monitor.harvestRkeysNow();
    await flushPromises();
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(1);
    f.monitor.stop();
    f.monitor.start();
    const next = f.monitor.harvestRkeysNow();
    registration.resolve();
    expect(await first).toBe(false);
    expect(await next).toBe(true);
    expect(f.nt.clearSsoSession.mock.invocationCallOrder[0]).toBeLessThan(
      f.nt.setSsoSession.mock.invocationCallOrder[1]!,
    );
    f.monitor.stop();
  });
  it('orders old cleanup before another monitor registers on the same native PID', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    const cleared = deferred<void>();
    f.nt.clearSsoSession.mockImplementationOnce(async () => {
      await cleared.promise;
      return true;
    });
    f.monitor.stop();
    await flushPromises();
    const replacement = new AccountMonitorService(
      { context: { uin: '12345' } } as unknown as AccountSession,
      f.platform,
      f.config as unknown as AccountConfigService,
      () => true,
      f.hook,
    );
    const request = replacement.harvestRkeysNow();
    await flushPromises();
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(1);
    cleared.resolve();
    expect(await request).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    replacement.stop();
    await flushPromises();
  });

  it('does not clear a newer registration from the login or key-fetch path', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(
      await registerSsoSession(
        f.platform.native.ntHelper,
        f.platform,
        42,
        { uin: '12345', uid: f.record.uid, guid: f.record.guid },
        material,
      ),
    ).toBe(true);
    f.nt.clearSsoSession.mockClear();
    f.monitor.stop();
    await flushPromises();
    expect(f.nt.clearSsoSession).not.toHaveBeenCalled();
    expect(await f.nt.hasSsoSession()).toBe(true);
  });

  it('orders non-monitor registration after an in-flight cleanup', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    const cleanup = deferred<void>();
    f.nt.clearSsoSession.mockImplementationOnce(async () => {
      await cleanup.promise;
      return true;
    });
    f.monitor.stop();
    await flushPromises();
    const request = registerSsoSession(
      f.platform.native.ntHelper,
      f.platform,
      42,
      { uin: '12345', uid: f.record.uid, guid: f.record.guid },
      material,
    );
    await flushPromises();
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(1);
    cleanup.resolve();
    expect(await request).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
  });

  it('preserves monitor cleanup when a competing registration fails', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    f.nt.setSsoSession.mockRejectedValueOnce(new Error('synthetic registration failure'));
    expect(
      await registerSsoSession(
        f.platform.native.ntHelper,
        f.platform,
        42,
        { uin: '12345', uid: f.record.uid, guid: f.record.guid },
        material,
      ),
    ).toBe(false);
    f.monitor.stop();
    await flushPromises();
    expect(f.nt.clearSsoSession).toHaveBeenCalledOnce();
  });

  it('refreshes its fingerprint after a non-monitor registration replaces the session', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(
      await registerSsoSession(
        f.platform.native.ntHelper,
        f.platform,
        42,
        { uin: '12345', uid: f.record.uid, guid: f.record.guid },
        material,
      ),
    ).toBe(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(3);
    f.monitor.stop();
    await flushPromises();
    expect(f.nt.clearSsoSession).toHaveBeenCalledOnce();
  });

  it('follows version changes on the same PID while web tickets remain fresh', async () => {
    const f = fixture(true);
    f.nt.resolveAppidFromMajor.mockReturnValue({
      appid: '123',
      version: '7.0.1',
      build: '100',
    } as never);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(1);
    f.nt.resolveAppidFromMajor.mockReturnValue({
      appid: '123',
      version: '7.0.2',
      build: '200',
    } as never);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    expect(f.nt.setSsoSession.mock.calls[1]?.[1]).toMatchObject({
      subAppId: 123,
      clientVersion: '7.0.2-200',
    });
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).toHaveBeenCalledOnce();
    expect(tickets.clientKey).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10000);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    f.monitor.stop();
  });

  it('re-registers for sign_core and restores VM signing material on the same PID', async () => {
    const f = fixture(true);
    let signingMode: QqSigningMode = 'vm';
    f.platform.qqSigningMode = () => signingMode;
    const qua = 'V1_fixture';
    f.nt.resolveAppidFromMajor.mockReturnValue({ appid: '123', qua } as never);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.nt.setSsoSession.mock.calls[0]?.[1]).toMatchObject({
      secToken: material.secToken,
      qua,
    });

    signingMode = 'sign_core';
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.nt.setSsoSession.mock.calls[1]?.[1]).toMatchObject({ subAppId: 123 });
    expect(f.nt.setSsoSession.mock.calls[1]?.[1]).not.toHaveProperty('secToken');
    expect(f.nt.setSsoSession.mock.calls[1]?.[1]).not.toHaveProperty('qua');

    signingMode = 'vm';
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.nt.setSsoSession.mock.calls[2]?.[1]).toMatchObject({
      secToken: material.secToken,
      qua,
    });
    expect(f.hook.ensure).not.toHaveBeenCalled();
    f.monitor.stop();
  });

  it('repairs a lost native registration from saved material without refreshing web tickets or memory', async () => {
    const f = fixture(true);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    await f.nt.clearSsoSession();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).toHaveBeenCalledOnce();
    expect(tickets.clientKey).toHaveBeenCalledOnce();
    f.monitor.stop();
  });

  it('does not steal an external registration during a fresh-ticket readiness poll', async () => {
    const f = fixture(true);
    f.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(
      await registerSsoSession(
        f.platform.native.ntHelper,
        f.platform,
        42,
        { uin: '12345', uid: f.record.uid, guid: f.record.guid },
        material,
      ),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.nt.setSsoSession).toHaveBeenCalledTimes(2);
    expect(f.hook.ensure).not.toHaveBeenCalled();
    expect(tickets.rkeys).toHaveBeenCalledOnce();
    f.monitor.stop();
    await flushPromises();
    expect(f.nt.clearSsoSession).not.toHaveBeenCalled();
  });

  it('does not let a stale monitor clear a newer monitor registration', async () => {
    const f = fixture(true);
    expect(await f.monitor.harvestRkeysNow()).toBe(true);
    const replacement = new AccountMonitorService(
      { context: { uin: '12345' } } as unknown as AccountSession,
      f.platform,
      f.config as unknown as AccountConfigService,
      () => true,
      f.hook,
    );
    expect(await replacement.harvestRkeysNow()).toBe(true);
    f.nt.clearSsoSession.mockClear();
    f.monitor.stop();
    await flushPromises();
    expect(f.nt.clearSsoSession).not.toHaveBeenCalled();
    replacement.stop();
    await flushPromises();
    expect(f.nt.clearSsoSession).toHaveBeenCalledOnce();
  });
  it('does not publish a read that finishes after automatic reading is disabled', async () => {
    const f = fixture();
    const scan = deferred<typeof material>();
    f.hook.ensure.mockReturnValueOnce(scan.promise);
    const request = f.monitor.harvestRkeysNow();
    f.setEnabled(false);
    scan.resolve(material);
    expect(await request).toBe(false);
    expect(f.record.session).toBeNull();
    expect(f.nt.setSsoSession).not.toHaveBeenCalled();
    expect(tickets.rkeys).not.toHaveBeenCalled();
    f.monitor.stop();
    await flushPromises();
  });

  it('同一 QQ 进程下 clientKey 过期不周期重拉，rkey 续期也不连带重拉 clientKey 和主页装扮', async () => {
    const f = fixture(true);
    tickets.rkeys.mockImplementation(async () => [{ type: 10, expiresAt: Date.now() + 3_600_000 }]);
    tickets.clientKey.mockImplementation(async () => ({
      expiresAt: Date.now() + 1_800_000,
      ttlSeconds: 1800,
    }));
    f.monitor.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(tickets.rkeys).toHaveBeenCalledTimes(1);
      expect(tickets.clientKey).toHaveBeenCalledTimes(1);
      expect(tickets.dress).toHaveBeenCalledTimes(1);

      // 35 分钟后 clientKey 已过 30 分钟有效期，但不应触发后台周期续期。
      await vi.advanceTimersByTimeAsync(35 * 60 * 1000);
      expect(tickets.rkeys).toHaveBeenCalledTimes(1);
      expect(tickets.clientKey).toHaveBeenCalledTimes(1);
      expect(tickets.dress).toHaveBeenCalledTimes(1);

      // 到达 rkey 提前续期窗口（55 分钟）时仅单独续拉 rkey，不重复拉 clientKey 与主页装扮。
      await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
      expect(tickets.rkeys).toHaveBeenCalledTimes(2);
      expect(tickets.clientKey).toHaveBeenCalledTimes(1);
      expect(tickets.dress).toHaveBeenCalledTimes(1);
    } finally {
      f.monitor.stop();
    }
  });
});
