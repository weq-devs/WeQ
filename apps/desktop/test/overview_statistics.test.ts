// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OverviewStatistics } from '../src/main/overview_statistics';

let directory: string;
let wall: number;
let steady: number;
const clock = { wall: () => wall, steady: () => steady };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'weq-overview-stats-'));
  wall = Date.UTC(2026, 10, 29);
  steady = 0;
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('累计运行跨宿主重启保留，排除系统睡眠，并且同一数据目录只计一个宿主', () => {
  const startedAt = wall;
  const first = new OverviewStatistics(directory, clock);
  const otherWindow = new OverviewStatistics(directory, clock);
  try {
    steady += 2500;
    expect(first.snapshot().runtime).toEqual({ startedAt, totalSeconds: 2, counting: true });

    first.suspend();
    wall += 4 * 3_600_000;
    steady += 4 * 3_600_000;
    expect(first.snapshot().runtime).toEqual({ startedAt, totalSeconds: 2, counting: false });
    expect(otherWindow.snapshot().runtime).toEqual({
      startedAt,
      totalSeconds: 2,
      counting: false,
    });

    first.resume();
    steady += 1500;
    otherWindow.checkpoint();
    expect(first.snapshot().runtime.totalSeconds).toBe(4);
  } finally {
    otherWindow.close();
    first.close();
  }

  const restarted = new OverviewStatistics(directory, clock);
  try {
    steady += 1000;
    expect(restarted.snapshot().runtime).toEqual({ startedAt, totalSeconds: 5, counting: true });
  } finally {
    restarted.close();
  }
});

it('代理和本地数据库消息共用去重，不统计旧消息和本人回显，累计与 24 小时按数据源读取', () => {
  const startedAt = wall;
  const self = { uid: 'u_self', uin: '10001' };
  const message = {
    kind: 'c2c' as const,
    conv: 'u_friend',
    msgSeq: '1',
    msgRandom: '4294967289',
    senderUid: 'u_friend',
    senderUin: '10002',
    sendTime: String(wall / 1000),
  };
  const first = new OverviewStatistics(directory, clock);
  try {
    first.startSource('source-a');
    first.receive('source-a', self, message);
    first.receive('source-a', self, {
      ...message,
      msgSeq: 1n,
      msgRandom: -7n,
      sendTime: BigInt(message.sendTime),
    });
    first.receive('source-a', self, { ...message, msgSeq: '2', senderUid: 'u_self' });
    first.receive('source-a', self, { ...message, msgSeq: '3', senderUin: '10001' });
    first.receive(
      'source-a',
      self,
      { ...message, msgSeq: '4', sendTime: String(wall / 1000 - 31) },
      wall,
      startedAt,
    );
    first.send('source-a', 'receipt-1');
    first.send('source-a', 'receipt-1');
    first.receive('source-b', self, message);
    first.receive(
      'source-c',
      self,
      { ...message, kind: 'group', conv: '20003', sendTime: String(wall / 1000 - 90) },
      wall,
      startedAt - 120_000,
    );
    first.receive('source-c', self, {
      ...message,
      kind: 'group',
      conv: '20003',
      msgRandom: -7n,
      sendTime: BigInt(message.sendTime),
    });
    expect(first.snapshot('source-a').messages).toEqual({
      startedAt,
      received: 1,
      sent: 1,
      received24h: 1,
      sent24h: 1,
      lastReceivedAt: startedAt,
    });
    expect(first.snapshot('source-b').messages).toMatchObject({ received: 1, sent: 0 });
    expect(first.snapshot('source-c').messages).toMatchObject({ received: 1, received24h: 1 });
    expect(first.snapshot().messages).toBeNull();
  } finally {
    first.close();
  }

  wall += 5000;
  const restarted = new OverviewStatistics(directory, clock);
  try {
    restarted.receive('source-a', self, message);
    restarted.send('source-a', 'receipt-1');
    restarted.send('source-a', 'receipt-2');
    expect(restarted.snapshot('source-a').messages).toMatchObject({ received: 1, sent: 2 });
    wall = startedAt + 86_400_000;
    expect(restarted.snapshot('source-a').messages).toMatchObject({
      startedAt,
      received: 1,
      sent: 2,
      received24h: 0,
      sent24h: 1,
      lastReceivedAt: startedAt,
    });
  } finally {
    restarted.close();
  }
});

it('收发统计写入后只通知变化的数据源，重复记录和取消订阅不发通知', () => {
  vi.useFakeTimers();
  const statistics = new OverviewStatistics(directory, clock);
  try {
    const changed = vi.fn(() => statistics.snapshot('source-a').messages);
    const otherSource = vi.fn();
    const unsubscribe = statistics.onMessagesChanged('source-a', changed);
    statistics.onMessagesChanged('source-b', otherSource);
    statistics.receive(
      'source-a',
      { uin: '10001' },
      {
        kind: 'c2c',
        conv: 'u_friend',
        msgSeq: '1',
        senderUid: 'u_friend',
        senderUin: '10002',
        sendTime: String(wall / 1000),
      },
    );
    statistics.send('source-a', 'receipt-1');
    expect(changed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveReturnedWith(
      expect.objectContaining({ received: 1, sent: 1, received24h: 1, sent24h: 1 }),
    );
    expect(otherSource).not.toHaveBeenCalled();

    statistics.send('source-a', 'receipt-1');
    vi.advanceTimersByTime(1000);
    expect(changed).toHaveBeenCalledTimes(1);

    unsubscribe();
    statistics.send('source-a', 'receipt-2');
    vi.advanceTimersByTime(1000);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(statistics.snapshot('source-a').messages?.sent).toBe(2);
  } finally {
    statistics.close();
    vi.useRealTimers();
  }
});
