import { PenLine } from 'lucide-react';
import type { ReactNode } from 'react';

export function ConversationRowContent({
  title,
  time,
  preview,
  hasDraft,
  status,
}: {
  title: ReactNode;
  time: ReactNode;
  preview: ReactNode;
  hasDraft: boolean;
  status: ReactNode;
}) {
  const twoLines = preview != null;

  return (
    <span className="row-main weq-conversation-row-content">
      <span className="weq-conversation-row-line">
        <strong>{title}</strong>
        <span className="row-meta">
          {twoLines ? null : status}
          <span className="row-time-line">{time}</span>
        </span>
      </span>
      {twoLines ? (
        <span className="weq-conversation-row-line">
          <span className={hasDraft ? 'row-preview-line row-draft' : 'row-preview-line'}>
            {hasDraft ? <PenLine size={15} role="img" aria-label="有草稿" /> : null}
            {preview}
          </span>
          {status}
        </span>
      ) : null}
    </span>
  );
}
