import { afterEach, expect, it, vi } from 'vitest';
import {
  beginApiUsage,
  parseApiUsage,
  requestApiJson,
  resetUnsupportedReasoningModels,
} from '../src/api_usage';
import type { AgentLabEndpoint, AgentLabUsage } from '../src/types';

afterEach(() => {
  vi.unstubAllGlobals();
  resetUnsupportedReasoningModels();
});

function fixture() {
  const updates: AgentLabUsage[] = [];
  const endpoint: AgentLabEndpoint = {
    baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'fixture',
    model: 'fixture-model',
    feature: 'intent-analysis',
    onUsage: (entry) => updates.push(entry),
  };
  return { endpoint, updates };
}

it('usage 缺失与部分字段保持未知，只有完整分项才计算总量', () => {
  expect(parseApiUsage({})).toEqual({
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
  expect(parseApiUsage({ usage: { prompt_tokens: 5 } })).toEqual({
    promptTokens: 5,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
  expect(parseApiUsage({ usage: { prompt_tokens: 5, completion_tokens: 0 } })).toEqual({
    promptTokens: 5,
    completionTokens: 0,
    totalTokens: 5,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
  expect(parseApiUsage({ usage: { input_tokens: 5, output_tokens: 0 } })).toEqual({
    promptTokens: 5,
    completionTokens: 0,
    totalTokens: 5,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
  expect(
    parseApiUsage({ usage: { prompt_tokens: -1, completion_tokens: NaN, total_tokens: '7' } }),
  ).toEqual({
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
});

it('解析缓存读、缓存写与思考 token，兼容 OpenAI/Gemini/DeepSeek/Anthropic 风格字段', () => {
  expect(
    parseApiUsage({
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 400,
        total_tokens: 1400,
        prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 200 },
        completion_tokens_details: { reasoning_tokens: 320 },
      },
    }),
  ).toEqual({
    promptTokens: 1000,
    completionTokens: 400,
    totalTokens: 1400,
    cachedTokens: 600,
    cacheWriteTokens: 200,
    reasoningTokens: 320,
  });
  expect(
    parseApiUsage({
      usage: {
        input_tokens: 800,
        output_tokens: 120,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 300,
        output_tokens_details: { reasoning_tokens: 50 },
      },
    }),
  ).toEqual({
    promptTokens: 800,
    completionTokens: 120,
    totalTokens: 920,
    cachedTokens: 500,
    cacheWriteTokens: 300,
    reasoningTokens: 50,
  });
  expect(
    parseApiUsage({
      usage: {
        prompt_tokens: 500,
        completion_tokens: 100,
        prompt_cache_hit_tokens: 450,
        prompt_cache_miss_tokens: 50,
      },
    }),
  ).toEqual({
    promptTokens: 500,
    completionTokens: 100,
    totalTokens: 600,
    cachedTokens: 450,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
});

it('公共请求层自动注入 reasoning_effort、支持 lowest 最低档并在 400 不支持时去参重试并记忆', async () => {
  const { endpoint } = fixture();
  const sent: Array<Record<string, unknown>> = [];
  const calls = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push(body);
    if (body.model === 'reject-effort' && 'reasoning_effort' in body) {
      return new Response(
        JSON.stringify({
          error: {
            code: 'unsupported_parameter',
            param: 'reasoning_effort',
            message: 'Unsupported parameter: reasoning_effort',
          },
        }),
        { status: 400 },
      );
    }
    return new Response(JSON.stringify({ choices: [] }));
  });
  vi.stubGlobal('fetch', calls);

  await requestApiJson(
    { ...endpoint, reasoningEffort: 'lowest', reasoningEfforts: ['low', 'medium', 'high'] },
    '/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: endpoint.model, messages: [] }) },
  );
  await requestApiJson(
    { ...endpoint, reasoningEffort: 'lowest', reasoningEfforts: ['none', 'low', 'medium'] },
    '/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: endpoint.model, messages: [] }) },
  );
  await requestApiJson(
    { ...endpoint, model: 'reject-effort', reasoningEffort: 'low' },
    '/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: 'reject-effort', messages: [] }) },
  );
  await requestApiJson(
    { ...endpoint, model: 'reject-effort', reasoningEffort: 'low' },
    '/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: 'reject-effort', messages: [] }) },
  );

  expect(sent.map((item) => item.reasoning_effort)).toEqual([
    'low',
    'none',
    'low',
    undefined,
    undefined,
  ]);
});

it('流式重复 usage 和结束回执复用同一 ID，不把缺失字段覆盖成零', () => {
  const f = fixture();
  const call = beginApiUsage(f.endpoint, true);
  call.report({ usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  call.report({ usage: { total_tokens: 12 } });
  call.finish('cancelled');
  call.finish('success');
  expect(new Set(f.updates.map((u) => u.requestId)).size).toBe(1);
  expect(f.updates.at(-1)).toMatchObject({
    status: 'cancelled',
    promptTokens: 10,
    completionTokens: 2,
    totalTokens: 12,
    stream: true,
    feature: 'intent-analysis',
  });
});

it('成功但无 usage 的实际请求仍记录一次未知用量', async () => {
  const f = fixture();
  const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [] })));
  vi.stubGlobal('fetch', fetch);
  await requestApiJson(f.endpoint, '/chat/completions', { method: 'POST' });
  expect(fetch).toHaveBeenCalledOnce();
  expect(f.updates.at(-1)).toMatchObject({ status: 'success', totalTokens: null });
});

it('模型属性只改变兼容聊天请求的显式参数，不影响向量请求，也不强加输出上限', async () => {
  const { endpoint } = fixture();
  const calls = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', calls);
  const target: AgentLabEndpoint = {
    ...endpoint,
    apiKey: '',
    requestProperties: {
      outputTokenParameter: 'max_completion_tokens',
      maxOutputTokens: 512,
      temperatureSupported: false,
    },
  };
  const body = { messages: [], temperature: 0.4, max_tokens: 1024 };
  const init = { headers: { authorization: 'Bearer ' }, body: JSON.stringify(body) };
  await requestApiJson(target, '/chat/completions', init);
  await requestApiJson(target, '/chat/completions', { body: '{"messages":[]}' });
  await requestApiJson(target, '/embeddings', init);
  const requests = calls.mock.calls.map(([, request]) => JSON.parse(String(request?.body)));
  expect(requests).toEqual([{ messages: [], max_completion_tokens: 512 }, { messages: [] }, body]);
  expect(new Headers(calls.mock.calls[0]?.[1]?.headers).has('authorization')).toBe(false);
});

it('请求开始时固定服务商身份与名称，不保存地址或认证信息', () => {
  const f = fixture();
  const endpoint = { ...f.endpoint, providerId: 'provider-a', providerName: '配置 A' };
  const call = beginApiUsage(endpoint);
  endpoint.providerName = '配置 B';
  call.finish('success');
  expect(f.updates.at(-1)).toMatchObject({ providerId: 'provider-a', providerName: '配置 A' });
  expect(f.updates.at(-1)).not.toHaveProperty('apiKey');
  expect(f.updates.at(-1)).not.toHaveProperty('baseUrl');
});

it.each(['http', 'network', 'cancel', 'timeout', 'provider'] as const)(
  '真实 %s 失败或取消保留未知账目',
  async (mode) => {
    const f = fixture();
    const error = new DOMException(
      'fixture',
      mode === 'cancel' ? 'AbortError' : mode === 'timeout' ? 'TimeoutError' : 'NetworkError',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (mode === 'http') return new Response('denied', { status: 429 });
        if (mode === 'provider')
          return new Response(
            JSON.stringify({
              error: { message: '', code: 'fixture-failure' },
              usage: { total_tokens: 1 },
            }),
          );
        throw error;
      }),
    );
    await expect(
      requestApiJson(f.endpoint, '/chat/completions', { method: 'POST' }),
    ).rejects.toThrow();
    expect(f.updates.at(-1)).toMatchObject({
      status: mode === 'cancel' ? 'cancelled' : 'failed',
      totalTokens: mode === 'provider' ? 1 : null,
    });
  },
);

it('调用前已取消不发请求、不记不存在的尝试；本地推理不进入 API 回调', async () => {
  const f = fixture();
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  controller.abort();
  await expect(
    requestApiJson(f.endpoint, '/chat/completions', { signal: controller.signal }),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(f.updates).toEqual([]);
  await requestApiJson({ ...f.endpoint, source: 'local' }, '/chat/completions', {});
  expect(f.updates).toEqual([]);
});

it('记账回调抛错不改变实际请求结果，不诱导重试', async () => {
  const f = fixture();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"ok":true}')),
  );
  await expect(
    requestApiJson(
      {
        ...f.endpoint,
        onUsage: () => {
          throw new Error('disk');
        },
      },
      '/chat/completions',
      {},
    ),
  ).resolves.toEqual({ ok: true });
});
it('无用量变化的流式帧不重复写账本，真实变化及结束仍上报', () => {
  const onUsage = vi.fn();
  const usage = beginApiUsage(
    { baseUrl: 'https://fixture.invalid', apiKey: 'fixture', model: 'fixture', onUsage },
    true,
  );
  for (let i = 0; i < 1000; i++) usage.report({ choices: [{ delta: { content: '字' } }] });
  expect(onUsage).toHaveBeenCalledTimes(1);
  usage.report({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  usage.report({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  expect(onUsage).toHaveBeenCalledTimes(2);
  usage.finish('success');
  expect(onUsage).toHaveBeenCalledTimes(3);
  expect(onUsage.mock.calls.at(-1)?.[0]).toMatchObject({ status: 'success', totalTokens: 15 });
});
