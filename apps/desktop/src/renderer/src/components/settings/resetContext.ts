import { createContext } from 'react';
import type { SettingsResetCardId, SettingsResetTarget } from '../../../../shared/settings_reset';
import type { SettingsPresetId } from '../../../../shared/settings_presets';
export type SettingsConfirmationTarget = SettingsResetTarget | { preset: SettingsPresetId };
export interface ResetSave {
  readonly keys?: readonly string[];
  suspend: () => Promise<void>;
  reset: () => void;
  release: () => void;
}
export const SettingsResetCardContext = createContext<Set<ResetSave> | null>(null);
export const SettingsResetContext = createContext<{
  page: SettingsResetTarget['page'];
  open: (target: SettingsConfirmationTarget) => void;
  saves: (card: SettingsResetCardId) => Set<ResetSave>;
} | null>(null);
