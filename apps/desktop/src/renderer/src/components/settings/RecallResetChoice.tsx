import type { RecallResetOffer } from '../../../../shared/settings_reset';
import { SegmentedControl } from '../SegmentedControl';

export function RecallResetChoice({
  offers,
  remove,
  disabled,
  onChange,
  global,
}: {
  offers: readonly RecallResetOffer[];
  remove: boolean;
  disabled: boolean;
  onChange: (remove: boolean) => void;
  global?: boolean;
}) {
  if (!offers.length) return null;
  const removable = offers.filter(({ confirmation }) => confirmation);
  const retained = offers.filter(({ confirmation }) => !confirmation);
  return (
    <div className="weq-set-row weq-defaults-row">
      <span className="weq-set-row-main">
        <span className="weq-set-row-label">防撤回触发器</span>
        <small className="weq-set-row-desc">
          只重置设置时，旧触发器仍可能拦截撤回。
          {removable.length > 0 &&
            ` 可一起移除：${removable.map(({ label }) => label).join('、')}。`}
          {retained.length > 0 &&
            ` 当前不能移除：${retained.map(({ label }) => label).join('、')}。`}
          {global && ' 未打开的数据源不改动触发器。'}
        </small>
      </span>
      {removable.length > 0 && (
        <SegmentedControl<'keep' | 'remove'>
          label="防撤回触发器"
          value={remove ? 'remove' : 'keep'}
          disabled={disabled}
          onChange={(value) => onChange(value === 'remove')}
          options={[
            { value: 'keep', label: '保留' },
            { value: 'remove', label: '一起移除' },
          ]}
        />
      )}
    </div>
  );
}
