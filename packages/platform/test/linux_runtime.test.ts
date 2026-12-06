/**
 * Linux 热更新布局：QQ 把新版本下载到 `<qqDataRoot>/versions/<ver>/`，运行中的
 * 进程从那里加载 `wrapper.node` / `major.node`，而 `/opt/QQ/resources/app`
 * 仍是安装时那份。两边的 appid 不同（3.2.36-55123 → 537404659，
 * 3.2.36-55173 → 537404842），混用会让服务端对所有 OIDB 请求回
 * `-10003 身份验证失败`。因此：
 *
 *   1. 有 pid 时用进程实际映射的一对（`resolveQqRuntimeModules`）；
 *   2. 进程映射不可用（离线 / 打包流程）时退回 `versions/config.json` 的
 *      `curVersion` 目录，而不是安装目录；
 *   3. 只有没有热更新时才用安装目录。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeBundle } from '@weq/native';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createLinuxPlatform } from '../src/linux';

const tmpRoots: string[] = [];

function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-linux-runtime-'));
  tmpRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

/** Installed tree QQ never writes to plus the hot-update pair it loads. */
function hotUpdateFixture() {
  const root = tmpRoot();
  const install = join(root, 'opt', 'QQ', 'resources', 'app');
  mkdirSync(install, { recursive: true });
  for (const name of ['wrapper.node', 'major.node']) {
    writeFileSync(join(install, name), '');
  }
  const hot = join(root, 'versions', '3.2.36-55173');
  mkdirSync(hot, { recursive: true });
  for (const name of ['wrapper.node', 'major.node']) {
    writeFileSync(join(hot, name), '');
  }
  writeFileSync(
    join(root, 'versions', 'config.json'),
    JSON.stringify({ baseVersion: '3.2.36-55123', curVersion: '3.2.36-55173' }),
  );
  return { root, install, hot };
}

describe('Linux running QQ native modules', () => {
  it('a pid selects the pair that process actually mapped', () => {
    const resolveQqRuntimeModules = vi.fn(() => ({
      wrapperPath: '/hot/3.2.36-55173/wrapper.node',
      majorPath: '/hot/3.2.36-55173/major.node',
    }));
    const platform = createLinuxPlatform({
      ntHelper: { resolveQqRuntimeModules },
    } as unknown as NativeBundle);
    expect(platform.qqWrapperNodePath(42)).toBe('/hot/3.2.36-55173/wrapper.node');
    expect(platform.qqMajorNodePath(42)).toBe('/hot/3.2.36-55173/major.node');
    // Paired metadata and signer come from one snapshot.
    expect(resolveQqRuntimeModules).toHaveBeenCalledTimes(1);
  });

  it('prepareQqRuntimeModules warms the same snapshot the sync paths read', async () => {
    const resolveQqRuntimeModules = vi.fn(() => ({
      wrapperPath: '/hot/wrapper.node',
      majorPath: '/hot/major.node',
    }));
    const platform = createLinuxPlatform({
      ntHelper: { resolveQqRuntimeModules },
    } as unknown as NativeBundle);
    await platform.prepareQqRuntimeModules!(7);
    expect(platform.qqWrapperNodePath(7)).toBe('/hot/wrapper.node');
    expect(platform.qqMajorNodePath(7)).toBe('/hot/major.node');
    expect(resolveQqRuntimeModules).toHaveBeenCalledTimes(1);
  });

  it('offline callers get the hot-update build, not the installed tree', () => {
    const { root, install, hot } = hotUpdateFixture();
    const platform = createLinuxPlatform({ ntHelper: {} } as unknown as NativeBundle, () => root);
    expect(platform.qqWrapperNodePath()).toBe(join(hot, 'wrapper.node'));
    expect(platform.qqMajorNodePath()).toBe(join(hot, 'major.node'));
    expect(platform.qqWrapperNodePath()).not.toBe(join(install, 'wrapper.node'));
  });

  it('does not use the hot-update directory when curVersion is the base version', () => {
    const { root, hot } = hotUpdateFixture();
    writeFileSync(
      join(root, 'versions', 'config.json'),
      JSON.stringify({ baseVersion: '3.2.36-55173', curVersion: '3.2.36-55173' }),
    );
    const platform = createLinuxPlatform({ ntHelper: {} } as unknown as NativeBundle, () => root);
    // The installed tree resolves through the real QQ install, so only assert
    // the hot-update copy stops winning once config.json stops naming it.
    expect(platform.qqWrapperNodePath()).not.toBe(join(hot, 'wrapper.node'));
    expect(platform.qqMajorNodePath()).not.toBe(join(hot, 'major.node'));
  });

  it('an unresolvable process falls back instead of throwing', () => {
    const { root, hot } = hotUpdateFixture();
    const resolveQqRuntimeModules = vi.fn(() => null);
    const platform = createLinuxPlatform(
      { ntHelper: { resolveQqRuntimeModules } } as unknown as NativeBundle,
      () => root,
    );
    expect(platform.qqWrapperNodePath(42)).toBe(join(hot, 'wrapper.node'));
    expect(platform.qqMajorNodePath(42)).toBe(join(hot, 'major.node'));
  });
});
