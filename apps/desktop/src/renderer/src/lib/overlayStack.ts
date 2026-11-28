import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useRenderDocument } from './renderDocument';

/** Portal 保留 React 上下文：子浮层始终高于所属父窗的最新层级。 */
export const OverlayLayerContext = createContext<symbol | undefined>(undefined);

/** 应用浮层按打开顺序排在页面内容之上，关闭时释放层级。 */
export const OVERLAY_BASE_LAYER = 1200;
export const OVERLAY_TOAST_LAYER = 4000;
/** 每两层之间为通知横幅留一层。 */
const OVERLAY_LAYER_STEP = 2;
export type OverlayKind = 'surface' | 'menu';
type OverlayEntry = { parent: symbol | undefined; kind: OverlayKind };

function layerAt(index: number) {
  return OVERLAY_BASE_LAYER + (index + 1) * OVERLAY_LAYER_STEP;
}

function createOverlayStack() {
  let order: symbol[] = [];
  const entries = new Map<symbol, OverlayEntry>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function descendsFrom(key: symbol, ancestor: symbol): boolean {
    for (let parent = entries.get(key)?.parent; parent; parent = entries.get(parent)?.parent)
      if (parent === ancestor) return true;
    return false;
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    layerFor(key: symbol) {
      const index = order.indexOf(key);
      return index < 0 ? undefined : layerAt(index);
    },
    hasDescendant(scope: symbol) {
      return order.some((key) => descendsFrom(key, scope));
    },
    activate(key: symbol, entry: OverlayEntry) {
      const exists = entries.has(key);
      if (!exists && layerAt(order.length) >= OVERLAY_TOAST_LAYER)
        throw new Error('同时打开的浮层过多。');
      // 父窗置前时整组移动，保留子浮层之间的顺序。
      const children = order.filter((item) => descendsFrom(item, key));
      const branch = new Set([key, ...children]);
      const next = [...order.filter((item) => !branch.has(item)), ...branch];
      if (exists && next.every((item, index) => item === order[index])) return;
      entries.set(key, entry);
      order = next;
      notify();
    },
    release(key: symbol) {
      if (!entries.delete(key)) return;
      order = order.filter((item) => item !== key);
      notify();
    },
    /** 菜单优先接收交互。对话框置前时，横幅仍可显示该操作的反馈。 */
    toastLayer() {
      const firstMenuIndex = order.findLastIndex((key) => entries.get(key)?.kind === 'surface') + 1;
      return firstMenuIndex < order.length ? layerAt(firstMenuIndex) - 1 : OVERLAY_TOAST_LAYER;
    },
  };
}

/** 独立工具窗可能复用主窗口的 React 树，各文档分别排序。 */
const stacks = new WeakMap<Document, ReturnType<typeof createOverlayStack>>();
function stackFor(document: Document) {
  const existing = stacks.get(document);
  if (existing) return existing;
  const stack = createOverlayStack();
  stacks.set(document, stack);
  return stack;
}

export function hasOverlayDescendant(scope: symbol, document: Document): boolean {
  return stacks.get(document)?.hasDescendant(scope) ?? false;
}

export function useToastLayer() {
  const stack = stackFor(useRenderDocument());
  return useSyncExternalStore(stack.subscribe, stack.toastLayer, () => OVERLAY_TOAST_LAYER);
}

/** 底层页面快捷键不能穿透工具遮罩；保留但隐藏的工具不算活动对话框。 */
export function hasActiveModal(
  ownerDocument: Document | undefined = typeof document === 'undefined' ? undefined : document,
): boolean {
  return (
    Boolean(ownerDocument) &&
    [...(ownerDocument?.querySelectorAll('[aria-modal="true"]') ?? [])].some(
      (element) => !element.closest('[hidden], [inert]'),
    )
  );
}

/**
 * Rank a layer while active. Reopening moves it above current siblings;
 * closing releases its slot. Inactive callers can fall back to their CSS value.
 */
export function useOverlayLayer(active: boolean, kind?: OverlayKind): number | undefined {
  return useOverlayLayerScope(active, { kind }).layer;
}

/** 外壳把稳定身份传给 Portal 子树，不以会随排序变化的层号标识父窗。 */
export function useOverlayLayerScope(
  active: boolean,
  { kind = 'surface', revision = 0 }: { kind?: OverlayKind; revision?: number } = {},
) {
  const stack = stackFor(useRenderDocument());
  const parent = useContext(OverlayLayerContext);
  const key = useRef(Symbol('overlay')).current;
  const previousRevision = useRef(revision);
  const layer = useSyncExternalStore(
    stack.subscribe,
    () => stack.layerFor(key),
    () => undefined,
  );
  useLayoutEffect(() => {
    if (!active) return;
    stack.activate(key, { parent, kind });
    return () => stack.release(key);
  }, [active, key, parent, kind, stack]);
  useLayoutEffect(() => {
    if (active && revision !== previousRevision.current) stack.activate(key, { parent, kind });
    previousRevision.current = revision;
  }, [active, key, parent, kind, revision, stack]);
  return { layer: active ? layer : undefined, scope: key };
}
