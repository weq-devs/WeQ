import { useEffect } from 'react';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';

export function useRelationGraphData(
  binding: { expectedAccountUin: string; expectedAccountConfigId: string },
  ready: boolean,
  entered: boolean,
) {
  const pageActive = useTabActive();
  const active = ready && pageActive;
  const summary = trpc.account.getRelationGraphSummary.useQuery(binding, {
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnReconnect: 'always',
    refetchOnWindowFocus: false,
  });
  const revision = summary.data?.revision;
  const details = trpc.account.getRelationGraph.useQuery(
    { ...binding, revision },
    {
      enabled: active && entered && Boolean(revision) && !summary.isFetching,
      staleTime: Infinity,
      cacheTime: 5 * 60_000,
      refetchOnWindowFocus: false,
    },
  );
  const { refetch: refetchSummary } = summary;
  const expired = details.data === null;
  useEffect(() => {
    if (active && entered && expired) void refetchSummary();
  }, [active, entered, expired, revision, refetchSummary]);

  const retry = () =>
    expired || summary.isError || !revision ? refetchSummary() : details.refetch();
  return {
    stats: summary.data,
    scanning: summary.isLoading,
    data: details.data ?? undefined,
    loading:
      !details.data && !summary.isError && (summary.isLoading || details.isLoading || expired),
    retry,
  };
}
