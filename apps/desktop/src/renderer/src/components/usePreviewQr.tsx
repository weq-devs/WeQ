import { createPortal } from 'react-dom';
import { usePreviewQr } from './usePreviewQr.shared';

/** 二维码识别只挂载到图片与工具栏插槽，不重挂载媒体外壳。 */
export function PreviewQr({
  src,
  getImage,
  ownerDocument,
  frame,
  actions,
  size,
  ready,
}: {
  src: string;
  getImage: () => HTMLImageElement | null;
  ownerDocument: Document;
  frame: HTMLElement;
  actions: HTMLElement;
  size: { width: number; height: number };
  ready: boolean;
}) {
  const qr = usePreviewQr(src, getImage, ownerDocument);
  return (
    <>
      {createPortal(
        <>
          {qr.overlay(size.width, size.height)}
          {qr.busy}
        </>,
        frame,
      )}
      {createPortal(qr.controls(ready), actions)}
      {qr.panel}
    </>
  );
}
