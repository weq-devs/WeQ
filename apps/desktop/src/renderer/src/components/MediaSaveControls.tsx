import { AlertCircle, Check, Download, Play, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import type { ExportMessageSource } from '@weq/service';
import type { MediaSaveSource } from '../../../shared/media_save';
import { IS_WEB } from '../lib/target.shared';
import { RenderDocumentContext, useRenderDocument } from '../lib/renderDocument';
import '../styles/media-save.css';
import { useMediaSave } from './MediaSaveControls.shared';
import { mediaTransferTarget } from '../../../shared/transfer_progress';
import { useTransferProgress } from '../lib/transferActivity';
import { TransferRing } from './TransferRing';
import { ToolbarLabel } from './CompactToolbar';

type MediaSaveOptions = {
  className: string;
  label?: string;
  iconOnly?: boolean;
  statusTarget?: HTMLElement | null;
  existingSaved?: { open: () => void | Promise<void> };
};

export function MediaSaveControls({
  save,
  source,
  className,
  label = '保存媒体',
  iconOnly = false,
  statusTarget,
  existingSaved,
}: MediaSaveOptions & {
  save: ReturnType<typeof useMediaSave>;
  source: MediaSaveSource;
}) {
  const transfer = useTransferProgress(mediaTransferTarget(source));
  const working = save.isBusy(source);
  const record = save.recordFor?.(source);
  const paused = !working && record?.status === 'paused';
  const saved =
    !working &&
    (record?.status === 'saved' ||
      record?.status === 'downloaded' ||
      (!IS_WEB && Boolean(existingSaved)));
  const progress =
    saved || paused
      ? undefined
      : (transfer ?? (working ? { phase: 'preparing' as const } : undefined));
  const progressStatus = progress ? (
    <span className={statusTarget ? 'weq-transfer-control' : `${className} weq-transfer-control`}>
      <TransferRing progress={progress} size={19} />
      {iconOnly ? null : <span>{IS_WEB ? '下载' : '保存'}</span>}
    </span>
  ) : null;
  const errorStatus =
    record?.status === 'failed' ? (
      <span
        className="weq-media-save-error"
        role="status"
        title={record.error}
        aria-label={`保存失败：${record.error ?? '请重试'}`}
      >
        <AlertCircle size={15} aria-hidden />
        {!iconOnly && record.error}
      </span>
    ) : null;
  return (
    <div
      className="weq-save-action-group weq-media-save-controls"
      data-toolbar-group=""
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {saved ? (
        <button
          type="button"
          className={className}
          title={IS_WEB ? '下载到此设备' : '打开已保存文件'}
          aria-label={IS_WEB ? '下载到此设备' : '打开已保存文件'}
          onClick={() => void (record ? save.control(source, 'open') : existingSaved?.open())}
        >
          {IS_WEB ? <Download size={15} /> : <Check size={15} />}
          {iconOnly ? null : <ToolbarLabel>{IS_WEB ? '再次下载' : '打开已保存文件'}</ToolbarLabel>}
        </button>
      ) : paused ? (
        <button
          type="button"
          className={className}
          disabled={working}
          title={record.error ?? '继续下载'}
          aria-label="继续下载"
          onClick={() => void save.control(source, 'resume')}
        >
          <Play size={15} />
          {iconOnly ? null : <ToolbarLabel>继续下载</ToolbarLabel>}
        </button>
      ) : progress ? (
        statusTarget ? (
          createPortal(progressStatus, statusTarget)
        ) : (
          progressStatus
        )
      ) : (
        <button
          type="button"
          className={className}
          title="另存为"
          aria-label={label}
          disabled={save.disabled}
          onClick={() => void save.run(source)}
        >
          <Download size={15} />
          {iconOnly ? null : <ToolbarLabel>另存为</ToolbarLabel>}
        </button>
      )}
      {saved && !IS_WEB && (
        <button
          type="button"
          className={className}
          title={label}
          aria-label={label}
          disabled={save.disabled}
          onClick={() => void save.run(source)}
        >
          <Download size={15} aria-hidden />
          {iconOnly ? null : <ToolbarLabel>再次保存</ToolbarLabel>}
        </button>
      )}
      {statusTarget ? createPortal(errorStatus, statusTarget) : errorStatus}
      {(((save.downloading || save.foreground) && working) || paused) && (
        <button
          type="button"
          className={className}
          title="停止本次下载"
          aria-label="停止本次下载"
          onClick={() => void save.cancel(source)}
        >
          <X size={15} />
        </button>
      )}
    </div>
  );
}
function SourceSave({
  source,
  messageSource,
  ...props
}: MediaSaveOptions & {
  source: MediaSaveSource;
  messageSource?: ExportMessageSource;
}) {
  const save = useMediaSave({ foreground: true, messageSource });
  return <MediaSaveControls {...props} source={source} save={save} />;
}
export function MediaSourceSave({
  ownerDocument,
  ...props
}: MediaSaveOptions & {
  source: MediaSaveSource;
  ownerDocument?: Document;
  messageSource?: ExportMessageSource;
}) {
  const currentDocument = useRenderDocument();
  return (
    <RenderDocumentContext.Provider value={ownerDocument ?? currentDocument}>
      <SourceSave {...props} />
    </RenderDocumentContext.Provider>
  );
}
