import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ChatQqShowService,
  DEFAULT_QQ_SHOW_CACHE_MINUTES,
  type QqShowResolved,
} from '../src/account/qq_show';

const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let storePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weq-qqshow-'));
  storePath = join(dir, 'qqshow.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function harness(options: {
  fetchShow: (uin: string) => Promise<QqShowResolved>;
  isOnline?: () => boolean;
  now?: () => number;
  ttlMinutes?: () => number;
}) {
  return new ChatQqShowService({
    storePath,
    fetchShow: options.fetchShow,
    isOnline: options.isOnline,
    now: options.now,
    ttlMinutes: options.ttlMinutes ?? (() => DEFAULT_QQ_SHOW_CACHE_MINUTES),
  });
}

const show = (uin: string): QqShowResolved => ({
  hasShow: true,
  url: `https://images.qqshow.gtimg.com/images/${uin}/102.png`,
  displayStatus: 1,
});

describe('ChatQqShowService', () => {
  it('所有批次和个性主页共用串行队列、同一 uin 只查一次，并缓存无 QQ 秀的结果', async () => {
    let running = 0;
    let peak = 0;
    const calls: string[] = [];
    const service = harness({
      fetchShow: async (uin) => {
        calls.push(uin);
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return uin === '20002' ? { hasShow: false, url: '' } : show(uin);
      },
    });

    const batch = service.resolve([
      '10001',
      '10001',
      '10002',
      '10003',
      '10004',
      '10005',
      '20002',
      'not-a-uin',
    ]);

    await Promise.all([service.resolve(['10001', '30001']), service.resolveOne('40001')]);
    const result = await batch;
    expect(peak).toBe(1);
    expect(calls.slice().sort()).toEqual([
      '10001',
      '10002',
      '10003',
      '10004',
      '10005',
      '20002',
      '30001',
      '40001',
    ]);
    expect(result['10001']).toMatchObject(show('10001'));
    expect(result['20002']).toMatchObject({ hasShow: false, url: '' });
    expect(result['not-a-uin']).toBeUndefined();

    // 第二次全命中缓存，不再联网。
    calls.length = 0;
    const again = await service.resolve(['10001', '20002']);
    expect(calls).toEqual([]);
    expect(again['10001']).toMatchObject(show('10001'));
    expect(again['20002']).toMatchObject({ hasShow: false, url: '' });
  });

  it('映射落盘并可在新实例中读取，过期后重新查询', async () => {
    let now = Date.UTC(2026, 9, 1);
    let calls = 0;
    const first = harness({
      now: () => now,
      fetchShow: async (uin) => {
        calls += 1;
        return show(uin);
      },
    });
    expect((await first.resolve(['30001']))['30001']).toMatchObject(show('30001'));
    expect(calls).toBe(1);

    const saved = JSON.parse(readFileSync(storePath, 'utf-8')) as {
      entries: Record<string, QqShowResolved>;
    };
    expect(saved.entries['30001']).toMatchObject(show('30001'));

    const reopened = harness({
      now: () => now,
      fetchShow: async () => {
        calls += 1;
        return { hasShow: false, url: '' };
      },
    });
    expect(reopened.cached('30001')).toMatchObject(show('30001'));

    const expiresAt = now + DEFAULT_QQ_SHOW_CACHE_MINUTES * 60_000;
    expect(reopened.cached('30001')?.expiresAt).toBe(expiresAt);
    now = expiresAt - 1;
    expect(reopened.cached('30001')).not.toBeNull();
    now = expiresAt;
    expect(reopened.cached('30001')).toBeNull();

    const refreshed = await reopened.resolve(['30001']);
    expect(calls).toBe(2);
    expect(refreshed['30001']).toMatchObject({ hasShow: false, url: '' });
  });

  it('主页可读取旧缓存 URL，聊天首次在线读取时补查展示状态', async () => {
    const now = Date.UTC(2026, 9, 1);
    const url = show('30001').url;
    writeFileSync(
      storePath,
      JSON.stringify({ version: 1, entries: { '30001': { hasShow: true, url, fetchedAt: now } } }),
    );
    let online = false;
    let calls = 0;
    const service = harness({
      now: () => now,
      isOnline: () => online,
      fetchShow: async () => {
        calls += 1;
        return { hasShow: true, url, displayStatus: 2 };
      },
    });
    expect(await service.resolveOne('30001')).toMatchObject({ url });
    expect((await service.resolve(['30001']))['30001']?.displayStatus).toBeUndefined();
    expect(calls).toBe(0);

    online = true;
    expect((await service.resolve(['30001']))['30001']).toMatchObject({ url, displayStatus: 2 });
    expect((await service.resolve(['30001']))['30001']).toMatchObject({ url, displayStatus: 2 });
    expect(await service.resolveOne('30001')).toMatchObject({ url, displayStatus: 2 });
    expect(calls).toBe(1);
  });

  it('有效期按设置读取，缩短后立即生效', async () => {
    let now = Date.UTC(2026, 9, 1);
    let minutes = 14;
    const service = harness({
      now: () => now,
      ttlMinutes: () => minutes,
      fetchShow: async (uin) => show(uin),
    });
    await service.resolve(['40001']);
    now += 2 * 60_000;
    expect(service.cached('40001')).not.toBeNull();
    minutes = 1;
    expect(service.cached('40001')).toBeNull();
  });

  it('查询失败不清掉旧记录，过期记录仍可兜底', async () => {
    let now = Date.UTC(2026, 9, 1);
    let fail = false;
    const service = harness({
      now: () => now,
      ttlMinutes: () => 1,
      fetchShow: async (uin) => {
        if (fail) throw new Error('QQ 离线');
        return show(uin);
      },
    });
    await service.resolve(['50001']);

    now += 2 * DAY;
    fail = true;
    const stale = await service.resolve(['50001']);
    expect(stale['50001']).toMatchObject({ ...show('50001'), expiresAt: now + 30_000 });
    expect(await service.resolveOne('50001')).toMatchObject(show('50001'));

    // 未缓存过的 uin 失败后不出现在结果里，也不写坏记录。
    const missing = await service.resolve(['50002']);
    expect(missing['50002']).toBeUndefined();
    await expect(service.resolveOne('50002')).rejects.toThrow('QQ 离线');
  });

  it('批量查询失败后熔断同批剩余发包并按指数退避，恢复后立即重置', async () => {
    let now = Date.UTC(2026, 9, 1);
    let fail = false;
    const calls: string[] = [];
    const service = harness({
      now: () => now,
      ttlMinutes: () => 1,
      fetchShow: async (uin) => {
        calls.push(uin);
        if (fail) throw new Error('timeout');
        return show(uin);
      },
    });
    await service.resolve(['60001', '60002']);
    calls.length = 0;

    now += 2 * 60_000;
    fail = true;
    // 首个 uin 失败即熔断同批剩余项，退避 30s。
    const first = await service.resolve(['60001', '60002', '60003']);
    expect(calls).toEqual(['60001']);
    expect(first['60001']?.expiresAt).toBe(now + 30_000);
    expect(first['60002']?.expiresAt).toBe(now + 30_000);
    expect(first['60003']).toBeUndefined();

    // 冷却期内不再发包。
    now += 29_999;
    const duringCooldown = await service.resolve(['60001', '60002']);
    expect(calls).toEqual(['60001']);
    expect(duringCooldown['60001']?.expiresAt).toBe(now + 1);

    // 冷却结束第二次失败，退避翻倍至 60s。
    now += 1;
    const second = await service.resolve(['60001']);
    expect(calls).toEqual(['60001', '60001']);
    expect(second['60001']?.expiresAt).toBe(now + 60_000);

    // 恢复成功后重置连续失败计数，下次再次失败回到 30s。
    now += 60_000;
    fail = false;
    const recovered = await service.resolve(['60001']);
    expect(recovered['60001']?.expiresAt).toBe(now + 60_000);

    now += 60_000;
    fail = true;
    const afterRecovery = await service.resolve(['60001']);
    expect(afterRecovery['60001']?.expiresAt).toBe(now + 30_000);
  });

  it('明确离线时批量查询直接返回本地兜底，不发包也不累计失败退避', async () => {
    let now = Date.UTC(2026, 9, 1);
    let online = true;
    let calls = 0;
    const service = harness({
      now: () => now,
      ttlMinutes: () => 1,
      isOnline: () => online,
      fetchShow: async (uin) => {
        calls += 1;
        return show(uin);
      },
    });
    await service.resolve(['70001']);
    expect(calls).toBe(1);

    now += 2 * 60_000;
    online = false;
    const offline = await service.resolve(['70001', '70002']);
    expect(calls).toBe(1);
    expect(offline['70001']).toMatchObject({ ...show('70001'), expiresAt: now + 60_000 });
    expect(offline['70002']).toBeUndefined();

    online = true;
    const backOnline = await service.resolve(['70001']);
    expect(calls).toBe(2);
    expect(backOnline['70001']?.expiresAt).toBe(now + 60_000);
  });
});
