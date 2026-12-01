/**
 * 单选列表（导出时选群或克隆体）。可搜索，行末单选标记。
 * 选中项由父组件以 id 持有；空列表时可显示一段说明（如「后端待接入」）。
 */

import { EmptyState } from '../../components/EmptyState';
import { useMemo, useState, type ReactElement } from 'react';
import { Circle, CircleDot, Search, X, ListFilter, SearchX } from 'lucide-react';
import { Avatar } from './widgets';
import { PickerListSkeleton } from './ExportSkeleton';
import { WindowedList } from '../../components/WindowedList';
import { filterByName } from '../../lib/nameSearch';
import type { PickItem } from './types';

export function SingleSelectPicker({
  items,
  loading,
  selectedId,
  onSelect,
  searchPlaceholder = '搜索',
  emptyText = '暂无可选项',
  hint,
}: {
  items: PickItem[];
  loading: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  searchPlaceholder?: string;
  emptyText?: string;
  hint?: string;
}): ReactElement {
  const [query, setQuery] = useState('');

  const filtered = useMemo(
    () =>
      filterByName(
        items,
        query,
        (item) => [item.name],
        (item, needle) => item.id.toLowerCase().includes(needle),
      ),
    [items, query],
  );

  return (
    <div className="weq-exp-picker">
      <div className="weq-exp-search">
        <Search size={15} aria-hidden />
        <input
          placeholder={searchPlaceholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button type="button" title="清空" onClick={() => setQuery('')}>
            <X size={14} />
          </button>
        ) : null}
      </div>

      {loading || filtered.length === 0 ? (
        <div className="weq-exp-list">
          {loading ? (
            <PickerListSkeleton />
          ) : (
            <EmptyState
              compact
              icon={query ? <SearchX /> : <ListFilter />}
              title={query ? '没有匹配项' : emptyText}
              body={!query ? hint : undefined}
            />
          )}
        </div>
      ) : (
        <WindowedList
          items={filtered}
          rowHeight={59}
          height={480}
          itemKey={(it) => it.id}
          className="weq-exp-list"
          resetKey={query}
          renderItem={(it) => {
            const active = it.id === selectedId;
            return (
              <button
                type="button"
                className={`weq-exp-row${active ? ' is-on' : ''}`}
                aria-pressed={active}
                onClick={() => onSelect(it.id)}
              >
                <Avatar url={it.avatarUrl} group={it.kind === 'group'} size={38} />
                <span className="weq-exp-row-meta">
                  <strong title={it.name}>{it.name}</strong>
                  {it.meta ? <small>{it.meta}</small> : null}
                </span>
                <span className={`weq-exp-radio${active ? ' is-on' : ''}`} aria-hidden>
                  {active ? <CircleDot size={18} /> : <Circle size={18} />}
                </span>
              </button>
            );
          }}
        />
      )}
    </div>
  );
}
