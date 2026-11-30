export const SETTINGS_PRESETS = {
  friendly: { label: '亲切', description: '更贴合 QQ NT 使用习惯' },
  geek: { label: '极客', description: '体验更多 WeQ 带来的惊喜' },
} as const;

export type SettingsPresetId = keyof typeof SETTINGS_PRESETS;
