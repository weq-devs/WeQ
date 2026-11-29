import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium, webkit } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-mail-audit'),
  plugins: [react(), tailwind()],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      {
        find: /^.*\/trpc\/client$/,
        replacement: resolve(root, 'test/browser/settings-audit.stub.ts'),
      },
      { find: '@renderer', replacement: resolve(root, 'src/renderer/src') },
      { find: '@resources', replacement: resolve(root, '../../resources') },
      { find: '@transport', replacement: resolve(root, 'test/support/transport.stub.ts') },
    ],
  },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
let browser;
const out = process.env.WEQ_MAIL_AUDIT_ARTIFACTS;
try {
  await server.listen();
  const readerOnly = process.argv.includes('--reader-scroll');
  browser = await (readerOnly ? webkit : chromium).launch({ headless: true });
  if (out) await mkdir(out, { recursive: true });
  const errors = [];
  const page = await browser.newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.clear());
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  const base = (scenario) =>
    `http://127.0.0.1:${server.httpServer.address().port}/test/browser/mail-audit.html?scenario=${scenario}`;
  const report = [];
  const viewports = readerOnly
    ? []
    : [
        [1280, 900],
        [390, 844],
      ];
  for (const [width, height] of viewports) {
    for (const theme of ['light', 'dark']) {
      for (const scenario of ['ready', 'empty', 'error', 'connecting']) {
        await page.setViewportSize({ width, height });
        await page.goto(base(scenario));
        await page.evaluate((theme) => {
          window.mailAuditQa.theme.getState().setPreference(theme);
          window.mailAuditQa.theme.getState().setAccent(theme === 'light' ? '#b5243e' : '#81c995');
        }, theme);
        await page.waitForTimeout(700);
        if (out)
          await page.screenshot({
            path: resolve(out, `mail-${width}-${theme}-${scenario}.png`),
          });
        report.push({
          width,
          theme,
          scenario,
          info: await page.evaluate(() => {
            const text = (sel) => document.querySelector(sel)?.textContent?.trim() ?? null;
            return {
              syncState: text('.weq-mail-sync-state'),
              errorBanner: text('.weq-mail-error'),
              connectionTitle: text('.weq-mail-connection h2'),
              folderUnread: [...document.querySelectorAll('.weq-mail-folders small')].map((n) =>
                n.textContent.trim(),
              ),
              hasReader: Boolean(document.querySelector('.weq-mail-reader-shell')),
              rowCount: document.querySelectorAll('.weq-mail-row').length,
            };
          }),
        });
      }
    }
  }
  if (readerOnly) {
    await checkReaderScroll(page, base('reader-scroll'));
    assert.deepEqual(errors, []);
    console.log('QQ 邮箱：竖屏邮件头和正文一起滚动，横屏维持独立正文滚动。');
  } else {
    // 点击一封未读邮件，看阅读态与未读处理
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(base('ready'));
    await page.waitForTimeout(600);
    const firstRow = page.locator('.weq-mail-row').first();
    if (await firstRow.count()) {
      await firstRow.click();
      await page.waitForTimeout(600);
      if (out) await page.screenshot({ path: resolve(out, 'mail-1280-light-reader.png') });
      report.push({
        width: 1280,
        theme: 'light',
        scenario: 'reader',
        info: await page.evaluate(() => ({
          subject:
            document.querySelector('.weq-mail-message-heading h2')?.textContent?.trim() ?? null,
          hasDetail: document.body.getAttribute('data-detail'),
          backButton: document
            .querySelector('.weq-mail-reader-tools button')
            ?.getAttribute('aria-label'),
        })),
      });
    }
    console.log(JSON.stringify({ report, errors: errors.slice(0, 6) }, null, 1));
  }
} finally {
  await browser?.close();
  await server.close();
}

async function checkReaderScroll(page, url) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  await page.locator('.weq-mail-row-main').first().click();
  const toolbar = page.locator('.weq-mail-reader-tools');
  const title = page.getByRole('heading', { name: /产品评审/ });
  const frame = page.locator('iframe[title="邮件正文"]');
  const body = page.frameLocator('iframe[title="邮件正文"]').locator('body');
  await page.waitForFunction(() => {
    const frame = document.querySelector('iframe[title="邮件正文"]');
    return frame?.clientHeight > 1200 && frame.contentDocument?.body?.scrollHeight > 1200;
  });
  const toolbarTop = (await toolbar.boundingBox()).y;
  const box = await frame.boundingBox();
  await page.mouse.move(box.x + 120, box.y + 100);
  await page.mouse.wheel(0, 600);
  await page.waitForFunction(() => {
    const toolbar = document.querySelector('.weq-mail-reader-tools');
    const heading = document.querySelector('.weq-mail-message-heading');
    return heading.getBoundingClientRect().bottom <= toolbar.getBoundingClientRect().bottom;
  });
  assert.equal((await toolbar.boundingBox()).y, toolbarTop);
  assert.equal(await body.evaluate((body) => body.ownerDocument.scrollingElement.scrollTop), 0);
  await page.getByText('评审材料.txt', { exact: true }).scrollIntoViewIfNeeded();

  await page.setViewportSize({ width: 844, height: 390 });
  await title.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const frame = document.querySelector('iframe[title="邮件正文"]');
    return frame.clientHeight < 390 && frame.contentDocument?.body?.scrollHeight > 1200;
  });
  const landscapeTitleTop = (await title.boundingBox()).y;
  await body.evaluate((body) => {
    body.ownerDocument.scrollingElement.scrollTop = 300;
  });
  assert.equal(await body.evaluate((body) => body.ownerDocument.scrollingElement.scrollTop), 300);
  assert.equal((await title.boundingBox()).y, landscapeTitleTop);
}
