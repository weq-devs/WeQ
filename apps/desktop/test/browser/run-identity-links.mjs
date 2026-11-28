import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const browsers = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const browserType = browsers[process.env.WEQ_IDENTITY_BROWSER ?? 'chromium'];
const server = await createServer({
  configFile: false,
  optimizeDeps: { entries: ['test/browser/identity-links.html'] },
  root,
  cacheDir: resolve(root, 'node_modules/.vite-identity-links'),
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/relation-profile.stub.ts'),
      },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
const output = resolve(root, '../../node_modules/.cache/identity-links-live');
let browser;
let cases = 0;
try {
  await server.listen();
  await mkdir(output, { recursive: true });
  browser = await browserType.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  for (const width of [320, 390, 1180])
    for (const theme of ['light', 'dark'])
      for (const action of ['profile', 'space']) {
        await page.setViewportSize({ width, height: 850 });
        await page.goto(
          `http://127.0.0.1:${server.httpServer.address().port}/test/browser/identity-links.html?action=${action}${width < 600 ? '&mobile' : ''}`,
        );
        await page.locator('.weq-qzn-comment .weq-qzn-identity-link').waitFor();
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
        }, theme);
        const author = page.locator('.weq-qzn-post-head .weq-qzn-identity-link');
        for (const selector of ['.weq-avatar-img, .weq-avatar-fallback', '.weq-qzn-name']) {
          await author.locator(selector).click();
          assert.equal(
            await page.evaluate(() => document.documentElement.dataset.identityTarget),
            `${action}:10002`,
          );
        }
        await author.focus();
        await page.keyboard.press('Enter');
        assert.equal(
          await page.evaluate(() => document.documentElement.dataset.identityTarget),
          `${action}:10002`,
        );
        const self = page.getByRole('button', { name: '查看我的名片' });
        await self.locator('.avatar').click();
        assert.equal(
          await page.evaluate(() => document.documentElement.dataset.identityTarget),
          'profile:10001',
        );
        await self.locator(width < 600 ? 'strong' : '.app-title-bar-nick').click();
        assert.equal(
          await page.evaluate(() => document.documentElement.dataset.identityTarget),
          'profile:10001',
        );
        const overflow = await page.evaluate(() =>
          [...document.querySelectorAll('.weq-qzn-identity-link, .weq-self-identity-link')]
            .filter((node) => node.scrollWidth > node.clientWidth + 2)
            .map((node) => node.className),
        );
        assert.deepEqual(overflow, []);
        const pageOverflow = await page.evaluate(() =>
          [...document.querySelectorAll('body *')]
            .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
            .map((node) => ({
              className: node.className?.baseVal ?? node.className,
              right: node.getBoundingClientRect().right,
            })),
        );
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          true,
          JSON.stringify({ width, pageOverflow }),
        );
        if (action === 'profile')
          await page.screenshot({ path: resolve(output, `${width}-${theme}.png`) });
        cases++;
      }
  for (const width of [320, 390, 760]) {
    await page.setViewportSize({ width, height: 850 });
    for (const status of ['none', 'online', 'custom']) {
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/test/browser/identity-links.html?action=profile&mobile&status=${status}${status === 'custom' ? '&long-name' : ''}`,
      );
      await page.locator('.weq-mobile-account > strong').waitFor();
      for (const preset of ['classic', 'retro', 'qqnt']) {
        for (const theme of ['light', 'dark']) {
          await page.evaluate(
            ({ preset, theme }) => {
              document.documentElement.dataset.componentStyle = preset;
              document.documentElement.dataset.theme = theme;
            },
            { preset, theme },
          );
          const metrics = await page.locator('.weq-mobile-self-identity').evaluate((identity) => {
            const avatar = identity.querySelector('.avatar').getBoundingClientRect();
            const name = identity.querySelector('strong').getBoundingClientRect();
            const statusNode = identity.querySelector('.weq-mobile-online-status');
            const status = statusNode?.getBoundingClientRect();
            const bottom = status?.bottom ?? name.bottom;
            return {
              centerOffset: Math.abs(avatar.y + avatar.height / 2 - (name.y + bottom) / 2),
              avatarRight: avatar.right,
              nameLeft: name.left,
              overlap: avatar.right > name.left || (status && name.bottom > status.top),
              overflow: document.documentElement.scrollWidth > innerWidth,
              statusPresent: Boolean(status),
              statusIndependent:
                !status ||
                !document
                  .elementFromPoint(status.x + status.width / 2, status.y + status.height / 2)
                  ?.closest('.weq-mobile-account'),
            };
          });
          const context = JSON.stringify({ width, status, preset, theme, metrics });
          assert.ok(metrics.centerOffset <= 0.5, `头像未与右侧整体居中：${context}`);
          assert.ok(!metrics.overlap && !metrics.overflow, context);
          assert.equal(metrics.statusPresent, status !== 'none', context);
          assert.ok(metrics.statusIndependent, `状态被名片入口覆盖：${context}`);
          if (width === 390 && preset === 'classic')
            await page.locator('.weq-mobile-header').screenshot({
              path: resolve(output, `mobile-identity-${status}-${theme}.png`),
            });
          cases++;
        }
      }
    }
  }
  const shortcutUrl = `http://127.0.0.1:${server.httpServer.address().port}/test/browser/identity-links.html?action=profile&shortcut`;
  await page.setViewportSize({ width: 1180, height: 850 });
  await page.goto(shortcutUrl);
  await page.getByRole('button', { name: '查看我的名片' }).locator('.avatar').dblclick();
  assert.equal(
    await page.locator('html').getAttribute('data-identity-activations'),
    '|profile:10001|chat:10001',
  );
  cases++;

  for (const [width, height, action] of [
    [1180, 850, 'chat'],
    [390, 850, 'poke'],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(shortcutUrl);
    const author = page.getByRole('button', { name: '查看 合成作者 的资料' });
    await author.waitFor();
    const box = await author.boundingBox();
    const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    await page.mouse.click(point.x, point.y);
    assert.deepEqual(
      await page.evaluate(
        ({ x, y }) => ({
          activations: document.documentElement.dataset.identityActivations,
          hit: document.elementFromPoint(x, y)?.textContent?.trim(),
        }),
        point,
      ),
      { activations: '|profile:10002', hit: '名片按钮' },
    );
    await page.mouse.click(point.x, point.y);
    assert.equal(
      await page.locator('html').getAttribute('data-identity-activations'),
      `|profile:10002|${action}:10002`,
    );
    assert.equal(
      await page.getByRole('button', { name: '名片按钮' }).count(),
      action === 'poke' ? 1 : 0,
    );
    cases++;
  }

  await page.goto(shortcutUrl);
  const author = page.getByRole('button', { name: '查看 合成作者 的资料' });
  await author.click();
  const cover = page.getByRole('button', { name: '名片按钮' });
  await cover.click();
  assert.equal(
    await page.locator('html').getAttribute('data-identity-activations'),
    '|profile:10002|card:10002',
  );
  await page.keyboard.press('Escape');
  await author.focus();
  await page.keyboard.press('Enter');
  assert.equal(
    await page.locator('html').getAttribute('data-identity-activations'),
    '|profile:10002|card:10002|profile:10002',
  );
  cases += 2;

  const touch = await browser.newPage({ hasTouch: true, isMobile: true });
  await touch.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await touch.goto(`${shortcutUrl}&mobile`);
  await touch.getByRole('button', { name: '查看 合成作者 的资料' }).tap();
  assert.equal(
    await touch.locator('html').getAttribute('data-identity-activations'),
    '|profile:10002',
  );
  await touch.setViewportSize({ width: 850, height: 620 });
  await touch.goto(`${shortcutUrl}&mobile`);
  const self = touch.getByRole('button', { name: '查看我的名片' }).locator('.avatar');
  await self.tap();
  await self.tap();
  assert.equal(
    await touch.locator('html').getAttribute('data-identity-activations'),
    '|profile:10001|chat:10001',
  );
  await touch.close();
  cases += 2;
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ cases, errors }));
} finally {
  await browser?.close();
  await server.close();
}
