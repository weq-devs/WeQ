import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type FocusEvent,
} from 'react';
import { selectMessageIds, type SelectionModifiers } from '../lib/messageSelection';
import { useRenderDocument } from '../lib/renderDocument';
import '../styles/multi-selection.css';

let keyboardOwner: HTMLElement | null = null;
const KEYBOARD_SURFACE =
  '[role="dialog"], [role="tabpanel"], [role="menu"], [role="listbox"], .weq-dialog-layer, .weq-overlay-layer, .weq-window-layer, [data-weq-surface]';
type SelectionCommand = Pick<
  KeyboardEvent<HTMLElement>,
  'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'preventDefault' | 'stopPropagation'
>;

/** itemProps 返回的行选择 props 对象；按 id 缓存后同一行反复渲染也能保住引用相等。 */
export type MultiSelectionItemProps = {
  'data-weq-select-id': string;
  'data-weq-selection-id': string;
  tabIndex: number;
  'aria-disabled': boolean | undefined;
  onPointerDownCapture: (event: PointerEvent<HTMLElement>) => void;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
  onContextMenuCapture: (event: MouseEvent<HTMLElement>) => void;
};

const selectionModified = (event: SelectionModifiers) =>
  event.ctrlKey || event.metaKey || event.shiftKey;

/** 所有列表的范围以稳定身份为锚；键盘只作用于当前聚焦的选择组。 */
export function useMultiSelection<K extends string | number>({
  ids,
  selected,
  onChange,
  enabled = true,
  disabled: locked = false,
  normalClick = 'toggle',
  onStart,
  onExit,
  anchorRef,
  beforeSelect,
  getSelectionId,
  escapeClearsSelection = true,
}: {
  ids: readonly K[];
  selected: ReadonlySet<K>;
  onChange: (next: Set<K>) => void;
  enabled?: boolean;
  disabled?: boolean;
  normalClick?: 'toggle' | 'passthrough';
  onStart?: () => void;
  onExit?: () => void;
  anchorRef?: { current: string | null };
  /** 允许消息时间线先确认并加载未显示的范围；返回 true 表示接管本次选择。 */
  beforeSelect?: (id: K, modifiers: SelectionModifiers) => boolean;
  /** 同一对象可在多行出现：范围锚定行，选择和计数仍使用对象身份。 */
  getSelectionId?: (id: K) => K;
  escapeClearsSelection?: boolean;
}) {
  const document = useRenderDocument();
  const ElementClass = document.defaultView?.HTMLElement ?? HTMLElement;
  const InputClass = document.defaultView?.HTMLInputElement ?? HTMLInputElement;
  const groupId = useId();
  const [inputMode, setInputMode] = useState<'keyboard' | 'pointer'>('keyboard');
  const root = useRef<HTMLElement | null>(null);
  // 合并 ref 的宿主重渲染时会先传 null，再传回节点，不能因此丢掉键盘归属。
  const ownedBeforeRef = useRef(false);
  const setRoot = useCallback((element: HTMLElement | null) => {
    if (!element && keyboardOwner === root.current) {
      ownedBeforeRef.current = true;
      keyboardOwner = null;
    }
    root.current = element;
    if (element && ownedBeforeRef.current) {
      keyboardOwner = element;
      ownedBeforeRef.current = false;
    }
  }, []);
  const internalAnchor = useRef<string | null>(null);
  const anchor = anchorRef ?? internalAnchor;
  const current = useRef(selected);
  current.current = selected;
  const focusChoice = useCallback(() => {
    const element = root.current;
    if (!element) return;
    const items = [...element.querySelectorAll<HTMLElement>('[data-weq-select-id]')].filter(
      (item) =>
        !item.hasAttribute('disabled') &&
        item.getAttribute('aria-disabled') !== 'true' &&
        item.closest('[data-weq-multi-group]') === element,
    );
    const visible = items.filter((item) => {
      const bounds = (item.closest('[data-weq-windowed-list]') ?? element).getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      return (
        rect.height > 0 &&
        rect.bottom > Math.max(0, bounds.top) &&
        rect.top < Math.min(document.defaultView?.innerHeight ?? window.innerHeight, bounds.bottom)
      );
    });
    const candidates = visible.length ? visible : items;
    const selectedKeys = new Set([...current.current].map(String));
    const choice =
      candidates.find((item) => selectedKeys.has(item.dataset.weqSelectionId ?? '')) ??
      candidates[0] ??
      element;
    choice.focus({ preventScroll: true });
  }, [document]);
  const pointer = useRef<string | null>(null);
  const refocusAfterUpdate = useRef(false);
  useEffect(() => {
    if (!refocusAfterUpdate.current) return;
    refocusAfterUpdate.current = false;
    if (
      enabled &&
      !locked &&
      keyboardOwner === root.current &&
      root.current?.isConnected &&
      !root.current.closest('[hidden], [inert]') &&
      document.activeElement === document.body
    )
      focusChoice();
  });
  const wasEnabled = useRef(enabled);
  useEffect(() => {
    if (
      enabled &&
      !locked &&
      !wasEnabled.current &&
      root.current &&
      !root.current.closest('[hidden], [inert]')
    ) {
      keyboardOwner = root.current;
      if (!root.current.contains(document.activeElement)) focusChoice();
    }
    wasEnabled.current = enabled;
  }, [enabled, locked, focusChoice, document]);
  const [focusRequest, setFocusRequest] = useState<{ id: string; revision: number } | null>(null);
  const { keys, values, selectionValues } = useMemo(() => {
    const values = new Map(ids.map((id) => [String(id), getSelectionId?.(id) ?? id]));
    return {
      keys: ids.map(String),
      values,
      selectionValues: new Map([...values.values()].map((id) => [String(id), id])),
    };
  }, [ids, getSelectionId]);
  const update = (next: Set<string>) => {
    const mapped = new Set<K>();
    const previousValues = new Map([...current.current].map((id) => [String(id), id]));
    for (const key of next) {
      const value = values.get(key) ?? selectionValues.get(key) ?? previousValues.get(key);
      if (value !== undefined) mapped.add(value);
    }
    current.current = mapped;
    refocusAfterUpdate.current = true;
    onChange(mapped);
  };
  const toggle = (id: K, modifiers: SelectionModifiers = {}) => {
    if (locked) return;
    const key = String(id);
    if (!values.has(key)) return;
    if (beforeSelect?.(id, modifiers)) return;
    if (!enabled) onStart?.();
    update(
      selectMessageIds(
        new Set([...current.current].map(String)),
        keys,
        modifiers.shiftKey ? key : String(values.get(key)),
        anchor.current,
        modifiers,
      ),
    );
    if (!modifiers.shiftKey || !anchor.current || !values.has(anchor.current)) anchor.current = key;
  };
  useEffect(() => {
    if (!focusRequest) return;
    const frame = requestAnimationFrame(() => {
      const element = [
        ...(root.current?.querySelectorAll<HTMLElement>('[data-weq-select-id]') ?? []),
      ].find((item) => item.dataset.weqSelectId === focusRequest.id);
      element?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);
  // 事件闭包统一经 ref 读最新状态，按 id 缓存的 props 才不会绑定到过期的渲染。
  const latest = useRef({ toggle, enabled, normalClick, locked });
  latest.current = { toggle, enabled, normalClick, locked };
  const itemProps = useMemo(() => {
    const cache = new Map<string, MultiSelectionItemProps>();
    return (id: K, disabled = false): MultiSelectionItemProps => {
      const key = `${disabled ? 1 : 0}:${String(id)}`;
      const cached = cache.get(key);
      if (cached) return cached;
      const props: MultiSelectionItemProps = {
        'data-weq-select-id': String(id),
        'data-weq-selection-id': String(getSelectionId?.(id) ?? id),
        tabIndex: disabled || locked ? -1 : 0,
        'aria-disabled': disabled || locked || undefined,
        onPointerDownCapture: (event: PointerEvent<HTMLElement>) => {
          pointer.current = null;
          if (
            disabled ||
            latest.current.locked ||
            event.currentTarget.closest('fieldset:disabled') ||
            event.button !== 0 ||
            !selectionModified(event)
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          pointer.current = String(id);
          latest.current.toggle(id, event);
          event.currentTarget.focus();
        },
        onClickCapture: (event: MouseEvent<HTMLElement>) => {
          if (
            disabled ||
            latest.current.locked ||
            event.currentTarget.closest('fieldset:disabled')
          ) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const handledPointer = pointer.current === String(id);
          // checkbox 的 checked 会先原生切换；已处理的 pointer 尾随点击才需取消默认。
          if (
            !handledPointer &&
            (!latest.current.enabled || latest.current.normalClick === 'passthrough') &&
            !selectionModified(event)
          )
            return;
          if (
            !(event.target instanceof InputClass && event.target.type === 'checkbox') ||
            handledPointer
          )
            event.preventDefault();
          event.stopPropagation();
          if (!handledPointer) latest.current.toggle(id, event);
          pointer.current = null;
          event.currentTarget.focus();
        },
        onContextMenuCapture: (event: MouseEvent<HTMLElement>) => {
          if (event.ctrlKey) event.preventDefault();
        },
      };
      cache.set(key, props);
      return props;
    };
  }, [locked, getSelectionId, InputClass]);
  const handleCommand = (event: SelectionCommand): boolean => {
    if (locked) return false;
    const command = event.ctrlKey || event.metaKey;
    if (command && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      event.stopPropagation();
      if (!enabled) onStart?.();
      if (!event.shiftKey) anchor.current ??= keys[0] ?? null;
      update(event.shiftKey ? new Set() : new Set([...current.current].map(String).concat(keys)));
      return true;
    }
    if (!enabled) return false;
    if (event.key === 'Escape') {
      if (!escapeClearsSelection) return false;
      if (!onExit && current.current.size === 0) return false;
      event.preventDefault();
      event.stopPropagation();
      if (onExit) onExit();
      else update(new Set());
      return true;
    }
    return false;
  };
  const latestCommand = useRef(handleCommand);
  latestCommand.current = handleCommand;
  useEffect(() => {
    if (!enabled || locked) return;
    const mounted = root.current;
    const listener = (event: globalThis.KeyboardEvent) => {
      const element = root.current;
      const target = event.target;
      if (
        !element?.isConnected ||
        keyboardOwner !== element ||
        event.defaultPrevented ||
        event.altKey ||
        element.closest('[hidden], [inert], fieldset:disabled') ||
        !(target instanceof ElementClass)
      )
        return;
      if (
        target.closest('textarea, select, [contenteditable="true"], input:not([type="checkbox"])')
      )
        return;
      // Portal 的焦点事件会冒泡到所属列表，但菜单的快捷键仍只属于菜单自身。
      if (target.closest(KEYBOARD_SURFACE) !== element.closest(KEYBOARD_SURFACE)) return;
      latestCommand.current(event);
    };
    document.addEventListener('keydown', listener);
    return () => {
      document.removeEventListener('keydown', listener);
      if (keyboardOwner === mounted) keyboardOwner = null;
    };
  }, [enabled, locked, document, ElementClass]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (locked) return;
    if (!['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) setInputMode('keyboard');
    if (
      event.altKey ||
      !(event.target instanceof ElementClass) ||
      event.target.closest('[hidden], [inert], fieldset:disabled')
    )
      return;
    if (event.target.closest('[data-weq-multi-group]') !== event.currentTarget) return;
    if (
      event.target.closest(
        'textarea, select, [contenteditable="true"], input:not([type="checkbox"])',
      )
    )
      return;
    const rangeKey = event.shiftKey && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key);
    const modifiedSpace = event.key === ' ' && (event.ctrlKey || event.metaKey || event.shiftKey);
    if (handleCommand(event) || (!enabled && !rangeKey && !modifiedSpace)) return;
    const key = event.target.closest<HTMLElement>('[data-weq-select-id]')?.dataset.weqSelectId;
    if (!key) return;
    const index = keys.indexOf(key);
    if (event.key === ' ' && values.has(key)) {
      event.preventDefault();
      event.stopPropagation();
      toggle(ids[index]!, event);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? keys.length - 1
          : Math.max(0, Math.min(keys.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    const target = keys[next];
    if (!target) return;
    if (event.shiftKey) {
      anchor.current ??= key;
      toggle(ids[next]!, event);
    }
    setFocusRequest((request) => ({
      id: target,
      revision: Math.max(Date.now(), (request?.revision ?? 0) + 1),
    }));
  };
  return {
    toggle,
    itemProps,
    focusRequest,
    rootProps: {
      'data-weq-multi-group': groupId,
      'data-weq-selection-input': inputMode,
      tabIndex: -1,
      ref: setRoot,
      onKeyDown,
      onFocusCapture: () => {
        keyboardOwner = root.current;
      },
      onPointerDownCapture: () => {
        keyboardOwner = root.current;
        setInputMode('pointer');
      },
      onBlurCapture: (event: FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setInputMode('keyboard');
      },
    },
  };
}
