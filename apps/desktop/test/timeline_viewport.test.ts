import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  registerTimelineViewport,
  revealTimelineMessage,
  timelineViewport,
} from '../src/renderer/src/lib/timelineViewport';
import { restoreReadingPosition } from '../src/renderer/src/lib/conversationReadingPosition';
import { useVirtualTimeline } from '../src/renderer/src/hooks/useVirtualTimeline';

it('已加载但未挂载的消息交给虚拟视口，旧视口清理不删除新绑定，恢复不退化成原始 scrollTop', () => {
  const scroll = document.createElement('div');
  const viewport = {
    scrollTo: vi.fn(() => true),
    restore: vi.fn(() => true),
    offset: vi.fn(),
    geometry: vi.fn(() => []),
    bottom: vi.fn(),
  };
  const first = registerTimelineViewport(scroll, viewport);
  expect(revealTimelineMessage(scroll, 'unmounted', true)).toBe(true);
  expect(viewport.scrollTo).toHaveBeenCalledWith('unmounted', { align: 'center', flash: true });
  restoreReadingPosition(scroll, { scrollTop: 20000, anchorId: 'unmounted', offset: -10 });
  expect(viewport.restore).toHaveBeenCalledOnce();
  expect(scroll.scrollTop).toBe(0);
  const newer = { ...viewport };
  const second = registerTimelineViewport(scroll, newer);
  first();
  expect(timelineViewport(scroll)).toBe(newer);
  second();
  expect(timelineViewport(scroll)).toBeUndefined();
});

it('虚拟列表直到目标行出现才确认定位，耗尽等待或被打断时分别结束', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const ids = Array.from({ length: 60 }, (_, index) => String(index));
  function Timeline() {
    const scrollRef = useRef<HTMLDivElement>(null);
    useVirtualTimeline({ ids, orderedIds: ids, scrollRef, scope: 'test', estimateSize: () => 40 });
    return createElement('div', { ref: scrollRef });
  }
  try {
    await act(async () => root.render(createElement(Timeline)));
    const scroll = host.firstElementChild as HTMLElement;
    const completed = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '48', true, completed)).toBe(true);
      expect(completed).not.toHaveBeenCalled();
      const row = document.createElement('div');
      row.dataset.messageId = '48';
      scroll.append(row);
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(completed.mock.calls).toEqual([['positioned']]);
    const absent = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '49', true, absent)).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(absent.mock.calls).toEqual([['unavailable']]);
    const cancelled = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '50', true, cancelled)).toBe(true);
      timelineViewport(scroll)?.cancelScroll?.();
    });
    expect(cancelled.mock.calls).toEqual([['cancelled']]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
