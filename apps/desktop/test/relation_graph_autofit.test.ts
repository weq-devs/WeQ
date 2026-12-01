import { act, createElement as h, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Simulation } from 'd3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GraphCanvas,
  type GraphCanvasHandle,
  type GraphCanvasLayout,
} from '../src/renderer/src/components/relationGraph/GraphCanvas';
import {
  createGraphSimulation,
  fitGraphScale,
  fitGraphView,
  type GraphView,
} from '../src/renderer/src/components/relationGraph/graphLayout';
import type { BuiltGraph, GNode } from '../src/renderer/src/components/relationGraph/types';

vi.mock('../src/renderer/src/components/relationGraph/graphLayout', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../src/renderer/src/components/relationGraph/graphLayout')
    >();
  return {
    ...actual,
    createGraphSimulation: vi.fn((...args: Parameters<typeof actual.createGraphSimulation>) =>
      actual.createGraphSimulation(...args).stop(),
    ),
    fitGraphView: vi.fn(actual.fitGraphView),
  };
});

vi.mock('../src/renderer/src/components/relationGraph/graphSimulationClient', () => ({
  createGraphSimulationClient: (
    graph: BuiltGraph,
    previous: GNode[],
    onFrame: (ended: boolean) => void,
  ) => {
    const sim = createGraphSimulation(graph, previous);
    sim.on('tick', () => onFrame(false));
    sim.on('end', () => onFrame(true));
    return {
      nodes: () => sim.nodes(),
      stop: () => sim.stop(),
      setRepulsion: () => {},
      pin(id: string, x: number, y: number) {
        const node = graph.nodes.find((item) => item.id === id)!;
        node.fx = x;
        node.fy = y;
      },
      release(id: string) {
        const node = graph.nodes.find((item) => item.id === id)!;
        node.fx = null;
        node.fy = null;
      },
    };
  },
}));

let host: HTMLDivElement;
let root: Root;
let resize: () => void;
let animationFrame: FrameRequestCallback | undefined;
let graph: BuiltGraph;
let view: GraphView;
const onSelect = vi.fn();
const canvasHandle = createRef<GraphCanvasHandle>();
const fit = vi.mocked(fitGraphView);
const simulation = () =>
  vi.mocked(createGraphSimulation).mock.results.at(-1)!.value as Simulation<GNode, undefined>;
const render = (
  layout?: GraphCanvasLayout,
  options?: { repulsion?: number; showHoverSummary?: boolean },
) =>
  act(() =>
    root.render(
      h(GraphCanvas, { graph, selectedId: null, onSelect, layout, ref: canvasHandle, ...options }),
    ),
  );
const tick = (alpha: number) =>
  act(() => {
    const sim = simulation().alpha(alpha);
    sim.on('tick')!.call(sim);
    const frame = animationFrame;
    animationFrame = undefined;
    frame?.(0);
  });
function pointer(type: string, x = 20, movement = 0) {
  const event = new PointerEvent(type, { bubbles: true, clientX: x, clientY: 20 });
  Object.defineProperties(event, {
    movementX: { value: movement },
    movementY: { value: 0 },
  });
  act(() => host.querySelector('.weq-graph-canvas-wrap')!.dispatchEvent(event));
}
function touch(type: string, pointerId: number, x: number, y = 200) {
  const event = new PointerEvent(type, {
    bubbles: true,
    pointerType: 'touch',
    pointerId,
    clientX: x,
    clientY: y,
  });
  // 触屏不能依赖 movementX/Y，真实浏览器可能始终返回 0。
  Object.defineProperties(event, {
    movementX: { value: 0 },
    movementY: { value: 0 },
  });
  act(() => host.querySelector('.weq-graph-canvas-wrap')!.dispatchEvent(event));
}
function wheel(deltaY: number, x = 400, y = 300) {
  const event = new WheelEvent('wheel', { bubbles: true, deltaY, clientX: x, clientY: y });
  Object.defineProperties(event, {
    clientX: { value: x },
    clientY: { value: y },
  });
  act(() => host.querySelector('.weq-graph-canvas-wrap')!.dispatchEvent(event));
}
const action = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const fitEnabled = () => action('适应全部').getAttribute('aria-pressed') === 'true';
const enable = () => act(() => action('适应全部').click());

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    animationFrame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    animationFrame = undefined;
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
    toJSON() {},
  });
  graph = {
    nodes: ['a', 'b'].map((id) => ({
      id,
      kind: 'person',
      label: id,
      avatarUrl: null,
      community: 0,
      weight: 1,
      radius: 14,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: null,
      fy: null,
    })),
    edges: [],
    communityCount: 1,
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  render();
  expect(fit).toHaveBeenCalled();
  view = fit.mock.results.at(-1)!.value;
  fit.mockClear();
});

describe('群交集触屏手势', () => {
  it('单指按坐标差拖动画布，不依赖 movementX/Y', () => {
    const before = { ...view };
    touch('pointerdown', 1, 100);
    touch('pointermove', 1, 130, 220);
    touch('pointerup', 1, 130, 220);
    expect(view).toEqual({ scale: before.scale, x: before.x + 30, y: before.y + 20 });
    expect(onSelect).not.toHaveBeenCalled();
    tick(0.5);
    expect(fit).not.toHaveBeenCalled();
  });

  it('双指以手势中心为锚点缩放，同时平移，松手不误开名片', () => {
    const before = { ...view };
    touch('pointerdown', 1, 100);
    touch('pointerdown', 2, 200);
    expect(fitEnabled()).toBe(true);
    touch('pointermove', 2, 300);
    expect(fitEnabled()).toBe(false);
    expect(view.scale).toBeCloseTo(before.scale * 2);
    expect(view.x).toBeCloseTo(200 - (150 - before.x) * 2);
    expect(view.y).toBeCloseTo(200 - (200 - before.y) * 2);
    touch('pointerup', 2, 300);
    const pinched = { ...view };
    touch('pointermove', 1, 120, 210);
    expect(view.x).toBeCloseTo(pinched.x + 20);
    expect(view.y).toBeCloseTo(pinched.y + 10);
    touch('pointerup', 1, 120, 210);
    expect(onSelect).not.toHaveBeenCalled();
    tick(0.5);
    expect(fit).not.toHaveBeenCalled();
  });

  it('滚轮和双指放大不受 4 倍上限限制，缩小停在适应全部比例', () => {
    const fitScale = fitGraphScale(graph.nodes, 800, 600, 96);
    expect(view.scale).toBeCloseTo(fitScale);

    // 滚轮连续放大超过 4 倍
    for (let i = 0; i < 25; i++) wheel(-120);
    expect(view.scale).toBeGreaterThan(20);

    // 滚轮连续缩小，最终停在适应全部比例，不会继续缩得更小
    for (let i = 0; i < 40; i++) wheel(120);
    expect(view.scale).toBeCloseTo(fitScale);

    // 双指放大超过 4 倍，再双指缩小停在适应全部比例
    touch('pointerdown', 1, 100);
    touch('pointerdown', 2, 110);
    touch('pointermove', 2, 700);
    expect(view.scale).toBeGreaterThan(20);
    touch('pointermove', 2, 101);
    expect(view.scale).toBeCloseTo(fitScale);
    touch('pointerup', 2, 101);
    touch('pointerup', 1, 100);
  });

  it('超大范围图谱的适应全部比例低于 0.02 时，缩小仍能缩到适应全部为止', () => {
    graph.nodes[0].x = -50000;
    graph.nodes[1].x = 50000;
    const fitScale = fitGraphScale(graph.nodes, 800, 600, 96);
    expect(fitScale).toBeLessThan(0.02);

    // 从初始比例（1.4）通过滚轮缩小到 fitScale
    for (let i = 0; i < 60; i++) wheel(120);
    expect(view.scale).toBeCloseTo(fitScale);

    // 放大后再用双指缩小到 fitScale
    touch('pointerdown', 1, 100);
    touch('pointerdown', 2, 150);
    touch('pointermove', 2, 400);
    expect(view.scale).toBeGreaterThan(fitScale * 2);
    touch('pointermove', 2, 101);
    expect(view.scale).toBeCloseTo(fitScale);
    touch('pointerup', 2, 101);
    touch('pointerup', 1, 100);
  });

  it('双指同向拖动只平移，第三指加入和离开不产生镜头跳动', () => {
    const before = { ...view };
    touch('pointerdown', 1, 100);
    touch('pointerdown', 2, 200);
    touch('pointermove', 1, 120);
    touch('pointermove', 2, 220);
    expect(view.scale).toBeCloseTo(before.scale);
    expect(view.x).toBeCloseTo(before.x + 20);
    expect(view.y).toBeCloseTo(before.y);
    const translated = { ...view };
    touch('pointerdown', 3, 300);
    touch('pointermove', 3, 400);
    touch('pointerup', 1, 120);
    expect(view).toEqual(translated);
    touch('pointerup', 3, 400);
    touch('pointerup', 2, 220);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('节点拖动转双指时立即释放节点，剩余一指只拖动画布', () => {
    const node = graph.nodes[0];
    const x = node.x * view.scale + view.x;
    const y = node.y * view.scale + view.y;
    touch('pointerdown', 1, x, y);
    expect(node.fx).not.toBeNull();
    touch('pointerdown', 2, x + 100, y);
    expect(node.fx).toBeNull();
    touch('pointermove', 2, x + 120, y);
    touch('pointerup', 2, x + 120, y);
    touch('pointermove', 1, x + 10, y);
    expect(node.fx).toBeNull();
    touch('pointerup', 1, x + 10, y);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each(['pointercancel', 'lostpointercapture'])(
    '%s 不触发点击，后续新手势可正常平移',
    (type) => {
      touch('pointerdown', 1, 100);
      touch('pointerdown', 2, 200);
      touch(type, 2, 200);
      touch('pointerup', 1, 100);
      expect(onSelect).not.toHaveBeenCalled();
      const before = { ...view };
      touch('pointerdown', 3, 100);
      touch('pointermove', 3, 130);
      touch('pointerup', 3, 130);
      expect(view.x).toBeCloseTo(before.x + 30);
      expect(onSelect).not.toHaveBeenCalled();
    },
  );
});

it.each([false, true])('重新进入时开启自适应并复用节点，布局已稳定=%s', (settled) => {
  const layout: GraphCanvasLayout = { positioned: false, settled: false };
  render(layout);
  const sim = simulation();
  act(() => sim.on(settled ? 'end' : 'tick')!.call(sim));
  touch('pointerdown', 1, 100);
  touch('pointermove', 1, 130, 220);
  touch('pointerup', 1, 130, 220);
  expect(fitEnabled()).toBe(false);
  const previous = graph.nodes.map(({ id, x, y, vx, vy }) => ({ id, x, y, vx, vy }));
  act(() => root.render(null));
  expect(layout.positioned).toBe(true);
  expect(layout.settled).toBe(settled);
  const calls = vi.mocked(createGraphSimulation).mock.calls.length;
  fit.mockClear();
  render(layout);
  expect(fitEnabled()).toBe(true);
  expect(fit).toHaveBeenCalled();
  expect(vi.mocked(createGraphSimulation)).toHaveBeenCalledTimes(calls + (settled ? 0 : 1));
  if (!settled) expect(vi.mocked(createGraphSimulation).mock.lastCall?.[1]).toEqual(previous);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('群交集持续自适应', () => {
  it('同一动画帧内多次布局回传只绘制和取景一次', () => {
    act(() => {
      const sim = simulation();
      for (let i = 0; i < 5; i++) sim.on('tick')!.call(sim);
    });
    expect(fit).not.toHaveBeenCalled();
    act(() => {
      const frame = animationFrame;
      animationFrame = undefined;
      frame?.(0);
    });
    expect(fit).toHaveBeenCalledOnce();
  });
  it('初始开启，在布局的每一帧及结束时跟随，不只在冷却后校准一次', () => {
    expect(fitEnabled()).toBe(true);
    for (const alpha of [0.9, 0.5, 0.17, 0.1]) tick(alpha);
    expect(fit).toHaveBeenCalledTimes(4);
    act(() => {
      simulation().on('end')!.call(simulation());
      const frame = animationFrame;
      animationFrame = undefined;
      frame?.(0);
    });
    expect(fit).toHaveBeenCalledTimes(5);
  });

  it('单击空白或头像不退出跟随，仍正常选中', () => {
    pointer('pointerdown');
    pointer('pointermove', 21, 1);
    pointer('pointerup', 21);
    pointer('click', 21);
    expect(onSelect).toHaveBeenCalledTimes(1);
    tick(0.9);
    expect(fit).toHaveBeenCalledTimes(1);
    const node = graph.nodes[0];
    const view = fit.mock.results.at(-1)!.value;
    const x = node.x * view.scale + view.x;
    const y = node.y * view.scale + view.y;
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      act(() =>
        host
          .querySelector('.weq-graph-canvas-wrap')!
          .dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y })),
      );
    }
    expect(onSelect.mock.calls.at(-1)![0]).toBe(node);
    tick(0.5);
    expect(fit).toHaveBeenCalledTimes(2);
  });

  it('拖动节点时保持在指针下，松手后恢复自动适应且不误开名片', () => {
    const node = graph.nodes[0];
    const other = graph.nodes[1];
    const x = node.x * view.scale + view.x;
    const y = node.y * view.scale + view.y;
    touch('pointerdown', 1, x, y);
    tick(0.9);
    const otherX = other.x;
    for (const dx of [60, 100]) {
      touch('pointermove', 1, x + dx, y + 20);
      simulation().tick();
      tick(0.5);
      expect(node.x * view.scale + view.x).toBeCloseTo(x + dx);
      expect(node.y * view.scale + view.y).toBeCloseTo(y + 20);
    }
    expect(other.x).not.toBe(otherX);
    expect(fitEnabled()).toBe(true);
    expect(fit).not.toHaveBeenCalled();
    touch('pointerup', 1, x + 100, y + 20);
    tick(0.1);
    expect(node.fx).toBeNull();
    expect(fitEnabled()).toBe(true);
    expect(fit).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('关闭悬停简介保留搜索视角，调整斥力及图谱结果后恢复跟随', () => {
    act(() => canvasHandle.current?.focusNode(graph.nodes[0]));
    tick(0.9);
    expect(fitEnabled()).toBe(true);
    expect(fit).not.toHaveBeenCalled();
    render(undefined, { showHoverSummary: false });
    tick(0.5);
    expect(fit).not.toHaveBeenCalled();
    render(undefined, { showHoverSummary: false, repulsion: 150 });
    tick(0.4);
    expect(fit).toHaveBeenCalledOnce();
    graph = { ...graph, nodes: graph.nodes.slice(0, 1) };
    render(undefined, { showHoverSummary: false, repulsion: 150 });
    tick(0.3);
    expect(fit).toHaveBeenLastCalledWith(graph.nodes, 800, 600, 96);
    expect(fitEnabled()).toBe(true);
  });

  it('拖动画布后退出跟随，筛选后保留手动视角，重新生成恢复跟随', () => {
    pointer('pointerdown');
    pointer('pointermove', 30, 10);
    pointer('pointerup', 30);
    expect(fitEnabled()).toBe(false);
    tick(0.1);
    graph = { ...graph, nodes: graph.nodes.slice(0, 1) };
    render();
    tick(0.01);
    expect(fit).not.toHaveBeenCalled();
    expect(fitEnabled()).toBe(false);
    act(() => action('重新生成').click());
    expect(fitEnabled()).toBe(true);
    expect(vi.mocked(createGraphSimulation).mock.lastCall?.[1]).toEqual([]);
    tick(0.9);
    expect(fit).toHaveBeenCalledOnce();
  });

  it('缩放后停止跟随，恢复自适应后继续响应布局和尺寸变化', () => {
    wheel(-120, 20, 20);
    tick(0.1);
    expect(fitEnabled()).toBe(false);
    expect(fit).not.toHaveBeenCalled();
    enable();
    expect(fitEnabled()).toBe(true);
    tick(0.9);
    tick(0.5);
    vi.stubGlobal('devicePixelRatio', 2);
    act(() => resize());
    expect(fit).toHaveBeenCalledTimes(4);
  });
});
