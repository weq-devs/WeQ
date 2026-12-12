import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { C2cMsg } from '@weq/db';
import { IntentSenseService } from '../src/account/intent_sense';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-suggest-obs-'));
  dirs.push(dir);
  return dir;
}

function makeTextMsg(msgId: bigint, text: string, sendTime: number): C2cMsg {
  return {
    msgId,
    msgSeq: msgId,
    senderUid: 'u_peer',
    senderUin: 20001n,
    sendTime: BigInt(sendTime),
    elements: [{ kind: 'text', textContent: text }],
  } as unknown as C2cMsg;
}

function makeImageMsg(msgId: bigint, text: string, sendTime: number): C2cMsg {
  return {
    msgId,
    msgSeq: msgId,
    senderUid: 'u_peer',
    senderUin: 20001n,
    sendTime: BigInt(sendTime),
    elements: [
      { kind: 'text', textContent: text },
      { kind: 'pic', fileName: `p_${msgId}.jpg`, md5Hex: `md5_${msgId}` },
    ],
  } as unknown as C2cMsg;
}

function makeSession(msgs: C2cMsg[]): AccountSession {
  return {
    selfUid: 'u_self',
    context: { uin: 10001n },
    uidMap: {
      sortNoByUid: vi.fn(() => undefined),
    },
    c2cMsgs: {
      listLatest: vi.fn(async (_partition: unknown, limit: number) =>
        [...msgs].reverse().slice(0, limit),
      ),
      listByMsgIds: vi.fn(async (ids: bigint[]) => msgs.filter((m) => ids.includes(m.msgId))),
      messageSendStatuses: vi.fn(async () => new Map<string, number>()),
    },
    groupMsgs: {
      listLatest: vi.fn(async () => []),
      listByMsgIds: vi.fn(async () => []),
      messageSendStatuses: vi.fn(async () => new Map<string, number>()),
    },
    forwardMsgs: {
      listForMessages: vi.fn(async () => new Map()),
    },
  } as unknown as AccountSession;
}

function stubSuggestionFetch(replyText = '好的没问题') {
  let calls = 0;
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls++;
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: JSON.stringify({
                  summary: '对方发来消息',
                  replies: [{ text: replyText, tone: '自然' }],
                }),
              },
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }),
  );
  return { getCalls: () => calls, bodies };
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('intent suggestion observability, preprocess skip, and burst merge', () => {
  it('skipSuggestionPreprocess aborts remaining image work and completes model generation', async () => {
    const dir = makeDir();
    const msgs = [
      makeImageMsg(1n, '第一张图', 1700000100),
      makeImageMsg(2n, '第二张图', 1700000110),
    ];
    const fetchSpy = stubSuggestionFetch('我先按文字回复你');

    let prepareCalls = 0;
    let releaseSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const svc = new IntentSenseService(makeSession(msgs), dir, {
      resolveEndpoint: (ref) => ({ baseUrl: 'http://api', apiKey: 'k', model: ref.model }),
      images: {
        prepare: vi.fn(async (req) => {
          prepareCalls++;
          if (prepareCalls === 1) {
            return {
              text: req.text,
              outcomes: [
                {
                  id: req.images[0]!.id,
                  status: 'read',
                  mode: 'ocr',
                  text: '第一张图OCR',
                  notes: [],
                },
              ],
              directImages: [],
            };
          }
          releaseSecond();
          return await new Promise((_resolve, reject) => {
            req.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              {
                once: true,
              },
            );
          });
        }),
      } as never,
    });
    await svc.setConfig({
      suggestionsEnabled: true,
      suggestionProviderRef: { providerId: 'p', model: 'm' },
    });

    const pending = svc.getSuggestionRound('c2c', 'u_peer', { targetId: '2' });
    await secondStarted;

    const live = svc.getSuggestionDetails('c2c', 'u_peer');
    expect(live?.progress?.preprocessCanSkip).toBe(true);
    expect(svc.skipSuggestionPreprocess('c2c', 'u_peer')).toBe(true);

    const round = await pending;
    expect(fetchSpy.getCalls()).toBe(1);
    expect(round?.suggestions[0]?.text).toBe('我先按文字回复你');
    expect(round?.generation?.contextSummary?.preprocessSkipped).toBe(true);
    expect(round?.generation?.contextSummary?.imagesTotal).toBe(2);
    expect(round?.generation?.contextSummary?.imagesOcr).toBe(1);
    expect(round?.generation?.contextSummary?.imagesSkipped).toBe(1);
    expect(round?.generation?.timings?.modelMs).toBeTypeOf('number');
  });

  it('skipImages option bypasses image preprocessing completely', async () => {
    const dir = makeDir();
    const msgs = [makeImageMsg(1n, '看看这张图', 1700000100)];
    stubSuggestionFetch('好的稍等');
    const prepare = vi.fn();

    const svc = new IntentSenseService(makeSession(msgs), dir, {
      resolveEndpoint: (ref) => ({ baseUrl: 'http://api', apiKey: 'k', model: ref.model }),
      images: { prepare } as never,
    });
    await svc.setConfig({
      suggestionsEnabled: true,
      suggestionProviderRef: { providerId: 'p', model: 'm' },
    });

    const round = await svc.getSuggestionRound('c2c', 'u_peer', {
      refresh: true,
      skipImages: true,
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(round?.generation?.contextSummary?.imagesTotal).toBe(1);
    expect(round?.generation?.contextSummary?.imagesSkipped).toBe(1);
    expect(round?.generation?.contextSummary?.preprocessSkipped).toBe(true);
  });

  it('merges burst messages arriving during preprocessing into a single model call', async () => {
    const dir = makeDir();
    const msgs: C2cMsg[] = [makeImageMsg(1n, '第一条带图', 1700000100)];
    const fetchSpy = stubSuggestionFetch('收到两条了');

    let finishImage!: () => void;
    const imageGate = new Promise<void>((resolve) => {
      finishImage = resolve;
    });
    let imageStarted!: () => void;
    const imageStartedPromise = new Promise<void>((resolve) => {
      imageStarted = resolve;
    });

    const svc = new IntentSenseService(makeSession(msgs), dir, {
      resolveEndpoint: (ref) => ({ baseUrl: 'http://api', apiKey: 'k', model: ref.model }),
      images: {
        prepare: vi.fn(async (req) => {
          imageStarted();
          await imageGate;
          return {
            text: req.text,
            outcomes: [
              { id: req.images[0]!.id, status: 'read', mode: 'ocr', text: '图里文字', notes: [] },
            ],
            directImages: [],
          };
        }),
      } as never,
    });
    await svc.setConfig({
      suggestionsEnabled: true,
      suggestionProviderRef: { providerId: 'p', model: 'm' },
    });

    const first = svc.getSuggestionRound('c2c', 'u_peer', { targetId: '1' });
    await imageStartedPromise;

    // 预处理期间对方又连发第 2 条消息
    msgs.push(makeTextMsg(2n, '补充一句：今晚七点', 1700000105));
    const second = svc.getSuggestionRound('c2c', 'u_peer', { targetId: '2' });

    finishImage();
    const [r1, r2] = await Promise.all([first, second]);

    // 只发了一次主模型请求，且直接覆盖了最新消息 2，同时复用了第 1 条已完成图片 OCR
    expect(fetchSpy.getCalls()).toBe(1);
    expect(r1?.target.msgId).toBe('2');
    expect(r2?.target.msgId).toBe('2');
    expect(r1?.generation?.contextSummary?.imagesOcr).toBe(1);
  });
});
