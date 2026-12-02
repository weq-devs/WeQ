import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-qzone-feed-paging'),
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  optimizeDeps: { entries: ['test/browser/qzone-feed-paging.html'] },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
let browser;
const errors = [];
try {
  await server.listen();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/qzone-feed-paging.html`,
  );
  const scroll = page.locator('.weq-qzn-scroll');
  await page.locator('[data-feed="feed-0-0"]').waitFor();
  const frames = (count) =>
    page.evaluate(
      (count) =>
        new Promise((resolve) => {
          const step = (left) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve());
          step(count);
        }),
      count,
    );
  // 逐步滚到底，让已读的三页都完成实测。
  for (let round = 0; round < 12; round++) {
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await frames(3);
  }
  await page.evaluate(() => window.qzoneFeedPaging.setLoading(true));
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await frames(3);
  const before = await scroll.evaluate((element) => element.scrollTop);
  await page.evaluate(() => window.qzoneFeedPaging.appendPage());
  await frames(10);
  const after = await scroll.evaluate((element) => ({
    top: element.scrollTop,
    // 新一页的首条应紧接在视口下沿附近，而不是被滚过去。
    firstNew: element.querySelector('[data-feed="feed-3-0"]')?.getBoundingClientRect().top,
    viewportBottom: element.getBoundingClientRect().bottom,
  }));
  assert.ok(
    Math.abs(after.top - before) <= 2,
    `追加下一页后阅读位置被移动：${before} → ${after.top}`,
  );
  assert.ok(
    after.firstNew !== undefined && after.firstNew <= after.viewportBottom,
    '新一页首条应出现在视口内',
  );
  assert.deepEqual(errors, []);
  console.log('qzone feed paging keeps reading position');
} finally {
  await browser?.close();
  await server.close();
}
