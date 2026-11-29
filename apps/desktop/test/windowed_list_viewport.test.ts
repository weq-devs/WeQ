import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WindowedList } from '../src/renderer/src/components/WindowedList';

it('预取回调只报告真实可视行，不含虚拟列表预留行', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'),
    root = createRoot(host);
  const visible = vi.fn();
  try {
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items: Array.from({ length: 100 }, (_, index) => String(index)),
          rowHeight: 50,
          height: 400,
          itemKey: (item) => item,
          renderItem: (item) => createElement('button', null, item),
          onVisibleItems: visible,
        }),
      ),
    );
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 });
    act(() => {
      viewport.scrollTop = 500;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(visible).toHaveBeenLastCalledWith(['10', '11']);
    expect(host.querySelectorAll('button').length).toBeGreaterThan(2);
    visible.mockClear();
    for (const offset of [501, 513, 527]) {
      act(() => {
        viewport.scrollTop = offset;
        viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    }
    expect(visible).toHaveBeenCalledOnce();
    expect(visible).toHaveBeenCalledWith(['10', '11', '12']);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('列表被布局压缩后，按真实可视高度定位目标，而不是使用原始请求高度', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const items = Array.from({ length: 1000 }, (_, index) => String(index));
  const render = (target?: string, scrollAlign?: 'start', scrollRevision = 1) =>
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 64,
          height: 480,
          itemKey: (item) => item,
          renderItem: (item) => createElement('button', null, item),
          scrollToKey: target,
          scrollAlign,
          scrollRevision,
        }),
      ),
    );
  try {
    render();
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 144 });
    render('30');
    expect(viewport.scrollTop).toBe(30 * 64 - 144 / 2 + 64 / 2);
    expect(30 * 64 - viewport.scrollTop).toBeLessThan(viewport.clientHeight);
    expect(host.querySelectorAll('button').length).toBeLessThan(40);
    render('30', 'start', 2);
    expect(viewport.scrollTop).toBe(30 * 64);
    render('999', 'start', 3);
    expect(viewport.scrollTop).toBe(items.length * 64 - viewport.clientHeight);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('首屏预读覆盖恢复位置的可见行，之后滚动不重复触发', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const release = vi.fn();
  const preload = vi.fn(() => release);
  const render = (items: string[]) =>
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 50,
          height: 400,
          itemKey: (item) => item,
          renderItem: (item) => createElement('button', null, item),
          resetKey: items.length ? 'ready' : undefined,
          restoreScrollTop: 525,
          onInitialVisibleItems: preload,
        }),
      ),
    );
  try {
    render([]);
    expect(preload).not.toHaveBeenCalled();
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 });
    render(Array.from({ length: 100 }, (_, index) => String(index)));
    expect(preload).toHaveBeenCalledWith(['10', '11', '12']);
    act(() => {
      viewport.scrollTop = 1000;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(preload).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(release).toHaveBeenCalledOnce();
});
