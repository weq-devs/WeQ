import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod/v3';
import type { AppSettings, AppSettingsPatch, IntentSenseConfig } from '@weq/service';
import { SETTINGS_FIELDS } from '@weq/service/settings-catalog';
import {
  preferenceDefaults,
  readingPositionJumpModeFallback,
  type PreferenceValues,
} from '@weq/service/client-preferences';
import { CONTACT_CARD_FIELDS, CONTACT_GROUP_FIELDS } from '@weq/service/contact-card';
import {
  NOTIFICATION_LABELS,
  type NotificationEvent,
  type NotificationEventOverrides,
} from '@weq/service/notification-settings';
import { normalizeSharedIntentPreferences } from '@weq/service/shared-preferences';
import { SETTINGS_PRESETS, type SettingsPresetId } from '../../../shared/settings_presets';
import type { SettingsResetItem } from '../../../shared/settings_reset';
import { normalizeHex } from '../../../shared/theme_colors';
import { requireBootstrap } from '../../context/app_context';
import { procedure } from '../trpc';

type PresetValues<T> = { [K in keyof T]?: readonly [T[K], T[K]] };

// 预设仅覆盖这里列出的设置。两列分别记录「亲切」和「极客」，独立于将来的首次运行默认值。
const appValues = {
  startupPage: ['messages', 'home'],
  showContactUnreadCount: [false, true],
  showAvatarPendant: [false, true],
  showMessageFont: [false, true],
  showMessageDate: [false, true],
  showMessageTime: [false, true],
  showMessageSeq: [false, true],
  defaultMessageFont: ['plain', 'account'],
} as const satisfies PresetValues<AppSettings>;
const clientValues = {
  accent: ['', '#8b5cf6'],
  background: ['plain', 'dots'],
  componentStyle: ['qqnt', 'classic'],
  specialNumberFont: [false, true],
  showInteractionBadge: [false, true],
  groupConsecutiveMessages: [false, true],
  showUnreadDivider: [false, true],
  mergeChatJumpButtons: [true, false],
  firstUnreadJumpMode: ['keep', 'keep'],
  importantJumpMode: ['keep', 'keep'],
  combinedChatJumpMode: ['entry', 'entry'],
  readingPositionJumpMode: ['off', 'keep'],
  keepConversationPositionOnHover: [false, true],
  closeConversationOutsideView: [true, false],
  autoFetchMissingMessages: [false, true],
  autoFetchMissingContext: [false, false],
  autoMentionOnQuote: [true, false],
  slashEmojiAutoReplace: [true, false],
  stickerClickModeWide: ['insert', 'smart'],
  stickerClickModeNarrow: ['send', 'smart'],
} as const satisfies PresetValues<PreferenceValues>;
const intentValues = {
  enabled: [false, true],
  analysisMode: ['auto', 'manual'],
  analyzeAfterSelf: [true, true],
  profileEnabled: [false, true],
  profileMode: ['auto', 'manual'],
  suggestionsEnabled: [false, true],
} as const satisfies PresetValues<IntentSenseConfig>;
const contactFields = [
  'pendant',
  'friendRelationship',
  'category',
  'signatureUpdated',
  'qid',
  'uid',
  'qqShow',
  'zodiac',
  'bloodType',
  'school',
  'occupation',
  'labels',
  'photos',
  'common',
  'intimacy',
  'relations',
  'marks',
  'energy',
  'likes',
  'sports',
  'company',
  'email',
  'description',
  'friendClue',
  'groupTitle',
  'groupRole',
  'leftGroup',
  'groupLevel',
  'joinedAt',
  'lastSpeakAt',
  'muteUntil',
  'senderNameHistory',
] as const satisfies readonly (keyof AppSettings['contactCard']['visible'])[];
const notificationEvents = [
  'assistantReply',
  'specialCare',
  'mentionMe',
  'mentionAll',
  'replyMe',
  'keyword',
  'redPacket',
  'recall',
  'contact',
  'mail',
] as const satisfies readonly NotificationEvent[];
const contactLabels = new Map(
  [...CONTACT_CARD_FIELDS, ...CONTACT_GROUP_FIELDS].map(([key, label]) => [key, label]),
);

function planSettingsPreset(current: AppSettings, preset: SettingsPresetId) {
  const column = preset === 'friendly' ? 0 : 1;
  const geek = column === 1;
  const items: SettingsResetItem[] = [];
  function change(id: string, label: string, before: unknown, after: unknown) {
    if (before === after) return false;
    items.push({ id, label, scope: '全局', current: before, defaultValue: after });
    return true;
  }
  function fields<T extends object>(
    source: 'app' | 'client' | 'intent',
    values: Partial<T>,
    pairs: PresetValues<T>,
  ): Partial<T> {
    const changed: Partial<T> = {};
    for (const key of Object.keys(pairs) as (keyof T & string)[]) {
      const field = SETTINGS_FIELDS.find((entry) => entry.source === source && entry.key === key);
      if (!field) throw new Error(`预设设置未登记：${key}`);
      const next = pairs[key]![column];
      if (change(field.id, field.label, values[key], next)) changed[key] = next;
    }
    return changed;
  }
  const patch: AppSettingsPatch = fields<AppSettings>('app', current, appValues);
  const shared = current.sharedPreferences;
  const { accent, componentStyle } = shared.client ?? {};
  const client = fields<PreferenceValues>(
    'client',
    {
      ...preferenceDefaults,
      readingPositionJumpMode: readingPositionJumpModeFallback(
        shared.client?.showReadingPositionButton,
      ),
      ...shared.client,
      accent: normalizeHex(accent) ?? preferenceDefaults.accent,
      componentStyle:
        componentStyle === 'minimal'
          ? 'classic'
          : (componentStyle ?? preferenceDefaults.componentStyle),
    },
    clientValues,
  );
  const effectiveIntent = normalizeSharedIntentPreferences(
    shared.intent,
    current.modelResources.intent,
  );
  const intent = fields<IntentSenseConfig>('intent', effectiveIntent, intentValues);
  if (Object.keys(client).length) patch.sharedPreferences = { client };
  if (Object.keys(intent).length) {
    const { conversationOverrides: _rules, ...legacy } = effectiveIntent;
    patch.sharedPreferences = {
      ...patch.sharedPreferences,
      intent: { ...(shared.intent?.featureSettingsVersion === 2 ? {} : legacy), ...intent },
    };
  }
  if (
    change(
      'message-content:autoTranscribe',
      '语音消息自动转文字',
      current.voiceTranscribe.autoTranscribe,
      geek,
    )
  )
    patch.voiceTranscribe = { autoTranscribe: geek };
  const priority = geek ? 'local' : 'qq';
  if (change('ocr-online:priority', '图片文字识别优先使用', current.ocr.priority, priority))
    patch.ocr = { priority };

  const visible = Object.fromEntries(
    contactFields.flatMap((key) =>
      change(
        `contact-card:${key}`,
        `名片 · ${contactLabels.get(key)}`,
        current.contactCard.visible[key],
        geek,
      )
        ? [[key, geek]]
        : [],
    ),
  );
  if (Object.keys(visible).length) patch.contactCard = { visible };

  const notifications: NotificationEventOverrides = {};
  for (const event of notificationEvents) {
    for (const channel of event === 'redPacket'
      ? (['banner', 'system'] as const)
      : (['banner'] as const)) {
      const label = `${NOTIFICATION_LABELS[event]} · ${channel === 'banner' ? '应用内横幅' : '系统通知'}`;
      if (
        change(
          `notification-events:${event}:${channel}`,
          label,
          current.notificationEvents[event][channel],
          geek,
        )
      )
        notifications[event] = { ...notifications[event], [channel]: geek };
    }
  }
  if (Object.keys(notifications).length) patch.notificationEvents = notifications;
  // 邮件和撤回仍沿用统一通知方式派生的服务开关。
  for (const event of ['mail', 'recall'] as const) {
    if (!notifications[event]) continue;
    const { banner, system } = { ...current.notificationEvents[event], ...notifications[event] };
    patch.sharedPreferences = {
      ...patch.sharedPreferences,
      ...(event === 'mail'
        ? { mail: { mailNotifications: banner || system } }
        : { antiRecall: { notifyEnabled: banner || system } }),
    };
  }
  const revision = createHash('sha256')
    .update(JSON.stringify([preset, items]))
    .digest('hex');
  return { items, patch, revision };
}

const presetId = z.enum(['friendly', 'geek']);
export const settingsPresetProcedures = {
  presetMatch: procedure.query(() => {
    const current = requireBootstrap().userConfig.getSettings();
    return (
      (Object.keys(SETTINGS_PRESETS) as SettingsPresetId[]).find(
        (preset) => !planSettingsPreset(current, preset).items.length,
      ) ?? null
    );
  }),
  previewPreset: procedure.input(presetId).query(({ input }) => {
    const { items, revision } = planSettingsPreset(
      requireBootstrap().userConfig.getSettings(),
      input,
    );
    return { items, revision };
  }),
  applyPreset: procedure
    .input(z.object({ preset: presetId, revision: z.string() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.updateSettings((current) => {
        const { items, patch, revision } = planSettingsPreset(current, input.preset);
        if (input.revision !== revision)
          throw new TRPCError({
            code: 'CONFLICT',
            message: '设置已变化，请重新确认要应用的预设。',
          });
        return items.length ? patch : undefined;
      });
      return true;
    }),
};
