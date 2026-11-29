import { useEffect } from 'react';
import { client } from '../trpc/client';
import type { TaskArchiveBinding, TaskArchiveRef } from './useTaskArchive';
import { taskNotificationForeground } from '../lib/taskNotificationPresentation';
import { useWorkspaceMenu } from '../state/workspaceMenu';

export async function acknowledgeVisibleTaskResult(
  binding: TaskArchiveBinding,
  task: TaskArchiveRef,
  owner = document,
) {
  if (!taskNotificationForeground(owner)) return false;
  const result = await client.taskArchive.change.mutate({
    ...binding,
    action: 'auto',
    tasks: [task],
  });
  if (result.changed)
    useWorkspaceMenu
      .getState()
      .readTask(
        JSON.stringify([binding.expectedAccountUin, binding.expectedAccountConfigId]),
        task.id,
        task.result,
      );
  return Boolean(result.changed);
}

export function useObservedTaskResult(
  binding: TaskArchiveBinding | null | undefined,
  task: Pick<TaskArchiveRef, 'id' | 'result'> | undefined,
  visible: boolean,
) {
  const { expectedAccountUin, expectedAccountConfigId } = binding ?? {};
  const { id, result } = task ?? {};
  useEffect(() => {
    if (!visible || !expectedAccountUin || !expectedAccountConfigId || !id || !result) return;
    let pending = false;
    const see = () => {
      if (pending || !taskNotificationForeground()) return;
      pending = true;
      void acknowledgeVisibleTaskResult(
        { expectedAccountUin, expectedAccountConfigId },
        { id, result },
      ).catch(() => {
        pending = false;
      });
    };
    see();
    window.addEventListener('focus', see);
    document.addEventListener('visibilitychange', see);
    return () => {
      window.removeEventListener('focus', see);
      document.removeEventListener('visibilitychange', see);
    };
  }, [visible, expectedAccountUin, expectedAccountConfigId, id, result]);
}
