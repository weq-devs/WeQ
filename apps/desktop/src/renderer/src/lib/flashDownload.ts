import type { TaskArchiveRef } from '../hooks/useTaskArchive';
import { downloadTaskFile } from './taskDownload';
import { client } from '../trpc/client';

type DownloadInput = Parameters<typeof client.account.flashDownloadOutput.mutate>[0];

export async function downloadFlashToDevice(
  input: DownloadInput,
  isCurrent: () => boolean,
  task?: TaskArchiveRef,
): Promise<boolean> {
  const { url } = await client.account.flashDownloadOutput.mutate(input);
  if (!isCurrent()) return false;
  void downloadTaskFile(url, input, task).catch(() => undefined);
  return true;
}
