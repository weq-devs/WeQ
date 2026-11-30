import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { AnnualReportStage } from '../src/renderer/src/views/annual-report/AnnualReportStage';
import { AnnualReportView } from '../src/renderer/src/views/annual-report/AnnualReportView';

const report = vi.hoisted(() => ({
  pages: [
    { id: 'first', title: '第一张' },
    { id: 'second', title: '第二张' },
  ],
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      annualReport: {
        getManifest: {
          useQuery: ({ year = 2025 }: { year?: number }) => ({
            data: { year, availableYears: [2024, 2025], pages: report.pages },
          }),
        },
      },
    },
  },
  client: {
    account: {
      annualReport: { getPageData: { query: async () => ({ status: 'error' }) } },
    },
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('切离年度报告后恢复年份及当前报告页，按页身份适应新目录顺序', async () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (visible: boolean) =>
    act(async () =>
      root.render(
        createElement(
          PageSnapshots,
          { scope: 'report-account-source' },
          visible ? createElement(AnnualReportView) : null,
        ),
      ),
    );
  const pages = report.pages;
  try {
    await render(true);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="2024 年"]')!.click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="第 2 页：第二张"]')!.click(),
    );
    await render(false);
    report.pages = [...pages].reverse();
    await render(true);
    expect(host.querySelector('.weq-report-brand-year')?.textContent).toBe('2024');
    expect(host.querySelector('[aria-label="第 1 页：第二张"]')?.getAttribute('aria-current')).toBe(
      'true',
    );
  } finally {
    act(() => root.unmount());
    host.remove();
    report.pages = pages;
  }
});

it('阅读模式先滚动内容，下一次边缘滑动才翻页，按钮和多指不误翻', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe() {
        this.callback();
      }
      disconnect() {}
    },
  );
  const bounds = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ width: 400, height: 700 } as DOMRect);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const change = vi.fn();
  const touch = (element: Element, type: string, y: number, count = 1) => {
    const point = { identifier: 1, clientX: 100, clientY: y };
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: type === 'touchend' ? [] : Array.from({ length: count }, () => point) },
      changedTouches: { value: [point] },
    });
    act(() => element.dispatchEvent(event));
  };
  try {
    act(() =>
      root.render(
        createElement(
          AnnualReportStage,
          { index: 1, count: 4, onIndexChange: change },
          createElement(
            'div',
            { className: 'weq-report-slide', style: { overflowY: 'auto' } },
            createElement('p', null, '报告正文'),
            createElement('button', null, '分享'),
          ),
        ),
      ),
    );
    expect(host.querySelector('[data-layout="reading"]')).not.toBeNull();
    const page = host.querySelector<HTMLElement>('.weq-report-slide')!;
    const text = page.querySelector('p')!;
    Object.defineProperties(page, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
    page.scrollTop = 500;
    touch(text, 'touchstart', 180);
    page.scrollTop = 600;
    touch(text, 'touchmove', 100);
    touch(text, 'touchend', 100);
    expect(change).not.toHaveBeenCalled();
    touch(text, 'touchstart', 180);
    touch(text, 'touchmove', 100);
    touch(text, 'touchend', 100);
    expect(change).toHaveBeenCalledWith(2);
    change.mockClear();
    const button = page.querySelector('button')!;
    touch(button, 'touchstart', 180);
    touch(button, 'touchend', 100);
    touch(text, 'touchstart', 180, 2);
    touch(text, 'touchend', 100);
    expect(change).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    bounds.mockRestore();
  }
});
