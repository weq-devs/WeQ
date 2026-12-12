#!/usr/bin/env node
/**
 * 按 Git 改动路径自动路由的快速本地门禁（填补单文件手跑与全量 `ci:local` 之间的断层）。
 *
 * 用法：
 *   pnpm ci:fast                 # 检查当前分支未推提交 + 工作区改动
 *   pnpm ci:fast --staged        # 仅检查暂存区改动（用于 pre-commit）
 *   pnpm ci:fast --push          # 仅检查 @{upstream}...HEAD 待推提交（用于 pre-push）
 *   pnpm ci:fast --base origin/dev  # 指定对比基准
 *   pnpm ci:fast --skip-typecheck   # 跳过增量 TypeScript 类型检查（配合 pre-commit 快速门禁）
 *   pnpm ci:fast --skip-tests       # 跳过单测与脚本测试，保留 Biome、文档、清单与增量类型检查
 *   pnpm ci:fast --quiet            # 安静模式：通过时仅输出精简摘要，失败时回显子命令日志
 *   pnpm ci:fast --fix           # 先对命中的源码跑 Biome 自动修复，再执行检查
 *   pnpm ci:fast --list          # 只打印命中的检查计划，不执行
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDressManifest } from './dress-artifacts.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BIOME_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
  '.jsonc',
  '.css',
]);

const SUBMODULE_PATHS = ['docs', 'vendor/weqbot'];

const SETTINGS_DOC_TRIGGERS = [
  'packages/service/src/common/settings_catalog',
  'packages/service/src/common/contact_card.ts',
  'packages/service/src/common/notification_settings.ts',
  'packages/service/src/common/intent_context.ts',
  'packages/service/src/common/client_preferences.ts',
  'docs',
  'scripts/sync-settings-docs.ts',
];

const FEATURE_DOC_TRIGGERS = [
  'packages/service/src/common/feature_catalog',
  'apps/desktop/src/shared/feature_access',
  'apps/desktop/src/shared/feature_links',
  'apps/desktop/src/main/mcp/tool_permissions',
  'apps/desktop/src/main/mcp/tools.ts',
  'apps/desktop/src/main/mcp/frontend_capabilities.ts',
  'packages/service/src/account/assistant_local_tools',
  'apps/desktop/src/renderer/src/lib/appNavigation',
  'apps/desktop/src/renderer/src/components/search/appSearchCatalog',
  'docs',
  'vendor/weqbot',
  'scripts/sync-feature-docs.ts',
];

const DRESS_MANIFEST_TRIGGERS = [
  'native/pinned.json',
  'resources/dress/index-manifest.json',
  'scripts/dress-artifacts.mjs',
];

function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryGit(root, ...args) {
  try {
    return git(root, ...args);
  } catch {
    return '';
  }
}

function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

function matchesPrefix(filePath, prefixes) {
  return prefixes.some(
    (prefix) =>
      filePath === prefix || filePath.startsWith(`${prefix}/`) || filePath.startsWith(`${prefix}.`),
  );
}

export function isBiomeTarget(filePath) {
  const normalized = normalizePath(filePath);
  if (SUBMODULE_PATHS.some((sub) => normalized === sub || normalized.startsWith(`${sub}/`))) {
    return false;
  }
  return BIOME_EXTENSIONS.has(extname(normalized).toLowerCase());
}

/**
 * 根据改动文件列表生成待执行的检查计划（纯函数，便于单测验证路由）。
 */
export function planFastChecks(
  changedFiles,
  {
    mode = 'working',
    baseRef = 'HEAD',
    skipTypecheck = false,
    skipTests = false,
    hasDirtyTrackedSource = false,
    submodulesVerified = false,
    existingFiles = null,
  } = {},
) {
  const files = [...new Set(changedFiles.map(normalizePath).filter(Boolean))].sort();
  const steps = [];
  if (files.length === 0) return steps;

  const isExisting = (file) => (existingFiles ? existingFiles.has(file) : true);

  // 1. 增量 Biome 检查（lint + format + warning-as-error）
  const biomeFiles = files.filter((file) => isBiomeTarget(file) && isExisting(file));
  if (biomeFiles.length > 0) {
    steps.push({
      id: 'biome',
      name: `Biome 增量检查（${biomeFiles.length} 个文件）`,
      kind: 'exec',
      command: 'pnpm',
      args: [
        'exec',
        'biome',
        'check',
        '--error-on-warnings',
        '--no-errors-on-unmatched',
        ...biomeFiles,
      ],
      fixHint: `pnpm exec biome check --write ${biomeFiles.slice(0, 5).join(' ')}${biomeFiles.length > 5 ? ' ...' : ''}（或 pnpm format）`,
      biomeFiles,
    });
  }

  // 2. 子模块远端可达性检查（staged/pre-commit 仅做本地提交门禁，不联网拦未推子模块；
  //    push 阶段若同步器已完成同轮核验，跳过重复远端 fetch）
  const gitmodulesChanged = files.includes('.gitmodules');
  const changedSubmodules = SUBMODULE_PATHS.filter((sub) => files.includes(sub));
  if (
    mode !== 'staged' &&
    !(mode === 'push' && submodulesVerified) &&
    (gitmodulesChanged || changedSubmodules.length > 0)
  ) {
    const subArgs = ['scripts/check-submodules.mjs', 'HEAD'];
    if (!gitmodulesChanged) {
      for (const sub of changedSubmodules) {
        subArgs.push('--only', sub);
      }
    }
    const label = gitmodulesChanged ? '全部子模块' : changedSubmodules.join(', ');
    steps.push({
      id: 'submodules',
      name: `子模块远端可达性校验（${label}）`,
      kind: 'exec',
      command: process.execPath,
      args: subArgs,
      fixHint: `先推送对应子模块（如 git -C ${changedSubmodules[0] ?? 'docs'} push origin HEAD），再推送主仓`,
    });
  }

  // 3. 设置参考页同步校验
  if (files.some((file) => matchesPrefix(file, SETTINGS_DOC_TRIGGERS))) {
    steps.push({
      id: 'settings-docs',
      name: '设置参考页同步校验',
      kind: 'exec',
      command: 'pnpm',
      args: ['settings:docs:check'],
      fixHint: 'pnpm settings:docs（或 pnpm docs:sync），然后同步提交 docs 子模块',
    });
  }

  // 4. 功能目录参考页与链接校验
  if (files.some((file) => matchesPrefix(file, FEATURE_DOC_TRIGGERS))) {
    steps.push({
      id: 'feature-docs',
      name: '功能目录参考页校验',
      kind: 'exec',
      command: 'pnpm',
      args: ['features:docs:check'],
      fixHint: 'pnpm features:docs（或 pnpm docs:sync），然后同步提交 docs 子模块',
    });
  }

  // 5. 装扮索引与 native 版本锚一致性校验
  if (files.some((file) => matchesPrefix(file, DRESS_MANIFEST_TRIGGERS))) {
    steps.push({
      id: 'dress-manifest',
      name: '装扮索引与 native 版本锚一致性校验',
      kind: 'dress-manifest',
      fixHint:
        '同步升级 resources/dress/index-manifest.json 使其 nativeCommit 与 native/pinned.json 一致',
    });
  }

  if (skipTypecheck && skipTests) return steps;

  // 6. TypeScript 分包增量类型检查
  const touchedPackages = new Set();
  let touchedDesktopNode = false;
  let touchedDesktopWeb = false;
  let touchedWebTypecheck = false;
  let touchedWebDirect = false;
  let touchedWeqbot = false;
  let touchedSharedConfig = false;

  for (const file of files) {
    if (file === 'tsconfig.base.json' || file === 'package.json' || file === 'pnpm-lock.yaml') {
      touchedSharedConfig = true;
    } else if (file.startsWith('packages/')) {
      const pkg = file.split('/')[1];
      if (pkg) touchedPackages.add(pkg);
    } else if (file === 'vendor/weqbot' || file.startsWith('vendor/weqbot/')) {
      touchedWeqbot = true;
    } else if (file.startsWith('apps/desktop/src/renderer/')) {
      touchedDesktopWeb = true;
    } else if (
      file.startsWith('apps/desktop/src/main/') ||
      file.startsWith('apps/desktop/src/preload/')
    ) {
      touchedDesktopNode = true;
    } else if (
      file.startsWith('apps/desktop/src/shared/') ||
      file.startsWith('apps/desktop/tsconfig') ||
      file === 'apps/desktop/package.json'
    ) {
      touchedDesktopNode = true;
      touchedDesktopWeb = true;
    } else if (file.startsWith('apps/web/')) {
      touchedWebTypecheck = true;
      touchedWebDirect = true;
    }
  }

  if (!skipTypecheck) {
    if (touchedSharedConfig || touchedPackages.size > 0 || touchedWeqbot) {
      steps.push({
        id: 'typecheck-packages',
        name: 'TypeScript 类型检查（packages）',
        kind: 'exec',
        command: 'pnpm',
        args: ['-r', '--filter', './packages/*', '--no-bail', 'typecheck'],
        fixHint: '修复 packages/* 的类型报错后重试',
      });
      touchedDesktopNode = true;
      touchedDesktopWeb = true;
      touchedWebTypecheck = true;
    }
    if (touchedDesktopNode) {
      steps.push({
        id: 'typecheck-desktop-node',
        name: 'TypeScript 类型检查（desktop-node）',
        kind: 'exec',
        command: 'pnpm',
        args: ['--filter', '@weq/desktop', 'typecheck:node'],
        fixHint: '修复 apps/desktop 主进程/预加载类型报错',
      });
    }
    if (touchedDesktopWeb) {
      steps.push({
        id: 'typecheck-desktop-web',
        name: 'TypeScript 类型检查（desktop-web）',
        kind: 'exec',
        command: 'pnpm',
        args: ['--filter', '@weq/desktop', 'typecheck:web'],
        fixHint: '修复 apps/desktop 渲染层类型报错',
      });
    }
    if (touchedWebTypecheck) {
      steps.push({
        id: 'typecheck-web',
        name: 'TypeScript 类型检查（web）',
        kind: 'exec',
        command: 'pnpm',
        args: ['--filter', '@weq/web', 'typecheck'],
        fixHint: '修复 apps/web 服务端类型报错',
      });
    }
  }

  if (skipTests) return steps;

  // 7. 增量单测与脚本门禁
  const skipVitestChanged = mode === 'push' && hasDirtyTrackedSource;
  if (!skipVitestChanged) {
    const changedFlag = `--changed=${baseRef}`;
    const desktopTouched =
      files.some((file) => file.startsWith('apps/desktop/')) || touchedPackages.size > 0;
    if (desktopTouched) {
      steps.push({
        id: 'test-desktop-changed',
        name: '桌面端增量单测（@weq/desktop）',
        kind: 'exec',
        command: 'pnpm',
        args: [
          '--filter',
          '@weq/desktop',
          'test',
          changedFlag,
          '--passWithNoTests',
          '--maxWorkers=2',
          '--minWorkers=1',
          '--bail=1',
        ],
        fixHint: '运行失败的 @weq/desktop 单测并同步更新断言或修复回归',
      });
    }
    for (const pkg of [...touchedPackages].sort()) {
      steps.push({
        id: `test-pkg-${pkg}`,
        name: `增量单测（@weq/${pkg}）`,
        kind: 'exec',
        command: 'pnpm',
        args: [
          '--filter',
          `@weq/${pkg}`,
          'test',
          changedFlag,
          '--passWithNoTests',
          '--maxWorkers=2',
          '--minWorkers=1',
          '--bail=1',
        ],
        fixHint: `运行 pnpm --filter @weq/${pkg} test 定位失败用例`,
      });
    }
  }

  if (touchedWebDirect || touchedSharedConfig) {
    steps.push({
      id: 'test-web',
      name: 'Web 服务端离线断言（@weq/web）',
      kind: 'exec',
      command: 'pnpm',
      args: ['--filter', '@weq/web', 'test'],
      fixHint: '运行 pnpm --filter @weq/web test 修复失败断言',
    });
  }

  if (files.some((file) => file.startsWith('scripts/') || file.startsWith('.github/workflows/'))) {
    steps.push({
      id: 'test-ci-scripts',
      name: 'CI 编排与脚本测试',
      kind: 'exec',
      command: 'pnpm',
      args: ['run', 'test:ci-scripts'],
      fixHint: '运行 pnpm run test:ci-scripts 修复脚本或工作流回归',
    });
  }

  if (
    files.some(
      (file) =>
        file.startsWith('scripts/dev') ||
        file.startsWith('scripts/prepare-dev-') ||
        file.startsWith('scripts/prepare-remote-network'),
    )
  ) {
    steps.push({
      id: 'test-dev-bootstrap',
      name: '无依赖开发启动测试',
      kind: 'exec',
      command: 'pnpm',
      args: ['run', 'test:dev-bootstrap'],
      fixHint: '运行 pnpm run test:dev-bootstrap 修复开发启动回归',
    });
  }

  if (
    files.some(
      (file) =>
        file.startsWith('scripts/prepare-enhancement-engines') ||
        file.startsWith('scripts/build-weqbot-daemon'),
    )
  ) {
    steps.push({
      id: 'test-packaging-scripts',
      name: '打包准备脚本测试',
      kind: 'exec',
      command: 'pnpm',
      args: ['run', 'test:packaging-scripts'],
      fixHint: '运行 pnpm run test:packaging-scripts 修复打包依赖图回归',
    });
  }

  if (files.some((file) => file.startsWith('schemas/export/'))) {
    steps.push({
      id: 'test-export-schema',
      name: '正式归档格式独立契约测试',
      kind: 'exec',
      command: 'pnpm',
      args: ['run', 'test:export-schema'],
      fixHint: '运行 pnpm run test:export-schema 修复归档契约',
    });
  }

  return steps;
}

function resolveDefaultBase(root) {
  const upstream = tryGit(root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}');
  if (upstream) return upstream;
  if (tryGit(root, 'rev-parse', '--verify', 'origin/dev')) return 'origin/dev';
  return 'HEAD';
}

function collectChangedFiles(root, { mode, baseRef }) {
  const collected = new Set();
  const addLines = (output) => {
    for (const line of output.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) collected.add(normalizePath(trimmed));
    }
  };

  if (mode === 'staged') {
    addLines(tryGit(root, 'diff', '--cached', '--name-only', '--diff-filter=ACMRD'));
    return [...collected];
  }

  if (mode === 'push') {
    if (baseRef && baseRef !== 'HEAD') {
      addLines(tryGit(root, 'diff', '--name-only', `${baseRef}...HEAD`));
    } else {
      addLines(tryGit(root, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'));
    }
    return [...collected];
  }

  // working 模式：合并未推提交 + 暂存区 + 工作区修改 + 未跟踪文件
  if (baseRef && baseRef !== 'HEAD') {
    addLines(tryGit(root, 'diff', '--name-only', `${baseRef}...HEAD`));
  }
  addLines(tryGit(root, 'diff', '--cached', '--name-only'));
  addLines(tryGit(root, 'diff', '--name-only'));
  addLines(tryGit(root, 'ls-files', '--others', '--exclude-standard'));
  return [...collected];
}

function hasDirtyTrackedSourceFiles(root) {
  const dirty = [
    ...tryGit(root, 'diff', '--name-only').split('\n'),
    ...tryGit(root, 'diff', '--cached', '--name-only').split('\n'),
  ]
    .map((line) => normalizePath(line.trim()))
    .filter((file) => file && !SUBMODULE_PATHS.includes(file));
  return dirty.length > 0;
}

export function parseCliArgs(argv) {
  let mode = 'working';
  let baseRef = '';
  let skipTypecheck = false;
  let skipTests = false;
  let quiet = false;
  let fix = false;
  let listOnly = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--staged') mode = 'staged';
    else if (arg === '--push') mode = 'push';
    else if (arg === '--skip-typecheck') skipTypecheck = true;
    else if (arg === '--skip-tests') skipTests = true;
    else if (arg === '--quiet' || arg === '-q') quiet = true;
    else if (arg === '--fix') fix = true;
    else if (arg === '--list') listOnly = true;
    else if (arg === '--base') {
      baseRef = argv[++i] ?? '';
      if (!baseRef) throw new Error('参数 --base 缺少基准引用');
    } else if (arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return { mode, baseRef, skipTypecheck, skipTests, quiet, fix, listOnly, help };
}

function runCommand(command, args, cwd, { quiet = false } = {}) {
  const started = Date.now();
  const res = spawnSync(command, args, {
    cwd,
    encoding: quiet ? 'utf8' : undefined,
    maxBuffer: quiet ? 16 * 1024 * 1024 : undefined,
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell: process.platform === 'win32' && command === 'pnpm',
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const output = quiet ? [res.stdout, res.stderr].filter(Boolean).join('').trim() : '';
  return { ok: res.status === 0, seconds, status: res.status, signal: res.signal, output };
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log(
      [
        '用法：pnpm ci:fast [选项]',
        '  --staged        仅检查暂存区（用于 pre-commit）',
        '  --push          仅检查待推提交 @{upstream}...HEAD（用于 pre-push）',
        '  --base <ref>      指定对比基准（默认自动检测 @{upstream}）',
        '  --skip-typecheck  跳过增量 TypeScript 类型检查',
        '  --skip-tests      跳过单测与脚本测试，保留 Biome、文档、清单与增量类型检查',
        '  --quiet, -q     安静模式：通过时仅输出精简摘要，失败时回显子命令日志',
        '  --fix           先对命中的源码运行 Biome 自动修复，再执行检查',
        '  --list          只列出命中的检查计划，不执行',
      ].join('\n'),
    );
    return;
  }

  const baseRef = options.baseRef || resolveDefaultBase(repoRoot);
  const changedFiles = collectChangedFiles(repoRoot, { mode: options.mode, baseRef });
  if (changedFiles.length === 0) {
    if (!options.quiet) console.log('ci:fast：未检测到改动文件，跳过。');
    return;
  }

  const existingFiles = new Set(changedFiles.filter((file) => existsSync(resolve(repoRoot, file))));
  const dirtySource =
    options.mode === 'push' && !options.skipTests ? hasDirtyTrackedSourceFiles(repoRoot) : false;
  const submodulesVerified = options.mode === 'push' && process.env.WEQ_SUBMODULES_VERIFIED === '1';
  const hasSubmoduleChanges =
    changedFiles.includes('.gitmodules') ||
    SUBMODULE_PATHS.some((sub) => changedFiles.includes(sub));
  const steps = planFastChecks(changedFiles, {
    mode: options.mode,
    baseRef,
    skipTypecheck: options.skipTypecheck,
    skipTests: options.skipTests,
    hasDirtyTrackedSource: dirtySource,
    submodulesVerified,
    existingFiles,
  });

  if (submodulesVerified && hasSubmoduleChanges && !options.quiet) {
    console.log('提示：检测到 WEQ_SUBMODULES_VERIFIED=1，push 阶段跳过重复子模块远端可达性校验。');
  }

  if (steps.length === 0) {
    if (!options.quiet) {
      console.log(`ci:fast：检测到 ${changedFiles.length} 个改动文件，无需额外检查。`);
    }
    return;
  }

  if (options.listOnly) {
    console.log(`ci:fast 命中 ${steps.length} 项检查（模式=${options.mode}，基准=${baseRef}）：`);
    for (const [index, step] of steps.entries()) {
      console.log(`  ${index + 1}. ${step.name}`);
    }
    return;
  }

  if (dirtySource) {
    console.log(
      '提示：检测到工作区存在未提交源码改动；为避免误扫在途任务，push 阶段跳过 vitest --changed，提交后可运行 pnpm ci:fast 复核。',
    );
  }

  if (options.fix) {
    const biomeStep = steps.find((step) => step.id === 'biome');
    if (biomeStep?.biomeFiles?.length) {
      if (!options.quiet) {
        console.log(`\n▶ 自动修复 Biome（${biomeStep.biomeFiles.length} 个文件）`);
      }
      runCommand(
        'pnpm',
        ['exec', 'biome', 'check', '--write', '--no-errors-on-unmatched', ...biomeStep.biomeFiles],
        repoRoot,
        { quiet: options.quiet },
      );
    }
  }

  const failed = [];
  for (const step of steps) {
    if (!options.quiet) console.log(`\n▶ ${step.name}`);
    let result;
    if (step.kind === 'dress-manifest') {
      const started = Date.now();
      try {
        checkDressManifest(repoRoot);
        result = { ok: true, seconds: ((Date.now() - started) / 1000).toFixed(1), output: '' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!options.quiet) console.error(message);
        result = {
          ok: false,
          seconds: ((Date.now() - started) / 1000).toFixed(1),
          output: message,
        };
      }
    } else {
      result = runCommand(step.command, step.args, repoRoot, { quiet: options.quiet });
    }

    if (result.ok) {
      if (options.quiet) {
        console.log(`ci:fast ✓ ${step.name}（${result.seconds}s）`);
      } else {
        console.log(`  ✓ 通过（${result.seconds}s）`);
      }
    } else {
      if (options.quiet) {
        console.error(`ci:fast ✗ ${step.name}（${result.seconds}s）`);
        if (result.output) console.error(result.output);
      } else {
        console.error(`  ✗ 失败（${result.seconds}s）`);
      }
      if (step.fixHint) console.error(`  修复建议：${step.fixHint}`);
      failed.push(step);
    }
  }

  if (failed.length > 0) {
    console.error(`\nci:fast 共 ${failed.length}/${steps.length} 项失败：`);
    for (const step of failed) {
      console.error(`  • ${step.name}${step.fixHint ? ` -> ${step.fixHint}` : ''}`);
    }
    process.exitCode = 1;
    return;
  }

  if (!options.quiet) {
    console.log(`\nci:fast 全部通过（${steps.length} 项）`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
