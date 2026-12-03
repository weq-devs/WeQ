/**
 * 二维码识别结果面板 —— 图片预览里识别完二维码后浮出的可拖动窗口，样式与交互沿用 OCR 面板。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { Check, Copy, ExternalLink, QrCode, Wifi, X } from 'lucide-react';
import type { DecodedQrCode } from '../../../shared/qr_decode';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { openLink } from '../lib/linkify';
import { useOverlayLayer } from '../lib/overlayStack';
import { useRenderDocument } from '../lib/renderDocument';
import { useSurfaceEscapeDismissal } from '../lib/surfaceEscape';
import { ToolbarLabel } from './CompactToolbar';
import { observeCompactToolbar } from './CompactToolbar.shared';

const EDGE = 12;
const PANEL_WIDTH = 340;

const KIND_LABELS: Record<DecodedQrCode['kind'], string> = {
  url: '链接',
  wifi: 'Wi-Fi',
  mailto: '邮箱',
  tel: '电话',
  text: '文本',
};

export interface QrResultPanelProps {
  codes: DecodedQrCode[];
  /** 独立挂载在 body 时声明浮层层级；挂在 MediaPreview 内时由外层统一管理。 */
  standalone?: boolean;
  onClose(): void;
}

export function QrResultPanel({
  codes,
  standalone = false,
  onClose,
}: QrResultPanelProps): ReactElement {
  const layer = useOverlayLayer(standalone);
  const ownerDocument = useRenderDocument();
  const view = ownerDocument.defaultView ?? window;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => stopDrag.current?.(), []);
  useSurfaceRemovalFade(panelRef);
  useSurfaceEscapeDismissal(panelRef, onClose, true);
  const [pos, setPos] = useState(() => ({
    x: Math.max(EDGE, view.innerWidth - PANEL_WIDTH - 28),
    y: 96,
  }));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const onHeadDown = useCallback((event: React.MouseEvent) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    stopDrag.current?.();
    const panel = panelRef.current;
    const hostView = panel?.ownerDocument.defaultView ?? window;
    const startRect = panel?.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { x: startRect?.left ?? 0, y: startRect?.top ?? 0 };
    const height = startRect?.height ?? 0;

    const onMove = (ev: MouseEvent): void => {
      const maxX = hostView.innerWidth - PANEL_WIDTH - EDGE;
      const maxY = hostView.innerHeight - height - EDGE;
      setPos({
        x: Math.min(Math.max(EDGE, origin.x + ev.clientX - startX), Math.max(EDGE, maxX)),
        y: Math.min(Math.max(EDGE, origin.y + ev.clientY - startY), Math.max(EDGE, maxY)),
      });
    };
    const onUp = (): void => {
      hostView.removeEventListener('mousemove', onMove);
      hostView.removeEventListener('mouseup', onUp);
      stopDrag.current = null;
    };
    stopDrag.current = onUp;
    hostView.addEventListener('mousemove', onMove);
    hostView.addEventListener('mouseup', onUp);
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      setPos((prev) => ({
        x: Math.min(prev.x, Math.max(EDGE, view.innerWidth - PANEL_WIDTH - EDGE)),
        y: Math.min(prev.y, Math.max(EDGE, view.innerHeight - 120)),
      }));
    };
    view.addEventListener('resize', onResize);
    return () => view.removeEventListener('resize', onResize);
  }, [view]);

  async function copyText(text: string, key: string): Promise<void> {
    try {
      await view.navigator.clipboard.writeText(text);
      setCopiedKey(key);
      view.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1400);
    } catch {
      /* 剪贴板不可用时保留原文可选中复制 */
    }
  }

  const single = codes.length === 1 ? codes[0] : null;

  return (
    <div
      ref={panelRef}
      data-weq-surface-motion="enter"
      data-weq-escape-surface
      className="weq-ocr-panel weq-qr-panel"
      style={{ left: pos.x, top: pos.y, ...(standalone ? { zIndex: layer } : {}) }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="weq-ocr-panel-head" onMouseDown={onHeadDown}>
        <QrCode size={14} aria-hidden />
        <span className="weq-ocr-panel-title">二维码结果</span>
        <span className="weq-ocr-panel-meta">
          <span className="weq-number weq-number-inherit">{codes.length}</span> 个 · 可拖动
        </span>
        <button
          className="weq-ocr-panel-close"
          type="button"
          onClick={onClose}
          aria-label="关闭二维码结果"
          title="关闭二维码结果"
        >
          <X size={14} />
        </button>
      </div>

      <div className="weq-ocr-panel-body">
        {codes.map((code, index) => {
          const rowKey = `${code.bounds.x},${code.bounds.y},${code.bounds.width},${code.bounds.height}|${code.data}`;
          const copyKey = `row:${rowKey}`;
          const passwordKey = `wifi:${rowKey}`;
          return (
            <div className="weq-qr-item" key={rowKey}>
              <div className="weq-qr-item-head">
                <span className="weq-qr-item-kind">
                  {code.kind === 'wifi' ? <Wifi size={12} aria-hidden /> : null}
                  {KIND_LABELS[code.kind]}
                  {codes.length > 1 ? ` ${index + 1}` : ''}
                </span>
                <div className="weq-qr-item-actions">
                  {code.url ? (
                    <button
                      type="button"
                      className="weq-qr-inline-btn"
                      title="在浏览器中打开链接"
                      aria-label="打开链接"
                      onClick={() => void openLink(code.url!, ownerDocument)}
                    >
                      <ExternalLink size={12} aria-hidden />
                      <span>打开</span>
                    </button>
                  ) : null}
                  {code.wifi?.password ? (
                    <button
                      type="button"
                      className="weq-qr-inline-btn"
                      title="复制 Wi-Fi 密码"
                      aria-label="复制密码"
                      onClick={() => void copyText(code.wifi!.password, passwordKey)}
                    >
                      {copiedKey === passwordKey ? (
                        <Check size={12} aria-hidden />
                      ) : (
                        <Copy size={12} aria-hidden />
                      )}
                      <span>{copiedKey === passwordKey ? '已复制' : '复制密码'}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="weq-qr-inline-btn"
                    title="复制二维码内容"
                    aria-label="复制内容"
                    onClick={() => void copyText(code.data, copyKey)}
                  >
                    {copiedKey === copyKey ? (
                      <Check size={12} aria-hidden />
                    ) : (
                      <Copy size={12} aria-hidden />
                    )}
                    <span>{copiedKey === copyKey ? '已复制' : '复制'}</span>
                  </button>
                </div>
              </div>
              {code.wifi ? (
                <div className="weq-qr-wifi-meta">
                  <div>网络：{code.wifi.ssid}</div>
                  {code.wifi.password ? <div>密码：{code.wifi.password}</div> : <div>无密码</div>}
                  {code.wifi.security ? <div>加密：{code.wifi.security}</div> : null}
                </div>
              ) : (
                <div className="weq-ocr-row-text weq-qr-item-text">{code.data}</div>
              )}
            </div>
          );
        })}
      </div>

      <div ref={observeCompactToolbar} className="weq-ocr-panel-foot">
        {single?.url ? (
          <button
            type="button"
            title="在浏览器中打开链接"
            className="weq-ocr-panel-btn weq-ocr-panel-btn-primary"
            onClick={() => void openLink(single.url!, ownerDocument)}
          >
            <ExternalLink size={14} aria-hidden />
            <ToolbarLabel>打开链接</ToolbarLabel>
          </button>
        ) : null}
        <button
          type="button"
          title={codes.length > 1 ? '复制全部二维码内容' : '复制二维码内容'}
          className={
            single?.url ? 'weq-ocr-panel-btn' : 'weq-ocr-panel-btn weq-ocr-panel-btn-primary'
          }
          onClick={() => void copyText(codes.map((code) => code.data).join('\n'), 'all')}
        >
          {copiedKey === 'all' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
          <ToolbarLabel>
            {copiedKey === 'all' ? '已复制' : codes.length > 1 ? '复制全部' : '复制内容'}
          </ToolbarLabel>
        </button>
      </div>
    </div>
  );
}
