import { QrCode } from 'lucide-react';
import type { MessageMediaTarget } from '../../../shared/message_media';
import { useRenderDocument } from '../lib/renderDocument';
import { MessageMenuButton } from './MessageMenuButton';
import { openQrResultModal } from './qrResultModal.shared';
import { useToastApi } from './Toast.shared';

export function ImageQrMenuAction({
  target,
  onClose,
}: {
  target: MessageMediaTarget;
  onClose?: () => void;
}) {
  const ownerDocument = useRenderDocument();
  const toast = useToastApi();
  if (target.kind !== 'pic' || !target.url) return null;

  const url = target.url;
  const run = async () => {
    onClose?.();
    try {
      const { scanImageQrCodes } = await import('../lib/qrImageScan');
      const result = await scanImageQrCodes({ src: url, ownerDocument });
      if (!result.codes.length) {
        toast.push({ tone: 'info', durationKind: 'success', title: '未识别到二维码' });
        return;
      }
      openQrResultModal({ codes: result.codes, ownerDocument });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '二维码识别失败',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <MessageMenuButton
      type="button"
      aria-label="识别二维码"
      title="识别图片中的二维码"
      onClick={() => void run()}
    >
      <QrCode size={18} strokeWidth={1.75} aria-hidden />
      <span>识别二维码</span>
    </MessageMenuButton>
  );
}
