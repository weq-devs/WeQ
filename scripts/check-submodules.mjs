#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function runGit(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

/**
 * 解析指定树中的 `.gitmodules`，返回 `{ name, path, url }[]`。
 */
export function readSubmodulesFromTree(root, tree) {
  let raw = '';
  try {
    raw = runGit(root, 'config', '--blob', `${tree}:.gitmodules`, '--list');
  } catch {
    return [];
  }
  const byName = new Map();
  for (const line of raw.split('\n')) {
    const match = /^submodule\.([^.=]+)\.(path|url)=(.*)$/.exec(line);
    if (!match) continue;
    const [, name, field, value] = match;
    const entry = byName.get(name) ?? { name, path: '', url: '' };
    entry[field] = value.trim();
    byName.set(name, entry);
  }
  return [...byName.values()].filter((item) => item.path && item.url);
}

/**
 * 校验目标树中指定（或全部）子模块的 commit 指针是否均可从远端实际拉取。
 */
export function checkSubmodules({ root = process.cwd(), target = 'HEAD', only = null } = {}) {
  const tree =
    target === '--staged'
      ? runGit(root, 'write-tree')
      : runGit(root, 'rev-parse', '--verify', '--end-of-options', `${target}^{commit}`);
  const all = readSubmodulesFromTree(root, tree);
  const filterSet = only?.length ? new Set(only) : null;
  const targets = filterSet
    ? all.filter((item) => filterSet.has(item.path) || filterSet.has(item.name))
    : all;

  if (filterSet && targets.length === 0) {
    throw new Error(
      `主仓 ${target} 的 .gitmodules 中未找到指定子模块：${[...filterSet].join(', ')}`,
    );
  }

  const verified = [];
  for (const sub of targets) {
    const entry = runGit(root, 'ls-tree', tree, '--', sub.path);
    const escapedPath = sub.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sha = new RegExp(`^160000 commit ([a-f0-9]{40})\\t${escapedPath}$`).exec(entry)?.[1];
    if (!sha) {
      throw new Error(`主仓 ${target} 没有有效的 ${sub.path} 子模块指针。`);
    }
    const temporary = mkdtempSync(join(tmpdir(), 'weq-submodule-check-'));
    try {
      runGit(temporary, 'init', '--bare');
      runGit(temporary, 'fetch', '--no-tags', '--depth=1', '--no-recurse-submodules', sub.url, sha);
      if (runGit(temporary, 'rev-parse', 'FETCH_HEAD') !== sha) {
        throw new Error('拉取结果与主仓记录的指针不一致。');
      }
      verified.push({ path: sub.path, sha });
    } catch (error) {
      const detail = error.stderr?.toString().trim() || error.message;
      throw new Error(
        `无法从远端拉取子模块 ${sub.path} @ ${sha}：提交尚未推送或远端访问失败。\n` +
          `修复命令：git -C ${sub.path} push origin HEAD（先推送子模块，再推送主仓）\n` +
          detail,
      );
    } finally {
      rmSync(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
  return verified;
}

export function parseArgs(argv) {
  let target = 'HEAD';
  const only = [];
  let hasTarget = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--only') {
      const value = argv[++i];
      if (!value) throw new Error('参数 --only 缺少子模块路径');
      only.push(value);
      continue;
    }
    if (arg === '--staged') {
      if (hasTarget) throw new Error('不能同时指定多个校验目标');
      target = '--staged';
      hasTarget = true;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`);
    }
    if (hasTarget) {
      throw new Error('用法：node scripts/check-submodules.mjs [--staged|提交] [--only <路径>]');
    }
    target = arg;
    hasTarget = true;
  }
  return { target, only: only.length ? only : null };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { target, only } = parseArgs(process.argv.slice(2));
    const verified = checkSubmodules({ root: process.cwd(), target, only });
    for (const item of verified) {
      console.log(`${item.path} @ ${item.sha} 已确认可从远端拉取`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
