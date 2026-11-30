/** 旧版内存扫描偏好迁移的离线测试。 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '@weq/platform';
import {
  planWelcomePolicyMigration,
  UserConfigService,
  WELCOME_POLICY_VERSION,
} from '../src/bootstrap/user_config';

const tmpRoots: string[] = [];
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-cfg-welcome-'));
  tmpRoots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
  tmpRoots.length = 0;
});

/** `getSettings` 只读 `kind`，落盘目录用 `appDataRoot()`。 */
function fakePlatform(root: string): Platform {
  return { kind: 'linux', appDataRoot: () => root } as unknown as Platform;
}

/** 直接写磁盘上的 config.json。 */
function writeRaw(root: string, config: unknown): void {
  writeFileSync(join(root, 'config.json'), JSON.stringify(config, null, 2), 'utf-8');
}

describe('planWelcomePolicyMigration', () => {
  it('旧配置里开过扫描内存 → 重置为关闭，其余偏好原样保留', () => {
    const patch = planWelcomePolicyMigration({
      settings: { autoAttachQq: true, preferCdn: true },
    });
    expect(patch).not.toBeNull();
    expect(patch?.settings?.autoAttachQq).toBe(false);
    expect(patch?.settings?.preferCdn).toBe(true); // 相邻偏好没被弄丢
    expect(patch?.welcomePolicyVersion).toBeUndefined();
  });

  it('旧配置有 settings 但没动过这个开关 → 也补成关闭', () => {
    const patch = planWelcomePolicyMigration({ settings: { preferCdn: true } });
    expect(patch?.settings?.autoAttachQq).toBe(false);
  });

  it('已经是当前策略版本 → 保留选择', () => {
    expect(
      planWelcomePolicyMigration({
        welcomePolicyVersion: WELCOME_POLICY_VERSION,
        settings: { autoAttachQq: true },
      }),
    ).toBeNull();
  });

  it('没有 settings（全新安装）→ 默认值本身就是关的，无需写', () => {
    expect(planWelcomePolicyMigration({})).toBeNull();
  });

  it('已经关了的旧配置 → 不重复写', () => {
    expect(planWelcomePolicyMigration({ settings: { autoAttachQq: false } })).toBeNull();
  });
});

describe('UserConfigService 内存扫描偏好迁移', () => {
  it('旧配置启用扫描内存 → 迁移重置为关闭', () => {
    const dir = tmpDir();
    writeRaw(dir, {
      settings: { autoAttachQq: true },
    });

    const svc = new UserConfigService(fakePlatform(dir));
    expect(svc.getSettings().autoAttachQq).toBe(false);
  });

  it('全新安装 → 默认关闭', () => {
    const dir = tmpDir();
    const svc = new UserConfigService(fakePlatform(dir));
    expect(svc.getSettings().autoAttachQq).toBe(false);
  });

  it('升级自已确认内存扫描策略的安装时保留选择', () => {
    const dir = tmpDir();
    writeRaw(dir, {
      welcomePolicyVersion: WELCOME_POLICY_VERSION,
      settings: { autoAttachQq: true },
    });
    expect(new UserConfigService(fakePlatform(dir)).getSettings().autoAttachQq).toBe(true);
  });

  it('已设置现行 QQ 能力档位的安装保留在线能力', () => {
    const dir = tmpDir();
    writeRaw(dir, { settings: { qqCapabilityMode: 'online', autoAttachQq: true } });
    expect(new UserConfigService(fakePlatform(dir)).getSettings().autoAttachQq).toBe(true);
  });
});
