import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { GripVertical } from 'lucide-react';

/**
 * 名片字段排序区（唯一排序交互基线）：
 *
 * - 拖拽把手与显示开关共用一行；把手获得焦点时方向键也可排序。
 * - 拖动用 HTML5 drag 事件，放到目标行上即交换位置。
 * - 行高与设置页 `Row` 一致，开关复用设置页控件。
 */
export function ContactFieldSort<K extends string>({
  id,
  title,
  keys,
  labels,
  disabled = false,
  sortable = true,
  control,
  onMove,
}: {
  id: string;
  title: string;
  keys: readonly K[];
  labels: (key: K) => string;
  disabled?: boolean;
  sortable?: boolean | ((key: K) => boolean);
  control: (key: K) => ReactNode;
  onMove: (key: K, offset: number) => void;
}) {
  const [dragged, setDragged] = useState<K | null>(null);
  const [target, setTarget] = useState<K | null>(null);
  const canSort = (key: K) => (typeof sortable === 'function' ? sortable(key) : sortable);
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, key: K) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    onMove(key, event.key === 'ArrowUp' ? -1 : 1);
  }
  return (
    <ol id={id} className="weq-contact-sort" aria-label={title}>
      {keys.map((key, index) => (
        <li
          key={key}
          data-field={key}
          data-setting-id={`contact-card-${key}`}
          className={[
            'weq-contact-sort-item',
            dragged === key ? 'is-dragging' : '',
            target === key && dragged && dragged !== key ? 'is-target' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          onDragEnd={() => {
            setDragged(null);
            setTarget(null);
          }}
          onDragOver={(event) => {
            if (disabled || !canSort(key) || !dragged) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setTarget(key);
          }}
          onDrop={(event) => {
            event.preventDefault();
            if (!disabled && canSort(key) && dragged && dragged !== key)
              onMove(dragged, index - keys.indexOf(dragged));
            setDragged(null);
            setTarget(null);
          }}
        >
          {canSort(key) ? (
            <button
              type="button"
              className="weq-contact-sort-handle"
              aria-label={`调整${labels(key)}的顺序，方向键可移动`}
              title="拖动或按方向键调整顺序"
              disabled={disabled}
              draggable={!disabled}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', key);
                setDragged(key);
              }}
              onKeyDown={(event) => onKeyDown(event, key)}
            >
              <GripVertical size={14} aria-hidden />
            </button>
          ) : (
            // 不参与排序的分区也保留把手位，避免各行文字左缩进不一致。
            <span className="weq-contact-sort-handle is-placeholder" aria-hidden />
          )}
          <span className="weq-contact-sort-label">{labels(key)}</span>
          {control(key)}
        </li>
      ))}
    </ol>
  );
}
