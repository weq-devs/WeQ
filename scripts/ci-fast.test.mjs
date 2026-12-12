import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBiomeTarget, parseCliArgs, planFastChecks } from './ci-fast.mjs';

test('isBiomeTarget 只匹配主仓受支持文件，跳过子模块', () => {
  assert.equal(isBiomeTarget('apps/desktop/src/renderer/src/App.tsx'), true);
  assert.equal(isBiomeTarget('scripts/ci-fast.mjs'), true);
  assert.equal(isBiomeTarget('docs/guide/settings.md'), false);
  assert.equal(isBiomeTarget('vendor/weqbot/packages/control/src/index.ts'), false);
  assert.equal(isBiomeTarget('CHANGELOG.md'), false);
});

test('改动设置注册表与桌面渲染层时精准路由文档契约、desktop-web 类型与单测', () => {
  const steps = planFastChecks(
    [
      'packages/service/src/common/settings_catalog/index.ts',
      'apps/desktop/src/renderer/src/components/settings/SettingsView.tsx',
    ],
    { baseRef: 'origin/dev' },
  );
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('biome'));
  assert.ok(ids.includes('settings-docs'));
  assert.ok(ids.includes('typecheck-packages'));
  assert.ok(ids.includes('typecheck-desktop-web'));
  assert.ok(ids.includes('test-desktop-changed'));
  assert.ok(ids.includes('test-pkg-service'));
});

test('仅改动桌面渲染层时不触发 packages、desktop-node 与 web 类型检查', () => {
  const steps = planFastChecks(['apps/desktop/src/renderer/src/components/chat/ChatPane.tsx'], {
    baseRef: 'origin/dev',
  });
  const ids = steps.map((step) => step.id);
  assert.deepEqual(ids, ['biome', 'typecheck-desktop-web', 'test-desktop-changed']);
});

test('改动子模块指针与 native 版本锚时路由子模块校验与装扮清单校验', () => {
  const steps = planFastChecks(['vendor/weqbot', 'native/pinned.json'], {
    mode: 'push',
    skipTests: true,
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('submodules'));
  assert.ok(ids.includes('feature-docs'));
  assert.ok(ids.includes('dress-manifest'));
  const subStep = steps.find((step) => step.id === 'submodules');
  assert.deepEqual(subStep.args, [
    'scripts/check-submodules.mjs',
    'HEAD',
    '--only',
    'vendor/weqbot',
  ]);
});

test('push 模式下工作区有未提交源码时跳过 vitest --changed 以免误扫在途任务', () => {
  const steps = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'push',
    baseRef: 'origin/dev',
    hasDirtyTrackedSource: true,
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('biome'));
  assert.ok(ids.includes('typecheck-desktop-web'));
  assert.ok(!ids.includes('test-desktop-changed'));
});

test('改动开发脚本与工作流时触发对应脚本单测', () => {
  const steps = planFastChecks(['scripts/dev.mjs', '.github/workflows/ci.yml'], {
    baseRef: 'origin/dev',
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('test-ci-scripts'));
  assert.ok(ids.includes('test-dev-bootstrap'));
});

test('push 阶段设置 submodulesVerified 时跳过重复子模块校验但保留其余门禁', () => {
  const pushSteps = planFastChecks(['vendor/weqbot', 'native/pinned.json', 'scripts/ci-fast.mjs'], {
    mode: 'push',
    skipTests: true,
    submodulesVerified: true,
  });
  const pushIds = pushSteps.map((step) => step.id);
  assert.ok(!pushIds.includes('submodules'));
  assert.ok(pushIds.includes('biome'));
  assert.ok(pushIds.includes('feature-docs'));
  assert.ok(pushIds.includes('dress-manifest'));

  const workingSteps = planFastChecks(['vendor/weqbot'], {
    mode: 'working',
    skipTests: true,
    submodulesVerified: true,
  });
  assert.ok(workingSteps.some((step) => step.id === 'submodules'));

  const stagedSteps = planFastChecks(['docs', 'vendor/weqbot', 'scripts/ci-fast.mjs'], {
    mode: 'staged',
    skipTests: true,
  });
  const stagedIds = stagedSteps.map((step) => step.id);
  assert.ok(!stagedIds.includes('submodules'));
  assert.ok(stagedIds.includes('biome'));
  assert.ok(stagedIds.includes('feature-docs'));
});

test('仅改动 packages/* 时检查 web 类型但不连带触发 @weq/web 离线单测', () => {
  const steps = planFastChecks(['packages/network/src/mirrors.mjs'], {
    baseRef: 'origin/dev',
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('typecheck-packages'));
  assert.ok(ids.includes('typecheck-web'));
  assert.ok(!ids.includes('test-web'));

  const webSteps = planFastChecks(['apps/web/src/server/http.ts'], {
    baseRef: 'origin/dev',
  });
  const webIds = webSteps.map((step) => step.id);
  assert.ok(webIds.includes('typecheck-web'));
  assert.ok(webIds.includes('test-web'));
});

test('parseCliArgs 支持 --quiet / -q 与组合参数', () => {
  assert.equal(parseCliArgs(['--push', '--skip-tests', '--quiet']).quiet, true);
  assert.equal(parseCliArgs(['--staged', '--skip-typecheck', '--skip-tests']).skipTypecheck, true);
  assert.equal(parseCliArgs(['-q']).quiet, true);
  assert.equal(parseCliArgs(['--push']).quiet, false);
});

test('设置与功能参考页间接依赖文件及 docs 子模块指针变更均能触发对应文档校验', () => {
  for (const file of [
    'packages/service/src/common/contact_card.ts',
    'packages/service/src/common/notification_settings.ts',
    'packages/service/src/common/intent_context.ts',
    'packages/service/src/common/client_preferences.ts',
    'docs',
  ]) {
    const ids = planFastChecks([file], { skipTypecheck: true, skipTests: true }).map((s) => s.id);
    assert.ok(ids.includes('settings-docs'), `${file} 应触发 settings-docs`);
  }

  for (const file of [
    'apps/desktop/src/main/mcp/tools.ts',
    'apps/desktop/src/main/mcp/frontend_capabilities.ts',
    'docs',
  ]) {
    const ids = planFastChecks([file], { skipTypecheck: true, skipTests: true }).map((s) => s.id);
    assert.ok(ids.includes('feature-docs'), `${file} 应触发 feature-docs`);
  }
});

test('--skip-tests 保留增量类型检查，--skip-typecheck 才跳过类型检查', () => {
  const pushSteps = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'push',
    skipTests: true,
  }).map((s) => s.id);
  assert.deepEqual(pushSteps, ['biome', 'typecheck-desktop-web']);

  const commitSteps = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'staged',
    skipTypecheck: true,
    skipTests: true,
  }).map((s) => s.id);
  assert.deepEqual(commitSteps, ['biome']);
});
