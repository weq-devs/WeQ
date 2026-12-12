import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink, link } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { JsonObject } from './archive';
import { fileSha256 } from './resume';
import { publishVerifiedCopy } from './save_output';

export async function syncArchiveDirectory(path: string): Promise<void> {
  let directory: Awaited<ReturnType<typeof open>> | undefined;
  try {
    directory = await open(path, 'r');
    await directory.sync();
  } catch (error) {
    if (
      !['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
  } finally {
    await directory?.close();
  }
}

/**
 * 目录 fsync 按批去重：媒体资源逐文件发布时不必每个文件都同步一次目录，批处理方
 * 在结束（每个目录的最后一次发布）时 flush 一次即可。不传队列的调用保持逐次同步。
 */
export class ArchiveDirectorySyncQueue {
  private readonly pending = new Set<string>();

  defer(path: string): void {
    this.pending.add(path);
  }

  async flush(): Promise<void> {
    const pending = [...this.pending];
    this.pending.clear();
    await Promise.all(pending.map((path) => syncArchiveDirectory(path)));
  }
}

/** 已验证归档资源的指纹：ino+size+mtimeNs 未变说明还是同一份字节，跳过重哈希。 */
interface VerifiedResource {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  sha256: string;
}
/**
 * 本轮导出的已验证资源指纹缓存。安全边界：只信任本轮导出中由导出管线亲自发布
 * 或整读校验过的文件——进程级跨任务复用会被「覆写内容 + utimes 恢复原时间」绕过
 * （ino/size/mtimeNs 全不变而字节已改），因此跨导出任务复用的正式资源必须重新核对
 * SHA-256。缓存未命中只是回退到整读校验，淘汰不影响正确性。
 */
export class ArchiveResourceVerifyCache {
  private static readonly LIMIT = 50_000;
  private readonly verified = new Map<string, VerifiedResource>();

  remember(
    path: string,
    info: { ino: bigint; size: bigint; mtimeNs: bigint },
    sha256: string,
  ): void {
    this.verified.delete(path);
    this.verified.set(path, { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, sha256 });
    if (this.verified.size > ArchiveResourceVerifyCache.LIMIT) {
      const oldest = this.verified.keys().next();
      if (!oldest.done) this.verified.delete(oldest.value);
    }
  }

  /** 元数据未变且指纹匹配本轮已验证内容时，无需重复整读重哈希。 */
  unchanged(
    path: string,
    info: { ino: bigint; size: bigint; mtimeNs: bigint },
    receipt: JsonObject,
  ): boolean {
    const cached = this.verified.get(path);
    return (
      cached !== undefined &&
      cached.sha256 === receipt.sha256 &&
      String(info.size) === receipt.size &&
      info.ino === cached.ino &&
      info.size === cached.size &&
      info.mtimeNs === cached.mtimeNs
    );
  }
}

export async function fileDigest(
  path: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; size: string }> {
  const sha256 = await fileSha256(path, signal);
  return { sha256, size: String((await lstat(path, { bigint: true })).size) };
}

/** 流式复制并同时累计 sha256：复制与校验共用一次读取，不再整读临时文件第二遍。 */
async function copyWithDigest(
  source: string,
  target: string,
  mode: number,
): Promise<{ sha256: string; size: string }> {
  const hash = createHash('sha256');
  let received = 0n;
  await pipeline(
    createReadStream(source),
    async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        received += BigInt(chunk.length);
        yield chunk;
      }
    },
    createWriteStream(target, { flags: 'wx', mode }),
  );
  return { sha256: hash.digest('hex'), size: String(received) };
}

export async function publishArchiveResourceFile(
  source: string,
  target: string,
  expected: { sha256: string; size: string },
  syncQueue?: ArchiveDirectorySyncQueue,
): Promise<void> {
  const verify = async () => {
    const info = await lstat(target);
    assert(info.isFile() && !info.isSymbolicLink(), '内容寻址目标不是普通文件');
    const digest = await fileDigest(target);
    assert(digest.sha256 === expected.sha256 && digest.size === expected.size, '同名资源内容冲突');
  };
  const existing = await lstat(target).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  });
  if (existing) {
    await verify();
    return;
  }
  try {
    await link(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') await verify();
    else if (['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV'].includes(code ?? '')) {
      try {
        await publishVerifiedCopy(source, target, expected.sha256);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await verify();
      }
    } else throw error;
  }
  // 目录同步延迟到批次末尾统一执行；无队列时维持逐文件同步。
  if (syncQueue) syncQueue.defer(dirname(target));
  else await syncArchiveDirectory(dirname(target));
}
/** 复用已完成的下载，不另造 CDN 链路；正式资源按实际字节寻址。 */
export async function archiveResource(
  root: string,
  localPath: string | undefined,
  receipt: JsonObject,
  sourceRoot = root,
  syncQueue?: ArchiveDirectorySyncQueue,
  verifyCache?: ArchiveResourceVerifyCache,
): Promise<JsonObject> {
  if (receipt.status === 'saved') {
    assert(receipt.path === `media/${receipt.sha256}`, '资源路径不符内容寻址');
    const file = join(root, String(receipt.path));
    try {
      const source = await realpath(file),
        canonicalRoot = await realpath(root);
      const within = relative(canonicalRoot, source);
      const info = await lstat(file, { bigint: true });
      assert(
        within && !within.startsWith(`..${sep}`) && !isAbsolute(within) && info.isFile(),
        '正式资源不是包内普通文件',
      );
      // 快路径：本轮导出已验证过该文件且 ino+size+mtimeNs 均未变，跳过重哈希；
      // 未传本轮缓存（跨任务复用）或元数据变化时必须整读校验——元数据可被覆写+
      // utimes 伪造，不能凭它信任上一轮导出的结论。
      if (verifyCache?.unchanged(file, info, receipt)) return receipt;
      const actual = await fileDigest(source);
      assert(actual.sha256 === receipt.sha256 && actual.size === receipt.size, '正式资源校验失败');
      // 校验期间文件稳定才记录指纹（元数据漂移后自此收敛回快路径）；仍在变化的文件下次继续重哈希。
      const refreshed = await lstat(file, { bigint: true });
      if (
        refreshed.ino === info.ino &&
        refreshed.size === info.size &&
        refreshed.mtimeNs === info.mtimeNs
      )
        verifyCache?.remember(file, refreshed, String(receipt.sha256));
      return receipt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!localPath) return receipt;
  assert(
    !isAbsolute(localPath) &&
      !localPath.includes('\\') &&
      !localPath.split('/').some((segment) => segment === '..' || segment === '.'),
    '资源路径越界',
  );
  const canonicalRoot = await realpath(sourceRoot);
  const candidate = join(sourceRoot, localPath);
  let source: string;
  try {
    source = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const { path: _path, sha256: _sha256, ...metadata } = receipt;
      return { ...metadata, status: 'missing' };
    }
    throw error;
  }
  const inside = relative(canonicalRoot, source);
  assert(inside && !inside.startsWith(`..${sep}`) && !isAbsolute(inside), '资源路径越界');
  const sourceInfo = await lstat(source);
  assert(sourceInfo.isFile(), '资源不是普通文件');
  const digest = await fileDigest(source),
    path = `media/${digest.sha256}`,
    target = join(root, path);
  await mkdir(join(root, 'media'), { recursive: true });
  assert(
    (await lstat(join(root, 'media'))).isDirectory() &&
      !(await lstat(join(root, 'media'))).isSymbolicLink(),
    '资源目录不能是链接',
  );
  if (source !== target) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      // 复制流中累计的哈希即临时文件内容的哈希，省掉复制后的第二次整读。
      const copied = await copyWithDigest(source, temporary, sourceInfo.mode);
      assert(
        copied.sha256 === digest.sha256 && copied.size === digest.size,
        '资源复制期间发生变化',
      );
      const handle = await open(temporary, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await publishArchiveResourceFile(temporary, target, digest, syncQueue);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  // 记录目标文件的本轮已验证指纹，同一轮导出内 'saved' 快路径凭它跳过重哈希。
  verifyCache?.remember(target, await lstat(target, { bigint: true }), digest.sha256);
  return { ...receipt, status: 'saved', path, ...digest };
}
