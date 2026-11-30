export type RemoteConnectionState = 'connected' | 'network' | 'connection';

declare global {
  interface Window {
    weqRemoteConnection?: { state: RemoteConnectionState; recovery?: number; foreground?: number };
  }
}

export function watchRemoteForeground(resume: (verified: boolean) => void) {
  let wasHidden = false;
  let delivered = 0;
  const check = () => {
    if (document.visibilityState === 'hidden') {
      wasHidden = true;
      return;
    }
    const snapshot = window.weqRemoteConnection;
    const shown = wasHidden;
    wasHidden = false;
    if (typeof snapshot?.foreground !== 'number') {
      if (shown) resume(false);
      return;
    }
    if (snapshot.state !== 'connected' || snapshot.foreground <= delivered) return;
    delivered = snapshot.foreground;
    resume(true);
  };
  document.addEventListener('visibilitychange', check);
  window.addEventListener('weq-remote-connection', check);
  check();
  return () => {
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('weq-remote-connection', check);
  };
}
