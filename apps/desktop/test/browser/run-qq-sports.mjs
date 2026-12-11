import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = resolve(tmpdir(), 'weq-qq-sports-qa');
const server = await createServer({
  configFile: false,
  root,
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/profile-display.stub.ts'),
      },
      {
        find: /^.*\/hooks\/useQQWriteSession$/,
        replacement: resolve(root, 'test/browser/profile-display.stub.ts'),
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
try {
  await server.listen();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WEQ_BROWSER_EXECUTABLE
      ? { executablePath: process.env.WEQ_BROWSER_EXECUTABLE }
      : {}),
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await mkdir(output, { recursive: true });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/self-profile.html`,
  );
  await page.getByRole('button', { name: 'QQ 运动', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'QQ 运动', exact: true });
  await dialog.waitFor();
  const input = dialog.getByLabel('上报今日步数', { exact: true });
  await input.fill('10000');
  await dialog.getByRole('button', { name: '增加 1000 步' }).click();
  assert.equal(await input.inputValue(), '11000');
  await input.fill('-1');
  assert.equal(
    await dialog.getByRole('button', { name: '上报步数', exact: true }).isDisabled(),
    true,
  );
  for (const [width, theme] of [
    [1180, 'light'],
    [390, 'dark'],
    [320, 'light'],
  ]) {
    await page.setViewportSize({ width, height: 850 });
    await page.evaluate((theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.dataset.theme = theme;
    }, theme);
    await input.fill('4294967295');
    const bounds = await dialog.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    assert.equal(await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.screenshot({ path: resolve(output, `${width}-${theme}.png`) });
  }
  await input.fill('8000');
  await dialog.getByRole('button', { name: '上报步数', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '上报已接收' }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    `QQ sports: input validation, adjustment, accepted feedback and 3 layouts passed. Screenshots: ${output}`,
  );
} finally {
  await browser?.close();
  await server.close();
}
