// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createDbChangeNotification } from '../src/main/db_change_notification';

afterEach(() => vi.useRealTimers());

it('持续写库不饿死已读与消息刷新，每个窗口投递最新变化', async () => {
  vi.useFakeTimers();
  const emit = vi.fn();
  const notifier = createDbChangeNotification(emit);
  notifier.request({ at: 1 });
  await vi.advanceTimersByTimeAsync(100);
  notifier.request({ at: 2 });
  await vi.advanceTimersByTimeAsync(100);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledWith({ at: 2 });
  notifier.request({ at: 3 });
  await vi.advanceTimersByTimeAsync(200);
  expect(emit).toHaveBeenLastCalledWith({ at: 3 });
  notifier.request({ at: 4 });
  notifier.dispose();
  notifier.request({ at: 5 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(emit).toHaveBeenCalledTimes(2);
});

it('文件兜底只携带该文件事件已发出的定向通知，迟到正文仍立即发出', async () => {
  vi.useFakeTimers();
  const emit = vi.fn();
  const notifier = createDbChangeNotification(emit);
  const group = { kind: 'group', conv: '10001' } as const;
  const peer = { kind: 'c2c', conv: 'u_peer' } as const;
  const earlier = { at: 1 };
  const latest = { at: 1 };
  notifier.request(earlier);
  notifier.publishTargets(earlier, [group]);
  notifier.request(latest);
  await vi.advanceTimersByTimeAsync(200);
  expect(emit.mock.calls.map(([notice]) => notice)).toEqual([
    { at: 1, targets: [group] },
    { at: 1 },
  ]);
  notifier.publishTargets(latest, [peer]);
  expect(emit).toHaveBeenLastCalledWith({ at: 1, targets: [peer] });

  const current = { at: 2 };
  notifier.request(current);
  notifier.publishTargets(current, [peer, group]);
  notifier.publishTargets(current, [peer]);
  await vi.advanceTimersByTimeAsync(200);
  expect(emit).toHaveBeenLastCalledWith({ at: 2, notifiedTargets: [peer, group] });
});
