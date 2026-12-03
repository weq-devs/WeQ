import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import sharp from 'sharp';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const stub = resolve(root, 'test/browser/contact-card.stub.ts');
const { chromium, webkit } = await import(process.env.WEQ_PLAYWRIGHT_IMPORT ?? 'playwright');
const output = process.env.WEQ_CONTACT_CARD_QA;
const baseline = process.env.WEQ_CONTACT_CARD_BASELINE === '1';
const originals = [
  'components/MemberProfileCard.tsx',
  'components/qq-actions/ProfileLikesRow.tsx',
  'hooks/useCardDisplayNames.ts',
];
const server = await createServer({
  configFile: false,
  root,
  plugins: [
    react(),
    tailwind(),
    {
      name: 'contact-card-fixture',
      load(id) {
        const local = originals.find((name) => id === resolve(root, 'src/renderer/src', name));
        if (baseline && local)
          return execFileSync('git', ['show', `f48bf7ab:apps/desktop/src/renderer/src/${local}`], {
            cwd: root,
            encoding: 'utf8',
          });
      },
      configureServer(server) {
        for (const prefix of ['/resources/qqlevel', '/_asset/qqlevel']) {
          server.middlewares.use(prefix, async (req, res) => {
            const name = (req.url ?? '').split('?')[0];
            if (!/^\/[a-z]+\.png$/.test(name)) {
              res.statusCode = 404;
              res.end();
              return;
            }
            try {
              const image = await readFile(resolve(root, '../../resources/qqlevel', name.slice(1)));
              res.setHeader('content-type', 'image/png');
              res.end(image);
            } catch {
              res.statusCode = 404;
              res.end();
            }
          });
        }
      },
    },
  ],
  define: { 'import.meta.env.VITE_WEQ_TARGET': JSON.stringify('web') },
  resolve: {
    alias: [
      { find: /^.*\/trpc\/client$/, replacement: stub },
      { find: /^.*\/hooks\/useQQWriteSession$/, replacement: stub },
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
if (process.argv.includes('--gestures')) {
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.httpServer.address().port}/test/browser/contact-card.html?gestures&minimal=1`;
    for (const engine of [chromium, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({
          isMobile: true,
          hasTouch: true,
          viewport: { width: 390, height: 844 },
        });
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.route('**/*', (route) =>
          new URL(route.request().url()).hostname === '127.0.0.1'
            ? route.continue()
            : route.abort(),
        );
        await page.goto(url);
        const avatar = page.getByRole('button', { name: '群友头像' });
        const face = avatar.locator('.avatar');
        const card = page.getByRole('dialog', { name: '用户资料' });
        const cardVisual = page.locator('[aria-label="用户资料"]');
        await avatar.waitFor();
        const actions = () =>
          page.evaluate(() =>
            window.contactCardQa.calls
              .map(({ path }) => path)
              .filter((path) => /^fixture\.(poke|chat)$/.test(path)),
          );
        const tapAvatar = async (count) => {
          const { x, y, width, height } = await avatar.boundingBox();
          for (let index = 0; index < count; index++)
            await page.touchscreen.tap(x + width / 2 + index * 6, y + height / 2);
        };
        const fade = (direction) =>
          page.waitForFunction(
            (opening) =>
              document.getAnimations().some(({ effect }) => {
                const node = effect?.target;
                if (!node?.querySelector('[aria-label="用户资料"]')) return false;
                const frames = effect.getKeyframes();
                const from = Number(frames[0]?.opacity);
                const to = Number(frames.at(-1)?.opacity);
                return opening ? from === 0 && to === 1 : node.inert && from > 0 && to === 0;
              }),
            direction === 'in',
            { timeout: 5000 },
          );
        const waitForOpenCard = async () => {
          await card.waitFor();
          await card.evaluate((node) =>
            Promise.all(node.parentElement.getAnimations().map((animation) => animation.finished)),
          );
        };

        await Promise.all([fade('in'), tapAvatar(1)]);
        await waitForOpenCard();
        assert.deepEqual(await actions(), []);
        await Promise.all([
          fade('out'),
          card.getByRole('button', { name: '关闭', exact: true }).click(),
        ]);
        assert.equal(await card.count(), 0);
        // Warm the fixture's lazy chunks so Playwright can deliver consecutive taps in time.
        await page.waitForLoadState('networkidle');
        await cardVisual.first().waitFor({ state: 'detached' });

        await tapAvatar(2);
        assert.ok(await face.evaluate((node) => node.getAnimations().length > 0));
        await card.waitFor({ state: 'hidden', timeout: 5000 });
        assert.deepEqual(await actions(), ['fixture.poke']);
        const { x, y, width, height } = await avatar.boundingBox();
        await page.mouse.dblclick(x + width / 2, y + height / 2);
        await card.waitFor({ state: 'hidden' });
        assert.deepEqual(await actions(), ['fixture.poke', 'fixture.poke']);
        await cardVisual.first().waitFor({ state: 'detached' });
        await page.mouse.click(x + width / 2, y + height / 2);
        await waitForOpenCard();
        await page.mouse.down();
        assert.ok(await face.evaluate((node) => node.getAnimations().length > 0));
        await page.mouse.move(x + width + 10, y + height / 2);
        await page.mouse.up();
        assert.equal(await face.evaluate((node) => node.getAnimations().length), 0);
        assert.equal(await card.count(), 1);
        assert.deepEqual(await actions(), ['fixture.poke', 'fixture.poke']);
        await page.keyboard.press('Escape');
        await cardVisual.first().waitFor({ state: 'detached' });
        await avatar.press('Enter');
        await waitForOpenCard();
        assert.deepEqual(await actions(), ['fixture.poke', 'fixture.poke']);
        await Promise.all([fade('out'), page.keyboard.press('Escape')]);
        await cardVisual.first().waitFor({ state: 'detached' });
        await tapAvatar(1);
        await waitForOpenCard();
        await Promise.all([fade('out'), page.touchscreen.tap(388, 842)]);
        await card.waitFor({ state: 'hidden' });
        const beforeBurst = await actions();
        const burstBounds = await avatar.boundingBox();
        for (let tap = 0; tap < 6; tap++)
          await page.touchscreen.tap(
            burstBounds.x + burstBounds.width / 2,
            burstBounds.y + burstBounds.height / 2,
          );
        const afterBurst = [...beforeBurst, 'fixture.poke', 'fixture.poke', 'fixture.poke'];
        assert.deepEqual(await actions(), afterBurst, 'each consecutive touch pair sends once');
        assert.equal(await card.count(), 0);
        await page.setViewportSize({ width: 844, height: 390 });
        await tapAvatar(2);
        await card.waitFor({ state: 'hidden' });
        assert.deepEqual(await actions(), [...afterBurst, 'fixture.chat']);
        await cardVisual.first().waitFor({ state: 'detached' });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await tapAvatar(1);
        await card.waitFor();
        await page.keyboard.press('Escape');
        assert.equal(await cardVisual.count(), 0);

        // The earlier cases let the new card cover the avatar. Here it remains clickable.
        await page.setViewportSize({ width: 390, height: 844 });
        await avatar.evaluate((node) => {
          Object.assign(node.style, {
            position: 'fixed',
            inset: '2px 2px auto auto',
            marginTop: 0,
          });
        });
        const earlierActions = await actions();
        const afterDoubleClickWindow = () => page.waitForTimeout(340);
        await tapAvatar(1);
        await card.waitFor();
        await afterDoubleClickWindow();
        await card.click({ position: { x: 20, y: 12 } });
        assert.equal(await card.count(), 1, 'clicking inside the card keeps it open');
        await tapAvatar(1);
        assert.equal(await card.count(), 0, 'a new single tap closes the card');
        assert.deepEqual(await actions(), earlierActions);

        await afterDoubleClickWindow();
        await tapAvatar(1);
        await card.waitFor();
        await afterDoubleClickWindow();
        await tapAvatar(2);
        assert.equal(await card.count(), 0, 'a new double tap keeps the card closed');
        assert.deepEqual(await actions(), [...earlierActions, 'fixture.poke']);

        await page.setViewportSize({ width: 844, height: 390 });
        await avatar.click();
        await card.waitFor();
        await afterDoubleClickWindow();
        const bounds = await avatar.boundingBox();
        const centerX = bounds.x + bounds.width / 2;
        const centerY = bounds.y + bounds.height / 2;
        // The browser's click series can outlive WeQ's double-click window.
        await page.mouse.move(centerX, centerY);
        for (const clickCount of [2, 3]) {
          await page.mouse.down({ clickCount });
          await page.mouse.up({ clickCount });
        }
        assert.equal(await card.count(), 0, 'a new mouse double-click keeps the card closed');
        assert.deepEqual(await actions(), [...earlierActions, 'fixture.poke', 'fixture.chat']);
        await page.setViewportSize({ width: 390, height: 844 });
        const priorActions = await actions();
        const faceSize = () => face.evaluate((node) => [node.offsetWidth, node.offsetHeight]);
        const size = await faceSize();
        await tapAvatar(2);
        const feedback = await face.evaluate((node) => {
          const { width, height } = node.getBoundingClientRect();
          return {
            size: [Math.round(width), Math.round(height)],
            outline: getComputedStyle(node).outlineStyle,
          };
        });
        assert.deepEqual(feedback, { size, outline: 'solid' });
        assert.deepEqual(await actions(), [...priorActions, 'fixture.poke']);

        // 第二击偏移 3px 后再移动 2px，仍是轻微抖动，不应算作拖动。
        const jitterBounds = await avatar.boundingBox();
        const jitterX = jitterBounds.x + jitterBounds.width / 2;
        const jitterY = jitterBounds.y + jitterBounds.height / 2;
        await page.mouse.click(jitterX, jitterY);
        await page.mouse.move(jitterX + 3, jitterY);
        await page.mouse.down();
        await page.mouse.move(jitterX + 5, jitterY);
        await page.mouse.up();
        assert.deepEqual(
          await actions(),
          [...priorActions, 'fixture.poke', 'fixture.poke'],
          'small movement during the second press is measured from that press',
        );

        const afterJitter = await actions();
        await page.mouse.click(jitterX, jitterY);
        await page.mouse.move(jitterX + 3, jitterY);
        await page.mouse.down();
        await page.mouse.move(jitterX - 3, jitterY);
        await page.mouse.up();
        assert.deepEqual(
          await actions(),
          afterJitter,
          'dragging beyond the second press tolerance cancels even near the first click',
        );
        assert.deepEqual(errors, []);
        console.log(`${engine.name()}: profile gestures and fades passed`);
      } finally {
        await browser.close();
      }
    }
  } finally {
    await server.close();
  }
  process.exit(0);
}
let browser;
const report = [];
async function checkPrivileges(scope) {
  const icons = scope.locator('.weq-profile-privileges img');
  assert.equal(await icons.count(), 2);
  await icons.first().scrollIntoViewIfNeeded();
  await icons.evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
  const sizes = await icons.evaluateAll((images) =>
    images.map((image) => {
      const bounds = image.getBoundingClientRect();
      return {
        width: bounds.width,
        height: bounds.height,
        naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight,
        fit: getComputedStyle(image).objectFit,
      };
    }),
  );
  assert.deepEqual(
    sizes.map(({ naturalWidth, naturalHeight }) => [naturalWidth, naturalHeight]),
    [
      [512, 512],
      [640, 128],
    ],
  );
  assert.ok(
    sizes.every(({ width, height, fit }) => width === 22 && height === 22 && fit === 'contain'),
    `特权图标应限制在 22px 内并保持图片比例: ${JSON.stringify(sizes)}`,
  );
  const alignment = await icons.first().evaluate((image) => {
    const value = image.closest('.weq-profile-data-value').getBoundingClientRect();
    const bounds = image.getBoundingClientRect();
    return { left: bounds.left - value.left, top: bounds.top - value.top };
  });
  assert.deepEqual(alignment, { left: 0, top: 0 }, '特权图标应与其他字段值左对齐且无顶部偏移');
  const centerOffset = await icons.first().evaluate((image) => {
    const row = image.closest('.weq-profile-data-row');
    const label = row.querySelector('.weq-profile-data-label').getBoundingClientRect();
    const privileges = image.parentElement.getBoundingClientRect();
    return Math.abs(label.top + label.height / 2 - (privileges.top + privileges.height / 2));
  });
  assert.ok(centerOffset < 0.5, `特权图标应与字段名垂直居中，实际偏移 ${centerOffset}px`);
}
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
  await page.route('**/_avatar/fetch?*', async (route) => {
    const src = new URL(route.request().url()).searchParams.get('src');
    if (!src?.startsWith('https://fixture.invalid/privilege-')) return route.abort();
    const wide = src.endsWith('privilege-wide.png');
    const body = await sharp({
      create: {
        width: wide ? 640 : 512,
        height: wide ? 128 : 512,
        channels: 4,
        background: '#cf304b',
      },
    })
      .png()
      .toBuffer();
    await route.fulfill({ contentType: 'image/png', body });
  });
  if (output) await mkdir(output, { recursive: true });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/test/browser/contact-card.html`;
  if (!baseline) {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${url}?history-speech`);
    const history = page.getByRole('button', { name: '历史称呼', exact: true });
    await history.click();
    await page.getByRole('button', { name: '查看使用时段' }).click();
    const speech = page.getByRole('button', { name: '查看本群发言' });
    await speech.scrollIntoViewIfNeeded();
    const entry = await speech.boundingBox();
    await speech.press('Enter');
    const popover = page.getByRole('dialog', { name: '本群发言', exact: true });
    await popover.getByText('合成本群发言').waitFor();
    const box = await popover.boundingBox();
    assert.ok(box.width <= 390 && box.x >= 0 && box.x + box.width <= 390);
    assert.ok(box.height <= 362 && box.y >= 0 && box.y + box.height <= 800);
    assert.ok(box.y + box.height <= entry.y || box.y >= entry.y + entry.height);
    const call = await page.evaluate(() =>
      window.contactCardQa.calls.find(({ path }) => path === 'account.browseConversation'),
    );
    assert.equal(call.input.conv, '10003');
    assert.equal(call.input.filter.sender, 'u_sample');
    if (output) await page.screenshot({ path: resolve(output, 'history-speech-popover.png') });
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached' });
    assert.ok(await speech.evaluate((node) => node === document.activeElement));
    assert.equal((await speech.boundingBox()).y, entry.y);
    assert.equal(await history.getAttribute('aria-expanded'), 'true');
    await page.getByRole('button', { name: '收起使用时段' }).waitFor();
    await speech.click();
    await popover.waitFor();
    await page.getByText('联系人资料', { exact: true }).click();
    await popover.waitFor({ state: 'detached' });
    assert.equal(await history.getAttribute('aria-expanded'), 'true');
    report.push({ kind: 'history-speech-popover', calls: [call] });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  await page.goto(`${url}?slow=1`);
  await page.locator('.weq-member-pop').waitFor();
  await page.getByText('林同学', { exact: true }).waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  const firstPaint = await page.locator('.weq-profile-name').evaluate((node) => ({
    text: node.textContent,
    width: node.getBoundingClientRect().width,
    pending: window.contactCardQa.pendingProfiles,
  }));
  assert.ok(firstPaint.width > 0 && firstPaint.pending > 0);
  report.push({ kind: 'first-paint', calls: [], evidence: firstPaint });
  if (output)
    await page.screenshot({
      path: resolve(output, `${baseline ? 'baseline' : 'current'}-first-paint.png`),
    });
  await page.waitForFunction(() => window.contactCardQa.pendingProfiles === 0);
  await page.waitForTimeout(300);
  const cold = await page.evaluate(() => window.contactCardQa.calls);
  report.push({ kind: baseline ? 'baseline' : 'cold', calls: cold });
  if (!baseline) {
    const card = page.locator('.weq-contact-card');
    assert.match(await card.locator('.weq-contact-title-line').innerText(), /正在听音乐/);
    assert.match(
      await card.locator('.weq-contact-identity-body').innerText(),
      /QQ\s+10002.*QID\s+sample-person/s,
    );
    assert.deepEqual(
      await card.locator('.weq-contact-identity-body .weq-profile-data-label').allTextContents(),
      ['备注', 'QQ', 'QID', '个性签名'],
    );
    assert.equal(await card.locator('.weq-contact-meta .weq-contact-number').count(), 0);
    assert.equal(await card.locator('.weq-contact-signature').count(), 1);
    assert.equal(
      await card.locator('[data-profile-field="qid"], [data-profile-field="status"]').count(),
      0,
    );
    assert.equal(
      await card.locator('[data-profile-field="birthday"] .weq-profile-data-label svg').count(),
      0,
    );
    assert.equal(await card.locator('.weq-profile-data-label svg').count(), 0);
    const levelSection = card
      .locator('.weq-profile-section-block')
      .filter({ has: page.getByText('QQ 等级', { exact: true }) });
    assert.equal(await levelSection.locator('h3').innerText(), 'QQ 账号');
    const level = levelSection.locator('.weq-qq-level');
    assert.equal(await level.innerText(), '32');
    assert.equal(await level.getAttribute('title'), 'QQ 等级 32 级');
    await page.waitForFunction(() => {
      const images = Array.from(document.querySelectorAll('.weq-contact-card .weq-qq-level img'));
      return images.length === 2 && images.every((image) => image.naturalWidth > 0);
    });
    for (const [field, section] of [
      ['company', '个人资料'],
      ['labels', '个性展示'],
      ['privileges', 'QQ 账号'],
      ['common', '与我的关系'],
    ]) {
      assert.equal(
        await card
          .locator('.weq-profile-section-block')
          .filter({ has: page.locator(`[data-profile-field="${field}"]`) })
          .locator('h3')
          .innerText(),
        section,
      );
    }
    assert.equal(
      await card.locator('[data-profile-field="common"] .weq-profile-data-row').count(),
      2,
    );
    const identityRows = card.locator('.weq-contact-identity-body .weq-profile-data-row');
    const accountRows = levelSection.locator('.weq-profile-data-row');
    const rowFormat = (node) => {
      const style = getComputedStyle(node);
      return [style.gridTemplateColumns, style.fontSize, style.minHeight, style.paddingBlock];
    };
    assert.deepEqual(
      await identityRows.first().evaluate(rowFormat),
      await accountRows.first().evaluate(rowFormat),
    );
    await page.context().grantPermissions(['clipboard-write', 'clipboard-read']);
    await card.getByTitle('复制 QQ 号码', { exact: true }).click();
    await card.locator('.weq-copy-feedback').waitFor();
    assert.equal(
      await card
        .locator('.weq-copy-feedback')
        .evaluate((node) => getComputedStyle(node).animationName),
      'weq-copy-fade',
    );
    assert.ok(
      await card.locator('.weq-copy-feedback').evaluate((node) => {
        const animation = node.getAnimations()[0];
        animation.pause();
        animation.currentTime = 1650;
        const opacity = Number.parseFloat(getComputedStyle(node).opacity);
        animation.play();
        return opacity > 0 && opacity < 0.5;
      }),
    );
    await card.locator('.weq-copy-feedback').waitFor({ state: 'detached' });
    // 昵称可点值复制，说明类资料保持可选择文本。
    const name = card.locator('.weq-profile-name').first();
    assert.equal(await name.evaluate((node) => getComputedStyle(node).userSelect), 'text');
    const beforeName = await name.textContent();
    await name.click();
    await name.getByRole('status').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), beforeName);
    for (const field of ['company', 'description']) {
      const value = card.locator(`[data-profile-field="${field}"] .weq-profile-data-value`);
      assert.equal(await value.locator('.weq-copy-target').count(), 0);
      assert.equal(await value.evaluate((node) => getComputedStyle(node).userSelect), 'text');
      await value.click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), beforeName);
    }
    const email = card.locator('[data-profile-field="email"] .weq-profile-data-value');
    assert.equal(await email.innerText(), 'sample@example.invalid');
    assert.equal(await email.locator('button').count(), 1);
    assert.equal(await email.locator('button svg').count(), 0);
    await email.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node.querySelector('button'));
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await email.locator('button').evaluate((node) => node.click());
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), beforeName);
    await page.evaluate(() => document.getSelection().removeAllRanges());
    await email.locator('button').click();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      'sample@example.invalid',
    );
    await email.locator('.weq-copy-feedback').waitFor();
    await email.locator('.weq-copy-feedback').waitFor({ state: 'detached' });
    const previousSettings = await page.evaluate(() => {
      const qa = window.contactCardQa;
      const previous = qa.settings;
      qa.configure({ ...previous, visible: { ...previous.visible, uid: true } });
      return previous;
    });
    await card.getByTitle('复制 UID', { exact: true }).click();
    assert.deepEqual(
      await card.locator('.weq-contact-identity-body .weq-profile-data-label').allTextContents(),
      ['备注', 'QQ', 'QID', 'UID', '个性签名'],
    );
    await card.locator('.weq-copy-feedback').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'u_sample');
    await card.locator('.weq-copy-feedback').waitFor({ state: 'detached' });
    if (output) {
      await card.evaluate((node) => {
        node.scrollTop = 0;
      });
      await page.screenshot({ path: resolve(output, 'identity-five-rows.png') });
    }
    await page.evaluate((settings) => window.contactCardQa.configure(settings), previousSettings);
    const signature = card.locator('.weq-contact-signature');
    await signature.getByRole('button', { name: '展开' }).click();
    assert.equal(
      await signature
        .locator('.weq-contact-signature-text')
        .evaluate((node) => node.scrollHeight > node.clientHeight + 1),
      false,
    );
    await signature.getByRole('button', { name: '收起' }).click();
    const signatureSettings = await page.evaluate(() => {
      const previous = window.contactCardQa.settings;
      window.contactCardQa.configure({
        ...previous,
        visible: { ...previous.visible, signature: false, signatureUpdated: true },
      });
      return previous;
    });
    await signature.locator('.weq-contact-signature-time').waitFor();
    assert.equal(await signature.locator('button').count(), 0);
    assert.equal(await card.locator('[data-profile-field="signatureUpdated"]').count(), 0);
    await page.evaluate((settings) => window.contactCardQa.configure(settings), signatureSettings);
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
        }, theme);
        if (output) {
          await card.evaluate((node) => {
            node.scrollTop = 0;
          });
          await page.screenshot({ path: resolve(output, `${theme}-${width}-identity.png`) });
        }
        assert.equal(await card.getByRole('navigation', { name: '更多资料' }).count(), 0);
        assert.equal(await card.locator('.weq-contact-more').count(), 0);
        assert.equal(await card.locator('.weq-contact-overflow').count(), 0);
        assert.deepEqual(await card.locator('.weq-contact-actions > button').allTextContents(), [
          '打开会话',
          '预览消息',
          '本群发言',
          '查看空间',
          '在线资料',
          '聊天分析',
        ]);
        await checkPrivileges(card);
        const layout = await card.locator('.weq-contact-actions > button').evaluateAll((buttons) =>
          buttons.map((node) => {
            const style = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            const icon = node.querySelector('svg').getBoundingClientRect();
            return {
              direction: style.flexDirection,
              height: rect.height,
              appearance: {
                background: style.backgroundColor,
                border: style.border,
                radius: style.borderRadius,
                color: style.color,
                fontSize: style.fontSize,
                fontWeight: style.fontWeight,
                padding: style.padding,
                width: rect.width,
                height: rect.height,
              },
              fits:
                rect.left >= node.parentElement.getBoundingClientRect().left &&
                rect.right <= node.parentElement.getBoundingClientRect().right &&
                node.scrollWidth <= node.clientWidth,
              centered: Math.abs(icon.top + icon.height / 2 - (rect.top + rect.height / 2)) < 2,
            };
          }),
        );
        assert.ok(
          layout.length === 6 &&
            layout.every((item) => item.direction === 'row' && item.centered && item.fits),
        );
        // 主操作（打开会话）填充、其余描边：主次各自内部样式一致。
        assert.notEqual(layout[0].appearance.background, layout[1].appearance.background);
        for (const item of layout.slice(1))
          assert.deepEqual(item.appearance, layout[1].appearance, '所有次操作按钮样式应一致');
        const bounds = await card.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
        const expandBounds = await card
          .getByRole('button', { name: '打开完整资料页', exact: true })
          .boundingBox();
        const closeBounds = await card
          .getByRole('button', { name: '关闭', exact: true })
          .boundingBox();
        assert.ok(expandBounds.x + expandBounds.width <= closeBounds.x);
        assert.ok(
          expandBounds.x >= bounds.x &&
            closeBounds.x + closeBounds.width <= bounds.x + bounds.width,
        );
        if (output)
          await page.screenshot({ path: resolve(output, `fixed-card-${theme}-${width}.png`) });
        await card.getByTitle('复制 QQ 号码', { exact: true }).click();
        const feedback = card.locator('.weq-copy-feedback');
        await feedback.waitFor();
        const feedbackBounds = await feedback.boundingBox();
        assert.ok(feedbackBounds.x >= 0 && feedbackBounds.x + feedbackBounds.width <= width);
        assert.equal(await feedback.innerText(), '已复制');
        if (output)
          await page.screenshot({ path: resolve(output, `copy-feedback-${theme}-${width}.png`) });
        await feedback.waitFor({ state: 'detached' });
      }
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await card.getByTitle('复制 QQ 号码', { exact: true }).click();
    await card.locator('.weq-copy-feedback').waitFor();
    assert.equal(
      await card
        .locator('.weq-copy-feedback')
        .evaluate((node) => getComputedStyle(node).animationName),
      'none',
    );
    await card.locator('.weq-copy-feedback').waitFor({ state: 'detached' });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 1280, height: 900 });
    report.push({ kind: 'card-layout-and-copy', calls: [] });
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.configure({ ...qa.settings, visible: { ...qa.settings.visible, likes: true } });
    });
    await page.getByText('累计获赞', { exact: true }).waitFor();
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.style.setProperty(
            '--weq-accent-effective',
            theme === 'dark' ? '#47bc97' : '#c64556',
          );
        }, theme);
        await card.getByRole('button', { name: '查看资料卡点赞', exact: true }).click();
        const dialog = page
          .getByRole('dialog')
          .filter({ has: page.locator('.weq-profile-like-dialog') });
        await dialog.waitFor();
        await dialog.evaluate((node) =>
          Promise.all(node.getAnimations().map((animation) => animation.finished)),
        );
        const presentation = await dialog.evaluate((node) => {
          const layer = node.closest('.weq-dialog-layer');
          const total = node.querySelector('.weq-profile-like-total strong');
          const bounds = node.getBoundingClientRect();
          const number = total.getBoundingClientRect();
          return {
            modal: node.getAttribute('aria-modal'),
            backdrop: getComputedStyle(layer).backgroundColor,
            pointerEvents: getComputedStyle(layer).pointerEvents,
            text: total.textContent,
            fontSize: Number.parseFloat(getComputedStyle(total).fontSize),
            centered:
              Math.abs(number.left + number.width / 2 - (bounds.left + bounds.width / 2)) < 1,
          };
        });
        assert.equal(presentation.modal, null);
        assert.equal(presentation.backdrop, 'rgba(0, 0, 0, 0)');
        assert.equal(presentation.pointerEvents, 'none');
        assert.equal(presentation.text, '128');
        assert.equal(presentation.fontSize, 40);
        assert.ok(presentation.centered);
        const panel = await dialog.boundingBox();
        assert.ok(
          panel.x >= 8 && panel.x + panel.width <= width - 8,
          JSON.stringify({ width, theme, panel }),
        );
        assert.ok(panel.y >= 8 && panel.y + panel.height <= 892);
        if (width === 1280) {
          const source = await card
            .getByRole('button', { name: '查看资料卡点赞', exact: true })
            .boundingBox();
          assert.ok(Math.abs(panel.x - (source.x + source.width + 8)) < 1);
          assert.ok(Math.abs(panel.y - Math.max(8, Math.min(source.y, 892 - panel.height))) < 1);
        }
        if (output)
          await page.screenshot({ path: resolve(output, `profile-like-${theme}-${width}.png`) });
        await dialog.getByRole('button', { name: '自定义点赞次数', exact: true }).click();
        await dialog.getByRole('spinbutton', { name: '资料卡点赞次数', exact: true }).fill('7');
        assert.equal(
          await dialog.getByRole('button', { name: '确认点赞', exact: true }).isEnabled(),
          true,
        );
        await dialog.getByRole('button', { name: '取消自定义点赞', exact: true }).click();
        await dialog.getByRole('button', { name: '关闭资料卡点赞', exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
        assert.equal(await card.count(), 1);
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    report.push({ kind: 'profile-like-side-panel', calls: [] });
    // 底部移除点赞入口；累计获赞数值仍沿用上面的面板验证。
    assert.equal(await page.getByRole('button', { name: '赞资料卡', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '预览空间', exact: true }).count(), 0);
    assert.ok(
      !cold.some((call) =>
        /energy|friendClue|friendNotesState|educationHistory|signatureHistory|personalityPhotos|qzone.posts|browseConversation/.test(
          call.path,
        ),
      ),
    );
    assert.ok(
      cold
        .filter((call) => call.path.endsWith('peerStats'))
        .every((call) => JSON.stringify(call.input.fields) === '["level"]'),
    );
    await card.getByRole('button', { name: '没有照片的标签', exact: true }).click();
    await page.getByText('暂无照片', { exact: true }).waitFor();
    assert.equal(await page.locator('.weq-extras-dialog').count(), 0);
    await page.getByRole('button', { name: '关闭标签相册', exact: true }).click();
    await card.getByRole('button', { name: '打开完整资料页', exact: true }).press('Enter');
    const workspace = page.locator('.weq-contact-workspace-v2');
    assert.equal(await workspace.locator('.weq-qq-level').innerText(), '32');
    assert.equal(await workspace.locator('.weq-qq-level').getAttribute('title'), 'QQ 等级 32 级');
    await page.getByRole('button', { name: '在线资料', exact: true }).click();
    const online = page.getByRole('dialog', { name: '在线 QQ 资料', exact: true });
    assert.equal(await online.locator('.weq-qq-level').innerText(), '');
    assert.equal(await online.locator('.weq-qq-level').getAttribute('title'), 'QQ 等级 64 级');
    assert.match(await online.locator('.weq-qq-level img').getAttribute('src'), /crown\.png$/);
    await online.getByRole('button', { name: '关闭在线 QQ 资料' }).click();
    const expanded = await page.evaluate(() => window.contactCardQa.calls);
    assert.equal(expanded.filter((call) => call.path === 'account.getProfile').length, 1);
    assert.equal(expanded.filter((call) => call.path === 'account.getCardDisplayNames').length, 1);
    assert.equal(await page.getByRole('button', { name: '标签相册', exact: true }).count(), 0);
    await page.getByRole('button', { name: /没有照片的标签/ }).click();
    await page.getByText('暂无照片', { exact: true }).waitFor();
    assert.equal(await page.locator('.weq-label-album').count(), 1);
    await page.getByRole('button', { name: '关闭标签相册', exact: true }).click();
    assert.equal(
      (await page.evaluate(() => window.contactCardQa.calls)).filter((call) =>
        call.path.endsWith('personalityPhotos'),
      ).length,
      0,
    );
    for (const width of [1280, 390, 320])
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.style.setProperty(
            '--weq-accent-effective',
            theme === 'dark' ? '#47bc97' : '#c64556',
          );
        }, theme);
        await page.getByRole('button', { name: '资料页', exact: true }).click();
        if (width > 720) await page.getByRole('button', { name: '概览', exact: true }).click();
        else await page.getByRole('tab', { name: '概览', exact: true }).click();
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        );
        assert.equal(overflow, false);
        await checkPrivileges(page.locator('.weq-contact-workspace-v2'));
        if (output) await page.screenshot({ path: resolve(output, `${theme}-${width}-page.png`) });
        await page.getByRole('button', { name: '名片设置', exact: true }).click();
        await page.getByRole('switch', { name: 'QQ 能量值', exact: true }).waitFor();
        const settings = page.locator('[data-setting-id="contact-card"]');
        assert.equal(await settings.locator(':scope > .weq-set-card').count(), 7);
        assert.equal(await settings.locator('.weq-set-card .weq-set-card').count(), 0);
        assert.equal(
          await settings.getByText('可点击顶部头像预览效果', { exact: true }).count(),
          1,
        );
        assert.equal(await settings.locator('[data-setting-id="contact-card-preview"]').count(), 0);
        assert.deepEqual(await settings.locator('.weq-set-card-title').allTextContents(), [
          '身份区',
          '群内资料',
          '个人资料',
          '与我的关系',
          '个性展示',
          'QQ 账号',
          '机器人信息',
        ]);
        assert.deepEqual(
          await settings
            .locator('#contact-card-identity-sort li:has(button[draggable])')
            .evaluateAll((rows) => rows.map((row) => row.dataset.field)),
          ['remark', 'qqNumber', 'qid', 'uid', 'signature'],
        );
        assert.equal(await settings.getByRole('button', { name: /^(上移|下移)/ }).count(), 0);
        assert.equal(
          await settings.locator('.weq-contact-sort-item').count(),
          await settings.getByRole('switch').count(),
        );
        assert.equal(
          await settings
            .locator('.weq-autosave')
            .evaluate((node) => node.getBoundingClientRect().height),
          0,
        );
        for (const [id, orderKey] of [
          ['contact-card-basic-sort', 'order'],
          ['contact-card-social-sort', 'order'],
          ['contact-card-display-sort', 'order'],
          ['contact-card-account-sort', 'order'],
          ['contact-card-bot-sort', 'order'],
          ['contact-card-group-sort', 'groupOrder'],
        ]) {
          const list = page.locator(`#${id}`);
          await list.evaluate((node) => node.scrollIntoView({ block: 'start' }));
          const before = await list
            .locator('li')
            .evaluateAll((rows) => rows.map((row) => row.dataset.field));
          const savedBefore = await page.evaluate(
            (orderKey) => window.contactCardQa.settings[orderKey],
            orderKey,
          );
          await page.waitForFunction(
            (id) => !document.querySelector(`#${id} .weq-contact-sort-handle`).disabled,
            id,
          );
          await list.locator('.weq-contact-sort-handle').first().dragTo(list.locator('li').nth(1));
          const expected = [before[1], before[0], ...before.slice(2)];
          let index = 0;
          const savedExpected = savedBefore.map((key) =>
            before.includes(key) ? expected[index++] : key,
          );
          await page.waitForFunction(
            ({ id, expected }) =>
              JSON.stringify(
                [...document.querySelectorAll(`#${id} li`)].map((row) => row.dataset.field),
              ) === JSON.stringify(expected),
            { id, expected },
          );
          assert.deepEqual(
            await list.locator('li').evaluateAll((rows) => rows.map((row) => row.dataset.field)),
            expected,
          );
          await page.waitForFunction(
            ({ orderKey, expected }) =>
              JSON.stringify(window.contactCardQa.settings[orderKey]) === JSON.stringify(expected),
            { orderKey, expected: savedExpected },
          );
          // 拖拽不会改变开关；键盘用户仍能在把手上调整顺序。
          const handle = list.locator('.weq-contact-sort-handle').nth(1);
          await handle.focus();
          await handle.press('ArrowUp');
          await page.waitForFunction(
            ({ orderKey, before }) =>
              JSON.stringify(window.contactCardQa.settings[orderKey]) === JSON.stringify(before),
            { orderKey, before: savedBefore },
          );
          await list.locator('.weq-contact-sort-handle').first().press('ArrowUp');
          await list.locator('.weq-contact-sort-handle').last().press('ArrowDown');
          assert.deepEqual(
            await list.locator('li').evaluateAll((rows) => rows.map((row) => row.dataset.field)),
            before,
          );
        }
        const visibilityBefore = await page.evaluate(() => window.contactCardQa.settings.visible);
        const orderBeforeCrossDrop = await page.evaluate(() => window.contactCardQa.settings.order);
        await settings
          .locator('#contact-card-display-sort')
          .evaluate((node) => node.scrollIntoView({ block: 'start' }));
        await settings
          .locator('#contact-card-display-sort .weq-contact-sort-handle')
          .first()
          .dragTo(settings.locator('#contact-card-account-sort li').first());
        assert.deepEqual(
          await page.evaluate(() => window.contactCardQa.settings.order),
          orderBeforeCrossDrop,
        );
        await settings.getByRole('button', { name: '全部隐藏', exact: true }).click();
        await page.waitForFunction(() =>
          Object.values(window.contactCardQa.settings.visible).every((value) => !value),
        );
        assert.equal(await settings.getByRole('switch', { checked: true }).count(), 0);
        await settings.getByRole('button', { name: '全部显示', exact: true }).click();
        await page.waitForFunction(() =>
          Object.values(window.contactCardQa.settings.visible).every(Boolean),
        );
        assert.equal(await settings.getByRole('switch', { checked: false }).count(), 0);
        await page.evaluate(
          (visible) =>
            window.contactCardQa.configure({ ...window.contactCardQa.settings, visible }),
          visibilityBefore,
        );
        const energy = page.getByRole('switch', { name: 'QQ 能量值', exact: true });
        const previousEnergy = (await energy.getAttribute('aria-checked')) === 'true';
        await energy.click();
        await page.waitForFunction(
          (previous) => window.contactCardQa.settings.visible.energy !== previous,
          previousEnergy,
        );
        await energy.click();
        await page.waitForFunction(
          (previous) => window.contactCardQa.settings.visible.energy === previous,
          previousEnergy,
        );
        assert.equal(await page.getByText('能量等级', { exact: false }).count(), 0);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false,
        );
        await page.evaluate(() => {
          document.scrollingElement.scrollTop = 0;
          document.querySelector('.fixture-body').scrollTop = 0;
        });
        if (output)
          await page.screenshot({ path: resolve(output, `${theme}-${width}-settings.png`) });
        if (output) {
          await settings.locator('#contact-card-bot-sort').scrollIntoViewIfNeeded();
          await page.screenshot({ path: resolve(output, `${theme}-${width}-settings-lower.png`) });
        }
      }
    await page.goto(`${url}?short-signature=1`);
    await page.locator('.weq-contact-signature-text').waitFor();
    assert.equal(
      await page.locator('.weq-contact-signature button:not(.weq-contact-signature-text)').count(),
      0,
    );
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.configure({
        ...qa.settings,
        visible: { ...qa.settings.visible, qid: false, status: false },
      });
    });
    assert.equal(await page.getByTitle('复制 QID', { exact: true }).count(), 0);
    assert.doesNotMatch(await page.locator('.weq-contact-title-line').innerText(), /正在听音乐/);
    report.push({ kind: 'short-signature-and-identity-settings', calls: [] });
    await page.locator('.weq-contact-signature-text').click();
    await page.getByRole('dialog', { name: '个性签名', exact: true }).waitFor();
    assert.equal(await page.locator('.weq-member-pop').count(), 1);
    assert.equal(await page.locator('.weq-contact-workspace-v2').count(), 0);
    assert.equal(await page.locator('[aria-modal="true"]').count(), 0);
    report.push({ kind: 'signature-history-popover', calls: [] });
    await page.goto(`${url}?minimal=1&preferences-loading=1`);
    await page.locator('.weq-member-pop').waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const waitingPreferences = await page.evaluate(() => window.contactCardQa.calls);
    assert.ok(
      !waitingPreferences.some((call) =>
        /peerStats|peerHome|peerQqShow|profileExtras|commonRelationships|friendClue|friendNotesState/.test(
          call.path,
        ),
      ),
    );
    report.push({ kind: 'preferences-loading', calls: waitingPreferences });
    await page.evaluate(() => {
      window.contactCardQa.preferencesReady = true;
      window.contactCardQa.notify();
    });
    await page.locator('.weq-member-pop').waitFor();
    await page.waitForTimeout(250);
    const minimal = await page.evaluate(() => window.contactCardQa.calls);
    assert.ok(
      !minimal.some((call) =>
        /peerStats|peerHome|peerQqShow|profileExtras|commonRelationships|friendClue|friendNotesState/.test(
          call.path,
        ),
      ),
    );
    assert.equal(await page.getByRole('button', { name: '预览空间', exact: true }).count(), 0);
    report.push({ kind: 'minimal', calls: minimal });
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.mode = 'nonfriend';
      qa.notify();
    });
    await page.getByText('非好友', { exact: true }).waitFor();
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.mode = 'bot';
      qa.notify();
    });
    await page.getByText('机器人', { exact: true }).waitFor();
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.mode = 'enterprise';
      qa.notify();
    });
    await page.getByText('企业用户', { exact: true }).waitFor();
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.mode = 'friend';
      qa.inGroup = false;
      qa.muted = true;
      qa.notify();
    });
    await page.waitForFunction(() =>
      document.querySelector('.weq-member-pop')?.textContent?.includes('禁言截止'),
    );
    assert.ok(!(await page.locator('.weq-member-pop').textContent()).includes('已退群'));
    const beforeClone = await page.evaluate(
      () =>
        window.contactCardQa.calls.filter((call) =>
          /getProfile|getBotProfile|getCardDisplayNames/.test(call.path),
        ).length,
    );
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.mode = 'clone';
      qa.notify();
    });
    await page.waitForFunction(() =>
      document.querySelector('.weq-member-pop')?.textContent?.includes('合成本地好友'),
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.contactCardQa.calls.filter((call) =>
            /getProfile|getBotProfile|getCardDisplayNames/.test(call.path),
          ).length,
      ),
      beforeClone,
    );
    assert.ok(!(await page.locator('.weq-member-pop').textContent()).includes('QQ'));
    await page.evaluate(() => {
      const qa = window.contactCardQa;
      qa.mode = 'self';
      qa.notify();
    });
    await page.locator('.weq-profile-name').click();
    await page.locator('.weq-contact-workspace-v2').waitFor();
    assert.ok(
      await page.evaluate(() =>
        Boolean(
          document.querySelector('option[value="edit"]') ||
            [...document.querySelectorAll('.weq-profile-directory button')].find(
              (button) => button.textContent === '编辑资料',
            ),
        ),
      ),
    );
    report.push({ kind: 'identity-matrix', calls: [] });
    await page.evaluate(() => {
      window.contactCardQa.account = '10004';
      window.contactCardQa.config = 'other';
      window.contactCardQa.notify();
    });
    await page.waitForTimeout(150);
    report.push({
      kind: 'account-switch',
      calls: await page.evaluate(() => window.contactCardQa.calls),
    });
  }
  assert.deepEqual(errors, []);
  if (output)
    await writeFile(
      resolve(output, baseline ? 'baseline.json' : 'report.json'),
      JSON.stringify(report, null, 2),
    );
  console.log(
    JSON.stringify({
      passed: true,
      baseline,
      checks: report.map((row) => ({ kind: row.kind, calls: row.calls.length })),
    }),
  );
} finally {
  await browser?.close();
  await server.close();
}
