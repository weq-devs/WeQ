import { resourceUrl } from '../lib/resourceUrl';
import { NumericText } from './NumericText';
import '../styles/qq-level.css';

const units = [
  { name: 'penguin', value: 256 },
  { name: 'crown', value: 64 },
  { name: 'sun', value: 16 },
  { name: 'moon', value: 4 },
  { name: 'star', value: 1 },
];

/** QQ 等级按四进制从大到小排，每档最多三个，零级显示半星。 */
function qqLevelIconNames(level: number): string[] {
  if (level <= 0) return ['half'];
  const icons: string[] = [];
  let rest = level;
  for (const { name, value } of units) {
    const count = Math.min(Math.floor(rest / value), 3);
    rest %= value;
    for (let i = 0; i < count; i++) icons.push(name);
    if (name === 'penguin' && level >= 4 * value) icons.push('more');
  }
  return icons;
}

export function QQLevel({
  level,
  showLabel = false,
  showValue = false,
  tooltipDetail,
}: {
  level: number;
  showLabel?: boolean;
  showValue?: boolean;
  tooltipDetail?: string;
}) {
  const value = level.toLocaleString('zh-CN');
  const label = `QQ 等级 ${value} 级`;
  return (
    <span className="weq-qq-level" title={tooltipDetail ? `${label}\n${tooltipDetail}` : label}>
      {showLabel ? <span aria-hidden="true">QQ 等级</span> : null}
      {showValue ? <NumericText>{value}</NumericText> : null}
      <span
        className="weq-qq-level-icons"
        role={showValue ? undefined : 'img'}
        aria-label={showValue ? undefined : label}
      >
        {qqLevelIconNames(level).map((name, index) => (
          <img
            // biome-ignore lint/suspicious/noArrayIndexKey: 同名图标按位置排列
            key={`${name}:${index}`}
            src={resourceUrl('qqlevel', `${name}.png`)}
            alt=""
            width={16}
            height={16}
            draggable={false}
          />
        ))}
      </span>
    </span>
  );
}
