import { parentPort } from 'node:worker_threads';
import {
  createGroupInteractionAggregator,
  type RawInteractionRow,
  type RawSentSpeechRow,
} from '@weq/db';
import { warmJiebaDict } from '../text_segment';
import { createVoiceAggregator } from './pages/voice/aggregate';

type RequestMessage =
  | { id: number; kind: 'voice:start'; jobId: number; jiebaDirs: readonly (string | null)[] }
  | { id: number; kind: 'voice:batch'; jobId: number; rows: readonly RawSentSpeechRow[] }
  | { id: number; kind: 'voice:finish'; jobId: number }
  | {
      id: number;
      kind: 'interactions:start';
      jobId: number;
      senderUid?: string;
      selfUin?: bigint;
    }
  | {
      id: number;
      kind: 'interactions:group';
      jobId: number;
      groupCode: string;
      rows: readonly RawInteractionRow[];
    }
  | { id: number; kind: 'interactions:finish'; jobId: number }
  | { id: number; kind: 'abort'; jobId: number };

const port = parentPort;
if (!port) throw new Error('annualReportWorker must run inside worker_threads');

const voiceJobs = new Map<number, ReturnType<typeof createVoiceAggregator>>();
const interactionJobs = new Map<number, ReturnType<typeof createGroupInteractionAggregator>>();

port.on('message', (msg: RequestMessage) => {
  void handle(msg)
    .then((value) => {
      port.postMessage({ id: msg.id, value });
    })
    .catch((error: unknown) => {
      port.postMessage({
        id: msg.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
});

async function handle(msg: RequestMessage): Promise<unknown> {
  switch (msg.kind) {
    case 'voice:start':
      if (msg.jiebaDirs.length > 0) await warmJiebaDict(msg.jiebaDirs);
      voiceJobs.set(msg.jobId, createVoiceAggregator());
      return true;
    case 'voice:batch': {
      const job = voiceJobs.get(msg.jobId);
      if (!job) throw new Error(`voice job ${msg.jobId} missing`);
      job.addRawBatch(msg.rows);
      return true;
    }
    case 'voice:finish': {
      const job = voiceJobs.get(msg.jobId);
      voiceJobs.delete(msg.jobId);
      if (!job) throw new Error(`voice job ${msg.jobId} missing`);
      return job.finish();
    }
    case 'interactions:start':
      interactionJobs.set(
        msg.jobId,
        createGroupInteractionAggregator({ senderUid: msg.senderUid, selfUin: msg.selfUin }),
      );
      return true;
    case 'interactions:group': {
      const job = interactionJobs.get(msg.jobId);
      if (!job) throw new Error(`interaction job ${msg.jobId} missing`);
      job.processGroup(msg.groupCode, msg.rows);
      return true;
    }
    case 'interactions:finish': {
      const job = interactionJobs.get(msg.jobId);
      interactionJobs.delete(msg.jobId);
      if (!job) throw new Error(`interaction job ${msg.jobId} missing`);
      return job.finish();
    }
    case 'abort':
      voiceJobs.delete(msg.jobId);
      interactionJobs.delete(msg.jobId);
      return true;
  }
}
