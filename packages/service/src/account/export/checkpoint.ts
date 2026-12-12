import { createHash } from 'node:crypto';
import { readFile, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { serialize, deserialize } from 'node:v8';
import { writeFileAtomic } from '../../common/atomic_write';
import { fileSha256 } from './resume';

interface SavedOperation<T> {
  version: 1;
  value: T;
  files: Array<[string, string]>;
}
export class ExportCheckpointError extends Error {}

/** 每项成功并落盘后才提交；快照与任务同寿命，不依赖进程内的运行器或过期凭据。 */
export class ExportCheckpoint {
  private pending = new Map<string, Promise<unknown>>();
  constructor(
    readonly directory: string,
    private readonly signal?: AbortSignal,
  ) {}

  async run<T>(
    key: unknown,
    produce: () => Promise<T>,
    files: (value: T) => string[] = () => [],
    accept: (value: T) => boolean = () => true,
  ): Promise<T> {
    this.signal?.throwIfAborted();
    const hash = createHash('sha256').update(serialize(key)).digest('hex');
    let pending = this.pending.get(hash) as Promise<Buffer> | undefined;
    if (!pending) {
      // 共享结果只序列化一次；并发等待同一操作的调用方各自反序列化出独立副本，
      // 隔离语义与原先每个调用方一次 serialize+deserialize 完全一致。
      pending = this.perform(join(this.directory, `${hash}.bin`), produce, files, accept).then(
        (value) => serialize(value),
      );
      this.pending.set(hash, pending);
    }
    try {
      const packed = await pending;
      this.signal?.throwIfAborted();
      // v8 反序列化出的 Buffer 可能直接引用 packed 的底层内存，并发调用方会共享字节
      // （一方改写会串到其他方）。每位调用方先从独立字节副本恢复，隔离语义与原先
      // 「每调用方各自 serialize+deserialize」完全一致。
      return deserialize(Buffer.from(packed)) as T;
    } finally {
      this.pending.delete(hash);
    }
  }

  file<T>(
    key: unknown,
    path: string,
    produce: () => Promise<T>,
    accept?: (value: T) => boolean,
  ): Promise<T> {
    return this.run(
      key,
      async () => {
        await rm(path, { recursive: true, force: true });
        return produce();
      },
      () => [path],
      accept,
    );
  }

  private async inventory(paths: readonly string[]): Promise<Array<[string, string]>> {
    const inventory: Array<[string, string]> = [];
    const pending: Array<{ path: string; slot: number }> = [];
    const visit = async (path: string): Promise<void> => {
      const info = await lstat(path);
      if (info.isFile()) {
        pending.push({ path, slot: inventory.length });
        inventory.push([path, '']);
      } else if (info.isDirectory()) {
        inventory.push([path, 'directory']);
        for (const name of (await readdir(path)).sort()) await visit(join(path, name));
      } else throw new Error('续作文件不是普通文件或目录。');
    };
    for (const path of paths) await visit(path);
    // 哈希是唯一的整读大头：小并发池并行，结果按遍历序回填保持清单确定性。
    let next = 0;
    const hash = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= pending.length) return;
        const item = pending[index]!;
        inventory[item.slot] = [item.path, await fileSha256(item.path)];
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, pending.length) }, hash));
    return inventory;
  }

  private async perform<T>(
    path: string,
    produce: () => Promise<T>,
    files: (value: T) => string[],
    accept: (value: T) => boolean,
  ): Promise<T> {
    let saved: Buffer | undefined;
    try {
      saved = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (saved) {
      let operation: SavedOperation<T>;
      try {
        operation = deserialize(saved) as SavedOperation<T>;
      } catch (error) {
        throw new ExportCheckpointError('导出续作记录不可用。', { cause: error });
      }
      if (operation?.version !== 1 || !Array.isArray(operation.files))
        throw new ExportCheckpointError('导出续作记录版本不可用。');
      const current = await this.inventory(files(operation.value)).catch(() => null);
      if (
        !current ||
        current.length !== operation.files.length ||
        current.some(
          ([file, hash], index) =>
            operation.files[index]?.[0] !== file || operation.files[index]?.[1] !== hash,
        )
      )
        throw new ExportCheckpointError('续作文件已丢失或发生变化，请恢复原文件后继续。');
      return operation.value;
    }
    const value = await produce();
    if (accept(value)) {
      const operation: SavedOperation<T> = {
        version: 1,
        value,
        files: await this.inventory(files(value)),
      };
      await writeFileAtomic(path, serialize(operation));
    }
    return value;
  }
}
