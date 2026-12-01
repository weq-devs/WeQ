import { makeGroupNode, rankGroups } from './graphGroups';
import type { GraphView } from './graphLayout';
import type { GraphRangeInput, GraphRangeMode } from './graphRangeLinks';
import { makePersonNode, rankPeople } from './graphPeople';
import type { GNode, GraphSettings, RelationGraphData, RenderableGraph } from './types';

const PREVIEW_TRANSITION_MS = 120;
const MIN_BATCH_INTERVAL_MS = 40;
const MAX_BATCH_INTERVAL_MS = 120;
const NODE_PREPARATION_BUDGET_MS = 4;

type GraphNodeSettings = Pick<
  GraphSettings,
  | 'groupFilterMode'
  | 'groupFilter'
  | 'friendsOnly'
  | 'intimacySize'
  | 'groupLevelSize'
  | 'minCommon'
> & {
  mode: GraphRangeMode;
};

export interface GraphNodeSource {
  nodeAt: (index: number) => GNode | undefined;
  mode: GraphRangeMode;
  getInput: () => GraphRangeInput;
}

/** 仅在拖到原图之外时准备排序。节点元数据也按实际显示数量创建。 */
export function createGraphNodeSource(
  data: RelationGraphData,
  settings: GraphNodeSettings,
): GraphNodeSource {
  let groups: ReturnType<typeof rankGroups> | undefined;
  let people: ReturnType<typeof rankPeople<RelationGraphData['nodes'][number]>> | undefined;
  let input: GraphRangeInput | undefined;
  return {
    mode: settings.mode,
    getInput() {
      input ??= {
        data: {
          groups: settings.mode === 'groups' ? data.groups : [],
          nodes: data.nodes.map(({ groupCodes, isFriend }) => ({ groupCodes, isFriend })),
        },
        settings,
      };
      return input;
    },
    nodeAt(index) {
      if (settings.mode === 'groups') {
        groups ??= rankGroups(data, settings);
        const group = groups[index];
        return group && makeGroupNode(group, settings.groupLevelSize);
      }
      people ??= rankPeople(data, settings);
      const person = people[index];
      return person && makePersonNode(person.raw, person.groups.length, settings.intimacySize);
    },
  };
}

export interface GraphNodeCountPreview {
  graph: RenderableGraph;
  source: GraphNodeSource;
  nodes: GNode[];
  displayed: GNode[];
  alpha?: number;
  original: GNode[];
  originalById: Map<string, GNode>;
  extra: GNode[];
  batchStartedAt?: number;
  batchInterval: number;
  nextBatchAt: number;
  committedCount?: number;
}

export interface GraphNodeCountTarget {
  source: GraphNodeSource;
  count: number;
  changedAt: number;
}

interface PreviewViewport {
  view: GraphView;
  w: number;
  h: number;
}

function positionNewNode(node: GNode, index: number, { view, w, h }: PreviewViewport) {
  // 以现有视口为范围放置新节点，手动缩放时也能看见增量。
  const angle = index * Math.PI * (3 - Math.sqrt(5));
  const distance = Math.sqrt((index * 0.61803398875 + 0.3) % 1);
  node.x = (w * (0.5 + 0.4 * distance * Math.cos(angle)) - view.x) / view.scale;
  node.y = (h * (0.55 + 0.38 * distance * Math.sin(angle)) - view.y) / view.scale;
}

export function startGraphNodeCountPreview(
  graph: RenderableGraph,
  source: GraphNodeSource,
  viewport: PreviewViewport,
  priorNodes?: GNode[],
): GraphNodeCountPreview {
  const priorById = priorNodes && new Map(priorNodes.map((node) => [node.id, node]));
  const original = graph.nodes.map((node, index) => {
    const copy = { ...node };
    if (priorById) {
      const prior = priorById.get(node.id);
      if (prior) ({ x: copy.x, y: copy.y, vx: copy.vx, vy: copy.vy } = prior);
      else if (node.kind !== 'self') positionNewNode(copy, index, viewport);
      else {
        const { view, w, h } = viewport;
        copy.x = (w * 0.5 - view.x) / view.scale;
        copy.y = (h * 0.5 - view.y) / view.scale;
      }
    }
    return copy;
  });
  const nodes = [original[original.length - 1]!, ...original.slice(0, -1)];
  return {
    graph,
    source,
    original,
    originalById: new Map(original.map((node) => [node.id, node])),
    nodes,
    displayed: nodes,
    extra: [],
    batchInterval: MIN_BATCH_INTERVAL_MS,
    nextBatchAt: 0,
  };
}

export function finishGraphNodeCountBatch(preview: GraphNodeCountPreview, now: number) {
  const started = preview.batchStartedAt;
  if (started === undefined) return;
  preview.batchStartedAt = undefined;
  preview.batchInterval = Math.min(
    MAX_BATCH_INTERVAL_MS,
    Math.max(MIN_BATCH_INTERVAL_MS, 2 * (now - started)),
  );
  preview.nextBatchAt = started + preview.batchInterval;
}

export function advanceGraphNodeCountPreview(
  preview: GraphNodeCountPreview,
  target: GraphNodeCountTarget,
  viewport: PreviewViewport,
  reducedMotion: boolean,
  now: number,
) {
  const { original, extra } = preview;
  const nodes = preview.nodes.slice();
  preview.nodes = nodes;
  const remaining = target.count - nodes.length;
  const batches = reducedMotion
    ? 1
    : Math.max(
        1,
        Math.ceil((target.changedAt + PREVIEW_TRANSITION_MS - now) / preview.batchInterval),
      );
  const next = nodes.length + Math.sign(remaining) * Math.ceil(Math.abs(remaining) / batches);
  if (next < nodes.length) {
    nodes.length = next;
    return;
  }
  const deadline = performance.now() + NODE_PREPARATION_BUDGET_MS;
  while (nodes.length < next) {
    const index = nodes.length - 1;
    const offset = index - original.length + 1;
    let node = offset < 0 ? original[index] : extra[offset];
    if (!node) {
      node = preview.source.nodeAt(index);
      if (!node) {
        target.count = nodes.length;
        return;
      }
      positionNewNode(node, index, viewport);
      extra[offset] = node;
    }
    nodes.push(node);
    if (nodes.length % 64 === 0 && performance.now() >= deadline) break;
  }
}
