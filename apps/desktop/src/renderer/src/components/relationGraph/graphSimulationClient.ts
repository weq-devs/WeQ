import type { GroupGraphInput } from './graphGroups';
import type { GraphPosition } from './graphLayout';
import { PACKED_LINK_EDGE_THRESHOLD, packLinkEdges } from './graphLinkForce';
import {
  GRAPH_POSITION_STRIDE,
  type GraphSimulationCommand,
  type GraphSimulationEvent,
} from './graphSimulationProtocol';
import type { GraphRangeInput, GraphRangeMode } from './graphRangeLinks';
import type { PeopleGraphInput } from './graphPeople';
import type {
  BuiltGraph,
  CompactPeopleGraph,
  GNode,
  GraphSettings,
  RenderableGraph,
} from './types';

export interface GraphSimulationWorker {
  onmessage: ((event: MessageEvent<GraphSimulationEvent>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: (command: GraphSimulationCommand, transfer: ArrayBuffer[]) => void;
  terminate: () => void;
}

function createGraphWorker(): GraphSimulationWorker {
  return new Worker(new URL('./graphSimulation.worker.ts', import.meta.url), { type: 'module' });
}

export type TakeGraphWorker = () => GraphSimulationWorker | undefined;

export function buildPeopleGraphInWorker(
  data: PeopleGraphInput,
  settings: GraphSettings,
  onBuilt: (graph: CompactPeopleGraph, takeWorker: TakeGraphWorker) => void,
  onError: (message: string) => void,
  factory = createGraphWorker,
): () => void {
  return buildGraphInWorker(
    { type: 'build', data, settings },
    (event, takeWorker) => {
      if (event.type === 'built') onBuilt(event.graph, takeWorker);
    },
    onError,
    factory,
  );
}

export function buildGroupsInWorker(
  data: GroupGraphInput,
  settings: GraphSettings,
  onBuilt: (
    graph: BuiltGraph & { availableNodeCount: number },
    takeWorker: TakeGraphWorker,
  ) => void,
  onError: (message: string) => void,
): () => void {
  return buildGraphInWorker(
    { type: 'build-groups', data, settings },
    (event, takeWorker) => {
      if (event.type === 'built-groups') onBuilt(event.graph, takeWorker);
    },
    onError,
    createGraphWorker,
  );
}

/** 构图结果交给画布后，同一 Worker 接着布局。切换设置时可取消未交接的工作。 */
function buildGraphInWorker(
  command: Extract<GraphSimulationCommand, { type: 'build' | 'build-groups' }>,
  onBuilt: (
    event: Extract<GraphSimulationEvent, { type: 'built' | 'built-groups' }>,
    takeWorker: TakeGraphWorker,
  ) => void,
  onError: (message: string) => void,
  factory: () => GraphSimulationWorker,
): () => void {
  let worker: GraphSimulationWorker | undefined;
  function takeWorker() {
    const current = worker;
    worker = undefined;
    if (current) {
      current.onmessage = null;
      current.onerror = null;
      current.onmessageerror = null;
    }
    return current;
  }
  const cancel = () => takeWorker()?.terminate();
  const fail = (message: string) => {
    cancel();
    onError(message);
  };
  try {
    worker = factory();
    worker.onmessage = ({ data: event }) => {
      if (!worker) return;
      if (event.type === 'error') fail(event.message);
      if (event.type === 'built' || event.type === 'built-groups') onBuilt(event, takeWorker);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail(event.message || '群交集生成失败');
    };
    worker.onmessageerror = () => fail('群交集数据读取失败');
    worker.postMessage(command, []);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  return cancel;
}

export function createGraphSimulationClient(
  graph: RenderableGraph,
  previous: GraphPosition[],
  onFrame: (ended: boolean) => void,
  onError: (message: string) => void,
  factory = createGraphWorker,
  takeWorker?: TakeGraphWorker,
  repulsion?: number,
  onRangeFrame?: (nodes: GNode[], alpha: number) => void,
  alpha?: number,
) {
  let worker: GraphSimulationWorker | undefined;
  let stopped = false;
  let ready = false;
  let revision = 0;
  let range: { id: number; nodes: GNode[] } | undefined;
  let sentRangeInput = false;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const releasedAt = new Map<string, number>();

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const node of range?.nodes ?? graph.nodes) {
      node.fx = null;
      node.fy = null;
    }
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
  function fail(message: string) {
    if (stopped) return;
    stop();
    onError(message);
  }
  function send(command: GraphSimulationCommand, transfer?: ArrayBuffer[]) {
    if (stopped) return;
    try {
      worker?.postMessage(command, transfer ?? []);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  try {
    const prepared = takeWorker?.();
    worker = prepared ?? factory();
    worker.onmessage = ({ data }) => {
      if (stopped) return;
      if (data.type === 'error') {
        fail(data.message);
        return;
      }
      if (data.type !== 'frame') return;
      if (data.range?.id !== range?.id) {
        send({ type: 'recycle', buffer: data.buffer }, [data.buffer]);
        return;
      }
      const active = range?.nodes ?? graph.nodes;
      if (data.buffer.byteLength !== active.length * GRAPH_POSITION_STRIDE * 8) {
        fail('布局坐标数量不匹配');
        return;
      }
      const positions = new Float64Array(data.buffer);
      active.forEach((node, i) => {
        // 释放前的拖动帧不回写该节点；其他节点继续运动，不因输入较快而整图停帧。
        const release = releasedAt.get(node.id);
        if (release !== undefined && data.revision < release) return;
        releasedAt.delete(node.id);
        const offset = i * GRAPH_POSITION_STRIDE;
        node.x = node.fx ?? positions[offset]!;
        node.y = node.fy ?? positions[offset + 1]!;
        node.vx = positions[offset + 2]!;
        node.vy = positions[offset + 3]!;
      });
      ready = true;
      if (data.range) onRangeFrame?.(active, data.range.alpha);
      else onFrame(data.ended && data.revision === revision);
      send({ type: 'recycle', buffer: data.buffer }, [data.buffer]);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail(event.message || '布局线程启动失败');
    };
    worker.onmessageerror = () => fail('布局线程消息读取失败');
    if (prepared) send({ type: 'start-built', previous, repulsion, alpha });
    else if ('topology' in graph) {
      const { endpoints, weights, offsets } = graph.topology;
      // 重新进入已缓存的图时，渲染继续持有缓冲，只复制布局需要的端点、权重和度数。
      send({
        type: 'init-compact',
        graph: { ...graph, topology: { endpoints, weights, offsets } },
        previous,
        repulsion,
        alpha,
      });
    } else if (graph.edges.length >= PACKED_LINK_EDGE_THRESHOLD) {
      // 只转移模拟所需的数据；渲染仍持有原始图和完整边集。
      const edges = packLinkEdges(graph.nodes, graph.edges);
      send(
        {
          type: 'init',
          graph: { nodes: graph.nodes, edges, communityCount: graph.communityCount },
          previous,
          repulsion,
          alpha,
        },
        Object.values(edges).map((array) => array.buffer),
      );
    } else send({ type: 'init', graph, previous, repulsion, alpha });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  return {
    nodes: () => (ready ? graph.nodes : []),
    resizeRange(next: GNode[], mode: GraphRangeMode, getInput: () => GraphRangeInput) {
      if (stopped) return false;
      const previousCount = range?.nodes.length ?? graph.nodes.length;
      const id = (range?.id ?? 0) + 1;
      const input = !sentRangeInput && next.length > graph.nodes.length ? getInput() : undefined;
      sentRangeInput ||= Boolean(input);
      range = { id, nodes: next };
      send({
        type: 'resize-range',
        id,
        count: next.length,
        mode,
        added: next.slice(previousCount),
        input,
      });
      return !stopped;
    },
    setRepulsion(value: number) {
      send({ type: 'set-repulsion', value, revision: ++revision });
    },
    pin(id: string, x: number, y: number) {
      const node = range ? range.nodes.find((node) => node.id === id) : nodes.get(id);
      if (!node || stopped) return;
      node.fx = x;
      node.fy = y;
      node.x = x;
      node.y = y;
      send({ type: 'pin', id, x, y, revision: ++revision });
    },
    release(id: string) {
      const node = range ? range.nodes.find((node) => node.id === id) : nodes.get(id);
      if (!node || stopped) return;
      node.fx = null;
      node.fy = null;
      releasedAt.set(id, ++revision);
      send({ type: 'release', id, revision });
    },
    stop,
  };
}
