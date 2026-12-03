import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = process.env.WEQ_CHANNEL_ARTIFACTS;
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-channel-home'),
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  optimizeDeps: { entries: ['test/browser/channel-home.html'] },
  resolve: {
    alias: [
      {
        find: /^(?:\.\.\/)+trpc\/client$/,
        replacement: resolve(root, 'test/browser/channel-home.stub.ts'),
      },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 0,
    hmr: false,
    watch: null,
    fs: { allow: [resolve(root, '../..')] },
  },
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
  if (output) await mkdir(output, { recursive: true });
  const base = `http://127.0.0.1:${server.httpServer.address().port}/test/browser/channel-home.html`;
  for (const [name, width, query] of [
    ['wide', 1280, ''],
    ['narrow', 540, ''],
    ['dark', 1280, 'theme=dark'],
    ['without-size', 1280, 'images=url'],
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    // 头像代理在夹具里不可用，其余外部请求一律拦截。
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    );
    await page.goto(`${base}?${query}`);
    await page.locator('.weq-channel-post img').first().waitFor();
    const posts = await page.evaluate(() =>
      [...document.querySelectorAll('.weq-channel-post-images')].map((grid) => ({
        count: Number(grid.getAttribute('data-count')),
        more: grid.querySelector('.weq-channel-post-more')?.textContent ?? null,
        cells: [...grid.children].map((cell) => {
          const box = cell.getBoundingClientRect();
          return [Math.round(box.width), Math.round(box.height)];
        }),
      })),
    );
    const singles = posts.filter(({ count }) => count === 1).map(({ cells }) => cells[0]);
    for (const [cellWidth, cellHeight] of singles) {
      assert.ok(cellWidth <= 320 && cellHeight <= 240, `${name}: 单图 ${cellWidth}x${cellHeight}`);
    }
    if (query === '') {
      // 竖图、横图、全景、方图都按原比例缩进 320×240。
      assert.deepEqual(singles, [
        [135, 240],
        [320, 180],
        [320, 107],
        [240, 240],
      ]);
    } else if (query === 'images=url') {
      assert.ok(
        singles.every(([w, h]) => w === h && w <= 220),
        `${name}: 无尺寸单图按方图兜底`,
      );
    }
    for (const { count, cells } of posts.filter(({ count }) => count > 1)) {
      const [first] = cells;
      assert.ok(
        cells.every(([w, h]) => w === first[0] && h === first[1] && Math.abs(w - h) <= 1),
        `${name}: ${count} 张图应为统一方格 ${JSON.stringify(cells)}`,
      );
    }
    assert.equal(posts.at(-1)?.more, '+3');
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll('.weq-channel-sidebar button')]
        .filter((button) => button.scrollWidth > button.clientWidth + 1)
        .map((button) => button.textContent),
    );
    assert.deepEqual(overflow, [], `${name}: 侧栏条目溢出`);
    if (output) await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
    if (name === 'wide' || name === 'narrow') {
      const publish = page.getByRole('button', { name: '发帖', exact: true });
      assert.equal(await publish.count(), 0, `${name}: 最热首页显示了发帖入口`);
      await page.getByRole('button', { name: '最新', exact: true }).click();
      assert.equal(await publish.count(), 0, `${name}: 最新首页显示了发帖入口`);
      await page
        .getByRole('navigation', { name: '我的频道' })
        .getByRole('button', { name: '天天摄影社', exact: true })
        .click();
      assert.equal(await publish.isEnabled(), true, `${name}: 频道动态可发帖`);
      await page.getByRole('button', { name: '摄影论坛', exact: true }).click();
      if (name === 'narrow') await page.setViewportSize({ width: 390, height: 500 });
      await publish.click();
      const post = page.getByRole('dialog', { name: '发布帖子' });
      for (const [tool, search, pick] of [
        ['提及成员', '搜索成员', post.getByRole('option', { name: '阿青' })],
        ['选择表情', '搜索表情', post.getByRole('button', { name: '微笑' })],
      ]) {
        const button = post.getByRole('button', { name: tool });
        await button.click();
        const field = post.getByRole('textbox', { name: search });
        const [trigger, input] = await Promise.all([button.boundingBox(), field.boundingBox()]);
        assert.ok(
          input && trigger && input.y >= trigger.y + trigger.height,
          `${name}: ${tool}应在工具栏下方`,
        );
        await pick.click();
      }
      await post.getByRole('button', { name: '关闭发帖' }).click();
      await page.getByTitle('查看评论').first().click();
      const comments = page.getByRole('dialog', { name: '评论' });
      await comments.getByRole('button', { name: '提及成员' }).click();
      const [commentInput, memberSearch] = await Promise.all([
        comments.getByRole('textbox', { name: '写评论…' }).boundingBox(),
        comments.getByRole('textbox', { name: '搜索成员' }).boundingBox(),
      ]);
      assert.ok(
        memberSearch && commentInput && memberSearch.y < commentInput.y,
        `${name}: 评论成员面板应在正文上方`,
      );
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('[channel-home] ok');
} finally {
  await browser?.close();
  await server.close();
}
