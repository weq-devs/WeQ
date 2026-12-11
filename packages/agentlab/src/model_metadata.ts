import type {
  AgentLabEndpoint,
  AgentLabProviderModel,
  ModelBudgets,
  ModelMetadata,
  ModelReasoningControl,
  ModelRequestProperties,
} from './types';

export const DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_000;

export function deriveModelBudgets(contextWindowTokens?: number): ModelBudgets {
  const window = positiveInt(contextWindowTokens) ?? DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS;
  if (window >= 128_000) {
    return {
      tier: 'large',
      contextWindowTokens: window,
      toolResultCap: 16_000,
      corpusCharBudget: 24_000,
      groupStyleCharBudget: 8_000,
      msgCharCap: 400,
      profileChunkChars: 25_000,
      profileMaxChunks: 5,
      profileChunkConcurrency: 3,
      summaryMaxOutputTokens: 3_000,
      memoryDistillMessages: 48,
      memoryItemMaxChars: 100,
      reflectMessages: 64,
      reflectCorrectionMaxChars: 100,
      reflectSummaryMaxChars: 200,
      intentContextMessages: 8,
      intentApiBatchMessages: 20,
      groupDecisionTranscriptMessages: 20,
      titleInputMaxChars: 1_600,
      interactiveTimeoutMs: 60_000,
      hydration: {
        forwardMaxDepth: 2,
        forwardMaxMessages: 20,
        forwardCharBudget: 4_000,
        forwardMessageCharCap: 500,
        quoteMaxLookups: 5,
        quoteCharBudget: 800,
      },
    };
  }
  return {
    tier: 'compact',
    contextWindowTokens: window,
    toolResultCap: 8_000,
    corpusCharBudget: 14_000,
    groupStyleCharBudget: 4_000,
    msgCharCap: 240,
    profileChunkChars: 12_000,
    profileMaxChunks: 10,
    profileChunkConcurrency: 1,
    summaryMaxOutputTokens: 1_500,
    memoryDistillMessages: 24,
    memoryItemMaxChars: 60,
    reflectMessages: 40,
    reflectCorrectionMaxChars: 80,
    reflectSummaryMaxChars: 120,
    intentContextMessages: 4,
    intentApiBatchMessages: 12,
    groupDecisionTranscriptMessages: 12,
    titleInputMaxChars: 800,
    interactiveTimeoutMs: 45_000,
    hydration: {
      forwardMaxDepth: 1,
      forwardMaxMessages: 8,
      forwardCharBudget: 1_200,
      forwardMessageCharCap: 300,
      quoteMaxLookups: 2,
      quoteCharBudget: 400,
    },
  };
}

export function deriveEndpointBudgets(
  endpoint?: Pick<AgentLabEndpoint, 'requestProperties'> | null,
): ModelBudgets {
  return deriveModelBudgets(endpoint?.requestProperties?.contextWindowTokens);
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function mergeModelDetails(
  base: Record<string, unknown>,
  detail: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries([
    ...Object.entries(base),
    ...Object.entries(detail).map(([key, value]) => [
      key,
      value && typeof value === 'object' && !Array.isArray(value)
        ? mergeModelDetails(record(base[key]), record(value))
        : value,
    ]),
  ]);
}
function at(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => record(current)[key], value);
}
function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 自动值取目录声明；目录没披露的值保持未知，不按模型名称猜测。 */
export function readModelRequestProperties(
  metadata: ModelMetadata | undefined,
): ModelRequestProperties {
  const raw = record(metadata?.raw);
  const modelInfo = record(raw.model_info);
  const arch = modelInfo['general.architecture'];
  const instances = Array.isArray(raw.loaded_instances) ? raw.loaded_instances : [];
  const instance = instances.find((item) => record(item).id === (raw.id ?? raw.key));
  const contextWindowTokens =
    positiveInt(at(instance, 'config.context_length')) ??
    positiveInt(raw.context_length) ??
    positiveInt(raw.max_context_length) ??
    (typeof arch === 'string' ? positiveInt(modelInfo[`${arch}.context_length`]) : undefined);
  const maxOutputTokens =
    positiveInt(raw.max_output_tokens) ??
    positiveInt(raw.max_completion_tokens) ??
    positiveInt(at(raw, 'per_request_limits.completion_tokens')) ??
    positiveInt(at(raw, 'top_provider.max_completion_tokens'));
  const supported = strings(raw.supported_parameters);
  const isOpenRouter = /^https:\/\/openrouter\.ai\/api\/v1\/models(?:[/?#]|$)/i.test(
    metadata?.source ?? '',
  );
  const temperatureSupported =
    typeof raw.supports_temperature === 'boolean'
      ? raw.supports_temperature
      : supported?.includes('temperature')
        ? true
        : isOpenRouter && supported
          ? false
          : undefined;
  const outputTokenParameter = supported?.includes('max_completion_tokens')
    ? 'max_completion_tokens'
    : supported?.includes('max_tokens')
      ? 'max_tokens'
      : undefined;
  const structuredOutputSupport: ModelRequestProperties['structuredOutputSupport'] =
    raw.supports_structured_outputs === true || supported?.includes('structured_outputs')
      ? 'json_schema'
      : raw.supports_response_format === true || supported?.includes('response_format')
        ? 'json_object'
        : raw.supports_response_format === false ||
            (isOpenRouter &&
              supported &&
              !supported.includes('structured_outputs') &&
              !supported.includes('response_format'))
          ? 'none'
          : undefined;
  return {
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(temperatureSupported === undefined ? {} : { temperatureSupported }),
    ...(outputTokenParameter === undefined ? {} : { outputTokenParameter }),
    ...(structuredOutputSupport === undefined ? {} : { structuredOutputSupport }),
  };
}

/** 仅解析声明字段；缺失、null 与明确 false 分开，不按模型名称补全。 */
export function parseModelMetadata(raw: Record<string, unknown>, source = 'models'): ModelMetadata {
  const capabilities: ModelMetadata['capabilities'] = {
    chat: 'unknown',
    embedding: 'unknown',
    vision: 'unknown',
  };
  const set = (key: keyof typeof capabilities, value: unknown) => {
    if (typeof value === 'boolean') capabilities[key] = value ? 'supported' : 'unsupported';
  };
  const kind = raw.kind ?? raw.type ?? raw.model_type;
  if (
    typeof kind === 'string' &&
    ['chat', 'llm', 'language', 'embedding', 'embeddings', 'image', 'decision'].includes(kind)
  ) {
    set('chat', kind === 'chat' || kind === 'llm' || kind === 'language');
    set('embedding', kind === 'embedding' || kind === 'embeddings');
  }
  const methods = strings(raw.supportedGenerationMethods);
  if (Object.keys(record(at(raw, 'api_capabilities.anthropic_messages'))).length) set('chat', true);
  if (methods) {
    set('chat', methods.includes('generateContent'));
    set('embedding', methods.includes('embedContent') || methods.includes('batchEmbedContents'));
  }
  const declared = strings(raw.capabilities);
  if (declared) {
    set(
      'chat',
      declared.includes('completion') || declared.includes('chat') || declared.includes('TG'),
    );
    set(
      'embedding',
      declared.some((value) => ['embedding', 'embeddings', 'TR', 'ME'].includes(value)),
    );
    set('vision', declared.includes('vision') || declared.includes('VU'));
  }
  for (const [key, paths] of Object.entries({
    chat: ['capabilities.completion_chat', 'capabilities.chat'],
    embedding: ['capabilities.embedding'],
    vision: ['supports_image_in', 'capabilities.vision', 'capabilities.image_input.supported'],
  }) as Array<[keyof typeof capabilities, string[]]>) {
    for (const path of paths) set(key, at(raw, path));
  }
  const input =
    strings(at(raw, 'chat.modalities.input')) ??
    strings(raw.input_modalities) ??
    strings(at(raw, 'architecture.input_modalities')) ??
    strings(at(raw, 'modalities.input')) ??
    strings(at(raw, 'inference_metadata.request_modality'));
  if (input)
    set(
      'vision',
      input.some((value) => ['image', 'image_url'].includes(value)),
    );
  if (typeof kind === 'string' && ['embedding', 'embeddings', 'image', 'decision'].includes(kind))
    set('vision', false);

  const reasoning: ModelMetadata['reasoning'] = { controls: [] };
  const control = (
    kind: ModelReasoningControl['kind'],
    source: string,
    value: unknown,
    defaults?: unknown,
  ) => {
    const obj = record(value);
    const values = Array.isArray(value) || value === null ? value : obj.values;
    const entry: ModelReasoningControl = { kind, source };
    if (values === null) entry.values = null;
    else if (Array.isArray(values))
      entry.values = values.filter((item): item is string | number | boolean =>
        ['string', 'number', 'boolean'].includes(typeof item),
      );
    const def = defaults === undefined ? obj.default : defaults;
    if (def === null || ['string', 'number', 'boolean'].includes(typeof def))
      entry.default = def as string | number | boolean | null;
    if (typeof obj.min === 'number') entry.min = obj.min;
    if (typeof obj.max === 'number') entry.max = obj.max;
    reasoning.controls.push(entry);
    reasoning.supported = true;
  };
  for (const path of [
    'supports_reasoning',
    'capabilities.thinking.supported',
    'reasoning.supported',
  ]) {
    const supported = at(raw, path);
    if (typeof supported === 'boolean') reasoning.supported = supported;
  }
  if (
    declared?.includes('thinking') ||
    declared?.includes('Reasoning') ||
    strings(raw.tags)?.includes('reasoning')
  )
    reasoning.supported = true;
  for (const [path, valuesKey, defaultKey] of [
    ['chat.reasoning.effort', 'supported', 'default'],
    ['effort', 'supported_levels', 'default_level'],
    ['reasoning', 'supported_efforts', 'default_effort'],
    ['capabilities.reasoning', 'allowed_options', 'default'],
  ]) {
    const obj = record(at(raw, path!));
    if (Object.hasOwn(obj, valuesKey!)) {
      const values = obj[valuesKey!];
      // OpenRouter 的 null 表示接受网关全部 effort，其他来源的 null 保持未知。
      if (Array.isArray(values) || (path === 'reasoning' && values === null)) {
        const toggle =
          Array.isArray(values) &&
          values.length > 0 &&
          values.every((v) => typeof v === 'boolean' || v === 'on' || v === 'off');
        control(toggle ? 'toggle' : 'effort', `${path}.${valuesKey}`, values, obj[defaultKey!]);
      }
    }
  }
  if (Array.isArray(raw.reasoning_levels))
    control('effort', 'reasoning_levels', raw.reasoning_levels);
  const thinking = record(raw.thinking);
  if (Array.isArray(thinking.values)) {
    control(
      thinking.values.every((v) => typeof v === 'boolean') ? 'toggle' : 'effort',
      'thinking.values',
      thinking.values,
      thinking.default,
    );
  }
  const effort = record(at(raw, 'capabilities.effort'));
  const levels = Object.entries(effort)
    .filter(([key, value]) => key !== 'supported' && record(value).supported === true)
    .map(([key]) => key);
  if (levels.length) control('effort', 'capabilities.effort', levels);
  if (Array.isArray(raw.reasoning_options)) {
    for (const option of raw.reasoning_options) {
      const obj = record(option);
      if (obj.type === 'effort' || obj.type === 'toggle' || obj.type === 'budget_tokens') {
        control(obj.type === 'budget_tokens' ? 'budget' : obj.type, 'reasoning_options', obj);
      }
    }
  }
  for (const path of ['chat.reasoning.budget_tokens', 'reasoning.max_tokens']) {
    if (at(raw, path) && typeof at(raw, path) === 'object') control('budget', path, at(raw, path));
  }
  if (at(raw, 'reasoning.supports_max_tokens') === true)
    control('budget', 'reasoning.supports_max_tokens', {});
  for (const path of ['chat.reasoning.adaptive', 'capabilities.thinking.types.adaptive']) {
    if (at(raw, path) === true || record(at(raw, path)).supported === true)
      control('adaptive', path, {});
  }
  const types = record(at(raw, 'capabilities.thinking.types'));
  const toggles = Object.entries(types)
    .filter(
      ([key, value]) =>
        ['enabled', 'disabled'].includes(key) &&
        (value === true || record(value).supported === true),
    )
    .map(([key]) => key);
  if (toggles.length) control('toggle', 'capabilities.thinking.types', toggles);
  for (const path of ['chat.reasoning.mandatory', 'reasoning.mandatory']) {
    if (typeof at(raw, path) === 'boolean') reasoning.mandatory = at(raw, path) as boolean;
  }
  if (typeof at(raw, 'reasoning.default_enabled') === 'boolean')
    control('toggle', 'reasoning.default_enabled', {}, at(raw, 'reasoning.default_enabled'));
  return { capabilities, reasoning, raw, source, fetchedAt: Date.now() };
}

export function modelFromMetadata(
  raw: Record<string, unknown>,
  source?: string,
): AgentLabProviderModel | null {
  const id = raw.id ?? raw.key ?? raw.model ?? raw.name;
  if (typeof id !== 'string' || !id.trim()) return null;
  const label = raw.display_name ?? raw.name;
  const metadata = parseModelMetadata(raw, source);
  const reasoningEfforts = modelReasoningEfforts(metadata);
  return {
    id: id.trim(),
    label: typeof label === 'string' && label !== id ? label : undefined,
    capabilities: (
      Object.keys(metadata.capabilities) as Array<keyof typeof metadata.capabilities>
    ).filter((key) => metadata.capabilities[key] === 'supported'),
    metadata,
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
  };
}

/** 原生控制仅存元数据，不因档位同名就当作兼容 API 的 reasoning_effort。 */
export function modelReasoningEfforts(metadata: ModelMetadata): string[] | undefined {
  const effort = metadata.reasoning.controls.find((item) => item.kind === 'effort');
  if (
    effort &&
    [
      'thinking.values',
      'capabilities.reasoning.allowed_options',
      'capabilities.effort',
      'reasoning_levels',
    ].includes(effort.source)
  )
    return [];
  if (Array.isArray(effort?.values))
    return effort.values.filter((value): value is string => typeof value === 'string');
  if (metadata.reasoning.supported === false || (!effort && metadata.reasoning.controls.length > 0))
    return [];
  return undefined;
}
