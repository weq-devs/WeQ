import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { C2cMsg } from '@weq/db';
import { GROUP_SUPPLEMENT_THRESHOLD, type AgentLabEndpoint } from '@weq/agentlab';
import { AgentLabService, type EndpointResolver } from '../src/account/agentlab';

const mocks = vi.hoisted(() => ({
  card: vi.fn(),
  chunk: vi.fn(),
  merge: vi.fn(),
}));

vi.mock('@weq/agentlab', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/agentlab')>()),
  extractPersonaCard: mocks.card,
  extractFewShots: async () => [],
  extractExpressions: async () => [],
  extractStyleVariants: async () => [],
  extractProfileChunk: mocks.chunk,
  mergeProfileParts: mocks.merge,
}));

const roots: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function buildLongC2cMessages(count: number, bodyLen: number): C2cMsg[] {
  return Array.from({ length: count }, (_, index) => ({
    msgId: BigInt(index + 100),
    msgSeq: BigInt(index + 100),
    senderUin: index % 2 ? 10002n : 10001n,
    senderUid: index % 2 ? 'u_peer' : 'u_self',
    targetUid: 'u_peer',
    sendTime: BigInt(1_700_000_000 + index * 300),
    elements: [
      {
        kind: 'text',
        textContent: `${index % 2 ? '回复' : '提问'}${index}：${'内容'.repeat(Math.ceil(bodyLen / 2))}`,
      },
    ],
  })).reverse() as unknown as C2cMsg[];
}

describe('AgentLabService model-budgeted extraction and hydration', () => {
  it('restores deep profile chunk concurrency to 3 on 128K models and keeps 1 on 32K models', async () => {
    const measurePeakConcurrency = async (contextWindowTokens: number) => {
      const root = mkdtempSync(join(tmpdir(), `weq-agentlab-conc-${contextWindowTokens}-`));
      roots.push(root);
      mocks.card.mockResolvedValue({
        summary: '概要',
        tone: '自然',
        habits: [],
        interests: [],
        values: [],
      });
      mocks.merge.mockImplementation(async (_ep, _name, parts) => parts[parts.length - 1]);

      let active = 0;
      let peak = 0;
      mocks.chunk.mockImplementation(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return {
          facts: ['事实'],
          relationship: '朋友',
          reactionPatterns: [],
          boundaries: [],
          sharedEvents: [],
        };
      });

      // 生成足够多轮次以切出至少 4 个深层画像分块（在 25K 块预算下 > 75K 字符）。
      const messages = buildLongC2cMessages(320, 360);
      const session = {
        context: { uin: '10001' },
        uidMap: { sortNoByUid: () => undefined },
        profileInfo: { getProfileByUin: async () => null, getProfile: async () => null },
        c2cMsgs: { listLatest: async () => messages, listBefore: async () => [] },
      } as unknown as AccountSession;
      const resolve: EndpointResolver = () =>
        ({
          baseUrl: 'https://fixture.invalid',
          apiKey: 'fixture',
          model: `model-${contextWindowTokens}`,
          requestProperties: { contextWindowTokens },
        }) satisfies AgentLabEndpoint;

      const service = new AgentLabService(session, root, resolve);
      await service.buildFromC2c({
        personaId: `conc-${contextWindowTokens}`,
        targetUid: 'u_peer',
        mode: 'private',
        models: { chat: { useDefault: true } },
      });
      return { peak, calls: mocks.chunk.mock.calls.length };
    };

    const large = await measurePeakConcurrency(128_000);
    expect(large.calls).toBeGreaterThanOrEqual(3);
    expect(large.peak).toBe(3);

    const compact = await measurePeakConcurrency(32_768);
    expect(compact.calls).toBeGreaterThanOrEqual(3);
    expect(compact.peak).toBe(1);
  });

  it('hydrates local 40900 merged-forward messages into persona training corpus with second-order boundary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weq-agentlab-hydrate-'));
    roots.push(root);
    let capturedCorpus = '';
    mocks.card.mockImplementation(async (_ep, _name, _stats, corpusText: string) => {
      capturedCorpus = corpusText;
      return { summary: '概要', tone: '自然', habits: [], interests: [], values: [] };
    });
    mocks.chunk.mockResolvedValue({
      facts: [],
      relationship: '',
      reactionPatterns: [],
      boundaries: [],
      sharedEvents: [],
    });
    mocks.merge.mockImplementation(async (_ep, _name, parts) => parts[parts.length - 1]);

    const filler = buildLongC2cMessages((GROUP_SUPPLEMENT_THRESHOLD + 2) * 2, 20);
    const forwardMsg = {
      msgId: 9999n,
      msgSeq: 9999n,
      senderUin: 10002n,
      senderUid: 'u_peer',
      targetUid: 'u_peer',
      sendTime: 1_700_999_999n,
      elements: [{ kind: 'multiMsg', xmlContent: '<title>讨论纪要</title>' }],
    } as unknown as C2cMsg;
    const messages = [forwardMsg, ...filler];

    const session = {
      context: { uin: '10001' },
      uidMap: { sortNoByUid: () => undefined },
      profileInfo: { getProfileByUin: async () => null, getProfile: async () => null },
      c2cMsgs: { listLatest: async () => messages, listBefore: async () => [] },
      forwardMsgs: {
        listForMessages: vi.fn(
          async () =>
            new Map([
              [
                9999n,
                [
                  {
                    senderUin: 30002n,
                    sendNick: '群友甲',
                    sendTime: 1_700_999_900n,
                    elements: [{ elementType: 1, textContent: '下周三下午三点评审方案' }],
                  },
                ],
              ],
            ]),
        ),
      },
    } as unknown as AccountSession;

    const resolve: EndpointResolver = () => ({
      baseUrl: 'https://fixture.invalid',
      apiKey: 'fixture',
      model: 'large-chat',
      requestProperties: { contextWindowTokens: 128_000 },
    });

    const service = new AgentLabService(session, root, resolve);
    await service.buildFromC2c({
      personaId: 'hydrate-clone',
      targetUid: 'u_peer',
      mode: 'private',
      models: { chat: { useDefault: true } },
    });

    expect(capturedCorpus).toContain('<forwarded_messages>');
    expect(capturedCorpus).toContain('下周三下午三点评审方案');
  });
});
