import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExportSavePolicy, ReportPageManifest } from '@weq/service';
import { EndPage } from '../src/renderer/src/views/annual-report/pages/EndPage';
import { annualReportExportOutput } from '../src/shared/annual_report_export';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const state = vi.hoisted(() => ({
  year: 2025,
  web: false,
  accountGateway: false,
  albumAccess: vi.fn(async () => ({ qqOnline: false })),
  configId: 'source-a',
  slides: [] as unknown[],
  scope: { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' },
  overlay: { current: null as HTMLDivElement | null },
  prepare: vi.fn(
    async (_intent?: ExportSavePolicy, _output?: unknown): Promise<ExportSavePolicy | null> => ({
      mode: 'before',
      directory: '/fixture/export',
    }),
  ),
  html: vi.fn(async (_input: unknown): Promise<string | null> => 'html-task'),
  pdf: vi.fn(async (_input: unknown): Promise<string | null> => 'pdf-task'),
  png: vi.fn(async (_input: unknown): Promise<string | null> => 'png-task'),
  preload: vi.fn(
    async (_slides: unknown[], _resolve: (url: string) => Promise<string | null>) => {},
  ),
  toast: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/target', () => ({
  get IS_WEB() {
    return state.web;
  },
}));
vi.mock('../src/renderer/src/lib/target.shared', () => ({
  get IS_WEB() {
    return state.web;
  },
}));
vi.mock('../src/renderer/src/lib/accountGateway', () => ({
  get isAccountGateway() {
    return state.accountGateway;
  },
}));
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => {
    const configId = state.configId;
    return {
      binding: { expectedAccountUin: '10001', expectedAccountConfigId: configId },
      settings: { isLoading: false },
      chooseServerLocation: vi.fn(),
      prepareSave: state.prepare,
      isCurrent: () => configId === state.configId,
    };
  },
}));
vi.mock('../src/renderer/src/views/annual-report/reportContext', () => ({
  useReportView: () => ({
    year: state.year,
    slides: state.slides,
    readScope: state.scope,
    overlayHostRef: state.overlay,
  }),
}));
vi.mock('../src/renderer/src/views/annual-report/exportHtml', () => ({
  preloadReportAssets: state.preload,
  buildReportHtml: (year: number) => `<html>report-${year}</html>`,
}));
vi.mock('../src/renderer/src/components/Toast', () => ({
  useToastApi: () => ({ push: state.toast }),
  useToast: () => state.toast,
}));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => ({ push: state.toast }),
  useToast: () => state.toast,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getGroupAlbumAccessState: { query: state.albumAccess },
      annualReport: {
        exportHtml: { mutate: state.html },
        exportPdf: { mutate: state.pdf },
        exportLongImage: { mutate: state.png },
      },
    },
  },
}));
const page: ReportPageManifest = {
  id: 'end',
  title: '结尾',
  description: '',
  order: 99,
  version: '1',
  apiVersion: 1,
  category: 'end',
  enabledByDefault: true,
};
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.year = 2025;
  state.web = false;
  state.accountGateway = false;
  state.albumAccess.mockReset().mockResolvedValue({ qqOnline: false });
  state.configId = 'source-a';
  state.prepare.mockReset().mockResolvedValue({ mode: 'before', directory: '/fixture/export' });
  state.html.mockClear();
  state.pdf.mockClear();
  state.png.mockClear();
  state.toast.mockClear();
  state.preload.mockReset().mockResolvedValue();
});
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.unstubAllGlobals();
});
async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const portal = document.createElement('div');
  document.body.append(portal);
  state.overlay.current = portal;
  const root = createRoot(host);
  const render = () =>
    act(async () => root.render(h(EndPage, { page, data: { year: state.year }, active: true })));
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
    portal.remove();
    state.overlay.current = null;
  });
  await render();
  const layout = process.env.WEQ_REPORT_SAVE_LAYOUT;
  if (layout) {
    mkdirSync(layout, { recursive: true });
    const styles = [
      'index.css',
      'annual-report.css',
      'export-save-actions.css',
      'annual-report-save.css',
    ]
      .map(
        (file) => `<link rel="stylesheet" href="/@fs${resolve('src/renderer/src/styles', file)}">`,
      )
      .join('');
    writeFileSync(
      resolve(layout, state.web ? 'report-web.html' : 'report-desktop.html'),
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${styles}<style>html,body{margin:0;width:100%;height:100%;font-family:system-ui}*,*::before,*::after{box-sizing:border-box}</style><body><main class="weq-report-root">${host.innerHTML}</main></body></html>`,
    );
  }
  return { host, portal, render };
}
async function exportClick(host: HTMLElement, label: string) {
  await act(async () =>
    [...host.querySelectorAll<HTMLButtonElement>('.weq-end-take-btn')]
      .find((node) => node.querySelector('.weq-end-take-name')?.textContent === label)!
      .click(),
  );
}
it.each([
  ['HTML', 'html'],
  ['PDF', 'pdf'],
  ['长图', 'png'],
] as const)('%s 使用真实单文件形态与公共保存，排队不冒称已导出', async (label, format) => {
  const view = await mount();
  await exportClick(view.host, label);
  const output = annualReportExportOutput(2025, format);
  expect(state.prepare).toHaveBeenCalledWith(undefined, {
    kind: 'file',
    name: output.name,
    format,
  });
  expect(state[format]).toHaveBeenCalledWith({
    ...state.scope,
    year: 2025,
    html: '<html>report-2025</html>',
    savePolicy: { mode: 'before', directory: '/fixture/export' },
  });
  expect(state.toast).not.toHaveBeenCalled();
});
it('报告只保留保存按钮，取消位置选择不创建任务', async () => {
  const view = await mount();
  state.prepare.mockResolvedValueOnce(null);
  expect(view.host.querySelector('.weq-save-options')).toBeNull();
  await exportClick(view.host, 'HTML');
  expect(state.prepare.mock.calls[0]![0]).toBeUndefined();
  expect(state.html).not.toHaveBeenCalled();
  expect(state.preload).not.toHaveBeenCalled();
  expect(state.toast).not.toHaveBeenCalled();
});
it('准备位置期间切换来源，不提交旧报告，也不把晚到结果提示给新来源', async () => {
  const view = await mount();
  state.prepare.mockImplementationOnce(async () => {
    state.configId = 'source-b';
    return { mode: 'before', directory: '/fixture/export' };
  });
  await exportClick(view.host, 'HTML');
  expect(state.html).not.toHaveBeenCalled();
  await view.render();
  expect(view.host.querySelector<HTMLButtonElement>('.weq-end-take-btn')!.disabled).toBe(true);
});
it('观看结尾页不读导出图片，换年份后丢弃正在准备的旧导出', async () => {
  const view = await mount();
  expect(state.preload).not.toHaveBeenCalled();
  const oldExport = Promise.withResolvers<void>();
  state.preload.mockReturnValueOnce(oldExport.promise);
  await exportClick(view.host, 'HTML');
  expect(state.preload).toHaveBeenCalledOnce();
  state.year = 2024;
  await view.render();
  await act(async () => oldExport.resolve());
  expect(state.html).not.toHaveBeenCalled();
  await exportClick(view.host, 'HTML');
  expect(state.html).toHaveBeenCalledWith(
    expect.objectContaining({ year: 2024, html: '<html>report-2024</html>' }),
  );
});
it('独立 Web 保留 HTML 保存，不显示需离屏渲染的导出和分享', async () => {
  state.web = true;
  state.albumAccess.mockResolvedValue({ qqOnline: true });
  const view = await mount();
  expect(view.host.querySelectorAll('.weq-end-take-hint')[0]?.textContent).toBe('保存到服务器');
  expect(view.host.querySelector('.weq-save-options')).toBeNull();
  expect(
    [...view.host.querySelectorAll('.weq-end-take-name')].map((node) => node.textContent),
  ).toEqual(['HTML']);
  expect(state.albumAccess).not.toHaveBeenCalled();
  await exportClick(view.host, 'HTML');
  expect(state.html).toHaveBeenCalledOnce();
});
it('桌面内置 Web 保留 PDF 导出和在线时的空间分享', async () => {
  state.web = true;
  state.accountGateway = true;
  state.albumAccess.mockResolvedValue({ qqOnline: true });
  const view = await mount();
  expect(view.host.textContent).toContain('分享到空间');
  await exportClick(view.host, 'PDF');
  expect(state.prepare.mock.calls[0]![0]).toBeUndefined();
  expect(state.pdf).toHaveBeenCalledOnce();
});
it('末页内容过高时优先保留原生滚动，到边缘后再交给报告翻页', async () => {
  const view = await mount();
  const canvas = view.host.querySelector<HTMLElement>('.weq-report-canvas')!;
  Object.defineProperties(canvas, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
  canvas.scrollTop = 10;
  const stage = vi.fn();
  view.host.addEventListener('wheel', stage);
  const first = new WheelEvent('wheel', { deltaY: 20, bubbles: true, cancelable: true });
  view.host.querySelector('.weq-end')!.dispatchEvent(first);
  expect(stage).not.toHaveBeenCalled();
  expect(first.defaultPrevented).toBe(false);
  canvas.scrollTop = 400;
  view.host
    .querySelector('.weq-end')!
    .dispatchEvent(new WheelEvent('wheel', { deltaY: 20, bubbles: true, cancelable: true }));
  expect(stage).toHaveBeenCalledOnce();
});
