import type { StickerClickMode } from '@weq/service/client-preferences';
import { findSettingDefinition } from '@weq/service/settings-catalog';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import {
  changePreference,
  preferenceValue,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { FormSelect } from '../FormSelect';
import { SegmentedControl } from '../SegmentedControl';
import { Row } from './controls';
import { SharedDisplayToggle } from './SharedDisplayToggle';

const stickerClickOptions = [
  { value: 'insert', label: '插入输入框' },
  { value: 'smart', label: '空框直发，有草稿插入' },
  { value: 'send', label: '直接发送' },
] as const;

const stickerClickSettings = [
  ['stickerClickModeWide', 'sticker-click-wide'],
  ['stickerClickModeNarrow', 'sticker-click-narrow'],
] as const;

function StickerClickModeRow({ setting }: { setting: (typeof stickerClickSettings)[number] }) {
  useClientPreferences((state) => state.tick);
  const compact = useMobileWebLayout();
  const [name, settingId] = setting;
  const label = findSettingDefinition(settingId)?.label ?? settingId;
  const value = preferenceValue(name);
  const save = (next: StickerClickMode) => void changePreference(name, next);
  return (
    <Row
      settingId={settingId}
      control={
        compact ? (
          <FormSelect
            className="weq-set-input weq-chat-jump-select"
            aria-label={label}
            value={value}
            onChange={(event) => {
              const option = stickerClickOptions.find(
                (entry) => entry.value === event.target.value,
              );
              if (option) save(option.value);
            }}
          >
            {stickerClickOptions.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </FormSelect>
        ) : (
          <SegmentedControl<StickerClickMode>
            label={label}
            options={stickerClickOptions}
            value={value}
            onChange={save}
          />
        )
      }
    />
  );
}

export function SlashEmojiSettings() {
  useClientPreferences((state) => state.tick);
  return (
    <>
      <Row
        settingId="slash-emoji-input"
        control={
          <SharedDisplayToggle name="slashEmojiEnabled" label="斜杠表情快捷输入" fallback={true} />
        }
      />
      {preferenceValue('slashEmojiEnabled') ? (
        <Row
          settingId="slash-emoji-auto-replace"
          indent
          control={<SharedDisplayToggle name="slashEmojiAutoReplace" label="无需回车即自动替换" />}
        />
      ) : null}
      <Row
        settingId="meme-suggest"
        control={<SharedDisplayToggle name="memeSuggestEnabled" label="输入联想表情" />}
      />
      {stickerClickSettings.map((setting) => (
        <StickerClickModeRow key={setting[0]} setting={setting} />
      ))}
    </>
  );
}
