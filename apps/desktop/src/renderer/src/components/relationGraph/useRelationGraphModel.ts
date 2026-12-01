import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PageDataCache } from '../../lib/pageDataCache';
import type { GraphCanvasLayout } from './GraphCanvas';
import { buildGraph, buildOverlapModel } from './graphModel';
import {
  buildGroupsInWorker,
  buildPeopleGraphInWorker,
  type TakeGraphWorker,
} from './graphSimulationClient';
import { COMPACT_PEOPLE_NODE_THRESHOLD } from './graphTopology';
import type { GraphSettings, RelationGraphData, RenderableGraph } from './types';

interface RelationGraphModel {
  key: string;
  graph: (RenderableGraph & { availableNodeCount: number }) | null;
  overlap: ReturnType<typeof buildOverlapModel> | null;
  layout: GraphCanvasLayout;
  takeWorker?: TakeGraphWorker;
  deferredAvatars?: boolean;
}
type ModelScope = PageDataCache | undefined;

const BACKGROUND_GROUP_COUNT = 200;
const BACKGROUND_GROUP_MEMBER_COUNT = 10_000;

// 每个账号及数据源的工作区各保留最近一次已完成的图和布局。
const recentModel = new WeakMap<PageDataCache, RelationGraphModel>();

export function useRelationGraphModel(
  data: RelationGraphData | undefined,
  settings: GraphSettings,
  scope: ModelScope,
) {
  const request = useMemo(() => {
    if (!data) return null;
    const key = JSON.stringify([
      data.selfUin,
      data.revision ?? data.builtAt,
      { ...settings, showAvatars: undefined, showValues: undefined },
    ]);
    const background =
      settings.mode === 'people'
        ? Math.min(settings.nodeLimit, data.nodes.length) >= COMPACT_PEOPLE_NODE_THRESHOLD
        : settings.mode === 'groups' &&
          (Math.min(settings.nodeLimit, data.groups.length) >= BACKGROUND_GROUP_COUNT ||
            (settings.nodeLimit > 1 && data.nodes.length >= BACKGROUND_GROUP_MEMBER_COUNT));
    return { data, settings, scope, key, background };
  }, [data, settings, scope]);

  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    attempt: number;
    model?: RelationGraphModel;
    error?: string;
  }>();
  const last = useRef<
    | {
        scope: ModelScope;
        data: RelationGraphData;
        mode: GraphSettings['mode'];
        model: RelationGraphModel;
      }
    | undefined
  >(undefined);

  const localModel = useMemo(() => {
    if (!request) return null;
    const cached = request.scope && recentModel.get(request.scope);
    if (cached?.key === request.key) return cached;
    if (request.background) return null;
    const overlap = request.settings.mode === 'chord' || request.settings.mode === 'matrix';
    return {
      key: request.key,
      graph: overlap ? null : buildGraph(request.data, request.settings),
      overlap: overlap ? buildOverlapModel(request.data, request.settings) : null,
      layout: { positioned: false, settled: false },
    } satisfies RelationGraphModel;
  }, [request]);

  const current = result?.request === request && result?.attempt === attempt ? result : undefined;
  const completed = current?.model ?? localModel;
  const preparing = Boolean(request?.background && !completed && !current?.error);
  const previous = last.current;
  const keepPrevious =
    preparing &&
    previous !== undefined &&
    previous.mode === request?.settings.mode &&
    previous.scope === scope &&
    (previous.data === data || (scope && previous.data.selfUin === data?.selfUin));

  useLayoutEffect(() => {
    if (!request || !completed) return;
    last.current = { scope, data: request.data, mode: request.settings.mode, model: completed };
    if (scope && recentModel.get(scope)?.key !== completed.key) {
      // 缓存数据与布局，Worker 的生命周期仍由画布负责。
      const { takeWorker: _takeWorker, ...cache } = completed;
      recentModel.set(scope, cache);
    }
  }, [request, completed, scope]);

  useEffect(() => {
    setResult((previous) =>
      previous?.request === request && previous.attempt === attempt ? previous : undefined,
    );
    if (!request || last.current?.scope !== scope) last.current = undefined;
    if (
      !request?.background ||
      (request.scope && recentModel.get(request.scope)?.key === request.key)
    )
      return;
    const { data, settings, key } = request;
    const built = (graph: NonNullable<RelationGraphModel['graph']>, takeWorker: TakeGraphWorker) =>
      setResult({
        request,
        attempt,
        model: {
          key,
          graph,
          overlap: null,
          layout: { positioned: false, settled: false },
          takeWorker,
          deferredAvatars: settings.mode === 'groups',
        },
      });
    const fail = (error: string) => setResult({ request, attempt, error });
    return settings.mode === 'groups'
      ? buildGroupsInWorker(
          {
            selfUin: data.selfUin,
            groups: data.groups,
            nodes: data.nodes.map(({ groupCodes }) => ({ groupCodes })),
          },
          settings,
          built,
          fail,
        )
      : buildPeopleGraphInWorker(
          { selfUin: data.selfUin, nodes: data.nodes },
          settings,
          built,
          fail,
        );
  }, [request, attempt, scope]);

  return {
    model: completed ?? (keepPrevious ? previous.model : null),
    preparing,
    error: current?.error,
    retry: () => setAttempt((value) => value + 1),
  };
}
