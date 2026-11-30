import { DEFAULT_APP_SETTINGS, normalizeTtsProviders, type UserConfig } from './user_config';
import { normalizeDressConfig } from '../account/dress_config';
import { mergeAssistantConfig } from '../account/assistant';
import {
  globalSettingsDefaults,
  WEQ_DEFAULTS_PATHS,
  WEQ_DEFAULTS_PATH_LABELS,
  type WeqDefaultsChoice,
} from '../common/settings_catalog/global';
export {
  WEQ_DEFAULTS_PATHS,
  WEQ_DEFAULTS_PATH_LABELS,
  WEQ_DEFAULTS_CONNECTIONS,
  WEQ_DEFAULTS_GROUPS,
  type WeqDefaultsPath,
  type WeqDefaultsConnection,
  type WeqDefaultsChoice,
  type WeqDefaultsGroup,
} from '../common/settings_catalog/global';

export function weqDefaultsPaths(config: UserConfig) {
  return WEQ_DEFAULTS_PATHS.flatMap((id) => {
    const value =
      id === 'externalChatpic' || id === 'callRecording'
        ? config.settings?.[id]?.dir
        : id === 'defaultExportDir'
          ? config.settings?.defaultExportDir
          : config[id];
    return typeof value === 'string' && value.trim()
      ? [{ id, label: WEQ_DEFAULTS_PATH_LABELS[id], value }]
      : [];
  });
}

/** 替换全局设置，保留身份及数据字段。 */
export function weqDefaultsConfig(current: UserConfig, choice: WeqDefaultsChoice): UserConfig {
  const grouped = choice.groups !== undefined;
  const groups = new Set(choice.groups);
  const effective: WeqDefaultsChoice = grouped
    ? {
        groups: choice.groups,
        resetConnections: [
          ...(groups.has('startup') ? ['showWindowOnAutostart' as const] : []),
          ...(groups.has('access') ? ['webServiceAutoStart' as const] : []),
          ...(groups.has('services') ? ['weqAssistant' as const] : []),
        ],
        resetPaths: groups.has('startup') ? ['defaultExportDir', 'callRecording'] : [],
      }
    : choice;
  const settings = globalSettingsDefaults(current.settings, DEFAULT_APP_SETTINGS, effective);
  const previous = current.settings;
  settings.sharedPreferences.assistant = mergeAssistantConfig(
    {},
    {
      mcpServers:
        grouped || choice.clearApi ? undefined : previous?.sharedPreferences?.assistant?.mcpServers,
    },
  );
  if (grouped && !groups.has('accountPreferences')) {
    const antiRecall = previous?.sharedPreferences?.antiRecall;
    if (antiRecall) settings.sharedPreferences.antiRecall = structuredClone(antiRecall);
  }
  settings.sharedPreferences.dress = normalizeDressConfig({
    ...previous?.sharedPreferences?.dress,
    localAppearanceVersion: 1,
    activeBubble: 0,
    activeFont: 0,
    activeWidget: 0,
    scope: 'mine',
    scopes: { bubble: 'mine', font: 'mine', widget: 'mine' },
    background: 'none',
    backgroundFile: '',
    widgetId: '',
    backgroundOpacity: 1,
    widgetOpacity: 1,
  });
  if (!(grouped ? groups.has('api') : choice.clearApi)) {
    const providers = structuredClone(
      normalizeTtsProviders(previous?.voiceTranscribe?.ttsProviders),
    );
    settings.voiceTranscribe.ttsProviders = grouped
      ? providers.map(({ model, cloneModel, voice, format, speed, ...api }) => api)
      : providers;
  }
  const settingsRevision = Math.max(Date.now(), (current.settingsRevision ?? 0) + 1);
  const result: UserConfig = {
    ...current,
    settings,
    settingsRevision,
    performanceRecordingResetRevision: settingsRevision,
    globalClientPreferencesMigrated: true,
    desktopPreferencesSeeded: true,
    sharedPreferencesMigration: current.sharedPreferencesMigration ?? {
      version: 1,
      configId: null,
    },
    autoEnter:
      grouped && !groups.has('startup') && !groups.has('accountList') ? current.autoEnter : null,
    skipAutoEnterOnce:
      grouped && !groups.has('startup') && !groups.has('accountList')
        ? current.skipAutoEnterOnce
        : false,
    exportPresets: {},
  };
  for (const id of WEQ_DEFAULTS_PATHS) {
    const reset = effective.resetPaths?.includes(id);
    if (id === 'externalChatpic' || id === 'callRecording') {
      if (!reset && previous?.[id]?.dir !== undefined) settings[id].dir = previous[id].dir!;
    } else if (id === 'defaultExportDir') {
      if (!reset) settings.defaultExportDir = previous?.defaultExportDir ?? null;
    } else if (reset) result[id] = null;
  }
  return result;
}
