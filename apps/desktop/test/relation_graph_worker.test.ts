// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PACKED_LINK_EDGE_THRESHOLD } from '../src/renderer/src/components/relationGraph/graphLinkForce';
import { buildGraph } from '../src/renderer/src/components/relationGraph/graphModel';
import {
  createGraphRangeLinks,
  type GraphRangeInput,
} from '../src/renderer/src/components/relationGraph/graphRangeLinks';
import { createGraphSimulation } from '../src/renderer/src/components/relationGraph/graphLayout';
import {
  buildPeopleGraphInWorker,
  createGraphSimulationClient,
  type GraphSimulationWorker,
} from '../src/renderer/src/components/relationGraph/graphSimulationClient';
import {
  GRAPH_POSITION_STRIDE,
  type GraphSimulationCommand,
  type GraphSimulationEvent,
} from '../src/renderer/src/components/relationGraph/graphSimulationProtocol';
import {
  createGraphSimulationRuntime,
  GRAPH_SIMULATION_FRAME_MS,
} from '../src/renderer/src/components/relationGraph/graphSimulationRuntime';
import type {
  BuiltGraph,
  CompactPeopleGraph,
  GraphSettings,
} from '../src/renderer/src/components/relationGraph/types';

vi.mock('../src/renderer/src/components/relationGraph/graphLayout', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../src/renderer/src/components/relationGraph/graphLayout')
    >();
  return {
    ...actual,
    createGraphSimulation: vi.fn((...args: Parameters<typeof actual.createGraphSimulation>) => {
      const sim = actual.createGraphSimulation(...args).stop();
      vi.spyOn(sim, 'restart').mockReturnValue(sim);
      return sim;
    }),
  };
});

function fixture(): BuiltGraph {
  return {
    nodes: Array.from({ length: 5 }, (_, i) => ({
      id: `node-${i}`,
      kind: 'person',
      label: `成员 ${i}`,
      avatarUrl: null,
      community: i % 2,
      weight: 1,
      radius: 14,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: null,
      fy: null,
    })),
    edges: [
      { source: 'node-0', target: 'node-1', weight: 2, dist: 100 },
      { source: 'node-1', target: 'node-2', weight: 3, dist: 80, strength: 0.18 },
    ],
    communityCount: 2,
  };
}
const simulation = () => vi.mocked(createGraphSimulation).mock.results.at(-1)!.value;
function advance(ticks: number) {
  const sim = simulation();
  sim.tick(ticks);
  sim.on('tick')!.call(sim);
}
const coordinates = (graph: BuiltGraph) =>
  graph.nodes.flatMap((node) => [node.x, node.y, node.vx, node.vy]);

class WorkerStub implements GraphSimulationWorker {
  onmessage: GraphSimulationWorker['onmessage'] = null;
  onerror: GraphSimulationWorker['onerror'] = null;
  onmessageerror: GraphSimulationWorker['onmessageerror'] = null;
  commands: GraphSimulationCommand[] = [];
  terminate = vi.fn();
  postMessage(command: GraphSimulationCommand, transfer: ArrayBuffer[] = []) {
    this.commands.push(structuredClone(command, { transfer }));
  }
  emit(event: GraphSimulationEvent) {
    this.onmessage?.({ data: event } as MessageEvent<GraphSimulationEvent>);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('群交集 Worker 物理核心', () => {
  it('初始占位、位置继承及完整边集的轨迹与原模拟一致', () => {
    const graph = fixture();
    const previous = [{ id: 'node-0', x: 350, y: -120, vx: 2, vy: -1 }];
    const events: GraphSimulationEvent[] = [];
    const runtime = createGraphSimulationRuntime((event, transfer) => {
      events.push(structuredClone(event, { transfer }));
    });
    runtime.receive({ type: 'init', graph, previous });
    const workerSim = simulation();
    const initial = events.shift()!;
    expect(initial.type).toBe('frame');
    if (initial.type !== 'frame') throw new Error('缺少初始帧');
    expect([...new Float64Array(initial.buffer)]).toEqual(coordinates(graph));
    expect(graph.nodes[0]).toMatchObject(previous[0]);
    workerSim.tick(80);
    workerSim.on('tick')!.call(workerSim);
    expect(events).toHaveLength(0);
    runtime.receive({ type: 'recycle', buffer: initial.buffer });
    const frame = events.shift()!;
    if (frame.type !== 'frame') throw new Error('缺少坐标帧');
    const reference = fixture();
    createGraphSimulation(reference, previous).tick(80);
    expect([...new Float64Array(frame.buffer)]).toEqual(coordinates(reference));
    expect(graph.edges).toHaveLength(reference.edges.length);
    runtime.stop();
  });

  it('慢消费不堆帧，回收后补最新坐标及最终结束状态', () => {
    const frames: GraphSimulationEvent[] = [];
    const runtime = createGraphSimulationRuntime((event) => frames.push(event));
    const graph = fixture();
    runtime.receive({ type: 'init', graph, previous: [] });
    for (let i = 0; i < 10; i++) advance(1);
    const sim = simulation();
    sim.on('end')!.call(sim);
    expect(frames).toHaveLength(1);
    const initial = frames[0];
    if (initial.type !== 'frame') throw new Error('缺少初始帧');
    runtime.receive({ type: 'recycle', buffer: initial.buffer });
    expect(frames).toHaveLength(2);
    const final = frames[1];
    expect(final).toMatchObject({ type: 'frame', ended: true });
    if (final.type !== 'frame') throw new Error('缺少结束帧');
    expect([...new Float64Array(final.buffer)]).toEqual(coordinates(graph));
    runtime.receive({ type: 'recycle', buffer: final.buffer });
    expect(frames).toHaveLength(2);
    runtime.stop();
  });

  it('斥力调整唤醒已停止的布局，并在下一帧使用最新数值', () => {
    let tick: (() => void) | undefined;
    const frames: GraphSimulationEvent[] = [];
    const runtime = createGraphSimulationRuntime((event) => frames.push(event), {
      now: () => 0,
      schedule(callback) {
        tick = callback;
        return () => {};
      },
    });
    runtime.receive({ type: 'init', graph: fixture(), previous: [] });
    const sim = simulation();
    sim.alpha(0);
    tick!();
    const initial = frames[0];
    if (initial?.type !== 'frame') throw new Error('缺少初始帧');
    runtime.receive({ type: 'recycle', buffer: initial.buffer });
    const settled = frames[1];
    expect(settled).toMatchObject({ type: 'frame', ended: true });
    if (settled?.type !== 'frame') throw new Error('缺少结束帧');
    const before = coordinates({ nodes: sim.nodes(), edges: [], communityCount: 0 });
    const setRepulsion = vi.spyOn(sim, 'setRepulsion');
    runtime.receive({ type: 'set-repulsion', value: 25, revision: 1 });
    runtime.receive({ type: 'set-repulsion', value: 250, revision: 2 });
    runtime.receive({ type: 'recycle', buffer: settled.buffer });
    tick!();
    expect(setRepulsion.mock.calls).toEqual([[250]]);
    expect(createGraphSimulation).toHaveBeenCalledOnce();
    const updated = frames[2];
    expect(updated).toMatchObject({ type: 'frame', ended: false, revision: 2 });
    if (updated?.type !== 'frame') throw new Error('缺少更新后的坐标帧');
    expect([...new Float64Array(updated.buffer)]).not.toEqual(before);
    runtime.stop();
  });

  it('按原参数加热拖动与释放，并把命令版本带回坐标帧', () => {
    const frames: GraphSimulationEvent[] = [];
    const runtime = createGraphSimulationRuntime((event) => frames.push(event));
    const graph = fixture();
    runtime.receive({ type: 'init', graph, previous: [] });
    const initial = frames[0];
    if (initial.type !== 'frame') throw new Error('缺少初始帧');
    runtime.receive({ type: 'pin', id: 'node-0', x: 120, y: 80, revision: 1 });
    expect(simulation().alphaTarget()).toBe(0.3);
    expect(simulation().restart).not.toHaveBeenCalled();
    advance(1);
    runtime.receive({ type: 'recycle', buffer: initial.buffer });
    expect(frames[1]).toMatchObject({ type: 'frame', revision: 1, ended: false });
    expect(graph.nodes[0]).toMatchObject({ x: 120, y: 80, fx: 120, fy: 80 });
    runtime.receive({ type: 'release', id: 'node-0', revision: 2 });
    expect(simulation().alphaTarget()).toBe(0);
    expect(graph.nodes[0]).toMatchObject({ fx: null, fy: null });
    const stop = vi.spyOn(simulation(), 'stop');
    runtime.stop();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('指针移动后未发生 tick 就释放，最终位置也不回跳', () => {
    const graph = fixture();
    const runtime = createGraphSimulationRuntime(() => {});
    runtime.receive({ type: 'init', graph, previous: [] });
    runtime.receive({ type: 'pin', id: 'node-0', x: 120, y: 80, revision: 1 });
    runtime.receive({ type: 'release', id: 'node-0', revision: 2 });
    expect(graph.nodes[0]).toMatchObject({ x: 120, y: 80, vx: 0, vy: 0, fx: null, fy: null });
    runtime.stop();
  });

  it.each(['people', 'groups'] as const)('拖动中同步更新 %s 的力学节点和精确弹簧', (mode) => {
    const data = {
      selfUin: '',
      scannedGroups: 3,
      builtAt: 0,
      nodes: ['a', 'b', 'c'].map((uid, index) => ({
        uid,
        uin: '',
        nick: uid,
        card: '',
        groupCount: index < 2 ? 2 : 1,
        groupCodes: index < 2 ? ['g0', 'g1'] : ['g2'],
        intimacy: 0,
        isFriend: false,
      })),
      groups: [2, 2, 1].map((sharedCount, index) => ({
        code: `g${index}`,
        name: `群 ${index}`,
        memberCount: sharedCount,
        sharedCount,
        myLevel: 0,
      })),
    };
    const settings = {
      mode,
      nodeLimit: 1,
      minCommon: 2,
      friendsOnly: false,
      intimacySize: false,
      groupLevelSize: false,
      groupFilterMode: 'all',
      groupFilter: [],
      overlapGroupLimit: 6,
      overlapThreshold: 2,
      overlapDirection: 'large',
      overlapSort: 'overlap',
      showAvatars: false,
      showValues: true,
    } satisfies GraphSettings;
    const input: GraphRangeInput = { data, settings };
    const graph = buildGraph(data, settings);
    const exact = buildGraph(data, { ...settings, nodeLimit: 2 });
    const [existing, join, self] = exact.nodes;
    const links = createGraphRangeLinks(graph, mode);
    links.setNodes([self!, existing!, join!], input);
    expect([...links.packed.distances].sort()).toEqual(exact.edges.map((edge) => edge.dist).sort());
    expect(links.packed.source).toHaveLength(3);
    if (mode === 'groups') expect(links.packed.strengths[0]).toBe(0.06);
    links.setNodes([self!, existing!]);
    expect(links.packed.source).toHaveLength(1);
    expect(links.packed.strengths[0]).toBe(graph.edges[0]!.strength);
    links.setNodes([self!, existing!, join!], input);
    expect(links.packed.source).toHaveLength(3);

    const events: GraphSimulationEvent[] = [];
    const runtime = createGraphSimulationRuntime((event) => events.push(event));
    try {
      runtime.receive({ type: 'init', graph, previous: [] });
      const base = events.shift()!;
      if (base.type !== 'frame') throw new Error('缺少初始帧');
      const sim = simulation();
      const tick = sim.tick.bind(sim);
      const stepped = vi.spyOn(sim, 'tick').mockImplementation((iterations) => {
        expect(simulation()).toBe(sim);
        expect(sim.nodes().map((node) => node.id)).toEqual(activeIds);
        return tick(iterations);
      });
      const added = { ...join!, x: 34, y: 120 };
      const activeIds = [self!.id, existing!.id, join!.id];
      runtime.receive({ type: 'resize-range', id: 1, count: 3, mode, added: [added], input });
      expect(stepped).toHaveBeenCalledOnce();
      expect(events).toHaveLength(0);
      runtime.receive({ type: 'recycle', buffer: base.buffer });
      const joined = events.shift();
      if (joined?.type !== 'frame') throw new Error('缺少入场帧');
      expect(joined.range?.id).toBe(1);
      expect(joined.buffer.byteLength).toBe(3 * GRAPH_POSITION_STRIDE * 8);
      expect(new Float64Array(joined.buffer)[2 * GRAPH_POSITION_STRIDE]).not.toBe(34);

      activeIds.pop();
      runtime.receive({ type: 'resize-range', id: 2, count: 2, mode, added: [] });
      expect(stepped).toHaveBeenCalledTimes(2);
      runtime.receive({ type: 'recycle', buffer: joined.buffer });
      const left = events.shift();
      if (left?.type !== 'frame') throw new Error('缺少退场帧');
      expect(left.range?.id).toBe(2);
      expect(left.buffer.byteLength).toBe(2 * GRAPH_POSITION_STRIDE * 8);
    } finally {
      runtime.stop();
    }
  });

  it('Worker 下一步只等待剩余帧预算，重负载仍让出事件循环且停止时撤销定时器', () => {
    let time = 0;
    let scheduled: (() => void) | undefined;
    const cancel = vi.fn();
    const schedule = vi.fn((callback: () => void, _delay: number) => {
      scheduled = callback;
      return cancel;
    });
    const runtime = createGraphSimulationRuntime(() => {}, { now: () => time, schedule });
    runtime.receive({ type: 'init', graph: fixture(), previous: [] });
    expect(schedule.mock.calls.at(-1)![1]).toBe(GRAPH_SIMULATION_FRAME_MS);
    const sim = simulation();
    const original = sim.tick;
    vi.spyOn(sim, 'tick').mockImplementation(() => {
      time += 12;
      return original.call(sim);
    });
    scheduled!();
    expect(schedule.mock.calls.at(-1)![1]).toBeCloseTo(GRAPH_SIMULATION_FRAME_MS - 12);
    vi.mocked(sim.tick).mockImplementation(() => {
      time += 25;
      return original.call(sim);
    });
    scheduled!();
    expect(schedule.mock.calls.at(-1)![1]).toBe(0);
    runtime.stop();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('群交集 Worker 渲染桥接', () => {
  it('后台建图只转移渲染一次，同一线程续作布局，缓存图可重新启动', () => {
    const settings: GraphSettings = {
      mode: 'people',
      nodeLimit: 5,
      minCommon: 2,
      friendsOnly: false,
      intimacySize: true,
      groupLevelSize: false,
      groupFilterMode: 'all',
      groupFilter: [],
      overlapGroupLimit: 30,
      overlapThreshold: 3,
      overlapDirection: 'large',
      overlapSort: 'overlap',
      showAvatars: true,
      showValues: true,
    };
    const data = {
      selfUin: '1',
      nodes: ['a', 'b', 'c'].map((uid) => ({
        uid,
        uin: '',
        nick: uid,
        card: '',
        groupCount: 2,
        groupCodes: ['g1', 'g2'],
        intimacy: 0,
        isFriend: false,
      })),
    };
    const events: GraphSimulationEvent[] = [];
    const runtime = createGraphSimulationRuntime((event, transfer) => {
      events.push(structuredClone(event, { transfer }));
    });
    const worker = new WorkerStub();
    const onBuilt =
      vi.fn<(graph: CompactPeopleGraph, take: () => GraphSimulationWorker | undefined) => void>();
    const fail = vi.fn();
    const cancel = buildPeopleGraphInWorker(data, settings, onBuilt, fail, () => worker);
    runtime.receive(worker.commands[0]!);
    worker.emit(events.shift()!);
    expect(onBuilt).toHaveBeenCalledOnce();
    const [graph, takeWorker] = onBuilt.mock.calls[0]!;
    expect([...graph.topology.weights]).toEqual([2, 2, 2, 2, 2, 2]);

    const previous = [{ id: 'a', x: 25, y: 50, vx: 4, vy: -5 }];
    const client = createGraphSimulationClient(
      graph,
      previous,
      vi.fn(),
      fail,
      () => {
        throw new Error('应复用原 Worker');
      },
      takeWorker,
      150,
    );
    cancel();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(worker.commands[1]).toMatchObject({ type: 'start-built', previous, repulsion: 150 });
    runtime.receive(worker.commands[1]!);
    worker.emit(events.shift()!);
    expect(client.nodes()[0]).toMatchObject(previous[0]);
    expect(fail).not.toHaveBeenCalled();
    client.stop();
    runtime.stop();
    expect(worker.terminate).toHaveBeenCalledOnce();
    const reopened = new WorkerStub();
    const resumed = createGraphSimulationClient(graph, previous, vi.fn(), fail, () => reopened);
    expect(reopened.commands[0]).toMatchObject({ type: 'init-compact', previous });
    const command = reopened.commands[0];
    if (command?.type !== 'init-compact') throw new Error('缺少缓存图初始化');
    expect(command.graph.topology).not.toHaveProperty('incidentEdges');
    runtime.receive(command);
    reopened.emit(events.shift()!);
    expect([...graph.topology.weights]).toEqual([2, 2, 2, 2, 2, 2]);
    expect(resumed.nodes()[0]).toMatchObject(previous[0]);
    resumed.stop();
    runtime.stop();
  });

  it('密集图转移双精度连线并保留原渲染边集、计算顺序和轨迹', () => {
    const graph = fixture();
    graph.edges = Array.from({ length: PACKED_LINK_EDGE_THRESHOLD }, (_, i) => ({
      ...graph.edges[i % 2]!,
      dist: 80 + i / 13,
      strength: i % 3 === 0 ? 0 : graph.edges[i % 2]!.strength,
    }));
    const before = structuredClone(graph);
    const worker = new WorkerStub();
    const post = vi.spyOn(worker, 'postMessage');
    const previous = [{ id: 'node-0', x: 350, y: -120, vx: 2, vy: -1 }];
    const client = createGraphSimulationClient(graph, previous, vi.fn(), vi.fn(), () => worker);
    const transfers = post.mock.calls[0]![1]!;
    expect(transfers.length).toBeGreaterThan(0);
    expect(transfers.every((buffer) => buffer.byteLength === 0)).toBe(true);
    expect(graph.edges).toEqual(before.edges);
    const runtime = createGraphSimulationRuntime(() => {});
    try {
      runtime.receive(worker.commands[0]!);
      const transferred = simulation().tick(20);
      createGraphSimulation(before, previous).tick(20);
      expect(coordinates({ ...before, nodes: transferred.nodes() })).toEqual(coordinates(before));
    } finally {
      runtime.stop();
      client.stop();
    }
  });

  it('主线程不创建模拟，仅接收坐标；缓冲真正转移回 Worker', () => {
    const worker = new WorkerStub();
    const graph = fixture();
    const onFrame = vi.fn();
    const client = createGraphSimulationClient(graph, [], onFrame, vi.fn(), () => worker);
    expect(createGraphSimulation).not.toHaveBeenCalled();
    expect(worker.commands[0]).toMatchObject({ type: 'init', graph });
    expect(client.nodes()).toEqual([]);
    const positions = Float64Array.from(
      { length: graph.nodes.length * GRAPH_POSITION_STRIDE },
      (_, i) => i,
    );
    worker.emit({ type: 'frame', buffer: positions.buffer, revision: 0, ended: false });
    expect(positions.byteLength).toBe(0);
    expect(onFrame).toHaveBeenCalledWith(false);
    expect(client.nodes()[1]).toMatchObject({ x: 4, y: 5, vx: 6, vy: 7 });
    expect(worker.commands.at(-1)?.type).toBe('recycle');
    client.stop();
  });

  it('旧帧不覆盖当前指针和释放位置，其他节点仍持续运动', () => {
    const worker = new WorkerStub();
    const graph = fixture();
    const onFrame = vi.fn();
    const client = createGraphSimulationClient(graph, [], onFrame, vi.fn(), () => worker);
    const emit = (revision: number, value = 0) =>
      worker.emit({
        type: 'frame',
        revision,
        ended: false,
        buffer: new Float64Array(graph.nodes.length * GRAPH_POSITION_STRIDE).fill(value).buffer,
      });
    emit(0);
    client.pin('node-0', 120, 80);
    expect(graph.nodes[0]).toMatchObject({ x: 120, y: 80, fx: 120, fy: 80 });
    emit(0, 7);
    expect(graph.nodes[0].x).toBe(120);
    expect(graph.nodes[1].x).toBe(7);
    expect(onFrame).toHaveBeenCalledTimes(2);
    emit(1);
    expect(graph.nodes[0].x).toBe(120);
    client.release('node-0');
    emit(1, 9);
    expect(graph.nodes[0].x).toBe(120);
    expect(graph.nodes[1].x).toBe(9);
    expect(onFrame).toHaveBeenCalledTimes(4);
    emit(2);
    expect(graph.nodes[0]).toMatchObject({ x: 0, y: 0, fx: null, fy: null });
    expect(onFrame).toHaveBeenCalledTimes(5);
    client.stop();
  });

  it('切图或卸载终止旧线程，已排队的回调也不能写回', () => {
    const worker = new WorkerStub();
    const graph = fixture();
    const onFrame = vi.fn();
    const client = createGraphSimulationClient(graph, [], onFrame, vi.fn(), () => worker);
    const callback = worker.onmessage!;
    client.pin('node-0', 9, 8);
    client.stop();
    client.stop();
    callback({
      data: {
        type: 'frame',
        revision: 1,
        ended: true,
        buffer: new ArrayBuffer(graph.nodes.length * GRAPH_POSITION_STRIDE * 8),
      },
    } as MessageEvent<GraphSimulationEvent>);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.onmessage).toBeNull();
    expect(graph.nodes[0]).toMatchObject({ x: 9, y: 8, fx: null, fy: null });
    expect(onFrame).not.toHaveBeenCalled();
  });

  it.each(['startup', 'runtime', 'decode', 'post', 'length'])(
    '%s 失败可报告并终止，不回退主线程物理计算',
    (failure) => {
      const worker = new WorkerStub();
      const onError = vi.fn();
      if (failure === 'post')
        vi.spyOn(worker, 'postMessage').mockImplementation(() => {
          throw new Error('post');
        });
      createGraphSimulationClient(fixture(), [], vi.fn(), onError, () => {
        if (failure === 'startup') throw new Error('startup');
        return worker;
      });
      if (failure === 'runtime') worker.emit({ type: 'error', message: 'runtime' });
      if (failure === 'decode') worker.onmessageerror?.(new MessageEvent('messageerror'));
      if (failure === 'length')
        worker.emit({ type: 'frame', buffer: new ArrayBuffer(0), revision: 0, ended: false });
      expect(onError).toHaveBeenCalledOnce();
      expect(createGraphSimulation).not.toHaveBeenCalled();
      if (failure !== 'startup') expect(worker.terminate).toHaveBeenCalledOnce();
    },
  );
});
