import { Worker } from 'node:worker_threads';
import type { GroupInteractionTally, RawInteractionRow, RawSentSpeechRow } from '@weq/db';
import { getJiebaDictDirs } from '../text_segment';
import type { VoiceAggregateSummary } from './pages/voice/aggregate';

const IDLE_TERMINATE_MS = 30_000;
/** 主线程最多领先 Worker 2 个批次，兼顾 SQLite I/O 与解码流水线并行和内存上限。 */
const MAX_IN_FLIGHT_BATCHES = 2;

export class AnnualReportWorkerClient {
  private worker: Worker | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextMsgId = 1;
  private nextJobId = 1;
  private disposed = false;
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();

  constructor(private readonly workerPath: string | URL) {}

  private ensureWorker(): Worker {
    if (this.disposed) throw new Error('年度报告计算线程已关闭');
    this.clearIdleTimer();
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerPath, { execArgv: [] });
    worker.unref();
    worker.on('message', (reply: { id: number; value?: unknown; error?: string }) => {
      const req = this.pending.get(reply.id);
      if (!req) return;
      this.pending.delete(reply.id);
      if (reply.error) req.reject(new Error(reply.error));
      else req.resolve(reply.value);
      this.scheduleIdle();
    });
    const failAll = (error: Error) => {
      if (this.worker === worker) this.worker = null;
      this.clearIdleTimer();
      for (const req of this.pending.values()) req.reject(error);
      this.pending.clear();
    };
    worker.on('error', failAll);
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        failAll(new Error(`年度报告计算线程已退出：${code}`));
      }
    });
    this.worker = worker;
    return worker;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdle(): void {
    if (this.pending.size > 0 || !this.worker) return;
    this.worker.unref();
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.worker) {
        const target = this.worker;
        this.worker = null;
        void target.terminate();
      }
    }, IDLE_TERMINATE_MS);
    this.idleTimer.unref();
  }

  private call<T>(payload: Record<string, unknown>): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextMsgId++;
    worker.ref();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ ...payload, id });
    });
  }

  async runVoice(
    batches: AsyncIterable<RawSentSpeechRow[]>,
    signal?: AbortSignal,
  ): Promise<VoiceAggregateSummary> {
    const jobId = this.nextJobId++;
    signal?.throwIfAborted();
    await this.call({ kind: 'voice:start', jobId, jiebaDirs: getJiebaDictDirs() });
    const inFlight: Promise<unknown>[] = [];
    try {
      for await (const rows of batches) {
        signal?.throwIfAborted();
        const task = this.call({ kind: 'voice:batch', jobId, rows });
        inFlight.push(task);
        if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
          await inFlight.shift();
        }
      }
      await Promise.all(inFlight);
      signal?.throwIfAborted();
      return await this.call<VoiceAggregateSummary>({ kind: 'voice:finish', jobId });
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
      throw error;
    }
  }

  async runInteractions(
    groups: AsyncIterable<{ groupCode: string; rows: RawInteractionRow[] }>,
    opts: { senderUid?: string; selfUin?: bigint },
    signal?: AbortSignal,
  ): Promise<GroupInteractionTally> {
    const jobId = this.nextJobId++;
    signal?.throwIfAborted();
    await this.call({
      kind: 'interactions:start',
      jobId,
      senderUid: opts.senderUid,
      selfUin: opts.selfUin,
    });
    const inFlight: Promise<unknown>[] = [];
    try {
      for await (const { groupCode, rows } of groups) {
        signal?.throwIfAborted();
        const task = this.call({ kind: 'interactions:group', jobId, groupCode, rows });
        inFlight.push(task);
        if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
          await inFlight.shift();
        }
      }
      await Promise.all(inFlight);
      signal?.throwIfAborted();
      return await this.call<GroupInteractionTally>({ kind: 'interactions:finish', jobId });
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
      throw error;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    for (const req of this.pending.values()) req.reject(new Error('年度报告计算线程已关闭'));
    this.pending.clear();
    if (worker) void worker.terminate();
  }
}
