#!/usr/bin/env node
/**
 * 一键为当前仓库启用 `.githooks` 与 Git 原生子模块推送检查（push.recurseSubmodules=check）。
 *
 * 用法：
 *   pnpm hooks:install          # 启用仓库钩子与子模块防漏推（保留已有的自定义 hooksPath）
 *   pnpm hooks:install --force  # 强制覆盖 core.hooksPath 为 .githooks
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const force = process.argv.includes('--force');

function git(...args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function getGitConfig(key) {
  try {
    return git('config', '--local', '--get', key);
  } catch {
    return '';
  }
}

const currentHooksPath = getGitConfig('core.hooksPath');
if (currentHooksPath && currentHooksPath !== '.githooks' && !force) {
  console.log(
    `已检测到自定义 core.hooksPath=${currentHooksPath}，未覆盖（如需切换为 .githooks 请加 --force）。`,
  );
} else {
  git('config', '--local', 'core.hooksPath', '.githooks');
  console.log('已启用 core.hooksPath = .githooks');
}

git('config', '--local', 'push.recurseSubmodules', 'check');
console.log('已启用 push.recurseSubmodules = check（推送主仓前自动校验子模块已推送）');

if (process.platform !== 'win32') {
  for (const name of ['pre-commit', 'pre-push']) {
    const hookFile = join(repoRoot, '.githooks', name);
    if (existsSync(hookFile)) chmodSync(hookFile, 0o755);
  }
}

console.log('提示：紧急跳过钩子可使用 `git commit/push --no-verify` 或设置 `WEQ_SKIP_HOOKS=1`。');
