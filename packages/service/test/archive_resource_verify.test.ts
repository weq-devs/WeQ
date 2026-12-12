import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { sha256 } from '../src/account/export/archive';
import {
  archiveResource,
  ArchiveResourceVerifyCache,
} from '../src/account/export/archive_resource';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it('已归档资源的快路径只在同一轮导出内生效；跨轮复用必须重新核对 SHA-256', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-archive-verify-'));
  roots.push(root);
  await mkdir(join(root, 'media'), { recursive: true });
  const bytes = Buffer.from('abcd');
  const digest = sha256(bytes);
  const file = join(root, 'media', digest);
  await writeFile(file, bytes);
  const receipt = {
    id: 'r1',
    role: 'original',
    status: 'saved',
    path: `media/${digest}`,
    sha256: digest,
    size: String(bytes.length),
  };

  // 本轮导出：首次整读校验并记录指纹，同轮复访走快路径。
  const cache = new ArchiveResourceVerifyCache();
  await expect(archiveResource(root, undefined, receipt, root, undefined, cache)).resolves.toBe(
    receipt,
  );
  await expect(archiveResource(root, undefined, receipt, root, undefined, cache)).resolves.toBe(
    receipt,
  );

  // 篡改：同长度内容原地覆写（inode 不变），并尽量恢复原修改时间。
  const before = await lstat(file, { bigint: true });
  await writeFile(file, Buffer.from('zzzz'));
  await utimes(file, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);

  // 新一轮导出（新的本轮缓存）：即便 ino/size/mtime 看起来未变，也必须整读校验并发现问题。
  await expect(
    archiveResource(root, undefined, receipt, root, undefined, new ArchiveResourceVerifyCache()),
  ).rejects.toThrow('正式资源校验失败');
  // 不传缓存的调用方（跨任务复用路径）同样必须整读校验。
  await expect(archiveResource(root, undefined, receipt, root)).rejects.toThrow('正式资源校验失败');
});
