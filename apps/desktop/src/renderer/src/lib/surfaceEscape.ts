import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useMobileBack } from '../hooks/useMobileNavigation';
import { hasOverlayDescendant } from './overlayStack';
import { compareSurfaceLayers } from './surfaceOrder';

const ESCAPE_SURFACE = '[data-weq-escape-surface]';
const SURFACES =
  '[aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"], .weq-dialog-layer, .weq-overlay-layer, .weq-window-layer, .weq-forward-window, [data-weq-surface], .weq-lightbox-layer, .weq-redbag-detail-layer, .weq-redbag-qr-layer';
const SHELLS = '.weq-dialog-layer, .weq-overlay-layer, .weq-window-layer';
const POPUP_FRAMES =
  '.weq-dialog-layer, .weq-overlay-layer, .weq-window-surface, .weq-forward-window';
const CONFIRM_BUTTON = 'button[data-weq-dialog-confirm]';

export function containingSurface(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>(`${ESCAPE_SURFACE}, ${SURFACES}`);
}

export function surfaceRoot(element: HTMLElement, includeEscapeSurfaces = true): HTMLElement {
  return (
    element.closest<HTMLElement>(includeEscapeSurfaces ? `${ESCAPE_SURFACE}, ${SHELLS}` : SHELLS) ??
    element
  );
}

export function topSurface(
  document: Document,
  includeEscapeSurfaces = true,
  additionalSelector?: string,
): HTMLElement | undefined {
  const surfaces = includeEscapeSurfaces ? `${ESCAPE_SURFACE}, ${SURFACES}` : SURFACES;
  let top: HTMLElement | undefined;
  for (const item of document.querySelectorAll<HTMLElement>(
    additionalSelector ? `${surfaces}, ${additionalSelector}` : surfaces,
  )) {
    const root = surfaceRoot(item, includeEscapeSurfaces);
    let visible = true;
    for (let parent: HTMLElement | null = root; parent; parent = parent.parentElement) {
      if (
        parent.matches('[hidden], [inert]') ||
        document.defaultView?.getComputedStyle(parent).display === 'none'
      ) {
        visible = false;
        break;
      }
    }
    if (visible) {
      const order = top ? compareSurfaceLayers(root, top) : 1;
      if (!top || order > 0 || (order === 0 && !root.contains(top))) top = root;
    }
  }
  return top;
}

/** 仅最上层显式指定的确认动作接管 Enter，其他控件保留自身键盘语义。 */
function useSurfaceConfirm(ref: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const confirm = (event: KeyboardEvent) => {
      if (
        event.key !== 'Enter' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const button = element.querySelector<HTMLButtonElement>(CONFIRM_BUTTON);
      if (
        !button ||
        button.closest('[hidden], [inert]') ||
        topSurface(document) !== surfaceRoot(element)
      )
        return;
      const target = event.target as Element | null;
      if (
        target?.closest &&
        ((!element.contains(target) && target !== document.body) ||
          target.closest('textarea, select, [contenteditable]:not([contenteditable="false"])') ||
          (target.closest(
            'button, a[href], [role="button"], [role="checkbox"], [role="switch"], [role="combobox"], [role="listbox"]',
          ) &&
            !button.contains(target)))
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat && !button.disabled && button.getAttribute('aria-disabled') !== 'true')
        button.click();
    };
    document.addEventListener('keydown', confirm, true);
    return () => document.removeEventListener('keydown', confirm, true);
  }, [ref, active]);
}

/** 轻量子浮层只消费最上层 Esc，不抢焦点或限制 Tab；标记节点与父外壳分别参与层级判定。 */
export function useSurfaceEscapeDismissal(
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
  active: boolean,
  restoreFocus = true,
) {
  useSurfaceConfirm(ref, active);
  useMobileBack(active, onClose, 100, () => ref.current);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element || !restoreFocus) return;
    const document = element.ownerDocument;
    const previous = document.activeElement;
    return () => {
      if (
        (element.contains(document.activeElement) || document.activeElement === document.body) &&
        previous?.isConnected &&
        !element.contains(previous) &&
        'focus' in previous
      )
        (previous as HTMLElement).focus({ preventScroll: true });
    };
  }, [ref, active, restoreFocus]);
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const dismiss = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        topSurface(document) !== surfaceRoot(element)
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener('keydown', dismiss, true);
    return () => document.removeEventListener('keydown', dismiss, true);
  }, [ref, onClose, active]);
}

/** 页面只处理自身焦点内的 Escape；独立弹窗失焦后仍由最上层处理。 */
export function useSurfaceEscape(
  ref: RefObject<HTMLElement | null>,
  onClose: (() => void) | undefined,
  active: boolean,
  modal: boolean,
  mobilePriority: number | false = 100,
  layerScope?: symbol,
  focusContainerOnOpen = false,
) {
  useSurfaceConfirm(ref, active);
  const returnFocus = useRef<Element | null>(null);
  useMobileBack(
    active && Boolean(onClose) && mobilePriority !== false,
    () => onClose?.(),
    mobilePriority === false ? 100 : mobilePriority,
    () => ref.current,
  );
  // 在节点移除前归还焦点；被动清理时 activeElement 已可能变成 body。
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const document = element.ownerDocument;
    const previous = document.activeElement;
    returnFocus.current = previous;
    // 同次挂载时子层已领号但 DOM 层号尚未提交，父窗不能夺走子窗刚取得的焦点。
    const focusedAbove =
      (layerScope !== undefined && hasOverlayDescendant(layerScope, document)) ||
      ((layerScope === undefined || element.style.zIndex !== '') &&
        previous instanceof HTMLElement &&
        Boolean(
          previous.closest(
            '[aria-modal="true"], .weq-dialog-layer, .weq-overlay-layer, .weq-window-layer, .weq-forward-window',
          ),
        ) &&
        compareSurfaceLayers(previous, element) > 0);
    if (!focusedAbove && !element.contains(previous) && !previous?.closest('[role="tablist"]')) {
      const focusable =
        element.querySelector<HTMLElement>(`${CONFIRM_BUTTON}:not(:disabled)`) ??
        element.querySelector<HTMLElement>('[data-weq-autofocus]:not(:disabled)') ??
        element.querySelector<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), [tabindex="0"]',
        );
      // 非模态页面：首个可聚焦项在标题栏/导航里时，焦点交给面板容器本身而不是那个按钮。
      // 否则进入页面会给「返回」「关闭」画上焦点框；而完全不聚焦会让 ESC（要求焦点在面板内）失效。
      const chrome =
        !modal &&
        focusable?.closest(
          'header, nav, [role="navigation"], .weq-mobile-settings-header, .weq-app-title-bar',
        );
      const focusContainer = focusContainerOnOpen || chrome;
      const target = focusContainer ? element : (focusable ?? element);
      if (focusContainer && !element.hasAttribute('tabindex'))
        element.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    }
    return () => {
      // 常驻宿主关闭 Portal 时，节点可能先移除，浏览器已将焦点放回 body。
      if (
        (element.contains(document.activeElement) || document.activeElement === document.body) &&
        previous?.isConnected &&
        'focus' in previous
      )
        (previous as HTMLElement).focus({ preventScroll: true });
    };
  }, [active, modal, ref, layerScope, focusContainerOnOpen]);

  useEffect(() => {
    const element = ref.current;
    if (!active || !element || (!modal && !onClose)) return;
    const document = element.ownerDocument;
    const pointerFocus = !modal && element.matches(POPUP_FRAMES);
    const focusPopup = (event: PointerEvent) => {
      const ElementType = document.defaultView?.Element;
      if (
        event.button !== 0 ||
        element.contains(document.activeElement) ||
        !ElementType ||
        !(event.target instanceof ElementType) ||
        event.target.closest(POPUP_FRAMES) !== element
      )
        return;
      // 正文框选和标题拖动可能阻止浏览器默认聚焦，按下时先将焦点交给窗口。
      element.focus({ preventScroll: true });
    };
    function handleEscape(event: KeyboardEvent) {
      if (!['Escape', 'Tab'].includes(event.key) || event.defaultPrevented || !element) return;
      if (event.key === 'Escape' && (event.isComposing || event.keyCode === 229)) return;
      // 只处理 Esc 的轻量子层不接管 Tab，父模态仍负责整个窗口的焦点循环。
      const includeEscapeSurfaces = event.key !== 'Tab';
      const top = topSurface(document, includeEscapeSurfaces);
      if (top && surfaceRoot(element, includeEscapeSurfaces) !== top) return;
      if (event.key === 'Tab') {
        if (!modal) return;
        const controls = [
          ...element.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], video[controls]:not([tabindex="-1"]), audio[controls]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter(
          (item) =>
            !item.closest('[hidden], [inert]') &&
            document.defaultView?.getComputedStyle(item).display !== 'none',
        );
        const first = controls[0],
          last = controls.at(-1);
        const focused = document.activeElement;
        if (
          !first ||
          !last ||
          focused === element ||
          !element.contains(focused) ||
          (event.shiftKey ? focused === first : focused === last)
        ) {
          event.preventDefault();
          (event.shiftKey ? (last ?? element) : (first ?? element)).focus();
        }
        return;
      }
      if (!onClose) return;
      // 轻弹窗点击空白或选中文字后焦点可能回到 body，也可能仍在背后的触发点。
      // 主动聚焦其他背景控件时仍保留非模态面板，普通页面始终要求自身焦点。
      const focused = document.activeElement;
      if (
        !modal &&
        !element.contains(focused) &&
        (!surfaceRoot(element).matches(SHELLS) ||
          (focused !== document.body && focused !== returnFocus.current))
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose?.();
    }
    if (pointerFocus) element.addEventListener('pointerdown', focusPopup, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      if (pointerFocus) element.removeEventListener('pointerdown', focusPopup, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [ref, onClose, active, modal]);
}
