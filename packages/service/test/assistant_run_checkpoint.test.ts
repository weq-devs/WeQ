import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AssistantService,
  type AssistantTaskEvent,
  type AssistantTools,
} from '../src/account/assistant';
import { ConversationStore } from '../src/account/agentlab_conversation';
import { TokenUsageStore } from '../src/account/agentlab_usage';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const sse = (delta: object) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
const textResponse = (text: string) => new Response(sse({ content: text }) + 'data: [DONE]\n\n');

/**
 * 回归：有副作用工具执行前，断点必须已同步提交到磁盘。否则进程在工具生效后、
 * 去抖落盘前被杀，恢复时缺少「该调用执行中」的标记，可能重复执行写操作。
 */
it('写工具开始执行前断点已落盘，且标注执行中的调用不要自动重放', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-assistant-checkpoint-'));
  dirs.push(dir);
  let snapshotAtToolEntry: string | null = null;
  const tools: AssistantTools = {
    specs: () => [
      {
        type: 'function',
        function: { name: 'write_fixture', description: 'fixture', parameters: {} },
      },
    ],
    isReadOnly: () => false,
    run: vi.fn(async () => {
      // 工具入口（尚未产生任何结果）读取磁盘上的断点：必须已经存在且包含本调用。
      const file = join(dir, 'assistant_runs', `${sessionId}.json`);
      snapshotAtToolEntry = existsSync(file) ? readFileSync(file, 'utf-8') : null;
      return { ok: true };
    }),
  };
  const service = new AssistantService(
    dir,
    () => ({ baseUrl: 'https://fixture.invalid', apiKey: 'fixture', model: 'fixture' }),
    new TokenUsageStore(join(dir, 'usage.json')),
    new ConversationStore(join(dir, 'conversation.json')),
    tools,
  );
  service.setConfig({ model: { providerId: 'fixture', model: 'fixture' } });
  const sessionId = service.createSession().id;
  const events: AssistantTaskEvent[] = [];

  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      ++calls === 1
        ? new Response(
            sse({
              tool_calls: [
                {
                  index: 0,
                  id: 'tool-write-1',
                  type: 'function',
                  function: { name: 'write_fixture', arguments: '{}' },
                },
              ],
            }) + 'data: [DONE]\n\n',
          )
        : textResponse('完成'),
    ),
  );

  service.submitMessage({ requestId: 'r1', sessionId, text: '写入数据', mode: 'interrupt' }, (e) =>
    events.push(e),
  );
  await vi.waitFor(() => expect(service.getQueue(sessionId).running).toBe(false));

  expect(tools.run).toHaveBeenCalledTimes(1);
  expect(snapshotAtToolEntry, '工具执行前断点应已同步落盘').not.toBeNull();
  const snapshot = JSON.parse(snapshotAtToolEntry!) as {
    status: string;
    messages: Array<{ role: string; tool_call_id?: string; content?: string }>;
  };
  expect(snapshot.status).toBe('running');
  const checkpoint = snapshot.messages.find(
    (m) => m.role === 'tool' && m.tool_call_id === 'tool-write-1',
  );
  expect(checkpoint?.content).toContain('不要自动重放');
});
