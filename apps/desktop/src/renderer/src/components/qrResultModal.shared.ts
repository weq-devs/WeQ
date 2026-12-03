import { create } from 'zustand';
import type { DecodedQrCode } from '../../../shared/qr_decode';

export interface QrResultModalSession {
  id: number;
  codes: DecodedQrCode[];
  ownerDocument: Document;
}

const store = create<{ sessions: Map<Document, QrResultModalSession> }>(() => ({
  sessions: new Map(),
}));

let sequence = 0;

export const useQrResultModals = store;

export function openQrResultModal({
  codes,
  ownerDocument = document,
}: {
  codes: DecodedQrCode[];
  ownerDocument?: Document;
}) {
  const sessions = new Map(store.getState().sessions);
  sessions.set(ownerDocument, { id: ++sequence, codes, ownerDocument });
  store.setState({ sessions });
}

export function closeQrResultModal(ownerDocument: Document, id?: number) {
  const sessions = new Map(store.getState().sessions);
  const current = sessions.get(ownerDocument);
  if (!current || (id !== undefined && current.id !== id)) return;
  sessions.delete(ownerDocument);
  store.setState({ sessions });
}
