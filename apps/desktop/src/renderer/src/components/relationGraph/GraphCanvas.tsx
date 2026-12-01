// @ts-nocheck
import { NumericText } from '../NumericText';
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { RefreshCw, RotateCcw, Scan } from 'lucide-react';
import { usePrivacyStore } from '../../state/privacy';
import { drawPersonGlyph } from '../../lib/canvasAvatar';
import { isForceClick } from '../../lib/forceClick';
import { graphAvatarImage, observeGraphAvatarLoads } from './graphAvatarImages';
import { communityColor, graphNodeLabel, groupAvatar, personAvatar } from './graphModel';
import { type GNode, graphEdgeCount, type RenderableGraph } from './types';
import { fitGraphScale, fitGraphView, GRAPH_REPULSION, type GraphView } from './graphLayout';
import { createGraphSimulationClient, type TakeGraphWorker } from './graphSimulationClient';
import { graphLabelVisible, indexGraphHit, indexGraphRender, type RenderEdge } from './graphRender';
import { createGraphEdgeGpu, GPU_EDGE_THRESHOLD, graphEdgePixelRatio } from './graphEdgeGpu';
import {
  advanceGraphNodeCountPreview,
  finishGraphNodeCountBatch,
  type GraphNodeCountPreview,
  type GraphNodeCountTarget,
  type GraphNodeSource,
  startGraphNodeCountPreview,
} from './graphNodeCountPreview';
import type { ProfilePoint } from '../../lib/profileCardMotion';

const DETAILED_PREVIEW_NODE_LIMIT = 600;

export interface GraphNodeCountControl {
  preview: (count: number) => void;
  commit: (count: number, save: () => void) => void;
}

export interface GraphCanvasLayout {
  positioned: boolean;
  settled: boolean;
  repulsion?: number;
}

export interface GraphCanvasHandle {
  focusNode: (node: GNode) => void;
}

function graphToolbarInset(wrap: HTMLDivElement | null): number {
  const overlay = wrap?.parentElement?.querySelector('.weq-graph-overlay');
  return overlay && wrap
    ? overlay.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top + 12
    : 96;
}

export function GraphCanvas({
  ref,
  graph,
  layout,
  selectedId,
  onSelect,
  showHoverSummary = true,
  preparing = false,
  searchControl,
  takeWorker,
  nodeCountControl,
  previewNodeAt,
  onPreviewCount,
  deferredAvatars,
  repulsion = GRAPH_REPULSION.defaultValue,
}: {
  ref?: Ref<GraphCanvasHandle>;
  graph: RenderableGraph;
  takeWorker?: TakeGraphWorker;
  layout?: GraphCanvasLayout;
  selectedId: string | null;
  onSelect: (
    node: GNode | null,
    anchor: ProfilePoint,
    event: React.MouseEvent<HTMLDivElement>,
  ) => void;
  showHoverSummary?: boolean;
  preparing?: boolean;
  searchControl?: ReactNode;
  nodeCountControl?: Ref<GraphNodeCountControl>;
  previewNodeAt?: GraphNodeSource;
  onPreviewCount?: (count: number | null) => void;
  deferredAvatars?: boolean;
  repulsion?: number;
}) {
  const privacy = usePrivacyStore((state) => state.effective);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);

  const simulationRef = useRef<ReturnType<typeof createGraphSimulationClient> | null>(null);
  const startSimulationRef = useRef<() => void>(() => {});
  const positionedRef = useRef(false);
  const settledRef = useRef(false);
  const repulsionRef = useRef(repulsion);
  repulsionRef.current = repulsion;
  const appliedRepulsionRef = useRef(repulsion);
  const previousGraphRef = useRef<RenderableGraph | null>(null);
  const positionSeedsRef = useRef<GNode[] | undefined>(undefined);

  const viewRef = useRef<GraphView>({ scale: 1, x: 0, y: 0 });
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const imgCache = useRef<Map<string, HTMLImageElement>>(new Map());
  const autoFitRef = useRef(true);
  const searchFocusRef = useRef<{ node: GNode; top: number } | null>(null);
  const drawRafRef = useRef(0);
  const fitRequestedRef = useRef(false);
  const renderIndexRef = useRef<ReturnType<typeof indexGraphRender> | null>(null);
  const hitIndexRef = useRef<ReturnType<typeof indexGraphHit> | null>(null);
  const displayedPositionsRef = useRef<Float64Array | null>(null);
  const edgeGpuRef = useRef<ReturnType<typeof createGraphEdgeGpu>>(null);
  const previewRef = useRef<GraphNodeCountPreview | null>(null);
  const previewTargetRef = useRef<GraphNodeCountTarget | null>(null);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advancePreviewRef = useRef<() => void>(() => {});

  const hoverRef = useRef<GNode | null>(null);
  const clickedNode = useRef<GNode | null | undefined>(undefined);
  const selectedRef = useRef<string | null>(selectedId);
  selectedRef.current = selectedId;

  const dragNodeRef = useRef<GNode | null>(null);
  const panRef = useRef<{ x: number; y: number } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{
    x: number;
    y: number;
    distance: number;
    view: GraphView;
  } | null>(null);
  const movedRef = useRef(0);

  const [autoFitEnabled, setAutoFit] = useState(true);
  const [hoveredNode, setHoverNode] = useState<GNode | null>(null);
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [previewingNodeCount, setPreviewingNodeCount] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const regenerateRequestedRef = useRef(false);

  // 动画与 ResizeObserver 通过 ref 使用最新渲染，不反复重建模拟。
  const drawRef = useRef<() => void>(() => {});
  const fitViewRef = useRef<() => void>(() => {});

  function setAutoFitEnabled(enabled: boolean) {
    if (autoFitRef.current === enabled) return;
    autoFitRef.current = enabled;
    setAutoFit(enabled);
  }

  // 同一帧合并布局、操作和头像更新。头像补齐时沿用当前视角。
  const scheduleDraw = useCallback(
    (fit = true): void => {
      if (fit) fitRequestedRef.current = true;
      if (drawRafRef.current) return;
      drawRafRef.current = requestAnimationFrame(() => {
        drawRafRef.current = 0;
        const shouldFit = fitRequestedRef.current && autoFitRef.current;
        fitRequestedRef.current = false;
        if (shouldFit) fitViewRef.current();
        else drawRef.current();
        const preview = previewRef.current;
        if (preview?.alpha !== undefined && preview.committedCount === undefined)
          onPreviewCount?.(preview.displayed.length);
      });
    },
    [onPreviewCount],
  );

  useImperativeHandle(
    ref,
    () => ({
      focusNode(node) {
        searchFocusRef.current = { node, top: graphToolbarInset(wrapRef.current) };
        hoverRef.current = null;
        setHoverNode(null);
        scheduleDraw(false);
      },
    }),
    [scheduleDraw],
  );

  const clearPreview = useCallback(() => {
    if (!previewRef.current) return;
    previewRef.current = null;
    setPreviewingNodeCount(false);
    hitIndexRef.current = null;
    displayedPositionsRef.current = null;
    if (edgeGpuRef.current) edgeGpuRef.current.canvas.hidden = false;
    onPreviewCount?.(null);
  }, [onPreviewCount]);

  const cancelPreviewTimer = useCallback(() => {
    if (previewTimerRef.current === null) return;
    clearTimeout(previewTimerRef.current);
    previewTimerRef.current = null;
  }, []);

  // 输入只更新目标。上一批返回后，按截止时间读取最新值，期间只保留一个定时器。
  const schedulePreview = useCallback(() => {
    const target = previewTargetRef.current;
    const preview = previewRef.current;
    if (
      !target ||
      previewTimerRef.current !== null ||
      preview?.batchStartedAt !== undefined ||
      (preview?.alpha !== undefined && preview.nodes.length === target.count)
    )
      return;
    const delay = Math.max(0, (preview?.nextBatchAt ?? 0) - performance.now());
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = null;
      advancePreviewRef.current();
    }, delay);
  }, []);

  useImperativeHandle(
    nodeCountControl,
    () => ({
      preview(count) {
        const previous = previewTargetRef.current;
        if (!previewNodeAt || (previous?.source === previewNodeAt && previous.count === count))
          return;
        previewTargetRef.current = { source: previewNodeAt, count, changedAt: performance.now() };
        if (previewRef.current) previewRef.current.committedCount = undefined;
        schedulePreview();
      },
      commit(count, save) {
        previewTargetRef.current = null;
        cancelPreviewTimer();
        const preview = previewRef.current;
        if (preview) {
          // 直接生成最终图，以已经展示的位置续接布局。
          preview.committedCount = count;
          onPreviewCount?.(null);
          if (count === graph.nodes.length) setAttempt((value) => value + 1);
        }
        save();
      },
    }),
    [graph, previewNodeAt, schedulePreview, cancelPreviewTimer, onPreviewCount],
  );

  advancePreviewRef.current = () => {
    const target = previewTargetRef.current;
    if (!target || target.source !== previewNodeAt) return;
    const viewport = { view: viewRef.current, ...sizeRef.current };
    const now = performance.now();
    let preview = previewRef.current;
    if (!preview) {
      if (target.count === graph.nodes.length) return;
      searchFocusRef.current = null;
      preview = startGraphNodeCountPreview(
        graph,
        target.source,
        viewport,
        positionedRef.current ? undefined : (positionSeedsRef.current ?? []),
      );
      previewRef.current = preview;
      setPreviewingNodeCount(true);
      hoverRef.current = null;
      setHoverNode(null);
    }
    const reducedMotion =
      canvasRef.current?.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)')
        .matches ?? false;
    const previousCount = preview.nodes.length;
    advanceGraphNodeCountPreview(preview, target, viewport, reducedMotion, now);
    if (preview.alpha !== undefined && preview.nodes.length === previousCount) return;
    startSimulationRef.current();
    if (previewRef.current !== preview) return;
    preview.batchStartedAt = now;
    if (
      !simulationRef.current?.resizeRange(preview.nodes, target.source.mode, target.source.getInput)
    )
      clearPreview();
  };

  useEffect(() => clearPreview, [clearPreview]);

  useEffect(() => {
    const doc = canvasRef.current?.ownerDocument;
    if (!doc) return;
    const fillAvatars = () => {
      if (doc.visibilityState !== 'hidden' && !usePrivacyStore.getState().effective)
        scheduleDraw(false);
    };
    const unsubscribe = observeGraphAvatarLoads(fillAvatars);
    doc.addEventListener('visibilitychange', fillAvatars);
    return () => {
      unsubscribe();
      doc.removeEventListener('visibilitychange', fillAvatars);
    };
  }, [scheduleDraw]);

  function fitView(): void {
    // 按住节点时保留视角，否则布局更新会把固定的节点移离指针。
    if (!dragNodeRef.current && !searchFocusRef.current) {
      const { w, h } = sizeRef.current;
      const nodes = previewRef.current?.displayed ?? currentNodes();
      viewRef.current = fitGraphView(nodes, w, h, graphToolbarInset(wrapRef.current));
    }
    drawRef.current();
  }
  fitViewRef.current = fitView;

  function screenToWorld(sx: number, sy: number): { x: number; y: number } {
    const v = viewRef.current;
    return { x: (sx - v.x) / v.scale, y: (sy - v.y) / v.scale };
  }

  function clampZoomScale(rawScale: number, baseScale: number): number {
    if (!Number.isFinite(rawScale) || rawScale <= 0) return baseScale;
    if (rawScale >= baseScale) return rawScale;
    const { w, h } = sizeRef.current;
    const nodes = previewRef.current?.displayed ?? currentNodes();
    if (!nodes.length || w <= 0 || h <= 0) return baseScale;
    const fitScale = fitGraphScale(nodes, w, h, graphToolbarInset(wrapRef.current));
    return Math.max(rawScale, Math.min(fitScale, baseScale));
  }

  function currentNodes() {
    const nodes = simulationRef.current?.nodes();
    return nodes?.length ? nodes : positionedRef.current ? graph.nodes : [];
  }

  function nodeAt(sx: number, sy: number): GNode | null {
    const { x, y } = screenToWorld(sx, sy);
    const nodes = previewRef.current?.displayed ?? currentNodes();
    if (!nodes.length) return null;
    const positions = displayedPositionsRef.current;
    if (positions && positions.length !== nodes.length * 2) return null;
    hitIndexRef.current ??= indexGraphHit(nodes, positions ?? undefined);
    return hitIndexRef.current(x, y);
  }

  useEffect(() => {
    const regenerate = regenerateRequestedRef.current;
    regenerateRequestedRef.current = false;
    if (regenerate && layout) {
      layout.positioned = false;
      layout.settled = false;
    }
    const prevSim = simulationRef.current;
    const previousGraph = previousGraphRef.current;
    const preview = previewRef.current;
    if (previewTargetRef.current && previewTargetRef.current.source !== previewNodeAt)
      previewTargetRef.current = null;
    const sameSource = preview?.source === previewNodeAt;
    const priorNodes = regenerate
      ? undefined
      : sameSource && preview
        ? preview.displayed
        : positionedRef.current
          ? previousGraph?.nodes
          : prevSim?.nodes();
    const finishedRange = sameSource && preview?.committedCount === graph.nodes.length;
    const alpha =
      finishedRange && preview.displayed.length === graph.nodes.length ? preview.alpha : undefined;
    if (preview && (!sameSource || finishedRange)) clearPreview();
    else if (preview) {
      preview.batchStartedAt = undefined;
      preview.alpha = undefined;
    }
    prevSim?.stop();
    simulationRef.current = null;
    previousGraphRef.current = graph;
    searchFocusRef.current = null;
    positionedRef.current = !finishedRange && (layout?.positioned ?? false);
    positionSeedsRef.current = positionedRef.current ? undefined : priorNodes;
    settledRef.current = Boolean(
      !finishedRange &&
        layout?.settled &&
        (layout.repulsion ?? GRAPH_REPULSION.defaultValue) === repulsionRef.current,
    );
    appliedRepulsionRef.current = repulsionRef.current;
    dragNodeRef.current = null;
    panRef.current = null;
    pointersRef.current.clear();
    pinchRef.current = null;
    hoverRef.current = null;
    setHoverNode(null);
    setSimulationError(null);
    renderIndexRef.current = indexGraphRender(graph);
    edgeGpuRef.current = createGraphEdgeGpu(graph, renderIndexRef.current.incident);
    const edgeCanvas = edgeGpuRef.current?.canvas;
    if (edgeCanvas) {
      edgeCanvas.className = 'weq-graph-edge-canvas';
      edgeCanvas.setAttribute('aria-hidden', 'true');
      wrapRef.current?.insertBefore(edgeCanvas, canvasRef.current);
    }
    hitIndexRef.current = null;
    displayedPositionsRef.current = null;
    startSimulationRef.current = () => {
      if (simulationRef.current) return;
      const previous = positionedRef.current ? graph.nodes : priorNodes;
      settledRef.current = false;
      appliedRepulsionRef.current = repulsionRef.current;
      simulationRef.current = createGraphSimulationClient(
        graph,
        previous?.map(({ id, x, y, vx, vy }) => ({ id, x, y, vx, vy })) ?? [],
        (ended) => {
          positionedRef.current = true;
          positionSeedsRef.current = undefined;
          settledRef.current = ended;
          hitIndexRef.current = null;
          if (!previewRef.current) scheduleDraw();
        },
        (error) => {
          previewTargetRef.current = null;
          cancelPreviewTimer();
          clearPreview();
          setSimulationError(error);
        },
        undefined,
        takeWorker,
        appliedRepulsionRef.current,
        (nodes, alpha) => {
          const active = previewRef.current;
          if (!active) return;
          finishGraphNodeCountBatch(active, performance.now());
          const target = previewTargetRef.current;
          if (!target || target.source !== active.source) return;
          active.alpha = alpha;
          // 反向拖动时，已发出的旧工作可用于下一批，但不呈现越过最新目标的节点数。
          const delta = target.count - active.displayed.length;
          const movement = nodes.length - active.displayed.length;
          if (
            movement === 0 ||
            (Math.sign(movement) === Math.sign(delta) && Math.abs(movement) <= Math.abs(delta))
          ) {
            active.displayed = nodes;
            scheduleDraw();
          }
          schedulePreview();
        },
        alpha,
      );
    };
    if (!settledRef.current) startSimulationRef.current();
    if (positionedRef.current || previewRef.current) scheduleDraw();
    if (previewTargetRef.current) schedulePreview();

    return () => {
      if (layout && positionedRef.current) {
        layout.positioned = true;
        layout.settled = settledRef.current;
        layout.repulsion = appliedRepulsionRef.current;
      }
      simulationRef.current?.stop();
      startSimulationRef.current = () => {};
      cancelPreviewTimer();
      edgeGpuRef.current?.dispose();
      edgeGpuRef.current = null;
      if (drawRafRef.current) {
        cancelAnimationFrame(drawRafRef.current);
        drawRafRef.current = 0;
      }
      fitRequestedRef.current = false;
    };
  }, [
    graph,
    layout,
    attempt,
    scheduleDraw,
    takeWorker,
    previewNodeAt,
    clearPreview,
    cancelPreviewTimer,
    schedulePreview,
  ]);

  useEffect(() => {
    if (appliedRepulsionRef.current === repulsion) return;
    searchFocusRef.current = null;
    if (!simulationRef.current) {
      startSimulationRef.current();
      return;
    }
    appliedRepulsionRef.current = repulsion;
    settledRef.current = false;
    simulationRef.current.setRepulsion(repulsion);
  }, [repulsion]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return undefined;

    function applySize() {
      const rect = wrap.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      if (rect.width <= 0 || rect.height <= 0) return;
      const previous = sizeRef.current;
      if (previous.w === rect.width && previous.h === rect.height && previous.dpr === dpr) return;
      sizeRef.current = { w: rect.width, h: rect.height, dpr };
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;

      if (searchFocusRef.current) searchFocusRef.current.top = graphToolbarInset(wrap);
      if (autoFitRef.current || dragNodeRef.current) fitViewRef.current();
      else {
        viewRef.current.x += (rect.width - previous.w) / 2;
        viewRef.current.y += (rect.height - previous.h) / 2;
        drawRef.current();
      }
    }

    applySize();
    const ro = new ResizeObserver(applySize);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  function draw() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { w, h, dpr } = sizeRef.current;
    const v = viewRef.current;
    const preview = previewRef.current;
    const baseNodes = preview?.original ?? currentNodes();
    const nodes = preview?.displayed ?? baseNodes;
    const simpleNodes = preview && nodes.length > DETAILED_PREVIEW_NODE_LIMIT;
    const searchFocus = preview ? null : searchFocusRef.current;
    // 布局线程首帧尚未返回时保留定位请求，随后随目标移动，直到用户接管视角。
    if (searchFocus && nodes.length && !dragNodeRef.current) {
      const { node, top } = searchFocus;
      const scale = Math.max(v.scale, Math.min(4, Math.max(1.7, 24 / node.radius)));
      const bottom = h - 40;
      v.scale = scale;
      v.x = w / 2 - node.x * scale;
      v.y = (Math.min(top, bottom) + bottom) / 2 - node.y * scale;
    }
    // Node labels must flip with the theme — dark text + white halo is
    // unreadable on the dark canvas, so swap to light text + dark halo.
    const dark = document.documentElement.dataset.theme === 'dark';
    const labelFill = dark ? '#c8d0da' : '#33455a';
    const labelHalo = dark ? 'rgba(8,10,13,0.85)' : 'rgba(255,255,255,0.85)';

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.translate(v.x, v.y);
    ctx.scale(v.scale, v.scale);

    const topology = renderIndexRef.current;
    if (!nodes.length || !topology) return;
    const activeId = searchFocus?.node.id ?? hoverRef.current?.id ?? selectedRef.current ?? null;
    const focus =
      preview && activeId && !nodes.some((node) => node.id === activeId) ? null : activeId;
    const focusNeighbours = topology.adjacent.get(focus) ?? new Set<string>();
    const left = -v.x / v.scale;
    const right = (w - v.x) / v.scale;
    const top = -v.y / v.scale;
    const bottom = (h - v.y) / v.scale;
    const loadAvatars = canvas.ownerDocument.visibilityState !== 'hidden';

    const endpoints = 'topology' in graph ? graph.topology.endpoints : null;
    const edgeCount = graphEdgeCount(graph);
    const skipEdges = preview && (preview.graph !== graph || edgeCount >= GPU_EDGE_THRESHOLD);
    const visibleIds =
      preview && !skipEdges && preview.displayed.length < baseNodes.length
        ? new Set(nodes.map((node) => node.id))
        : null;
    function strokeEdges(edges: RenderEdge[] | Uint32Array, excludeFocus = false) {
      ctx.beginPath();
      let count = 0;
      for (const edge of edges) {
        let s = typeof edge === 'number' ? baseNodes[endpoints[2 * edge]] : edge.source;
        let t = typeof edge === 'number' ? baseNodes[endpoints[2 * edge + 1]] : edge.target;
        if (visibleIds && (!visibleIds.has(s.id) || !visibleIds.has(t.id))) continue;
        if (preview && typeof edge !== 'number') {
          s = preview.originalById.get(s.id);
          t = preview.originalById.get(t.id);
        }
        if (excludeFocus && (s.id === focus || t.id === focus)) continue;
        // 两端在视口同侧的线段不可能可见；保留穿过画布的线段。
        if (
          Math.max(s.x, t.x) < left - 4 ||
          Math.min(s.x, t.x) > right + 4 ||
          Math.max(s.y, t.y) < top - 4 ||
          Math.min(s.y, t.y) > bottom + 4
        )
          continue;
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(t.x, t.y);
        // 限制单条路径的大小，避免超密图在浏览器内构建巨型路径。
        if (++count % 2048 === 0) {
          ctx.stroke();
          ctx.beginPath();
        }
      }
      if (count % 2048) ctx.stroke();
    }
    const gpu = edgeGpuRef.current;
    if (gpu && skipEdges) gpu.canvas.hidden = true;
    const edgeDpr = graphEdgePixelRatio(edgeCount, v.scale, dpr);
    const gpuDrawn = !skipEdges && (gpu?.draw(v, w, h, edgeDpr, focus) ?? false);
    for (const batch of skipEdges || gpuDrawn ? [] : topology.batches) {
      ctx.strokeStyle = batch.self ? 'rgba(120,140,165,0.07)' : 'rgba(120,140,165,0.18)';
      ctx.lineWidth = batch.width;
      strokeEdges(batch.edges, Boolean(focus));
    }
    if (focus && !skipEdges && !gpuDrawn) {
      const active = new Map<number, RenderEdge[]>();
      for (const edge of topology.incident.get(focus) ?? []) {
        const width = Math.min(1 + edge.weight * 0.5, 4);
        const batch = active.get(width) ?? [];
        batch.push(edge);
        active.set(width, batch);
      }
      ctx.strokeStyle = 'rgba(0,153,255,0.55)';
      for (const [width, edges] of active) {
        ctx.lineWidth = width;
        strokeEdges(edges);
      }
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let lastFont = '';
    function setFont(font: string) {
      if (font === lastFont) return;
      ctx.font = font;
      lastFont = font;
    }
    const displayed =
      displayedPositionsRef.current?.length === nodes.length * 2
        ? displayedPositionsRef.current
        : new Float64Array(nodes.length * 2);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      displayed[i * 2] = n.x;
      displayed[i * 2 + 1] = n.y;
      const margin = n.radius + 80 / Math.min(v.scale, 1);
      if (
        n.x + margin < left ||
        n.x - margin > right ||
        n.y + margin < top ||
        n.y - margin > bottom
      )
        continue;
      const isSelfNode = n.kind === 'self';
      const color = isSelfNode ? '#0a7fd0' : communityColor(n.community);
      const dim = focus && n.id !== focus && !focusNeighbours.has(n.id);
      const r = n.radius;

      ctx.globalAlpha = dim ? 0.35 : 1;

      if (simpleNodes && !isSelfNode && n.id !== focus) {
        ctx.fillStyle = color;
        const marker = Math.max(1 / v.scale, r * 0.7);
        if (marker * v.scale < 2.5)
          ctx.fillRect(n.x - marker, n.y - marker, marker * 2, marker * 2);
        else {
          ctx.beginPath();
          ctx.arc(n.x, n.y, marker, 0, Math.PI * 2);
          ctx.fill();
        }
        continue;
      }

      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();

      const avatarVisible =
        n.x + r >= left && n.x - r <= right && n.y + r >= top && n.y - r <= bottom;
      const img =
        !privacy && avatarVisible
          ? n.avatarUrl
            ? graphAvatarImage(imgCache.current, n.avatarUrl, loadAvatars)
            : n.kind === 'group' && (preview || deferredAvatars)
              ? graphAvatarImage(imgCache.current, `group:${n.id}`, loadAvatars, () =>
                  groupAvatar(n.id),
                )
              : (endpoints || preview || deferredAvatars) && n.uin && n.uin !== '0'
                ? graphAvatarImage(imgCache.current, n.uin, loadAvatars, personAvatar)
                : null
          : null;
      if (img) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(n.x, n.y, r - 1.5, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(img, n.x - r, n.y - r, r * 2, r * 2);
        ctx.restore();
      } else if (privacy) {
        ctx.fillStyle = '#ffffff';
        setFont(`600 ${Math.round(r)}px var(--font-sans, sans-serif)`);
        ctx.fillText('•', n.x, n.y + 1);
      } else if (avatarVisible) {
        drawPersonGlyph(ctx, n.x, n.y, r, '#ffffff');
      }

      const isFocus = n.id === focus;
      ctx.lineWidth = isFocus || isSelfNode ? 3 : 1.5;
      ctx.strokeStyle = isFocus ? '#0099ff' : isSelfNode ? '#0a7fd0' : color;
      ctx.globalAlpha = dim ? 0.4 : 1;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.stroke();

      if (!privacy && !dim && graphLabelVisible(n, v.scale, isFocus, focusNeighbours.has(n.id))) {
        ctx.globalAlpha = 1;
        const fontPx = Math.max(10, 11 / v.scale);
        setFont(`500 ${fontPx}px var(--font-sans, sans-serif)`);
        const name = graphNodeLabel(n);
        const label = name.length > 12 ? `${name.slice(0, 12)}…` : name;
        ctx.lineWidth = 3 / v.scale;
        ctx.strokeStyle = labelHalo;
        ctx.strokeText(label, n.x, n.y + r + fontPx * 0.9);
        ctx.fillStyle = labelFill;
        ctx.fillText(label, n.x, n.y + r + fontPx * 0.9);
      }
    }
    ctx.globalAlpha = 1;
    displayedPositionsRef.current = displayed;
    hitIndexRef.current = null;
  }
  drawRef.current = draw;

  useEffect(() => {
    drawRef.current();
  }, [privacy, selectedId]);

  function pointerPair() {
    const [a, b] = [...pointersRef.current.values()];
    if (!a || !b) return null;
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      distance: Math.hypot(a.x - b.x, a.y - b.y),
    };
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    clickedNode.current = undefined;
    if (e.button !== 0) return;
    const rect = wrapRef.current!.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: sx, y: sy });
    const pair = pointerPair();
    if (pair) {
      // 双指接管镜头，不再固定节点，也不将最后松开的手指当作单击。
      if (dragNodeRef.current) simulationRef.current?.release(dragNodeRef.current.id);
      dragNodeRef.current = null;
      panRef.current = null;
      pinchRef.current = { ...pair, view: { ...viewRef.current } };
      movedRef.current = Infinity;
      hoverRef.current = null;
      setHoverNode(null);
      scheduleDraw();
      return;
    }
    movedRef.current = 0;
    const hit = nodeAt(sx, sy);
    if (hit) {
      dragNodeRef.current = hit;
      const world = screenToWorld(sx, sy);
      if (simulationRef.current) {
        settledRef.current = false;
        simulationRef.current.pin(hit.id, world.x, world.y);
      }
      hitIndexRef.current = null;
    } else {
      panRef.current = { x: sx, y: sy };
    }
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const rect = wrapRef.current!.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const previous = pointersRef.current.get(e.pointerId);
    if (previous) pointersRef.current.set(e.pointerId, { x: sx, y: sy });

    const pinch = pinchRef.current;
    if (previous && pinch) {
      const pair = pointerPair();
      if (!pair) return;
      if (pinch.distance < 1) {
        pinchRef.current = { ...pair, view: { ...viewRef.current } };
        return;
      }
      const view = viewRef.current;
      const base = autoFitRef.current || searchFocusRef.current ? view : pinch.view;
      const scale = clampZoomScale((base.scale * pair.distance) / pinch.distance, base.scale);
      const ratio = scale / base.scale;
      const x = pair.x - (pinch.x - base.x) * ratio;
      const y = pair.y - (pinch.y - base.y) * ratio;
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        (scale === view.scale && x === view.x && y === view.y)
      )
        return;
      if (base === view) pinch.view = { ...view };
      setAutoFitEnabled(false);
      searchFocusRef.current = null;
      Object.assign(view, { scale, x, y });
      scheduleDraw();
      return;
    }

    if (previous && dragNodeRef.current) {
      movedRef.current += Math.abs(sx - previous.x) + Math.abs(sy - previous.y);
      if (movedRef.current < 4) return;
      searchFocusRef.current = null;
      const w = screenToWorld(sx, sy);
      startSimulationRef.current();
      simulationRef.current?.pin(dragNodeRef.current.id, w.x, w.y);
      hitIndexRef.current = null;
      scheduleDraw();
      return;
    }
    if (previous && panRef.current) {
      movedRef.current += Math.abs(sx - previous.x) + Math.abs(sy - previous.y);
      if (movedRef.current < 4) return;
      setAutoFitEnabled(false);
      searchFocusRef.current = null;
      viewRef.current.x += sx - panRef.current.x;
      viewRef.current.y += sy - panRef.current.y;
      panRef.current = { x: sx, y: sy };
      scheduleDraw();
      return;
    }

    if (e.pointerType === 'touch') return;
    const hit = nodeAt(sx, sy);
    if (hit !== hoverRef.current) {
      hoverRef.current = hit;
      setHoverNode(hit);
      scheduleDraw();
    }
    if (hit && tooltipRef.current) {
      tooltipRef.current.style.left = `${sx + 14}px`;
      tooltipRef.current.style.top = `${sy + 14}px`;
    }
    if (wrapRef.current) wrapRef.current.style.cursor = hit ? 'pointer' : 'grab';
  }

  function endPointer(e: React.PointerEvent<HTMLDivElement>, cancelled = false) {
    if (!pointersRef.current.delete(e.pointerId)) return;
    const node = dragNodeRef.current;
    if (node) {
      simulationRef.current?.release(node.id);
    }
    const clicked =
      !cancelled &&
      pointersRef.current.size === 0 &&
      movedRef.current < 4 &&
      (node || panRef.current);
    dragNodeRef.current = null;
    panRef.current = null;
    pinchRef.current = null;
    const pair = pointerPair();
    if (pair) pinchRef.current = { ...pair, view: { ...viewRef.current } };
    else if (pointersRef.current.size) {
      panRef.current = pointersRef.current.values().next().value!;
    }
    if (e.currentTarget.hasPointerCapture?.(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
    if (clicked) {
      hoverRef.current = null;
      setHoverNode(null);
      clickedNode.current = node;
    }
    if (node || clicked) scheduleDraw();
  }

  function onWheel(e: React.WheelEvent<HTMLDivElement>) {
    if (!e.deltaY) return;
    const v = viewRef.current;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const next = clampZoomScale(v.scale * factor, v.scale);
    if (next === v.scale) return;
    const rect = wrapRef.current!.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const wx = (mx - v.x) / v.scale;
    const wy = (my - v.y) / v.scale;
    const x = mx - wx * next;
    const y = my - wy * next;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    setAutoFitEnabled(false);
    searchFocusRef.current = null;
    v.scale = next;
    v.x = x;
    v.y = y;
    scheduleDraw();
  }

  const hoverNode = showHoverSummary ? hoveredNode : null;
  const canvas = (
    <div
      ref={wrapRef}
      className="weq-graph-canvas-wrap"
      data-weq-force-click="profile"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onClick={(event) => {
        const element = event.currentTarget;
        const force = isForceClick(event.nativeEvent);
        const rect = force ? element.getBoundingClientRect() : undefined;
        const node = rect
          ? nodeAt(event.clientX - rect.left, event.clientY - rect.top)
          : clickedNode.current;
        clickedNode.current = undefined;
        if (node === undefined || (force && !node)) return;
        searchFocusRef.current = null;
        const trigger = node
          ? {
              element,
              hitTest: (point: MouseEvent) => {
                const rect = element.getBoundingClientRect();
                return nodeAt(point.clientX - rect.left, point.clientY - rect.top)?.id === node.id;
              },
            }
          : undefined;
        onSelect(node, { x: event.clientX, y: event.clientY, trigger }, event);
      }}
      onPointerUp={(e) => endPointer(e)}
      onPointerCancel={(e) => endPointer(e, true)}
      onLostPointerCapture={(e) => endPointer(e, true)}
      onPointerLeave={(e) => {
        if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) endPointer(e, true);
        hoverRef.current = null;
        setHoverNode(null);
      }}
      onWheel={onWheel}
    >
      <canvas ref={canvasRef} className="weq-graph-canvas" />
      {simulationError ? (
        <div className="weq-graph-state" role="alert">
          <span>图谱布局失败：{simulationError}</span>
          <button
            className="weq-graph-icon-btn"
            type="button"
            title="重试图谱布局"
            aria-label="重试图谱布局"
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onClick={() => setAttempt((value) => value + 1)}
          >
            <RefreshCw size={18} />
          </button>
        </div>
      ) : null}
      <div
        ref={tooltipRef}
        className="weq-graph-tooltip"
        style={{ display: hoverNode ? 'block' : 'none' }}
      >
        {hoverNode ? (
          <>
            <strong data-privacy-sensitive>{graphNodeLabel(hoverNode)}</strong>
            {hoverNode.kind === 'person' ? (
              <span>
                {hoverNode.isFriend ? '好友' : '群友'} · 共{' '}
                <span className="weq-number weq-number-inherit">{hoverNode.groupCount}</span> 群
                <NumericText>
                  {hoverNode.intimacy ? ` · 亲密度 ${hoverNode.intimacy}` : ''}
                </NumericText>
              </span>
            ) : (
              <span>
                <span className="weq-number weq-number-inherit">{hoverNode.memberCount}</span> 人 ·
                命中 <span className="weq-number weq-number-inherit">{hoverNode.sharedCount}</span>{' '}
                位
                {hoverNode.myLevel ? (
                  <NumericText>{` · 我的等级 ${hoverNode.myLevel}`}</NumericText>
                ) : (
                  ''
                )}
              </span>
            )}
          </>
        ) : null}
      </div>
    </div>
  );

  return (
    <>
      {canvas}
      <div className="weq-graph-canvas-actions">
        {searchControl}
        <button
          type="button"
          title="重新生成"
          aria-label="重新生成"
          disabled={preparing || previewingNodeCount}
          onClick={() => {
            setAutoFitEnabled(true);
            regenerateRequestedRef.current = true;
            setAttempt((value) => value + 1);
          }}
        >
          <RotateCcw size={18} />
        </button>
        <button
          type="button"
          title="适应全部"
          aria-label="适应全部"
          aria-pressed={autoFitEnabled}
          onClick={() => {
            setAutoFitEnabled(true);
            searchFocusRef.current = null;
            fitView();
          }}
        >
          <Scan size={18} />
        </button>
      </div>
    </>
  );
}
