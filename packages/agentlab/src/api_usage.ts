import { networkFetch } from '@weq/network';
import { randomUUID } from 'node:crypto';
import type {
  AgentLabEndpoint,
  AgentLabUsage,
  JsonSchemaSpec,
  StructuredResponseFormat,
} from './types';
import {
  downgradeResponseFormat,
  isUnsupportedReasoningEffort,
  isUnsupportedResponseFormat,
  isUnsupportedTemperature,
  readParameterRejection,
  withoutReasoningEffort,
  withoutTemperature,
} from './temperature_fallback';
import { record } from './model_metadata';

export const DEFAULT_API_TIMEOUT_MS = 3_600_000;
const LOWEST_REASONING_EFFORTS = ['none', 'minimal', 'low'] as const;
/** 进程内记住拒绝 reasoning_effort 的模型端点，避免后续请求反复触发 400。 */
const unsupportedReasoningModels = new Set<string>();
/** 进程内记住降级后的 response_format 支持等级，避免后续请求反复触发 400。 */
const downgradedResponseFormatModels = new Map<string, 'json_object' | 'none'>();

export class ApiHttpError extends Error {
  constructor(
    path: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(`接口 ${path} 返回 HTTP ${status}${detail ? `：${detail}` : ''}`);
  }
}

export function apiErrorExcerpt(text: string): string {
  return text
    .replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/_=-]*/gi, '[图片数据]')
    .trim()
    .slice(0, 300);
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function endpointModelKey(endpoint: AgentLabEndpoint): string {
  return endpoint.modelIdentity ?? JSON.stringify([endpoint.baseUrl, endpoint.model]);
}

export function resolveReasoningEffort(endpoint: AgentLabEndpoint): string | null {
  const raw = typeof endpoint.reasoningEffort === 'string' ? endpoint.reasoningEffort.trim() : '';
  if (!raw || raw === 'off' || unsupportedReasoningModels.has(endpointModelKey(endpoint)))
    return null;
  const declared = endpoint.reasoningEfforts;
  if (raw === 'lowest') {
    if (!declared?.length) return null;
    return LOWEST_REASONING_EFFORTS.find((level) => declared.includes(level)) ?? null;
  }
  if (declared && !declared.includes(raw)) return null;
  return raw;
}

export function resetUnsupportedReasoningModels(): void {
  unsupportedReasoningModels.clear();
}

/**
 * 为无工具单轮 JSON 任务按模型元数据与运行时降级状态分级解析 `response_format`：
 * `json_schema`（目录声明支持结构化输出）→ `json_object`（声明支持或未知默认）→ `undefined`（显式不支持或已降级）。
 */
export function resolveStructuredResponseFormat(
  endpoint: AgentLabEndpoint,
  spec: JsonSchemaSpec,
): StructuredResponseFormat | undefined {
  const key = endpointModelKey(endpoint);
  const downgraded = downgradedResponseFormatModels.get(key);
  const declared = endpoint.requestProperties?.structuredOutputSupport;
  if (declared === 'none' || downgraded === 'none') return undefined;
  if (declared === 'json_schema' && downgraded !== 'json_object') {
    return {
      type: 'json_schema',
      json_schema: {
        name: spec.name,
        schema: spec.schema,
        strict: spec.strict ?? true,
      },
    };
  }
  return { type: 'json_object' };
}

export function resetResponseFormatSupportCache(): void {
  downgradedResponseFormatModels.clear();
}

export function recordResponseFormatDowngrade(
  endpoint: AgentLabEndpoint,
  nextLevel: 'json_object' | 'none',
): void {
  downgradedResponseFormatModels.set(endpointModelKey(endpoint), nextLevel);
}

/** 不估算缺失的分项；仅两个分项都已知时才可求和。 */
export function parseApiUsage(
  raw: unknown,
): Pick<
  AgentLabUsage,
  | 'promptTokens'
  | 'completionTokens'
  | 'totalTokens'
  | 'cachedTokens'
  | 'cacheWriteTokens'
  | 'reasoningTokens'
> {
  const candidate = raw && typeof raw === 'object' && 'usage' in raw ? raw.usage : null;
  const usage = record(candidate);
  const promptDetails = record(usage.prompt_tokens_details);
  const inputDetails = record(usage.input_tokens_details);
  const completionDetails = record(usage.completion_tokens_details);
  const outputDetails = record(usage.output_tokens_details);
  const promptTokens = count(usage.prompt_tokens) ?? count(usage.input_tokens);
  const completionTokens = count(usage.completion_tokens) ?? count(usage.output_tokens);
  const total = count(usage.total_tokens);
  const sum =
    promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null;
  const cachedTokens =
    count(promptDetails.cached_tokens) ??
    count(inputDetails.cached_tokens) ??
    count(usage.prompt_cache_hit_tokens) ??
    count(usage.cache_read_input_tokens);
  const cacheWriteTokens =
    count(promptDetails.cache_write_tokens) ??
    count(promptDetails.cache_creation_tokens) ??
    count(usage.cache_creation_input_tokens) ??
    count(usage.cache_write_tokens);
  const reasoningTokens =
    count(completionDetails.reasoning_tokens) ??
    count(outputDetails.reasoning_tokens) ??
    count(usage.reasoning_tokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens: total ?? count(sum),
    cachedTokens,
    cacheWriteTokens,
    reasoningTokens,
  };
}

export function isApiCancellation(error: unknown, signal?: AbortSignal | null): boolean {
  if (error instanceof Error && error.name === 'TimeoutError') return false;
  if (signal?.reason instanceof Error && signal.reason.name === 'TimeoutError') return false;
  return Boolean(signal?.aborted || (error instanceof Error && error.name === 'AbortError'));
}

/** OpenAI 兼容接口可能以 HTTP 200／SSE 数据帧返回业务错误。 */
export function apiErrorMessage(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || !('error' in raw) || !raw.error) return null;
  const error = raw.error;
  if (typeof error === 'string') return apiErrorExcerpt(error);
  if (typeof error === 'object')
    return 'message' in error && typeof error.message === 'string' && error.message.trim()
      ? apiErrorExcerpt(error.message)
      : '模型服务返回错误';
  return null;
}

/** 一次实际 HTTP 尝试一个 ID；流式用量更新与结束回执均更新同一条账目。 */
export function beginApiUsage(endpoint: AgentLabEndpoint, stream = false) {
  const record: AgentLabUsage = {
    requestId: randomUUID(),
    startedAt: Date.now(),
    status: 'pending',
    model: endpoint.model,
    providerId: endpoint.providerId,
    providerName: endpoint.providerName,
    kind: endpoint.kind ?? 'chat',
    feature: endpoint.feature,
    stream,
    source: endpoint.source ?? 'api',
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  };
  const emit = () => {
    if (record.source === 'local') return;
    // 记账故障不能改变已发生的请求结果，尤其不能诱导重发。
    try {
      endpoint.onUsage?.({ ...record });
    } catch {}
  };
  emit();
  return {
    report(raw: unknown) {
      const next = parseApiUsage(raw);
      const changed =
        (next.promptTokens !== null && next.promptTokens !== record.promptTokens) ||
        (next.completionTokens !== null && next.completionTokens !== record.completionTokens) ||
        (next.totalTokens !== null && next.totalTokens !== record.totalTokens) ||
        (next.cachedTokens !== null && next.cachedTokens !== record.cachedTokens) ||
        (next.cacheWriteTokens !== null && next.cacheWriteTokens !== record.cacheWriteTokens) ||
        (next.reasoningTokens !== null && next.reasoningTokens !== record.reasoningTokens);
      if (!changed) return;
      record.promptTokens = next.promptTokens ?? record.promptTokens;
      record.completionTokens = next.completionTokens ?? record.completionTokens;
      record.totalTokens = next.totalTokens ?? record.totalTokens;
      record.cachedTokens = next.cachedTokens ?? record.cachedTokens;
      record.cacheWriteTokens = next.cacheWriteTokens ?? record.cacheWriteTokens;
      record.reasoningTokens = next.reasoningTokens ?? record.reasoningTokens;
      emit();
    },
    finish(status: Exclude<NonNullable<AgentLabUsage['status']>, 'pending'>) {
      if (record.status !== 'pending') return;
      record.status = status;
      emit();
    },
  };
}

function applyModelProperties(endpoint: AgentLabEndpoint, path: string, init: RequestInit) {
  if (path !== '/chat/completions' || typeof init.body !== 'string') return init;
  const properties = endpoint.requestProperties;
  const tokenParameter =
    properties?.outputTokenParameter ??
    (/^https:\/\/api\.openai\.com(?:\/|$)/i.test(endpoint.baseUrl)
      ? 'max_completion_tokens'
      : undefined);
  const effort = resolveReasoningEffort(endpoint);
  if (
    !properties?.maxOutputTokens &&
    properties?.temperatureSupported !== false &&
    !tokenParameter &&
    !effort
  )
    return init;
  let body: Record<string, unknown>;
  try {
    body = record(JSON.parse(init.body));
  } catch {
    return init;
  }
  let changed = false;
  if (properties?.temperatureSupported === false && Object.hasOwn(body, 'temperature')) {
    delete body.temperature;
    changed = true;
  }
  if (effort && !Object.hasOwn(body, 'reasoning_effort')) {
    body.reasoning_effort = effort;
    changed = true;
  }
  const current = Object.hasOwn(body, 'max_completion_tokens')
    ? 'max_completion_tokens'
    : 'max_tokens';
  const requested = body[current];
  if (typeof requested === 'number' && requested > 0) {
    const key = tokenParameter ?? current;
    const limit = Math.min(requested, properties?.maxOutputTokens ?? requested);
    if (key !== current || limit !== requested) {
      delete body[current];
      body[key] = limit;
      changed = true;
    }
  }
  return changed ? { ...init, body: JSON.stringify(body) } : init;
}

export async function fetchApi(
  endpoint: AgentLabEndpoint,
  path: string,
  init: RequestInit,
  stream = false,
): Promise<{
  response: Response;
  usage: ReturnType<typeof beginApiUsage>;
  temperatureOmitted: boolean;
}> {
  init = applyModelProperties(endpoint, path, init);
  if (!endpoint.apiKey) {
    const headers = new Headers(init.headers);
    if (headers.get('authorization')?.trim() === 'Bearer') {
      headers.delete('authorization');
      init = { ...init, headers };
    }
  }
  init.signal?.throwIfAborted();
  const usage = beginApiUsage(endpoint, stream);
  try {
    const response = await networkFetch(`${endpoint.baseUrl}${path}`, init);
    const mayRejectParameter = [400, 422].includes(response.status);
    const temperatureFallback = mayRejectParameter ? withoutTemperature(path, init) : null;
    const reasoningFallback = mayRejectParameter ? withoutReasoningEffort(path, init) : null;
    const responseFormatFallback = mayRejectParameter ? downgradeResponseFormat(path, init) : null;
    if (temperatureFallback || reasoningFallback || responseFormatFallback) {
      const rejection = await readParameterRejection(response);
      init.signal?.throwIfAborted();
      if (temperatureFallback && isUnsupportedTemperature(rejection, response.status)) {
        usage.report(rejection);
        usage.finish('failed');
        await response.body?.cancel().catch(() => {});
        const retry = await fetchApi(endpoint, path, temperatureFallback, stream);
        return { ...retry, temperatureOmitted: true };
      }
      if (reasoningFallback && isUnsupportedReasoningEffort(rejection, response.status)) {
        unsupportedReasoningModels.add(endpointModelKey(endpoint));
        usage.report(rejection);
        usage.finish('failed');
        await response.body?.cancel().catch(() => {});
        return await fetchApi(
          { ...endpoint, reasoningEffort: 'off' },
          path,
          reasoningFallback,
          stream,
        );
      }
      if (responseFormatFallback && isUnsupportedResponseFormat(rejection, response.status)) {
        downgradedResponseFormatModels.set(
          endpointModelKey(endpoint),
          responseFormatFallback.nextLevel,
        );
        usage.report(rejection);
        usage.finish('failed');
        await response.body?.cancel().catch(() => {});
        return await fetchApi(endpoint, path, responseFormatFallback.init, stream);
      }
    }
    return {
      response,
      usage,
      temperatureOmitted:
        path === '/chat/completions' && endpoint.requestProperties?.temperatureSupported === false,
    };
  } catch (error) {
    usage.finish(isApiCancellation(error, init.signal) ? 'cancelled' : 'failed');
    throw error;
  }
}

export async function requestApiJson<T>(
  endpoint: AgentLabEndpoint,
  path: string,
  init: RequestInit,
): Promise<T> {
  return withApiDeadline(endpoint, init, (request) =>
    requestApiJsonWithinDeadline<T>(endpoint, path, request),
  );
}

export async function withApiDeadline<T>(
  endpoint: AgentLabEndpoint,
  init: RequestInit,
  run: (request: RequestInit & { signal: AbortSignal }) => Promise<T>,
): Promise<T> {
  const timeoutMs = endpoint.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new Error('模型请求期限必须是 1–2147483647 毫秒的整数');
  const controller = new AbortController();
  const signals = [controller.signal];
  if (init.signal) signals.push(init.signal);
  if (endpoint.signal) signals.push(endpoint.signal);
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();
  const timer = setTimeout(
    () => controller.abort(new DOMException('模型请求超时', 'TimeoutError')),
    timeoutMs,
  );
  timer.unref();
  try {
    return await run({ ...init, signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function requestApiJsonWithinDeadline<T>(
  endpoint: AgentLabEndpoint,
  path: string,
  init: RequestInit,
): Promise<T> {
  const { response, usage, temperatureOmitted } = await fetchApi(endpoint, path, init);
  try {
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      init.signal?.throwIfAborted();
      const detail = apiErrorExcerpt(text);
      try {
        usage.report(JSON.parse(text));
      } catch {}
      throw new ApiHttpError(path, response.status, detail);
    }
    const data: unknown = await response.json();
    init.signal?.throwIfAborted();
    usage.report(data);
    const temperatureRejected = isUnsupportedTemperature(data, response.status);
    const reasoningRejected = isUnsupportedReasoningEffort(data, response.status);
    const responseFormatRejected = isUnsupportedResponseFormat(data, response.status);
    const error =
      apiErrorMessage(data) ??
      (temperatureRejected || reasoningRejected || responseFormatRejected
        ? apiErrorMessage({ error: data })
        : null);
    if (error || temperatureRejected || reasoningRejected || responseFormatRejected) {
      const tempFallback = temperatureOmitted ? null : withoutTemperature(path, init);
      if (tempFallback && temperatureRejected) {
        usage.finish('failed');
        return await requestApiJsonWithinDeadline<T>(endpoint, path, tempFallback);
      }
      const effortFallback = withoutReasoningEffort(path, init);
      if (effortFallback && reasoningRejected) {
        unsupportedReasoningModels.add(endpointModelKey(endpoint));
        usage.finish('failed');
        return await requestApiJsonWithinDeadline<T>(
          { ...endpoint, reasoningEffort: 'off' },
          path,
          effortFallback,
        );
      }
      const formatFallback = downgradeResponseFormat(path, init);
      if (formatFallback && responseFormatRejected) {
        downgradedResponseFormatModels.set(endpointModelKey(endpoint), formatFallback.nextLevel);
        usage.finish('failed');
        return await requestApiJsonWithinDeadline<T>(endpoint, path, formatFallback.init);
      }
      throw new Error(`模型服务错误：${error ?? '模型不支持请求参数'}`);
    }
    usage.finish('success');
    return data as T;
  } catch (error) {
    usage.finish(isApiCancellation(error, init.signal) ? 'cancelled' : 'failed');
    throw error;
  }
}
