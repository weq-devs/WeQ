import type { GroupGraphInput } from './graphGroups';
import type { GraphPosition, GraphSimulationGraph } from './graphLayout';
import type { GraphRangeInput, GraphRangeMode } from './graphRangeLinks';
import type { PeopleGraphInput } from './graphPeople';
import type { CompactPeopleSimulation } from './graphTopology';
import type { BuiltGraph, CompactPeopleGraph, GNode, GraphSettings } from './types';

type SimulationStart = { previous: GraphPosition[]; repulsion?: number; alpha?: number };

export type GraphSimulationCommand =
  | { type: 'build'; data: PeopleGraphInput; settings: GraphSettings }
  | { type: 'build-groups'; data: GroupGraphInput; settings: GraphSettings }
  | ({ type: 'start-built' } & SimulationStart)
  | ({ type: 'init-compact'; graph: CompactPeopleSimulation } & SimulationStart)
  | ({ type: 'init'; graph: GraphSimulationGraph } & SimulationStart)
  | { type: 'set-repulsion'; value: number; revision: number }
  | { type: 'pin'; id: string; x: number; y: number; revision: number }
  | { type: 'release'; id: string; revision: number }
  | {
      type: 'resize-range';
      id: number;
      count: number;
      mode: GraphRangeMode;
      added: GNode[];
      input?: GraphRangeInput;
    }
  | { type: 'recycle'; buffer: ArrayBuffer };

export type GraphSimulationEvent =
  | { type: 'built'; graph: CompactPeopleGraph }
  | { type: 'built-groups'; graph: BuiltGraph & { availableNodeCount: number } }
  | {
      type: 'frame';
      buffer: ArrayBuffer;
      revision: number;
      ended: boolean;
      stepMs?: number;
      range?: { id: number; alpha: number };
    }
  | { type: 'error'; message: string };

/** 每个节点依次保存 x、y、vx、vy，保持原模拟的双精度坐标。 */
export const GRAPH_POSITION_STRIDE = 4;
