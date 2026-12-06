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

async function checkComposer(page, dialog, { placeholder, submit, kind }) {
  const editor = dialog.getByRole('textbox', { name: placeholder });
  const face = dialog.getByRole('button', { name: '选择表情' });
  const mention = dialog.getByRole('button', { name: '提及成员' });
  const faceSearch = dialog.getByRole('textbox', { name: '搜索表情' });
  const memberSearch = dialog.getByRole('textbox', { name: '搜索成员' });

  async function checkPosition(trigger, search) {
    const [button, field, input, panel] = await Promise.all([
      trigger.boundingBox(),
      search.boundingBox(),
      editor.boundingBox(),
      dialog.locator('.weq-guild-compose-popover').boundingBox(),
    ]);
    assert.ok(button && field && input && panel);
    assert.ok(
      panel.y >= 0 && panel.y + panel.height <= button.y,
      `${kind}: 面板应在工具栏上方且完整可见`,
    );
    assert.ok(
      Math.abs(panel.y + panel.height - (input.y + input.height)) <= 1 &&
        panel.y < input.y + input.height,
      `${kind}: 面板应贴着输入框底边并覆盖输入框`,
    );
  }

  await editor.click();
  await page.keyboard.insertText('喵喵喵');
  await face.click();
  await checkPosition(face, faceSearch);
  await faceSearch.fill('太阳');
  await dialog.getByRole('button', { name: '太阳' }).click();
  await page.keyboard.insertText('前换后');
  await editor.press('ArrowLeft');
  await editor.press('Shift+ArrowLeft');
  await editor.press('Tab');
  assert.equal(await mention.evaluate((button) => button === document.activeElement), true);
  await page.keyboard.press('Enter');
  await checkPosition(mention, memberSearch);
  await memberSearch.fill('阿青');
  await dialog.getByRole('option', { name: '阿青' }).click();
  await page.keyboard.insertText('继续');

  await page.evaluate(() => {
    window.guildWrite = null;
    window.addEventListener('weq-test-guild-write', (event) => (window.guildWrite = event.detail), {
      once: true,
    });
  });
  await dialog.getByRole('button', { name: submit, exact: true }).click();
  const write = await page.waitForFunction(() => window.guildWrite);
  assert.deepEqual(await write.jsonValue(), {
    kind,
    contents: [
      { type: 'text', text: '喵喵喵' },
      { type: 'face', id: '74' },
      { type: 'text', text: '前' },
      { type: 'mention', tinyId: '100', nickname: '阿青' },
      { type: 'text', text: ' 继续后' },
    ],
  });
}

async function checkMembers(page, name, output) {
  const entry = page.getByRole('button', { name: '成员', exact: true });
  await entry.click();
  const dialog = page.getByRole('dialog', { name: '频道成员' });
  await dialog.getByText('摄影师', { exact: true }).waitFor();
  const identities = await dialog.locator('.weq-guild-member-identity').allTextContents();
  assert.deepEqual(identities.slice(0, 3), ['频道主', '管理员', '摄影师']);
  const list = dialog.locator('.weq-guild-members-body');
  assert.ok(await list.evaluate((element) => element.scrollHeight > element.clientHeight));
  const badge = dialog.getByText('频道主', { exact: true });
  const badgeColor = await badge.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.evaluate(() =>
    document.documentElement.style.setProperty('--weq-accent-effective', '#c34bd4'),
  );
  assert.notEqual(
    await badge.evaluate((element) => getComputedStyle(element).backgroundColor),
    badgeColor,
  );
  await page.evaluate(() =>
    document.documentElement.style.removeProperty('--weq-accent-effective'),
  );
  const { x, y, width, height } = await dialog.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(x >= 0 && y >= 0 && x + width <= viewport.width && y + height <= viewport.height);
  if (output) await dialog.screenshot({ path: resolve(output, `members-${name}.png`) });

  const next = dialog.getByRole('button', { name: '下一页' });
  await next.click();
  await dialog.getByText('下一页加载失败，点击「下一页」重试。').waitFor();
  assert.equal(await badge.isVisible(), true);
  await next.click();
  await dialog.getByText('第 2 页').waitFor();
  assert.equal(await next.isDisabled(), true);
  assert.deepEqual(await dialog.getByRole('listitem').allTextContents(), ['小季普通成员']);
  await dialog.getByRole('button', { name: '上一页' }).click();
  await badge.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
}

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
    if (name !== 'without-size') {
      const entry = page.getByRole('button', { name: '成员', exact: true });
      assert.equal(await entry.count(), 0, `${name}: 首页有频道成员入口`);
      await page
        .getByRole('navigation', { name: '我的频道' })
        .getByRole('button', { name: '天天摄影社', exact: true })
        .click();
      if (name === 'narrow') await page.setViewportSize({ width: 390, height: 500 });
      if (name !== 'wide') {
        await page.getByRole('button', { name: '摄影论坛', exact: true }).click();
      }
      await checkMembers(page, name, output);
      await page.getByRole('button', { name: '首页动态', exact: true }).click();
    }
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
      await checkComposer(page, post, {
        placeholder: '分享点什么…',
        submit: '发布',
        kind: 'post',
      });
      await post.waitFor({ state: 'hidden' });
      await page.getByTitle('查看评论').first().click();
      const comments = page.getByRole('dialog', { name: '评论' });
      await checkComposer(page, comments, {
        placeholder: '写评论…',
        submit: '评论',
        kind: 'comment',
      });
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('[channel-home] ok');
} finally {
  await browser?.close();
  await server.close();
}
