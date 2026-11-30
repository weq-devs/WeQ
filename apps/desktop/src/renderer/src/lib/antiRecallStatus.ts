import type { AntiRecallStatus } from '@weq/service';
import { trpc } from '../trpc/client';
import { useAppLock } from '../state/lock';
import { useViewState } from '../state/view';

const TRIGGER_NOTICE_INTERVAL_MS = 60_000;

export function useAntiRecallTriggerNotice() {
  const opened = useViewState((state) => Boolean(state.openedUin));
  const locked = useAppLock((state) => state.locked);
  const enabled = opened && !locked;
  const query = trpc.account.antiRecall.getTriggerNotice.useQuery(undefined, {
    enabled,
    staleTime: TRIGGER_NOTICE_INTERVAL_MS,
    refetchInterval: TRIGGER_NOTICE_INTERVAL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
  return enabled ? query.data : null;
}

function tracksRuntime(status?: AntiRecallStatus) {
  return Boolean(
    status?.applying || status?.restartSuggested || (status?.enabled && status.method === 'proxy'),
  );
}

export function useAntiRecallRuntime(
  scope: 'settings' | 'account',
  status: AntiRecallStatus | undefined,
  active: boolean,
) {
  const utils = trpc.useUtils();
  trpc.settings.antiRecall.getStatus.useQuery(
    { runtimeOnly: true },
    {
      enabled: active && tracksRuntime(status),
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      refetchInterval: (runtime) => (active && tracksRuntime(runtime ?? status) ? 3000 : false),
      onSuccess: (runtime) => {
        utils[scope].antiRecall.getStatus.setData(undefined, (status) => {
          if (
            !status ||
            (status.settingsRevision ?? 0) > (runtime.settingsRevision ?? 0) ||
            (status.triggerRevision ?? 0) > (runtime.triggerRevision ?? 0) ||
            status.enabled !== runtime.enabled ||
            status.method !== runtime.method ||
            status.mode !== runtime.mode ||
            status.targets.length !== runtime.targets.length ||
            status.targets.some(
              (target, i) =>
                target.id !== runtime.targets[i]?.id || target.kind !== runtime.targets[i]?.kind,
            )
          )
            return status;
          return {
            ...runtime,
            notifyEnabled: status.notifyEnabled,
            notifyTargets: status.notifyTargets,
          };
        });
      },
    },
  );
}
