import { ChevronLeft } from 'lucide-react';
import type { Ref } from 'react';
import type { ReactionItem } from '../../lib/reactionItems';

export function ReactionPicker({
  items,
  blockedReason,
  isSelected,
  onSelect,
  onBack,
  backRef,
}: {
  items: readonly ReactionItem[];
  blockedReason?: string | null;
  isSelected: (code: string) => boolean;
  onSelect: (code: string) => void;
  onBack: () => void;
  backRef: Ref<HTMLButtonElement>;
}) {
  return (
    <>
      <button ref={backRef} type="button" className="reaction-picker-back" onClick={onBack}>
        <ChevronLeft aria-hidden="true" />
        <span>返回消息操作</span>
      </button>
      <div className="reaction-picker-body">
        {items.length > 0 ? (
          <div className="reaction-picker-grid">
            {items.map(({ code, title, item }) => (
              <button
                key={code}
                type="button"
                title={blockedReason || title}
                aria-label={title}
                aria-pressed={isSelected(code)}
                disabled={Boolean(blockedReason)}
                onClick={() => onSelect(code)}
              >
                {item.glyph ? (
                  <span>{item.glyph}</span>
                ) : (
                  <img src={item.src ?? undefined} alt="" draggable={false} />
                )}
              </button>
            ))}
          </div>
        ) : (
          <div className="emoji-state">没有可用的表情</div>
        )}
      </div>
    </>
  );
}
