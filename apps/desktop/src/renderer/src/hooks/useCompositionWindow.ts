import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { USER_ACTIVITY_EVENT } from '../lib/renderDocument';
import { IS_WEB } from '../lib/target.shared';
import { isRemoteClient } from '../lib/remoteClient';
import { isSingleColumnLayout } from '../lib/responsiveLayout';
import type { GroupResourceWindowName } from '../../../shared/group_resource_window';
import {
  TOOL_WINDOW_CLOSE_REQUEST,
  TOOL_WINDOW_DISPOSE,
  type ToolWindowCloseRequest,
} from '../../../shared/tool_window_close';
import { useStableCallback } from './useStableCallback';

export function prefersInlineToolWindow() {
  return IS_WEB && (isRemoteClient() || isSingleColumnLayout());
}

export type ToolWindowName =
  | 'weq-compose'
  | 'weq-db-repair'
  | 'weq-call'
  | 'weq-group-call'
  | 'weq-capture'
  | 'weq-performance-monitor'
  | 'weq-log-viewer'
  | 'weq-database-browser'
  | GroupResourceWindowName;

export function focusToolPopup(name: ToolWindowName, popup: Window | null): void {
  if (!popup || popup.closed) return;
  const ipc = !IS_WEB && window.electron?.ipcRenderer;
  if (ipc) ipc.send('tool-window:focus', name);
  else popup.focus();
}

/** 在触发点击中先创建空白窗口，避免浏览器把后续 React effect 当成弹窗拦截。 */
export function openToolPopup(name: ToolWindowName, width: number, height: number) {
  if (prefersInlineToolWindow()) return null;
  const popup = window.open('about:blank', name, `popup,width=${width},height=${height}`);
  if (!popup) return null;
  popup.document.open();
  popup.document.write(
    '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>',
  );
  popup.document.close();
  return popup;
}

export function closeToolPopup(popup: Window | null): void {
  if (!popup || popup.closed) return;
  popup.dispatchEvent(new Event(TOOL_WINDOW_DISPOSE));
  popup.close();
}

export function useToolWindowCloseRequest(
  popup: Window | null,
  canClose: () => Promise<boolean>,
): void {
  const check = useStableCallback(canClose);
  useLayoutEffect(() => {
    if (IS_WEB || !popup) return;
    let disposing = false;
    let pending: Promise<boolean> | undefined;
    const request = (event: Event) => {
      if (disposing) return;
      const { detail } = event as CustomEvent<ToolWindowCloseRequest>;
      pending ??= Promise.resolve()
        .then(check)
        .finally(() => {
          pending = undefined;
        });
      detail.decision = pending;
    };
    const dispose = () => {
      disposing = true;
    };
    popup.addEventListener(TOOL_WINDOW_CLOSE_REQUEST, request);
    popup.addEventListener(TOOL_WINDOW_DISPOSE, dispose);
    return () => {
      popup.removeEventListener(TOOL_WINDOW_CLOSE_REQUEST, request);
      popup.removeEventListener(TOOL_WINDOW_DISPOSE, dispose);
    };
  }, [popup, check]);
}

export function mirrorCompositionStyles(
  source: Document,
  target: Document,
  titleText = 'WeQ · 合成聊天记录',
  bodyClass = 'weq-composition-window-body',
): () => void {
  target.title = titleText;
  const sync = () => {
    const head = target.createDocumentFragment();
    const base = target.createElement('base');
    base.href = source.baseURI;
    head.append(base);
    const title = target.createElement('title');
    title.textContent = titleText;
    head.append(title);
    for (const element of source.head.querySelectorAll('style, link[rel="stylesheet"]'))
      head.append(target.importNode(element, true));
    target.head.replaceChildren(head);
    for (const name of [
      'class',
      'data-theme',
      'data-background',
      'data-component-style',
      'data-special-number-font',
      'data-privacy',
      'style',
      'lang',
    ]) {
      const value = source.documentElement.getAttribute(name);
      if (value === null) target.documentElement.removeAttribute(name);
      else target.documentElement.setAttribute(name, value);
    }
    target.body.classList.add('weq-tool-window', bodyClass);
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(source.head, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });
  observer.observe(source.documentElement, { attributes: true });
  return () => observer.disconnect();
}

/** 工作窗只属于当前账号的 MainView 生命周期，不给空白子窗加载特权 preload。 */
export function useCompositionWindow() {
  return useToolWindow({
    name: 'weq-compose',
    title: 'WeQ · 合成聊天记录',
    width: 1000,
    height: 680,
    bodyClass: 'weq-composition-window-body',
  });
}

/** 应用自己的空白系统工具窗；渲染与 IPC 仍由主 React 树管理。 */
export function useToolWindow({
  name,
  title,
  width,
  height,
  bodyClass,
  initialWindow,
}: {
  name: ToolWindowName;
  title: string;
  width: number;
  height: number;
  bodyClass: string;
  initialWindow?: Window | null;
}) {
  const owned = useRef<Window | null>(initialWindow ?? null);
  const [popup, setPopup] = useState<Window | null>(initialWindow ?? null);
  const [fallback, setFallback] = useState(initialWindow === null);
  const open = useCallback(() => {
    if (prefersInlineToolWindow()) {
      setFallback(true);
      return null;
    }
    const existing = owned.current;
    if (existing && !existing.closed) {
      focusToolPopup(name, existing);
      setPopup(existing);
      return existing;
    }
    const next = openToolPopup(name, width, height);
    if (!next) {
      setFallback(true);
      return null;
    }
    owned.current = next;
    setPopup(next);
    setFallback(false);
    return next;
  }, [name, width, height]);
  const close = useCallback(() => {
    closeToolPopup(owned.current);
    owned.current = null;
    setPopup(null);
    setFallback(false);
  }, []);
  /**
   * 挂载数。StrictMode 在开发态会「挂载 → 卸载 → 再挂载」把 effect 跑两遍，
   * 模拟卸载必须**留住**窗口：`window.close()` 之后 `closed` 不会同步变成
   * true，紧接着的同名 `window.open` 会拿回那个正在销毁的窗口。通话窗正是靠
   * 「窗口已关」这个信号去挂断的，于是刚拨出去就被自己挂掉。
   *
   * 所以模拟卸载只减计数；真卸载（计数归零）才关，且推迟一个微任务 ——
   * 重挂载发生在同一个任务里，微任务跑之前计数已经加回去了。
   */
  const owners = useRef(0);
  useEffect(() => {
    owners.current += 1;
    return () => {
      owners.current -= 1;
      if (owners.current > 0) return;
      const win = owned.current;
      if (!win) return;
      queueMicrotask(() => {
        if (owners.current > 0 || owned.current !== win) return;
        owned.current = null;
        setPopup(null);
        closeToolPopup(win);
      });
    };
  }, []);
  useEffect(() => {
    if (!popup) return;
    const unmirror = mirrorCompositionStyles(document, popup.document, title, bodyClass);
    const events = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'] as const;
    const activity = () => window.dispatchEvent(new Event(USER_ACTIVITY_EVENT));
    for (const event of events) popup.addEventListener(event, activity);
    const timer = window.setInterval(() => {
      if (popup.closed) {
        owned.current = null;
        setPopup(null);
      }
    }, 400);
    return () => {
      unmirror();
      for (const event of events) popup.removeEventListener(event, activity);
      window.clearInterval(timer);
    };
  }, [popup, title, bodyClass]);
  return { popup, fallback, open, close };
}
