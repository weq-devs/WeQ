import {
  makeSelfNode,
  peopleLinkDistance,
  peopleSelfLink,
  type PeopleGraphInput,
  preparePeople,
} from './graphPeople';
import { forEachIntersection } from './intersections';
import type { PackedLinkEdges } from './graphLinkForce';
import type { CompactPeopleGraph, GraphSettings, GraphTopology } from './types';

export const COMPACT_PEOPLE_NODE_THRESHOLD = 1000;

function indexIncidences(nodeCount: number, endpoints: Uint32Array) {
  const offsets = new Uint32Array(nodeCount + 1);
  for (const node of endpoints) offsets[node + 1]!++;
  for (let i = 0; i < nodeCount; i++) offsets[i + 1]! += offsets[i]!;
  const cursors = offsets.slice(0, nodeCount);
  const incidentEdges = new Uint32Array(endpoints.length);
  for (let edge = 0; edge < endpoints.length / 2; edge++) {
    incidentEdges[cursors[endpoints[2 * edge]!]!++] = edge;
    incidentEdges[cursors[endpoints[2 * edge + 1]!]!++] = edge;
  }
  return { offsets, incidentEdges };
}

/** 与原标签传播使用相同的成员顺序、权重及同分规则。 */
function detectCommunities(count: number, topology: GraphTopology) {
  const { endpoints, weights, offsets, incidentEdges } = topology;
  const labels = Uint32Array.from({ length: count }, (_, i) => i);
  const scores = new Float64Array(count);
  const touched = new Uint32Array(count);
  for (let iter = 0; iter < 10; iter++) {
    let changed = false;
    for (let i = 0; i < count; i++) {
      let size = 0;
      let best = labels[i]!;
      let bestScore = 0;
      // 原标签传播排除「我」，每位成员的最后一条边正是其与「我」的连线。
      const end = offsets[i + 1]! - 1;
      for (let j = offsets[i]!; j < end; j++) {
        const edge = incidentEdges[j]!;
        const source = endpoints[edge * 2]!;
        const target = endpoints[edge * 2 + 1]!;
        const label = labels[source === i ? target : source]!;
        if (!scores[label]) touched[size++] = label;
        const score = scores[label]! + weights[edge]!;
        scores[label] = score;
        if (score > bestScore || (score === bestScore && label < best)) {
          best = label;
          bestScore = score;
        }
      }
      for (let j = 0; j < size; j++) scores[touched[j]!] = 0;
      if (best !== labels[i]) {
        labels[i] = best;
        changed = true;
      }
    }
    if (!changed) break;
  }
  let communityCount = 0;
  for (let i = 0; i < count; i++) {
    const label = labels[i]!;
    if (!scores[label]) scores[label] = ++communityCount;
    labels[i] = scores[label]! - 1;
  }
  return { labels, communityCount };
}

export function buildCompactPeopleGraph(
  data: PeopleGraphInput,
  settings: GraphSettings,
): CompactPeopleGraph {
  const { nodes, groups, availableNodeCount } = preparePeople(data, settings);
  const self = nodes.length;
  let weights = new Float32Array(self);
  let endpoints = new Uint32Array(self * 2);
  let count = 0;
  function addEdge(source: number, target: number, weight: number) {
    if (count === weights.length) {
      const capacity = Math.max(1, count * 2);
      const nextWeights = new Float32Array(capacity);
      const nextEndpoints = new Uint32Array(capacity * 2);
      nextWeights.set(weights);
      nextEndpoints.set(endpoints);
      weights = nextWeights;
      endpoints = nextEndpoints;
    }
    weights[count] = weight;
    endpoints[count * 2] = source;
    endpoints[count * 2 + 1] = target;
    count++;
  }

  forEachIntersection(groups, settings.minCommon, addEdge);
  for (let i = 0; i < self; i++) addEdge(self, i, groups[i]!.length);
  // 只保留已用的边，缓存和转移时不占用增长过程中预留的容量。
  weights = weights.slice(0, count);
  endpoints = endpoints.slice(0, count * 2);
  const topology = { endpoints, weights, ...indexIncidences(self + 1, endpoints) };
  const { labels, communityCount } = detectCommunities(self, topology);
  for (let i = 0; i < self; i++) nodes[i]!.community = labels[i]!;
  nodes.push(makeSelfNode(data.selfUin));
  return {
    nodes,
    topology,
    communityCount,
    availableNodeCount,
    intimacyPull: settings.intimacyPull,
  };
}

export type CompactPeopleSimulation = Omit<CompactPeopleGraph, 'topology'> & {
  topology: Pick<GraphTopology, 'endpoints' | 'weights' | 'offsets'>;
};

export function packCompactPeopleLinks(graph: CompactPeopleSimulation): PackedLinkEdges {
  const { endpoints, weights, offsets } = graph.topology;
  const count = weights.length;
  const source = new Uint32Array(count);
  const target = new Uint32Array(count);
  const distances = new Float64Array(count);
  const strengths = new Float64Array(count);
  const biases = new Float64Array(count);
  const self = graph.nodes.length - 1;
  for (let i = 0; i < count; i++) {
    const a = endpoints[i * 2]!;
    const b = endpoints[i * 2 + 1]!;
    const degreeA = offsets[a + 1]! - offsets[a]!;
    const degreeB = offsets[b + 1]! - offsets[b]!;
    source[i] = a * 4;
    target[i] = b * 4;
    biases[i] = degreeA / (degreeA + degreeB);
    if (a === self) {
      const link = peopleSelfLink(graph.nodes[b]!.weight, weights[i]!, graph.intimacyPull);
      distances[i] = link.dist;
      strengths[i] = link.strength;
    } else {
      distances[i] = peopleLinkDistance(weights[i]!);
      strengths[i] = 1 / Math.min(degreeA, degreeB);
    }
  }
  return { source, target, distances, strengths, biases };
}
