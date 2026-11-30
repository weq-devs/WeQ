import { create } from 'zustand';

type WebConnection = {
  status: 'connecting' | 'connected' | 'reconnecting';
  connectedBefore: boolean;
  recovery: number;
  foregroundRevision: number;
  connected: () => void;
  disconnected: () => void;
  workspaceVerified: () => void;
  foregroundVerified: () => void;
};

export const useWebConnection = create<WebConnection>((set) => ({
  status: 'connecting',
  connectedBefore: false,
  recovery: 0,
  foregroundRevision: 0,
  connected: () =>
    set((state) => ({
      status: 'connected',
      connectedBefore: true,
      recovery:
        state.connectedBefore && state.status !== 'connected' ? state.recovery + 1 : state.recovery,
    })),
  workspaceVerified: () => set((state) => ({ recovery: state.recovery + 1 })),
  foregroundVerified: () => set((state) => ({ foregroundRevision: state.foregroundRevision + 1 })),
  disconnected: () =>
    set((state) => ({ status: state.connectedBefore ? 'reconnecting' : 'connecting' })),
}));
