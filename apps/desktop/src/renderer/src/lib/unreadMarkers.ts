import { preferenceValue, useClientPreferences, usePreferenceValue } from './clientPreferences';
import { AGGREGATE_BADGE_SETTINGS } from '@weq/service/client-preferences';
import { useShallow } from 'zustand/react/shallow';
import { useUpdateStore } from '../state/update';

export function useSoftwareUpdateBadge() {
  const enabled = usePreferenceValue('showSoftwareUpdateBadge');
  const available = useUpdateStore((state) => state.softwareAvailable);
  return enabled && available;
}

export function useEnhancementUpdateBadge() {
  const enabled = usePreferenceValue('showUpdateBadge');
  const packsAvailable = useUpdateStore((state) => state.packsAvailable);
  return enabled && packsAvailable;
}

export function useUnreadMarkers() {
  // 细粒度订阅：浅比较下只有这些徽标偏好本身变化才重渲染，不再订阅裸 tick。
  const aggregates = useClientPreferences(
    useShallow(() =>
      Object.fromEntries(
        AGGREGATE_BADGE_SETTINGS.map(([kind, key]) => [kind, preferenceValue(key)]),
      ),
    ),
  );
  const flags = useClientPreferences(
    useShallow(() => ({
      requests: preferenceValue('showContactRequestBadge'),
      contactNavigation:
        preferenceValue('showContactRequestBadge') && preferenceValue('showContactNavigationBadge'),
      running: preferenceValue('showTaskRunningBadge'),
      tasks: preferenceValue('showTaskResultBadge'),
      important: preferenceValue('showImportantMessageMarkers'),
    })),
  );
  return { ...flags, aggregates };
}
