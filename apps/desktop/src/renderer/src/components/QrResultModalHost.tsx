import { createPortal } from 'react-dom';
import { RenderDocumentContext } from '../lib/renderDocument';
import { QrResultPanel } from './QrResultPanel';
import { closeQrResultModal, useQrResultModals } from './qrResultModal.shared';

export function QrResultModalHost() {
  const sessions = useQrResultModals((state) => state.sessions);
  if (sessions.size === 0) return null;
  return (
    <>
      {[...sessions.values()].map((session) =>
        createPortal(
          <RenderDocumentContext.Provider key={session.id} value={session.ownerDocument}>
            <QrResultPanel
              standalone
              codes={session.codes}
              onClose={() => closeQrResultModal(session.ownerDocument, session.id)}
            />
          </RenderDocumentContext.Provider>,
          session.ownerDocument.body,
        ),
      )}
    </>
  );
}
