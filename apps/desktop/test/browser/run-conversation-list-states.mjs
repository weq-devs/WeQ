import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = process.env.WEQ_STYLE_ARTIFACTS;
const sample = (row) =>
  row.evaluate((node) => {
    const css = getComputedStyle(node);
    const inset = getComputedStyle(node, '::before');
    const fill = node.classList.contains('pinned') && inset.content !== 'none' ? inset : css;
    const rect = node.getBoundingClientRect();
    return {
      width: rect.width,
      height: rect.height,
      radius: css.borderRadius,
      background: fill.backgroundColor,
      shadow: fill.boxShadow,
      clip: css.backgroundClip,
      outline: css.outlineStyle,
      pinColor: node.querySelector('.row-pinned')
        ? getComputedStyle(node.querySelector('.row-pinned')).color
        : null,
    };
  });
const checkMultiSelection = async (pinned, normal) => {
  for (const row of [pinned, normal])
    await row.evaluate((node) => node.classList.add('is-multiselected'));
  try {
    const selected = await sample(pinned);
    const regular = await sample(normal);
    for (const property of ['background', 'shadow'])
      assert.equal(selected[property], regular[property], `多选应优先于置顶：${property}`);
    return selected;
  } finally {
    for (const row of [pinned, normal])
      await row.evaluate((node) => node.classList.remove('is-multiselected'));
  }
};
const server = await createServer({
  configFile: false,
  root,
  cacheDir: resolve(root, 'node_modules/.vite-conversation-states'),
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      { find: /^.*\/trpc\/client$/, replacement: resolve(root, 'test/browser/trpc.stub.ts') },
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
  const context = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  if (output) await mkdir(output, { recursive: true });
  const results = [];
  const wideStates = new Map();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/test/browser/conversation-list-states.html`,
    );
    await page.locator('.weq-conversation-directory .conversation-row').first().waitFor();
    for (const theme of ['light', 'dark']) {
      for (const style of ['qqnt', 'classic', 'retro']) {
        for (const density of ['comfortable', 'compact']) {
          await page.evaluate(
            (theme) => window.conversationStatesQa.store.getState().setPreference(theme),
            theme,
          );
          await page.waitForFunction(
            (theme) => document.documentElement.dataset.theme === theme,
            theme,
          );
          await page.evaluate(
            ({ theme, style, density }) => {
              const store = window.conversationStatesQa.store.getState();
              store.setComponentStyle(style);
              store.setDensity(density);
              store.setAccent(theme === 'light' ? '#075c30' : '#fff3a1');
              store.setBackground(theme === 'light' ? 'plain' : 'grid');
            },
            { theme, style, density },
          );
          const active = page.locator('.weq-conversation-directory [data-conversation-id="10001"]');
          const inactive = page.locator(
            '.weq-conversation-directory [data-conversation-id="10002"]',
          );
          await page.evaluate(() => window.conversationStatesQa.setAssistant(false));
          await page.mouse.move(width - 1, 899);
          const pinned = page.locator('.weq-conversation-directory [data-conversation-id="10003"]');
          const pinnedIdle = await sample(pinned);
          const normalIdle = await sample(inactive);
          const activeIdle = await sample(active);
          assert.notEqual(
            pinnedIdle.background,
            normalIdle.background,
            `${width}/${theme}/${style}/${density}: 置顶会话应保留主题色底色`,
          );
          const key = `${theme}/${style}/${density}`;
          const multi = await checkMultiSelection(pinned, inactive);
          assert.notEqual(multi.background, pinnedIdle.background, '多选应与仅置顶区分');
          const states = { pinned: pinnedIdle, active: activeIdle, multi };
          if (width === 1280) wideStates.set(key, states);
          else {
            for (const state of ['pinned', 'active', 'multi'])
              for (const property of ['background', 'shadow', 'pinColor'])
                assert.equal(
                  states[state][property],
                  wideStates.get(key)[state][property],
                  `${key}/${state}: 横竖屏应共用 ${property}`,
                );
          }
          await pinned.hover();
          const pinnedHover = await sample(pinned);
          assert.notEqual(pinnedHover.background, pinnedIdle.background, '置顶悬停应有独立反馈');
          await active.hover();
          assert.equal(
            (await sample(active)).background,
            activeIdle.background,
            '悬停不覆盖选中态',
          );
          await inactive.hover();
          const hovered = await sample(inactive);
          assert.equal(pinnedHover.radius, hovered.radius, '置顶与普通行悬停应共用圆角');
          const selected = await sample(active);
          for (const key of ['width', 'height', 'radius', 'clip'])
            assert.equal(
              hovered[key],
              selected[key],
              `${width}/${theme}/${style}/${density}: ${key}`,
            );
          if (output && style === 'qqnt' && density === 'comfortable')
            await page.screenshot({ path: resolve(output, `${width}-${theme}-hover.png`) });
          await inactive.click({ button: 'right' });
          const target = await sample(inactive);
          assert.equal(target.outline, 'solid', '右键菜单应标出目标行');
          await page.keyboard.press('Escape');
          assert.equal(
            await inactive.evaluate((node) => node.classList.contains('is-context-target')),
            false,
            '关闭菜单后清除目标标记',
          );
          await active.click({ button: 'right' });
          assert.equal((await sample(active)).outline, target.outline);
          await page.keyboard.press('Escape');
          await page.evaluate(() => window.conversationStatesQa.setAssistant(true));
          const assistant = page.locator(
            '.weq-conversation-directory [data-conversation-id="10002"]',
          );
          const assistantPinned = page.locator(
            '.weq-conversation-directory [data-conversation-id="10003"]',
          );
          assert.equal(
            (await sample(assistantPinned)).background,
            pinnedIdle.background,
            `${key}: 群助手应共用置顶底色`,
          );
          await assistant.click({ button: 'right' });
          await page.getByRole('menu').waitFor();
          assert.equal(
            (await sample(assistant)).outline,
            target.outline,
            '群助手应使用同一右键目标标记',
          );
          const copy = page.getByRole('menuitem', { name: '复制群号', exact: true });
          await copy.click();
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '10002');
          await copy.getByRole('status').waitFor();
          await page.keyboard.press('Escape');
          results.push({ width, theme, style, density, hovered, selected, target });
        }
      }
    }
  }
  const touchContext = await browser.newContext({ hasTouch: true, reducedMotion: 'reduce' });
  const touchPage = await touchContext.newPage();
  touchPage.on('pageerror', (error) => errors.push(error.message));
  await touchPage.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  let touchCases = 0;
  for (const width of [844, 390]) {
    await touchPage.setViewportSize({ width, height: width === 844 ? 390 : 844 });
    await touchPage.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/test/browser/conversation-list-states.html`,
    );
    await touchPage.locator('.weq-conversation-directory .conversation-row').first().waitFor();
    for (const theme of ['light', 'dark']) {
      for (const style of ['qqnt', 'classic', 'retro']) {
        for (const density of ['comfortable', 'compact']) {
          await touchPage.evaluate(
            (theme) => window.conversationStatesQa.store.getState().setPreference(theme),
            theme,
          );
          await touchPage.waitForFunction(
            (theme) => document.documentElement.dataset.theme === theme,
            theme,
          );
          await touchPage.evaluate(
            ({ theme, style, density }) => {
              const store = window.conversationStatesQa.store.getState();
              store.setComponentStyle(style);
              store.setDensity(density);
              store.setAccent(theme === 'light' ? '#075c30' : '#fff3a1');
            },
            { theme, style, density },
          );
          assert.equal(
            await touchPage.evaluate(() => document.documentElement.dataset.weqInput),
            'touch',
          );
          const row = (id) =>
            touchPage.locator(`.weq-conversation-directory [data-conversation-id="${id}"]`);
          const states = {
            pinned: await sample(row('10003')),
            active: await sample(row('10001')),
            multi: await checkMultiSelection(row('10003'), row('10002')),
          };
          const key = `${theme}/${style}/${density}`;
          for (const state of ['pinned', 'active', 'multi'])
            for (const property of ['background', 'shadow', 'pinColor'])
              assert.equal(
                states[state][property],
                wideStates.get(key)[state][property],
                `${width}/${key}/${state}: 触屏与鼠标应共用 ${property}`,
              );
          touchCases++;
        }
      }
    }
  }
  await touchContext.close();
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        cases: results.length,
        touchCases,
        widths: [1280, 390],
        themes: ['light', 'dark'],
        styles: ['qqnt', 'classic', 'retro'],
        reducedMotion: true,
        errors,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await server.close();
}
