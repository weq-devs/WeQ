import { isRemoteClient } from './remoteClient';
import { newRequestId } from './requestId';
import type { TaskArchiveBinding, TaskArchiveRef } from '../hooks/useTaskArchive';
import { client } from '../trpc/client';

export function downloadTaskFile(
  url: string,
  binding: TaskArchiveBinding,
  task?: TaskArchiveRef,
): Promise<unknown> {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  let delivery: Promise<unknown> = Promise.resolve();
  if (task) {
    const input = { ...binding, tasks: [task] };
    if (isRemoteClient()) {
      const download = new URL(url, window.location.href);
      const id = newRequestId();
      download.searchParams.set('weqTaskDownload', id);
      link.href = download.href;
      const cleanup = () => {
        clearTimeout(timeout);
        window.removeEventListener('weq-remote-task-download-saved', saved);
      };
      const saved = (event: Event) => {
        if ((event as CustomEvent<unknown>).detail !== id) return;
        cleanup();
        void delivery
          .then(() => client.taskArchive.change.mutate({ ...input, action: 'auto-delivery' }))
          .catch(() => undefined);
      };
      const timeout = setTimeout(cleanup, 60 * 60_000);
      window.addEventListener('weq-remote-task-download-saved', saved);
    }
    delivery = client.taskArchive.change.mutate({ ...input, action: 'deliver' });
  }
  document.body.append(link);
  link.click();
  link.remove();
  return delivery;
}
