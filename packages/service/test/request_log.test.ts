import { afterEach, expect, it, vi } from 'vitest';
import { logRequest, logTransportError } from '../src/common/request_log';
import { getLogger } from '../src/common/logger';
import { currentOperationId, withLogOperation } from '../src/common/operation_log';
import { OperationError } from '../src/common/operation_error';
import { WebRequestError } from '../src/account/web/http';

afterEach(() => vi.restoreAllMocks());

it.each([
  ['expected', 'query', 'debug', 'failed'],
  ['cancelled', 'mutation', 'debug', 'cancelled'],
  ['unavailable', 'query', 'warn', 'failed'],
  ['read-failure', 'query', 'warn', 'failed'],
  ['read-failure', 'mutation', 'error', 'failed'],
] as const)('嵌套错误保留 %s 分类，%s 使用 %s', async (diagnostic, type, level, outcome) => {
  const logger = fixture();
  const error = new Error('transport wrapper', {
    cause: new Error('wrapper', { cause: new OperationError('fixture', diagnostic) }),
  });
  await expect(
    logRequest('trpc', 'fixture', type, async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  expect(logger[level]).toHaveBeenCalledWith('请求未完成', expect.objectContaining({ outcome }));
  expect(logger.error).toHaveBeenCalledTimes(level === 'error' ? 1 : 0);
});

it('Web 取消和读取超时不冒充内部错误，写操作未知结果仍为 error', async () => {
  const logger = fixture();
  for (const [kind, type] of [
    ['cancelled', 'mutation'],
    ['timeout', 'query'],
    ['timeout', 'mutation'],
  ] as const) {
    const error = new WebRequestError(kind, 'fixture');
    await logRequest(
      'trpc',
      'fixture',
      type,
      async () => ({ error }),
      (result) => result.error,
    );
  }
  expect(logger.debug).toHaveBeenCalledWith(
    '请求未完成',
    expect.objectContaining({ outcome: 'cancelled' }),
  );
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledTimes(1);
});

it('探测超时只认结构化标记；相似文案、编程错误、循环 cause 和数据库故障不降级', async () => {
  const logger = fixture();
  const cycle = new Error('cycle');
  cycle.cause = cycle;
  for (const error of [
    Object.assign(new Error('probe'), { code: 'QQ_ONLINE_PROBE_TIMEOUT' }),
    new Error('WeQ 正在维护中，请稍后重试'),
    new TypeError('bug', { cause: new OperationError('cancel', 'cancelled') }),
    new OperationError('wrapper', 'unavailable', { cause: new TypeError('nested bug') }),
    new Error('database disk image is malformed'),
    new Error('历史存储进程已退出：1'),
    cycle,
  ])
    await logRequest(
      'trpc',
      'fixture',
      'query',
      async () => ({ error }),
      (result) => result.error,
    );
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledTimes(6);
});

it('业务冲突与前置条件失败不报系统错误', async () => {
  const logger = fixture();
  for (const code of ['CONFLICT', 'PRECONDITION_FAILED'])
    await logRequest(
      'trpc',
      'fixture',
      'mutation',
      async () => ({ error: { code } }),
      (result) => result.error,
    );
  expect(logger.debug).toHaveBeenCalledTimes(2);
  expect(logger.error).not.toHaveBeenCalled();
});

it('传输层用 abort 实现超时不等于用户取消，写操作仍保留未知结果错误', async () => {
  const logger = fixture();
  for (const [kind, type] of [
    ['timeout', 'query'],
    ['timeout', 'mutation'],
    ['decode', 'query'],
  ] as const) {
    const error = new Error('RPC wrapper', {
      cause: new WebRequestError(kind, 'fixture', {
        cause: new DOMException('transport aborted', 'AbortError'),
      }),
    });
    await logRequest(
      'trpc',
      'fixture',
      type,
      async () => ({ error }),
      (result) => result.error,
    );
  }
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledTimes(2);
  expect(logger.debug).not.toHaveBeenCalled();
});
function fixture() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  vi.spyOn(getLogger(), 'child').mockReturnValue(logger);
  return logger;
}
it('成功返回值不改变，嵌套请求继承关联 ID，结束后不残留', async () => {
  const logger = fixture();
  let id: string | undefined;
  const value = { ok: true };
  const result = await withLogOperation(() => {
    id = currentOperationId();
    return logRequest('trpc', 'message.page', 'query', async () => {
      expect(currentOperationId()).toBe(id);
      return value;
    });
  });
  expect(result).toBe(value);
  expect(id).toBeTruthy();
  expect(currentOperationId()).toBeUndefined();
  expect(logger.debug).toHaveBeenCalledWith('请求完成', expect.objectContaining({ outcome: 'ok' }));
});
it.each([
  ['trpc', 'bootstrap.openAccount', 'mutation', 4_999, false],
  ['trpc', 'bootstrap.openAccount', 'mutation', 5_000, true],
  ['trpc', 'bootstrap.openAccount', 'subscription', 5_000, false],
  ['trpc', 'bootstrap.other', 'mutation', 1_000, true],
  ['trpc', 'account.getUnreadInfos', 'query', 999, false],
  ['trpc', 'account.getUnreadInfos', 'query', 1_000, true],
  ['trpc', 'account.sendElements', 'mutation', 1_999, false],
  ['trpc', 'account.sendElements', 'mutation', 2_000, true],
  ['trpc', 'account.intentSense.getSuggestionRound', 'query', 29_999, false],
  ['trpc', 'account.intentSense.getSuggestionRound', 'query', 30_000, true],
  ['trpc', 'account.intentSense.getProfile', 'query', 59_999, false],
  ['trpc', 'account.intentSense.getProfile', 'query', 60_000, true],
  ['trpc', 'account.onNewMessages', 'subscription', 999, false],
  ['trpc', 'account.onNewMessages', 'subscription', 1_000, true],
  ['trpc', 'account.dressup.resolveMsgDecoration', 'query', 2_999, false],
  ['trpc', 'account.dressup.resolveMsgDecoration', 'query', 3_000, true],
  ['trpc', 'account.qzone.interactions', 'query', 2_999, false],
  ['trpc', 'account.qzone.interactions', 'query', 3_000, true],
  ['trpc', 'account.sendFile', 'mutation', 9_999, false],
  ['trpc', 'account.sendFile', 'mutation', 10_000, true],
  ['trpc', 'account.qqActions.inputStatus', 'mutation', 1_999, false],
  ['trpc', 'account.qqActions.inputStatus', 'mutation', 2_000, true],
  ['trpc', 'account.transcribeVoice', 'mutation', 29_999, false],
  ['trpc', 'account.transcribeVoice', 'mutation', 30_000, true],
  ['mcp-server', 'get_messages', 'tool', 1_999, false],
  ['mcp-server', 'get_messages', 'tool', 2_000, true],
  ['mcp-server', 'unlisted_mcp_tool', 'tool', 1_999, false],
  ['mcp-server', 'unlisted_mcp_tool', 'tool', 2_000, true],
  ['mcp-server', 'search_messages', 'tool', 9_999, false],
  ['mcp-server', 'search_messages', 'tool', 10_000, true],
  ['mcp-server', 'get_daily_digest', 'tool', 14_999, false],
  ['mcp-server', 'get_daily_digest', 'tool', 15_000, true],
  ['mcp-server', 'get_group_activity', 'tool', 14_999, false],
  ['mcp-server', 'get_group_activity', 'tool', 15_000, true],
  ['mcp-server', 'analyze_chat_image', 'tool', 29_999, false],
  ['mcp-server', 'analyze_chat_image', 'tool', 30_000, true],
  ['account', 'account.open', 'operation', 4_999, false],
  ['account', 'account.open', 'operation', 5_000, true],
  ['qq-sync', 'qqSync.startProxy', 'operation', 5_000, true],
  ['account', 'account.close', 'operation', 10_000, false],
] as const)(
  '%s %s %s 耗时 %dms 的慢请求告警为 %s',
  async (scope, path, type, durationMs, warns) => {
    const logger = fixture();
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    await logRequest(scope, path, type, async () => {
      time += durationMs;
    });
    expect(logger.warn).toHaveBeenCalledTimes(warns ? 1 : 0);
    expect(logger.debug).toHaveBeenCalledTimes(warns ? 0 : 1);
    expect((warns ? logger.warn : logger.debug).mock.calls[0]![1]).toMatchObject({
      path,
      durationMs,
      event: warns ? 'request-slow' : 'request-complete',
    });
  },
);
it('打开账号的失败不受慢请求阈值影响', async () => {
  const logger = fixture();
  await expect(
    logRequest('trpc', 'bootstrap.openAccount', 'mutation', async () => {
      throw new Error('open failed');
    }),
  ).rejects.toThrow('open failed');
  expect(logger.error).toHaveBeenCalledWith(
    '请求未完成',
    expect.objectContaining({ event: 'request-failed', outcome: 'failed' }),
  );
});
it('返回失败结果和抛出异常各记录一次，校验、未登录和取消为 debug', async () => {
  const logger = fixture();
  const error = new Error('failure');
  const value = { ok: false, error };
  expect(
    await logRequest(
      'trpc',
      'failed',
      'query',
      async () => value,
      (result) => result.error,
    ),
  ).toBe(value);
  const thrown = new Error('thrown');
  await expect(
    logRequest('trpc', 'throws', 'query', async () => {
      throw thrown;
    }),
  ).rejects.toBe(thrown);
  for (const failure of [
    { code: 'BAD_REQUEST' },
    { code: 'UNAUTHORIZED' },
    new DOMException('cancelled', 'AbortError'),
  ]) {
    await logRequest(
      'trpc',
      'expected',
      'query',
      async () => ({ error: failure }),
      (result) => result.error,
    );
  }
  expect(logger.error).toHaveBeenCalledTimes(2);
  expect(logger.debug).toHaveBeenCalledTimes(3);
});
it('HTTP/WS 适配器不重复打印已处理异常，传输层独有错误仍能看到', async () => {
  const logger = fixture();
  const error = new Error('handled');
  await logRequest(
    'trpc',
    'fixture',
    'query',
    async () => ({ error }),
    (result) => result.error,
  );
  logTransportError('trpc-http', 'fixture', error);
  logTransportError('trpc-ws', 'fixture', error);
  expect(logger.error).toHaveBeenCalledTimes(1);
  logTransportError('trpc-http', undefined, new Error('transport-only'));
  await Promise.resolve();
  expect(logger.error).toHaveBeenCalledTimes(2);
});
it('不同操作复用同一 Error 仍各记失败，抛出空值不误判成功', async () => {
  const logger = fixture();
  const error = new Error('shared');
  for (let i = 0; i < 2; i++)
    await expect(
      logRequest('trpc', 'fixture', 'query', async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  await expect(
    logRequest('trpc', 'fixture', 'query', async () => {
      throw null;
    }),
  ).rejects.toBeNull();
  expect(logger.error).toHaveBeenCalledTimes(3);
  expect(logger.error.mock.calls[2]![1]).toMatchObject({ outcome: 'failed', errorValue: 'null' });
});
