/**
 * `account.intentSense.*` — 意图感知（消息意图/情绪分析 + 对方画像 + 回复建议）
 * 的 tRPC 面。薄壳：配置持久化、分析缓存、引擎选择都在 {@link IntentSenseService}
 * （`@weq/service`）里，这里只做参数校验与 subscription 桥接。
 *
 *   getStatus / setConfig            → 全局配置（总开关、引擎、provider、建议开关）
 *   setConversationOverride          → 单会话开关（null = 跟随全局）
 *   ensureAnalysis                   → 打开会话时增量补分析（后台跑，结果走 onAnalyzed）
 *   getMessageAnalyses               → 批量读缓存（渲染层点亮胶囊）
 *   analyzeMessage                   → 悬停未命中时单条触发
 *   getProfile                       → 对方画像（好感度/MBTI/雷达/话题，仅私聊）
 *   getSuggestions                   → 回复建议（API 生成／本地候选 + 建议开关开启）
 *   onAnalyzed                       → 增量分析结果推送
 */
import { OperationError } from '@weq/service';

import { z } from 'zod/v3';
import {
  intentDownloadInput,
  intentDownloadInProgress,
  intentDownloadListeners,
  startDirectIntentDownload,
} from '../../intent_sense/direct_download_task';
import { startEnhancementDownloads } from '../../enhancements/tasks';
import { agentLabModelSelectionSchema } from '../../../shared/agentlab_model_selection';
import { observable } from '@trpc/server/observable';
import {
  getActiveIntentSenseLocalEngine,
  getAppContext,
  requireBootstrap,
  type AccountServices,
  type IntentSenseModelProgress,
} from '../../context/app_context';
import { procedure, router } from '../trpc';
import { assertAccountBinding, optionalAccountBinding } from '../account_binding';
import {
  MAX_INTENT_CONTEXT_MESSAGES,
  INTENT_TUNING,
  type IntentTuningKey,
  MAX_SUGGESTION_FALLBACK_TEXTS,
  MAX_SUGGESTION_FALLBACK_LENGTH,
  validateSuggestionFallbackTexts,
} from '@weq/service/intent-context';
import { normalizeIntentSenseConfig, type IntentSenseStatus } from '@weq/service';
import { normalizeSharedIntentPreferences } from '@weq/service/shared-preferences';

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

/** 模型下载进度监听（router 模块级单例；下载由设置页触发）。 */
export function isIntentModelDownloading(): boolean {
  return (
    intentDownloadInProgress() ||
    getAppContext().bootstrap?.enhancements?.packs.isPreparing('intent') === true
  );
}

const kindSchema = z.enum(['c2c', 'group']);
const forwardImageUrl = z
  .string()
  .max(4096)
  .transform((raw) => {
    if (!raw) return '';
    try {
      const url = new URL(raw, 'https://multimedia.nt.qq.com.cn');
      return url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.port &&
        ['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'offpic.qq.com'].includes(
          url.hostname,
        )
        ? url.href
        : '';
    } catch {
      return '';
    }
  });
const suggestionRequestSchema = z.object({
  kind: kindSchema,
  conv: z.string().min(1),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  replyAllowed: z.boolean().optional(),
  targetId: z.string().nullable().optional(),
  refresh: z.boolean().optional(),
  skipImages: z.boolean().optional(),
  unsentMessages: z
    .array(z.tuple([z.number().int().positive(), z.boolean()]))
    .max(MAX_INTENT_CONTEXT_MESSAGES)
    .optional(),
});
const tuning = (key: IntentTuningKey) => {
  const rule = INTENT_TUNING[key];
  const schema = z.number().min(rule.min).max(rule.max);
  return ('step' in rule ? schema : schema.int()).optional();
};

export const configPatch = z.object({
  analysisMode: z.enum(['auto', 'manual']).optional(),
  profileMode: z.enum(['auto', 'manual']).optional(),
  suggestionMode: z.enum(['auto', 'manual']).optional(),
  analysisTemperature: tuning('analysisTemperature'),
  suggestionTemperature: tuning('suggestionTemperature'),
  suggestionCount: tuning('suggestionCount'),
  suggestionTargetChars: tuning('suggestionTargetChars'),
  profileTemperature: tuning('profileTemperature'),
  profileApiTimeoutSeconds: tuning('profileApiTimeoutSeconds'),
  profileApiCooldownSeconds: tuning('profileApiCooldownSeconds'),
  profileDecayDays: tuning('profileDecayDays'),
  profileModelTopics: tuning('profileModelTopics'),
  profileCacheSeconds: tuning('profileCacheSeconds'),
  backfillMessages: tuning('backfillMessages'),
  apiBatchMessages: tuning('apiBatchMessages'),
  contextGapMinutes: tuning('contextGapMinutes'),
  contextSpanMinutes: tuning('contextSpanMinutes'),
  cacheEntries: tuning('cacheEntries'),
  apiTimeoutSeconds: tuning('apiTimeoutSeconds'),
  apiCooldownSeconds: tuning('apiCooldownSeconds'),
  suggestionApiTimeoutSeconds: tuning('suggestionApiTimeoutSeconds'),
  suggestionApiCooldownSeconds: tuning('suggestionApiCooldownSeconds'),
  suggestionDebounceSeconds: tuning('suggestionDebounceSeconds'),
  suggestionCacheSeconds: tuning('suggestionCacheSeconds'),
  suggestionExpiryMinutes: tuning('suggestionExpiryMinutes'),
  profileMessages: tuning('profileMessages'),
  profileSamples: tuning('profileSamples'),
  profileMinSamples: tuning('profileMinSamples'),
  profileGapMinutes: tuning('profileGapMinutes'),
  profileTrendDays: tuning('profileTrendDays'),
  profileTopicLimit: tuning('profileTopicLimit'),
  profileEngine: z.enum(['api', 'local', 'heuristic']).optional(),
  profileLocalModelId: z.enum(['auto', 'laya-multilingual', 'QWeQ-NineBird-v1']).optional(),
  profileEnabled: z.boolean().optional(),
  profileProviderRef: agentLabModelSelectionSchema.nullable().optional(),
  profileReasoningEffort: z.string().trim().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
  engine: z.enum(['api', 'local']).optional(),
  providerRef: agentLabModelSelectionSchema.nullable().optional(),
  analysisReasoningEffort: z.string().trim().min(1).max(64).optional(),
  suggestionProviderRef: agentLabModelSelectionSchema.nullable().optional(),
  suggestionReasoningEffort: z.string().trim().min(1).max(64).optional(),
  suggestionsEnabled: z.boolean().optional(),
  analyzeAfterSelf: z.boolean().optional(),
  persistentDisplay: z.boolean().optional(),
  hoverDisplay: z.boolean().optional(),
  loadingAnimation: z.boolean().optional(),
  suggestionFallbackEnabled: z.boolean().optional(),
  suggestionFallbackTexts: z
    .array(z.string().trim().min(1).max(MAX_SUGGESTION_FALLBACK_LENGTH))
    .max(MAX_SUGGESTION_FALLBACK_TEXTS)
    .refine((value) => {
      try {
        validateSuggestionFallbackTexts(value);
        return true;
      } catch {
        return false;
      }
    }, '回退内容不能重复')
    .optional(),
  suggestionHistoryLimit: tuning('suggestionHistoryLimit'),
  suggestAfterSelf: z.boolean().optional(),
  analysisContextMessages: z.number().int().min(0).max(MAX_INTENT_CONTEXT_MESSAGES).optional(),
  suggestionContextMessages: z.number().int().min(0).max(MAX_INTENT_CONTEXT_MESSAGES).optional(),
  hfMirror: z.boolean().optional(),
});

export function sharedIntentStatus(): IntentSenseStatus {
  const context = getAppContext();
  if (context.services) return context.services.intentSense.getStatus();
  const engine = getActiveIntentSenseLocalEngine();
  const boot = requireBootstrap();
  const config = normalizeSharedIntentPreferences(boot.userConfig.getSharedPreference('intent'));
  const available = (ref: typeof config.providerRef) => {
    try {
      if (!ref) return false;
      boot.agentLabConfig.resolveEndpoint(ref, 'chat');
      return true;
    } catch {
      return false;
    }
  };
  return {
    ...config,
    settingsRevision: boot.userConfig.sharedPreferenceRevision(),
    analysisRevision: 0,
    suggestionRevision: 0,
    profileRevision: 0,
    apiConfigured: available(config.providerRef),
    suggestionApiConfigured: available(config.suggestionProviderRef),
    profileAvailable:
      config.profileEngine === 'heuristic' ||
      (config.profileEngine === 'api'
        ? available(config.profileProviderRef)
        : Boolean(engine?.forModel?.(config.profileLocalModelId)?.ready ?? engine?.ready)),
    localAvailable: Boolean(engine),
    localReady: Boolean(engine?.ready),
  };
}

export const intentSenseFeatureProcedures = {
  /** 当前配置 + 引擎可用性（apiConfigured / localAvailable）。 */
  getStatus: procedure.query(() => {
    const status = sharedIntentStatus();
    if (status.enabled && status.engine === 'local') {
      const engine = getActiveIntentSenseLocalEngine();
      if (engine?.isModelDownloaded()) {
        void engine.start().catch(() => {});
      }
    }
    return status;
  }),

  /** 更新全局配置（缺省字段保持原值）。 */
  setConfig: procedure.input(configPatch).mutation(async ({ input }) => {
    const services = getAppContext().services;
    let status: IntentSenseStatus;
    if (services) status = await services.intentSense.setConfig(input);
    else {
      const owner = requireBootstrap().userConfig;
      const next = normalizeIntentSenseConfig({ ...sharedIntentStatus(), ...input });
      if (
        next.profileSamples > next.profileMessages ||
        next.profileMinSamples > next.profileSamples
      )
        throw new Error('画像推断最少样本不能超过采样上限，采样上限不能超过统计消息范围');
      owner.patchSharedPreference('intent', { ...input, featureSettingsVersion: 2 });
      status = sharedIntentStatus();
    }
    if (status.enabled && status.engine === 'local') {
      const engine = getActiveIntentSenseLocalEngine();
      if (engine?.isModelDownloaded()) {
        void engine.start().catch(() => {});
      }
    }
    return status;
  }),

  /** 单会话开关；enabled=null 清除覆盖、恢复跟随全局。 */
  setConversationOverride: procedure
    .input(
      z.object({
        kind: kindSchema,
        id: z.string().min(1),
        enabled: z.boolean().nullable(),
        ...optionalAccountBinding,
      }),
    )
    .mutation(({ input }) => {
      assertAccountBinding(input);
      return requireServices().intentSense.setConversationOverride(
        input.kind,
        input.id,
        input.enabled,
      );
    }),

  /** 清空当前账号下所有会话的意图分析缓存与建议缓存。 */
  clearCache: procedure.mutation(() => requireServices().intentSense.clearCache()),

  /**
   * 增量补齐会话分析（打开会话时调用一次；新消息由渲染层再次调用，缓存保证
   * 只补缺口）。批量结果通过 onAnalyzed 增量推送，UI 逐条点亮。
   */
  ensureAnalysis: procedure
    .input(
      z.object({
        kind: kindSchema,
        conv: z.string().min(1),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
    )
    .mutation(({ input }) =>
      requireServices().intentSense.ensureAnalysis(input.kind, input.conv, input.limit),
    ),

  /** 批量读分析缓存（一次 IPC，页面点亮全部已分析消息）。 */
  getMessageAnalyses: procedure
    .input(
      z.object({ kind: kindSchema, conv: z.string().min(1), msgIds: z.array(z.string()).max(500) }),
    )
    .query(({ input }) =>
      requireServices().intentSense.getMessageAnalyses(input.kind, input.conv, input.msgIds),
    ),

  /** 该会话全部已缓存的分析（打开会话时一次拉齐）。 */
  listMessageAnalyses: procedure
    .input(z.object({ kind: kindSchema, conv: z.string().min(1) }))
    .query(({ input }) =>
      requireServices().intentSense.listMessageAnalyses(input.kind, input.conv),
    ),

  /** 悬停未命中缓存时的单条分析。 */
  analyzeMessage: procedure
    .input(
      z.object({
        kind: kindSchema,
        conv: z.string().min(1),
        msgId: z.string().min(1),
        manual: z.boolean().optional(),
        ...optionalAccountBinding,
      }),
    )
    .mutation(async ({ input }) => {
      assertAccountBinding(input);
      const services = requireServices();
      const result = await services.intentSense.analyzeMessage(
        input.kind,
        input.conv,
        input.msgId,
        {
          manual: input.manual,
        },
      );
      assertAccountBinding(input);
      return result;
    }),

  analyzeForwardMessage: procedure
    .input(
      z.object({
        expectedAccountUin: z.string().min(1),
        expectedAccountConfigId: z.string().min(1),
        msgId: z.string().min(1).max(128),
        kind: kindSchema,
        conv: z.string().max(64),
        rows: z
          .array(
            z.object({
              sender: z.string().max(512),
              sendTime: z.number().int().nonnegative(),
              text: z.string().max(32768),
              images: z
                .array(
                  z.discriminatedUnion('kind', [
                    z.object({
                      kind: z.literal('pic'),
                      fileName: z.string().max(512),
                      fileToken: z.string().max(4096),
                      imgWidth: z.number().nonnegative(),
                      imgHeight: z.number().nonnegative(),
                      md5: z.string().max(64),
                      originalUrl: forwardImageUrl,
                      subType: z.number(),
                    }),
                    z.object({
                      kind: z.literal('mface'),
                      emojiPackId: z.string().max(32),
                      marketEmoticonIdHex: z.string().max(128),
                    }),
                  ]),
                )
                .max(20)
                .optional(),
            }),
          )
          .min(1)
          .max(MAX_INTENT_CONTEXT_MESSAGES + 1),
      }),
    )
    .mutation(async ({ input }) => {
      assertAccountBinding(input);
      const services = requireServices();
      const result = await services.intentSense.analyzeForwardMessage(
        input.msgId,
        input.rows,
        input,
      );
      assertAccountBinding(input);
      if (services !== requireServices()) throw new Error('账号已切换，请重新分析。');
      return result;
    }),

  /** 对方互动画像；无可分析对方消息时为 null。仅私聊有语义。 */
  getProfile: procedure
    .input(
      z.object({
        peerUid: z.string().min(1),
        revision: z.number().int().nonnegative().optional(),
        cachedOnly: z.boolean().optional(),
        manual: z.boolean().optional(),
      }),
    )
    .query(({ input }) =>
      requireServices().intentSense.getProfile(input.peerUid, {
        cachedOnly: input.cachedOnly,
        manual: input.manual,
      }),
    ),

  /** 读取本会话逐轮回复历史及实际输入末条的定位信息。 */
  getSuggestionHistory: procedure
    .input(z.object({ kind: kindSchema, conv: z.string().min(1) }))
    .query(({ input }) =>
      requireServices().intentSense.getSuggestionHistory(input.kind, input.conv),
    ),

  stopSuggestions: procedure
    .input(z.object({ kind: kindSchema, conv: z.string().min(1) }))
    .mutation(({ input }) => requireServices().intentSense.stopSuggestions(input.kind, input.conv)),

  skipSuggestionPreprocess: procedure
    .input(z.object({ kind: kindSchema, conv: z.string().min(1) }))
    .mutation(({ input }) =>
      requireServices().intentSense.skipSuggestionPreprocess(input.kind, input.conv),
    ),

  getSuggestionDetails: procedure
    .input(
      z.object({
        kind: kindSchema,
        conv: z.string().min(1),
        id: z.string().min(1).max(128).optional(),
      }),
    )
    .query(({ input }) =>
      requireServices().intentSense.getSuggestionDetails(input.kind, input.conv, input.id),
    ),

  getSuggestionRound: procedure.input(suggestionRequestSchema).query(({ input }) =>
    input.replyAllowed === false
      ? null
      : requireServices().intentSense.getSuggestionRound(input.kind, input.conv, {
          refresh: input.refresh,
          ...(input.skipImages ? { skipImages: true } : {}),
          ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
          ...(input.unsentMessages ? { unsentMessages: input.unsentMessages } : {}),
        }),
  ),

  /** 候选回复（当前引擎可用且 suggestionsEnabled）。 */
  getSuggestions: procedure
    // 版本隔离缓存；自动查询可暂停，手动刷新不改变功能和会话开关。
    .input(suggestionRequestSchema)
    .query(({ input }) =>
      input.replyAllowed === false
        ? []
        : requireServices().intentSense.getSuggestions(input.kind, input.conv, {
            refresh: input.refresh,
            ...(input.skipImages ? { skipImages: true } : {}),
            ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
            ...(input.unsentMessages ? { unsentMessages: input.unsentMessages } : {}),
          }),
    ),

  /** 增量分析结果推送（ensureAnalysis / analyzeMessage 落缓存后触发）。 */
  onAnalyzed: procedure.subscription(() => {
    return observable<import('@weq/service').IntentAnalyzedEvent>((emit) => {
      const off = requireServices().intentSense.onAnalyzed((event) => emit.next(event));
      return off;
    });
  }),
  onAnalysisProgress: procedure.subscription(() => {
    return observable<import('@weq/service').IntentAnalysisProgress>((emit) =>
      requireServices().intentSense.onAnalysisProgress((event) => emit.next(event)),
    );
  }),
};

// 新入口不依赖账号；旧 account.intentSense 路径保留兼容，共享同一下载与进度。
export const intentSenseModelProcedures = {
  /** 本地引擎与模型状态。 */
  getLocalEngine: procedure.query(() => {
    const engine = getActiveIntentSenseLocalEngine();
    return {
      available: !!engine,
      modelDownloaded: engine?.isModelDownloaded() ?? false,
      engineReady: engine?.ready ?? false,
      modelDir: engine?.modelDir() ?? '',
      models: engine?.listModels?.() ?? [],
      downloading: isIntentModelDownloading(),
    };
  }),

  /**
   * 下载/补齐本地模型（幂等：已完整立即完成）。进度走 onModelDownloadProgress。
   * 运行中重复调用直接返回，不打断在途下载。
   */
  downloadLocalModel: procedure.input(intentDownloadInput).mutation(async ({ input }) => {
    const engine = getActiveIntentSenseLocalEngine();
    if (!engine) return { ok: false, error: '当前宿主未提供本地引擎', alreadyRunning: false };
    const packs = requireBootstrap().enhancements?.packs;
    if (packs) {
      if (input.modelId === 'QWeQ-NineBird-v1')
        return {
          ok: false,
          error: 'QWeQ-NineBird-v1 仅使用已有本地模型，不支持在线下载',
          alreadyRunning: false,
        };
      if (packs.isPreparing('intent')) return { ok: true, alreadyRunning: true };
      await startEnhancementDownloads(packs, ['intent']);
      await packs.waitFor('intent');
      const pack = (await packs.list()).find((pack) => pack.id === 'intent');
      return { ok: !!pack?.ready, error: pack?.operation?.error, alreadyRunning: false };
    }
    return startDirectIntentDownload(input);
  }),

  /** 模型就绪后拉起本地引擎 worker。 */
  startLocalEngine: procedure.mutation(async () => {
    const engine = getActiveIntentSenseLocalEngine();
    if (!engine) return { ok: false, error: '当前宿主未提供本地引擎' };
    try {
      await engine.start();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }),

  stopLocalEngine: procedure.mutation(async () => {
    await getActiveIntentSenseLocalEngine()?.stop();
    return { ok: true };
  }),

  /** 模型下载进度（filesDone/filesTotal/received/total）。 */
  onModelDownloadProgress: procedure.subscription(() => {
    return observable<IntentSenseModelProgress>((emit) => {
      const cb = (p: IntentSenseModelProgress): void => emit.next(p);
      intentDownloadListeners.add(cb);
      return () => {
        intentDownloadListeners.delete(cb);
      };
    });
  }),
};

export const intentSenseRouter = router({
  ...intentSenseFeatureProcedures,
  ...intentSenseModelProcedures,
});
