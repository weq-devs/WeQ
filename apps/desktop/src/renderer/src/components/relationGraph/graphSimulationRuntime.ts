import {
  createGraphSimulation,
  GRAPH_REPULSION,
  type GraphPosition,
  type GraphSimulationGraph,
} from './graphLayout';
import { buildGroups } from './graphGroups';
import { createGraphRangeLinks } from './graphRangeLinks';
import type { GraphRangeInput } from './graphRangeLinks';
import {
  PACKED_LINK_EDGE_THRESHOLD,
  packedLinkForce,
  packLinkEdges,
  prepareLinkTraversal,
} from './graphLinkForce';
import { buildCompactPeopleGraph, packCompactPeopleLinks } from './graphTopology';
import type { GNode } from './types';
import {
  GRAPH_POSITION_STRIDE,
  type GraphSimulationCommand,
  type GraphSimulationEvent,
} from './graphSimulationProtocol';

export const GRAPH_SIMULATION_FRAME_MS = 1000 / 60;
export interface GraphSimulationClock {
  now: () => number;
  schedule: (callback: () => void, delay: number) => () => void;
}
const clock: GraphSimulationClock = {
  now: () => performance.now(),
  schedule(callback, delay) {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  },
};

/** 仅在 Worker 中运行；回收前不再发送坐标，繁忙时只保留最新状态。 */
export function createGraphSimulationRuntime(
  send: (event: GraphSimulationEvent, transfer: ArrayBuffer[]) => void,
  scheduler = clock,
) {
  let simulation: ReturnType<typeof createGraphSimulation> | undefined;
  let prepared: GraphSimulationGraph | undefined;
  let activeGraph: GraphSimulationGraph | undefined;
  let rangeLinks: ReturnType<typeof createGraphRangeLinks> | undefined;
  let rangeInput: GraphRangeInput | undefined;
  let rangeId: number | undefined;
  let nodes = new Map<string, GNode>();
  let buffer: ArrayBuffer | undefined;
  let revision = 0;
  let ended = false;
  let dirty = false;
  let cancelTick: (() => void) | undefined;
  let stepMs = 0;
  let pendingRepulsion: number | undefined;

  function onTick() {
    dirty = true;
    publish();
  }
  function onEnd() {
    ended = true;
    dirty = true;
    publish();
  }
  function enqueue(delay: number) {
    if (!cancelTick) cancelTick = scheduler.schedule(step, delay);
  }
  function step() {
    cancelTick = undefined;
    if (!simulation) return;
    if (pendingRepulsion !== undefined) {
      simulation.setRepulsion(pendingRepulsion);
      simulation.alpha(Math.max(simulation.alpha(), 0.3));
      pendingRepulsion = undefined;
    }
    const start = scheduler.now();
    simulation.tick();
    stepMs = scheduler.now() - start;
    onTick();
    if (simulation.alpha() < simulation.alphaMin()) onEnd();
    else enqueue(Math.max(0, GRAPH_SIMULATION_FRAME_MS - (scheduler.now() - start)));
  }

  function publish() {
    if (!simulation || !buffer || !dirty) return;
    const byteLength = simulation.nodes().length * GRAPH_POSITION_STRIDE * 8;
    if (buffer.byteLength !== byteLength) buffer = new ArrayBuffer(byteLength);
    const positions = new Float64Array(buffer);
    simulation.nodes().forEach((node, i) => {
      const offset = i * GRAPH_POSITION_STRIDE;
      positions[offset] = node.x;
      positions[offset + 1] = node.y;
      positions[offset + 2] = node.vx;
      positions[offset + 3] = node.vy;
    });
    const outgoing = buffer;
    buffer = undefined;
    dirty = false;
    const range = rangeId === undefined ? undefined : { id: rangeId, alpha: simulation.alpha() };
    send({ type: 'frame', buffer: outgoing, revision, ended, stepMs, range }, [outgoing]);
  }

  function init(
    graph: GraphSimulationGraph,
    previous: GraphPosition[],
    repulsion?: number,
    alpha?: number,
  ) {
    cancelTick?.();
    cancelTick = undefined;
    simulation?.stop();
    revision = 0;
    ended = false;
    pendingRepulsion = undefined;
    stepMs = 0;
    if (!Array.isArray(graph.edges)) prepareLinkTraversal(graph.edges, graph.nodes.length);
    simulation = createGraphSimulation(
      graph,
      previous,
      repulsion ?? GRAPH_REPULSION.defaultValue,
    ).stop();
    if (alpha !== undefined) simulation.alpha(alpha);
    activeGraph = graph;
    rangeLinks = undefined;
    rangeInput = undefined;
    rangeId = undefined;
    nodes = new Map(simulation.nodes().map((node) => [node.id, node]));
    buffer = new ArrayBuffer(simulation.nodes().length * GRAPH_POSITION_STRIDE * 8);
    simulation.on('tick', onTick);
    simulation.on('end', onEnd);
    dirty = true;
    publish();
    enqueue(GRAPH_SIMULATION_FRAME_MS);
  }

  function resizeRange(command: Extract<GraphSimulationCommand, { type: 'resize-range' }>) {
    if (!simulation) return;
    const current = simulation.nodes();
    const first = !rangeLinks;
    const next = first ? [current[current.length - 1]!, ...current.slice(0, -1)] : [...current];
    for (const added of command.added) {
      next.push(added);
      nodes.set(added.id, added);
    }
    if (next.length < command.count) throw new Error('群交集节点批次不完整');
    for (let i = command.count; i < next.length; i++) nodes.delete(next[i]!.id);
    next.length = command.count;
    if (!rangeLinks) {
      if (!activeGraph) throw new Error('缺少群交集布局');
      rangeLinks = createGraphRangeLinks(activeGraph, command.mode);
      activeGraph = undefined;
    }
    rangeInput = command.input ?? rangeInput;
    rangeLinks.setNodes(next, rangeInput);
    if (first) {
      simulation.force('link', packedLinkForce(rangeLinks.packed));
      simulation.setGroupMode(command.mode === 'groups');
    }
    simulation.nodes(next);
    rangeId = command.id;
    ended = false;
    simulation.alpha(Math.max(simulation.alpha(), 0.3));
    // 先按新节点和连线推进一步，再向画布发布，避免先显示未参与受力的节点。
    cancelTick?.();
    step();
  }

  return {
    receive(command: GraphSimulationCommand) {
      if (command.type === 'build') {
        const graph = buildCompactPeopleGraph(command.data, command.settings);
        prepared = {
          nodes: graph.nodes,
          communityCount: graph.communityCount,
          edges: packCompactPeopleLinks(graph),
        };
        send(
          { type: 'built', graph },
          Object.values(graph.topology).map((array) => array.buffer),
        );
      } else if (command.type === 'build-groups') {
        const graph = buildGroups(command.data, command.settings);
        prepared =
          graph.edges.length < PACKED_LINK_EDGE_THRESHOLD
            ? graph
            : { ...graph, edges: packLinkEdges(graph.nodes, graph.edges) };
        send({ type: 'built-groups', graph }, []);
      } else if (command.type === 'start-built') {
        if (!prepared) throw new Error('群友圈子尚未构建');
        const graph = prepared;
        prepared = undefined;
        init(graph, command.previous, command.repulsion, command.alpha);
      } else if (command.type === 'init-compact') {
        const { nodes, communityCount } = command.graph;
        init(
          { nodes, communityCount, edges: packCompactPeopleLinks(command.graph) },
          command.previous,
          command.repulsion,
          command.alpha,
        );
      } else if (command.type === 'init') {
        init(command.graph, command.previous, command.repulsion, command.alpha);
      } else if (command.type === 'resize-range') {
        resizeRange(command);
      } else if (command.type === 'recycle') {
        buffer = command.buffer;
        publish();
      } else if (command.type === 'set-repulsion') {
        if (!simulation) return;
        pendingRepulsion = command.value;
        revision = command.revision;
        ended = false;
        enqueue(0);
      } else {
        const node = nodes.get(command.id);
        if (!node || !simulation) return;
        revision = command.revision;
        ended = false;
        if (command.type === 'pin') {
          node.fx = command.x;
          node.fy = command.y;
          simulation.alphaTarget(0.3);
          enqueue(0);
        } else {
          // 最后一次指针移动可能尚未经历 tick，释放时保留最终固定位置。
          if (node.fx !== null) {
            node.x = node.fx;
            node.vx = 0;
          }
          if (node.fy !== null) {
            node.y = node.fy;
            node.vy = 0;
          }
          node.fx = null;
          node.fy = null;
          simulation.alphaTarget(0);
        }
        dirty = true;
      }
    },
    stop() {
      cancelTick?.();
      cancelTick = undefined;
      simulation?.stop();
      simulation = undefined;
      prepared = undefined;
      activeGraph = undefined;
      rangeLinks = undefined;
      rangeInput = undefined;
      nodes.clear();
      buffer = undefined;
    },
  };
}
