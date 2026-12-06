import type { Platform } from '@weq/platform';

/**
 * macOS / linux 的安装版本可能落后于热更新；未确认目标 QQ 前不加载任何 wrapper。
 * win32 靠协议处理程序 exe 锚定安装目录，没有「同一进程映射两套模块」的问题。
 */
export async function resolveSignerWrapper(
  platform: Platform,
  uin?: string,
): Promise<string | null> {
  if (platform.kind !== 'darwin' && platform.kind !== 'linux') return platform.qqWrapperNodePath();
  if (!uin) return null;
  const pid = platform.resolveQqPidAsync
    ? await platform.resolveQqPidAsync(uin)
    : platform.resolveQqPid(uin);
  if (pid === null) return null;
  await platform.prepareQqRuntimeModules?.(pid);
  return platform.qqWrapperNodePath(pid);
}
