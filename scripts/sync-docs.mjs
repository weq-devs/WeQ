#!/usr/bin/env node
/**
 * 一键同步派生参考文档（设置项参考页 + 功能目录参考页），并提示 docs 子模块推送状态。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runPnpm(args) {
  const res = spawnSync('pnpm', args, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

runPnpm(['settings:docs']);
runPnpm(['features:docs']);

try {
  const status = execFileSync('git', ['-C', resolve(repoRoot, 'docs'), 'status', '--short'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (status) {
    console.log('\ndocs 子模块有以下派生文档变更：');
    console.log(status);
    console.log(
      '\n提示：请在 docs 子模块提交并先执行 `git -C docs push origin main`，再在主仓提交更新后的 docs 子模块指针。',
    );
  } else {
    console.log('\ndocs 子模块无新增变更，派生参考页已是最新。');
  }
} catch {
  console.log('\n提示：未检测到已初始化的 docs 子模块，请确认已同步参考页。');
}
