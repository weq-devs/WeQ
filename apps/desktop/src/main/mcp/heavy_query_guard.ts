import { withDatabasePriority, withDatabaseWorkload } from '@weq/db';

export const MIN_HEAVY_QUERY_TIMEOUT_MS = 1_000;
export const MAX_HEAVY_QUERY_TIMEOUT_MS = 120_000;
export const DEFAULT_SEARCH_TIMEOUT_MS = 25_000;
export const DEFAULT_ANALYTICS_TIMEOUT_MS = 35_000;
export const DEFAULT_ANALYZE_IMAGE_VISION_TIMEOUT_MS = 25_000;

export interface HeavyQueryContext {
  /** 调用方取消信号与本查询时间预算的合并信号。 */
  signal: AbortSignal;
  /** 仅代表时间预算耗尽的取消信号。 */
  budgetSignal: AbortSignal;
  /** 距离时间预算耗尽的剩余毫秒数。 */
  remainingMs: () => number;
  /** 本查询是否因时间预算耗尽而停止（非调用方主动取消）。 */
  timedOut: () => boolean;
}

export interface HeavyQueryLimiter {
  acquire(signal?: AbortSignal): Promise<() => void>;
  readonly activeCount: number;
  readonly queuedCount: number;
}

/**
 * 限制重型 MCP 扫描并发数，避免多个慢查询同时占满数据库工作队列。
 * 等位期间支持 AbortSignal，取消或超时后立即从队列移除不泄漏槽位。
 */
export function createHeavyQueryLimiter(maxConcurrent = 1): HeavyQueryLimiter {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const waiters: Array<() => void> = [];

  const release = () => {
    const next = waiters.shift();
    if (next) {
      next();
    } else {
      active = Math.max(0, active - 1);
    }
  };

  return {
    get activeCount() {
      return active;
    },
    get queuedCount() {
      return waiters.length;
    },
    acquire(signal?: AbortSignal): Promise<() => void> {
      signal?.throwIfAborted();
      if (active < limit) {
        active++;
        let released = false;
        return Promise.resolve(() => {
          if (released) return;
          released = true;
          release();
        });
      }
      return new Promise<() => void>((resolve, reject) => {
        const onAbort = () => {
          const idx = waiters.indexOf(grant);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(signal?.reason ?? new DOMException('查询已取消', 'AbortError'));
        };
        const grant = () => {
          signal?.removeEventListener('abort', onAbort);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            release();
          });
        };
        waiters.push(grant);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

const defaultHeavyQueryLimiter = createHeavyQueryLimiter(1);

export function clampHeavyTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(
    MAX_HEAVY_QUERY_TIMEOUT_MS,
    Math.max(MIN_HEAVY_QUERY_TIMEOUT_MS, Math.floor(value)),
  );
}

export function isBudgetTimeout(
  error: unknown,
  budgetSignal: AbortSignal,
  callerSignal?: AbortSignal,
): boolean {
  if (callerSignal?.aborted) return false;
  if (budgetSignal.aborted) return true;
  return error instanceof Error && error.name === 'TimeoutError';
}

/**
 * 在后台批量优先级与并发限流下执行重型 MCP 查询，并绑定显式时间预算。
 * 让重型全表/多会话扫描让位于桌面端交互和普通点查，并在预算耗尽时可控收口。
 */
export async function runHeavyMcpQuery<T>(
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    limiter?: HeavyQueryLimiter;
  },
  run: (ctx: HeavyQueryContext) => Promise<T>,
): Promise<T> {
  const timeoutMs = clampHeavyTimeoutMs(options.timeoutMs, DEFAULT_SEARCH_TIMEOUT_MS);
  const callerSignal = options.signal;
  callerSignal?.throwIfAborted();

  const budgetController = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    budgetController.abort(new DOMException(`查询超出时间预算（${timeoutMs} ms）`, 'TimeoutError'));
  }, timeoutMs);
  timer.unref();

  const combinedSignal = callerSignal
    ? AbortSignal.any([callerSignal, budgetController.signal])
    : budgetController.signal;

  const limiter = options.limiter ?? defaultHeavyQueryLimiter;
  const ctx: HeavyQueryContext = {
    signal: combinedSignal,
    budgetSignal: budgetController.signal,
    remainingMs: () => Math.max(0, timeoutMs - (Date.now() - startedAt)),
    timedOut: () => budgetController.signal.aborted && !callerSignal?.aborted,
  };

  let release: (() => void) | null = null;
  try {
    release = await limiter.acquire(combinedSignal);
    return await withDatabasePriority(
      'background',
      () => withDatabaseWorkload('bulk', () => run(ctx)),
      combinedSignal,
    );
  } finally {
    clearTimeout(timer);
    release?.();
  }
}
