import { groupLinkDistance, groupMemberRows, groupSelfLink, rankGroups } from './graphGroups';
import type { GraphSimulationGraph } from './graphLayout';
import type { PackedLinkEdges } from './graphLinkForce';
import { peopleLinkDistance, peopleSelfLink, rankPeople, SELF_ID } from './graphPeople';
import { forEachIntersection } from './intersections';
import type { GNode, GraphSettings, RawGroup, RawNode } from './types';

export type GraphRangeMode = 'people' | 'groups';
export interface GraphRangeInput {
  data: {
    groups: RawGroup[];
    nodes: Array<Pick<RawNode, 'isFriend' | 'groupCodes'>>;
  };
  settings: Pick<GraphSettings, 'minCommon' | 'groupFilterMode' | 'groupFilter' | 'friendsOnly'>;
}

/** 按较后入图的端点存边，任意节点范围对应一个连续的边前缀。 */
export function createGraphRangeLinks(graph: GraphSimulationGraph, mode: GraphRangeMode) {
  const members = graph.nodes.length - 1;
  let edges = Array.isArray(graph.edges) ? graph.edges.length : graph.edges.source.length;
  let source = new Uint32Array(edges);
  let target = new Uint32Array(edges);
  let distances = new Float64Array(edges);
  let strengths = new Float64Array(edges);
  let biases = new Float64Array(edges);
  const packed: PackedLinkEdges = { source, target, distances, strengths, biases };
  let degree = new Uint32Array(members + 1);
  let activeEdges = 0;
  const ends = new Array<number>(members + 1).fill(0);
  let groupRows: number[][] | undefined;
  let peopleRows: string[][] | undefined;

  // 常规图的「我」在末尾。拖动布局把它放在 0，其他节点下标随增减保持稳定。
  const rank = (slot: number) => (slot === members ? 0 : slot + 1);
  function seedRows(visit: (a: number, b: number, distance: number) => void) {
    const links = graph.edges;
    if (Array.isArray(links)) {
      const byId = new Map(graph.nodes.map((node, slot) => [node.id, rank(slot)]));
      const endpointRank = (endpoint: string | GNode) =>
        byId.get(typeof endpoint === 'string' ? endpoint : endpoint.id)!;
      for (const link of links) {
        const a = endpointRank(link.source);
        const b = endpointRank(link.target);
        visit(Math.min(a, b), Math.max(a, b), link.dist);
      }
    } else {
      for (let i = 0; i < edges; i++) {
        const a = rank(links.source[i]! / 4);
        const b = rank(links.target[i]! / 4);
        visit(Math.min(a, b), Math.max(a, b), links.distances[i]!);
      }
    }
  }
  seedRows((_a, b) => ends[b]!++);
  for (let i = 1; i < ends.length; i++) ends[i]! += ends[i - 1]!;
  const slots = ends.slice(0, -1);
  seedRows((a, b, distance) => {
    const slot = slots[b - 1]!++;
    source[slot] = a * 4;
    target[slot] = b * 4;
    distances[slot] = distance;
  });

  function expand(nodes: GNode[], input: GraphRangeInput) {
    const previous = ends.length - 1;
    const count = nodes.length - 1;
    const added = Array.from({ length: count - previous }, () => [] as number[]);
    const append = (a: number, b: number, weight: number) =>
      added[b - previous]!.push(
        a + 1,
        mode === 'groups' ? groupLinkDistance(weight) : peopleLinkDistance(weight),
      );
    if (mode === 'groups') {
      groupRows ??= groupMemberRows(input.data, rankGroups(input.data, input.settings));
      forEachIntersection(groupRows.slice(0, count), input.settings.minCommon, append, previous);
    } else {
      peopleRows ??= rankPeople(input.data, input.settings).map(({ groups }) => groups);
      forEachIntersection(peopleRows.slice(0, count), input.settings.minCommon, append, previous);
    }
    const size = added.reduce((total, row) => total + row.length / 2 + 1, edges);
    if (size > source.length) {
      const capacity = Math.max(size, Math.ceil(source.length * 1.5));
      const nextSource = new Uint32Array(capacity);
      const nextTarget = new Uint32Array(capacity);
      const nextDistances = new Float64Array(capacity);
      nextSource.set(source);
      nextTarget.set(target);
      nextDistances.set(distances);
      source = nextSource;
      target = nextTarget;
      distances = nextDistances;
      strengths = new Float64Array(capacity);
      biases = new Float64Array(capacity);
    }
    added.forEach((row, i) => {
      const b = previous + i + 1;
      source[edges] = 0;
      target[edges] = b * 4;
      distances[edges++] =
        mode === 'groups'
          ? groupSelfLink(nodes[b]!.sharedCount ?? 0, false).dist
          : peopleSelfLink(peopleRows![b - 1]!.length).dist;
      for (let j = 0; j < row.length; j += 2) {
        source[edges] = row[j]! * 4;
        target[edges] = b * 4;
        distances[edges++] = row[j + 1]!;
      }
      ends.push(edges);
    });
  }

  return {
    packed,
    setNodes(nodes: GNode[], input?: GraphRangeInput) {
      if (nodes[0]?.id !== SELF_ID) throw new Error('群交集节点顺序不匹配');
      if (nodes.length > ends.length) {
        if (!input) throw new Error('缺少群交集成员数据');
        expand(nodes, input);
      }
      const count = ends[nodes.length - 1]!;
      if (degree.length < nodes.length) {
        const nextDegree = new Uint32Array(nodes.length);
        nextDegree.set(degree);
        degree = nextDegree;
      }
      const change = Math.sign(count - activeEdges);
      for (let i = Math.min(count, activeEdges); i < Math.max(count, activeEdges); i++) {
        degree[source[i]! / 4]! += change;
        degree[target[i]! / 4]! += change;
      }
      activeEdges = count;
      for (let i = 0; i < count; i++) {
        const a = source[i]! / 4;
        const b = target[i]! / 4;
        const degreeA = degree[a]!;
        const degreeB = degree[b]!;
        biases[i] = degreeA / (degreeA + degreeB);
        strengths[i] =
          a !== 0
            ? 1 / Math.min(degreeA, degreeB)
            : mode === 'groups'
              ? groupSelfLink(nodes[b]!.sharedCount ?? 0, degreeB > 1).strength
              : peopleSelfLink(1).strength;
      }
      packed.source = source.subarray(0, count);
      packed.target = target.subarray(0, count);
      packed.distances = distances.subarray(0, count);
      packed.strengths = strengths.subarray(0, count);
      packed.biases = biases.subarray(0, count);
    },
  };
}
