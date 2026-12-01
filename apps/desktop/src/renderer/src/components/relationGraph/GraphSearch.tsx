import { createPinyinMatcher } from '@weq/codec/pinyin-search';
import { Search } from 'lucide-react';
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSurfaceEscapeDismissal } from '../../lib/surfaceEscape';
import { WindowedList } from '../WindowedList';
import { graphNodeLabel } from './graphModel';
import type { GNode } from './types';

const ROW_HEIGHT = 44;
const nodeKey = (node: GNode) => node.id;
const nodeNumber = (node: GNode) => (node.kind === 'group' ? node.code : node.uin);
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();

export function GraphSearch({
  nodes,
  mode,
  onLocate,
}: {
  nodes: readonly GNode[] | undefined;
  mode: 'people' | 'groups';
  onLocate: (node: GNode) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLFormElement>(null);
  const panelId = useId();
  const active = open && Boolean(nodes);
  const label = mode === 'people' ? '搜索图谱中的群友' : '搜索图谱中的群聊';
  const needle = normalize(query);
  const deferredNeedle = useDeferredValue(needle);
  const matchPinyin = deferredNeedle === needle;
  const matches = useMemo(() => {
    if (!active || !needle || !nodes) return [];
    const pinyin = matchPinyin ? createPinyinMatcher(needle) : undefined;
    const exact: GNode[] = [];
    const partial: GNode[] = [];
    const byPinyin: GNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'self') continue;
      const number = nodeNumber(node);
      const fields = [
        normalize(node.label),
        normalize(node.remark ?? ''),
        number === '0' ? '' : (number ?? ''),
      ];
      if (fields.includes(needle)) exact.push(node);
      else if (fields.some((field) => field.includes(needle))) partial.push(node);
      else if (pinyin?.test(node.label, node.remark)) byPinyin.push(node);
    }
    return exact.concat(partial, byPinyin);
  }, [active, matchPinyin, needle, nodes]);

  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  useSurfaceEscapeDismissal(panel, close, active, false);

  useEffect(() => {
    const element = panel.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!element.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [active]);

  function locate(node: GNode) {
    onLocate(node);
    close();
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        title={label}
        aria-label={label}
        aria-expanded={active}
        aria-controls={active ? panelId : undefined}
        disabled={!nodes}
        onClick={() => {
          setQuery('');
          setOpen(!active);
        }}
      >
        <Search size={18} />
      </button>
      {active ? (
        <form
          ref={panel}
          id={panelId}
          className="weq-graph-search-panel"
          role="search"
          aria-label={label}
          data-weq-escape-surface
          onSubmit={(event) => {
            event.preventDefault();
            if (matches[0]) locate(matches[0]);
          }}
        >
          <input
            autoFocus
            className="weq-set-input"
            type="search"
            aria-label={label}
            placeholder={mode === 'people' ? '昵称、备注或 QQ 号' : '群名、备注或群号'}
            data-privacy-sensitive
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {matches.length ? (
            <WindowedList
              items={matches}
              rowHeight={ROW_HEIGHT}
              height={Math.min(matches.length, 3) * ROW_HEIGHT}
              resetKey={needle}
              itemKey={nodeKey}
              label="搜索结果"
              renderItem={(node) => {
                const name = graphNodeLabel(node);
                const number = nodeNumber(node);
                const detail = [name !== node.label ? node.label : '', number === '0' ? '' : number]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <button
                    className="weq-graph-search-result"
                    type="button"
                    onClick={() => locate(node)}
                  >
                    <span data-privacy-sensitive>{name}</span>
                    {detail ? <small data-privacy-sensitive>{detail}</small> : null}
                  </button>
                );
              }}
            />
          ) : needle ? (
            <p className="weq-graph-search-empty" role="status">
              当前图谱中没有匹配项
            </p>
          ) : null}
        </form>
      ) : null}
    </>
  );
}
