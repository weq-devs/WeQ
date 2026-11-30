import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PageDataCache } from '../../lib/pageDataCache';
import type { GraphCanvasLayout } from './GraphCanvas';
import { buildGraph, buildOverlapModel } from './graphModel';
import { buildPeopleGraphInWorker, type TakeGraphWorker } from './graphSimulationClient';
import { COMPACT_PEOPLE_NODE_THRESHOLD } from './graphTopology';
import type { GraphSettings, RelationGraphData, RenderableGraph } from './types';

interface RelationGraphModel {
  key: string;
  graph: (RenderableGraph & { availableNodeCount: number }) | null;
  overlap: ReturnType<typeof buildOverlapModel> | null;
  layout: GraphCanvasLayout;
  takeWorker?: TakeGraphWorker;
}
type ModelScope = PageDataCache | undefined;

// 每个账号及数据源的工作区各保留最近一次已完成的图和视角。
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
      data.builtAt,
      { ...settings, showAvatars: undefined, showValues: undefined },
    ]);
    const background =
      settings.mode === 'people' &&
      Math.min(settings.nodeLimit, data.nodes.length) >= COMPACT_PEOPLE_NODE_THRESHOLD;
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
    previous?.mode === 'people' &&
    previous.scope === scope &&
    (previous.data === data || (scope && previous.data.selfUin === data?.selfUin));

  useLayoutEffect(() => {
    if (!request || !completed) return;
    last.current = { scope, data: request.data, mode: request.settings.mode, model: completed };
    if (scope && recentModel.get(scope)?.key !== completed.key) {
      // 缓存数据与视角，Worker 的生命周期仍由画布负责。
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
    return buildPeopleGraphInWorker(
      { selfUin: data.selfUin, nodes: data.nodes },
      settings,
      (graph, takeWorker) =>
        setResult({
          request,
          attempt,
          model: {
            key,
            graph,
            overlap: null,
            layout: { positioned: false, settled: false },
            takeWorker,
          },
        }),
      (error) => setResult({ request, attempt, error }),
    );
  }, [request, attempt, scope]);

  return {
    model: completed ?? (keepPrevious ? previous.model : null),
    preparing,
    error: current?.error,
    retry: () => setAttempt((value) => value + 1),
  };
}
