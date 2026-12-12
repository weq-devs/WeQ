import { randomUUID } from 'node:crypto';
import type { AgentLabEndpoint, AgentLabModelOutput } from './types';
import {
  apiErrorMessage,
  apiErrorExcerpt,
  ApiHttpError,
  fetchApi,
  isApiCancellation,
  recordResponseFormatDowngrade,
  withApiDeadline,
} from './api_usage';
import {
  downgradeResponseFormat,
  isUnsupportedResponseFormat,
  isUnsupportedTemperature,
  withoutTemperature,
} from './temperature_fallback';

interface CompletionChunk {
  model?: string;
  usage?: Record<string, unknown>;
  choices?: Array<{
    index?: number;
    delta?: { content?: string; reasoning_content?: string };
    message?: { content?: string; reasoning_content?: string };
    finish_reason?: string | null;
  }>;
}

export interface StreamCompletionResponse {
  model?: string;
  choices: Array<{ message: { content: string; reasoning_content?: string } }>;
  usage?: Record<string, unknown>;
}

/** 共用期限、记账和温度回退；不重发已开始输出的请求，完成后返回响应汇总。 */
export function requestChatCompletionStream(
  endpoint: AgentLabEndpoint,
  init: RequestInit,
): Promise<StreamCompletionResponse> {
  return withApiDeadline(endpoint, init, async (request) => {
    const requestId = randomUUID();
    const emit = (event: Omit<AgentLabModelOutput, 'requestId' | 'feature' | 'model'>) => {
      try {
        endpoint.onOutput?.({
          requestId,
          feature: endpoint.feature ?? '模型输出',
          model: endpoint.model,
          ...event,
        });
      } catch {
        // 日志订阅失败不能改变模型结果。
      }
    };
    emit({ status: 'running' });
    let content = '';
    let reasoning = '';
    let outputSize = 0;
    let model: string | undefined;
    let tokenUsage: Record<string, unknown> | undefined;
    const append = (channel: 'content' | 'reasoning', text: unknown) => {
      if (typeof text !== 'string' || !text) return;
      outputSize += text.length;
      if (outputSize > 2_000_000) throw new Error('模型输出超过提炼容量上限');
      if (channel === 'content') content += text;
      else reasoning += text;
      emit({ status: 'running', channel, text });
    };
    const attempt = async (
      input: typeof request,
      retried = false,
    ): Promise<StreamCompletionResponse> => {
      const { response, usage, temperatureOmitted } = await fetchApi(
        endpoint,
        '/chat/completions',
        input,
        true,
      );
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let temperatureRejected = false;
      let responseFormatRejected = false;
      let complete = false;
      let doneMarker = false;
      const consume = (raw: string, plain = false) => {
        if (raw.trim() === '[DONE]') {
          complete = true;
          doneMarker = true;
          return;
        }
        const chunk = JSON.parse(raw) as CompletionChunk;
        usage.report(chunk);
        if (typeof chunk.model === 'string' && chunk.model.trim()) model = chunk.model;
        if (chunk.usage && typeof chunk.usage === 'object' && !Array.isArray(chunk.usage))
          tokenUsage = { ...tokenUsage, ...chunk.usage };
        temperatureRejected = isUnsupportedTemperature(chunk, 200);
        responseFormatRejected = isUnsupportedResponseFormat(chunk, 200);
        const error = apiErrorMessage(chunk);
        if (error || temperatureRejected || responseFormatRejected)
          throw new Error(
            `模型服务错误：${error ?? (responseFormatRejected ? '模型不支持结构化输出参数' : '模型不支持温度参数')}`,
          );
        const choice = chunk.choices?.find((c) => c.index === undefined || c.index === 0);
        const delta = plain ? choice?.message : choice?.delta;
        append('reasoning', delta?.reasoning_content);
        append('content', delta?.content);
        if (choice?.finish_reason) {
          if (choice.finish_reason !== 'stop')
            throw new Error(`模型输出未正常完成：${choice.finish_reason}`);
          complete = true;
        }
        if (plain && choice?.message) complete = true;
      };
      try {
        input.signal.throwIfAborted();
        if (!response.ok)
          throw new ApiHttpError(
            '/chat/completions',
            response.status,
            apiErrorExcerpt(await response.text()),
          );
        if (!response.body) throw new Error('模型服务未返回响应正文');
        reader = response.body.getReader();
        const cancel = () => {
          void reader?.cancel(input.signal.reason).catch(() => {});
        };
        input.signal.addEventListener('abort', cancel, { once: true });
        try {
          const decoder = new TextDecoder();
          let buffer = '';
          let data: string[] = [];
          let eventSize = 0;
          const stream = response.headers.get('content-type')?.includes('text/event-stream');
          const line = (value: string) => {
            value = value.replace(/\r$/, '');
            if (!value) {
              if (data.length) consume(data.join('\n'));
              data = [];
              eventSize = 0;
            } else if (value.startsWith('data:')) {
              eventSize += value.length;
              if (eventSize > 2_000_000) throw new Error('模型响应事件超过提炼容量上限');
              data.push(value.slice(5).replace(/^ /, ''));
            }
          };
          for (;;) {
            input.signal.throwIfAborted();
            const { value, done } = await reader.read();
            input.signal.throwIfAborted();
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
            if (buffer.length > 2_000_000) throw new Error('模型响应超过提炼容量上限');
            if (stream) {
              let end = buffer.indexOf('\n');
              while (end >= 0) {
                line(buffer.slice(0, end));
                buffer = buffer.slice(end + 1);
                if (doneMarker) break;
                end = buffer.indexOf('\n');
              }
            }
            if (done || doneMarker) break;
          }
          if (stream && !doneMarker) {
            if (buffer) line(buffer);
            line('');
          } else if (!stream) consume(buffer, true);
          if (!complete) throw new Error('模型流式响应中断，未收到完成标记');
          usage.finish('success');
          return {
            model,
            choices: [
              { message: { content, ...(reasoning ? { reasoning_content: reasoning } : {}) } },
            ],
            usage: tokenUsage,
          };
        } finally {
          input.signal.removeEventListener('abort', cancel);
        }
      } catch (error) {
        usage.finish(isApiCancellation(error, input.signal) ? 'cancelled' : 'failed');
        const tempFallback =
          !retried &&
          !temperatureOmitted &&
          temperatureRejected &&
          !outputSize &&
          !input.signal.aborted
            ? withoutTemperature('/chat/completions', input)
            : null;
        if (tempFallback) {
          await reader?.cancel().catch(() => {});
          return attempt({ ...tempFallback, signal: input.signal }, true);
        }
        const formatFallback =
          responseFormatRejected && !outputSize && !input.signal.aborted
            ? downgradeResponseFormat('/chat/completions', input)
            : null;
        if (formatFallback) {
          recordResponseFormatDowngrade(endpoint, formatFallback.nextLevel);
          await reader?.cancel().catch(() => {});
          return attempt({ ...formatFallback.init, signal: input.signal }, retried);
        }
        throw error;
      } finally {
        if (reader) {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        } else await response.body?.cancel().catch(() => {});
      }
    };
    try {
      const result = await attempt(request);
      emit({ status: 'success' });
      return result;
    } catch (error) {
      emit({
        status: isApiCancellation(error, request.signal) ? 'cancelled' : 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  });
}

export async function extractStream(
  endpoint: AgentLabEndpoint,
  init: RequestInit,
): Promise<string> {
  const result = await requestChatCompletionStream(endpoint, init);
  const message = result.choices[0]!.message;
  return message.content.trim() ? message.content : (message.reasoning_content ?? '');
}
