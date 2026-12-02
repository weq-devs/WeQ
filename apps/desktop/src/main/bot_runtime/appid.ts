/**
 * 从运行的 QQ 读 `major.node` 的 appid / QUA / 版本。
 *
 * 有头模式（mode 1）需要这三个字段拼 SSO 头，且**必须取当前运行的 QQ 版本**：
 * `subAppId` 写错会让服务端静默丢弃 ECDH 或直接返回 `-10003 身份验证失败`。
 * `packages/service/src/bootstrap/key.ts` 里有一份同样的私有实现（登录链路用），
 * 这里保持同样的规则：
 *
 *   - 传入 `pid` 时，先准备并读取该运行进程映射的 `major.node` / `wrapper.node`（macOS 热更新后与 `/Applications/QQ.app` 可能是不同版本）；
 *   - 拿不到 `major.node` 就是硬错误，不回退到常量；
 *   - `clientVersion = version + '-' + build`；
 *   - `qua` 原样透传。
 */

import type { NtHelperBinding } from '@weq/native';
import type { Platform } from '@weq/platform';

export interface OneBotAppidInfo {
  subAppId: number;
  qua?: string;
  clientVersion?: string;
  wrapperPath?: string;
}

export async function resolveOneBotAppid(
  platform: Pick<Platform, 'qqMajorNodePath' | 'qqWrapperNodePath' | 'prepareQqRuntimeModules'>,
  nt: Pick<NtHelperBinding, 'resolveAppidFromMajor'>,
  pid?: number,
): Promise<OneBotAppidInfo | null> {
  if (pid !== undefined) {
    try {
      await platform.prepareQqRuntimeModules?.(pid);
    } catch {
      return null;
    }
  }
  const majorPath = platform.qqMajorNodePath(pid);
  if (!majorPath) return null;
  let info: { appid: string; qua?: string; version?: string; build?: string };
  try {
    info = nt.resolveAppidFromMajor(majorPath);
  } catch {
    return null;
  }
  const subAppId = Number(info.appid);
  if (!Number.isSafeInteger(subAppId) || subAppId <= 0) return null;
  const clientVersion = info.version && info.build ? `${info.version}-${info.build}` : undefined;
  const wrapperPath = platform.qqWrapperNodePath(pid) ?? undefined;
  return {
    subAppId,
    ...(info.qua ? { qua: info.qua } : {}),
    ...(clientVersion ? { clientVersion } : {}),
    ...(wrapperPath ? { wrapperPath } : {}),
  };
}
