// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { databaseRequestPriority } from '@weq/db';
import { AiImageProcessor } from '@weq/agentlab';
import {
  createHeavyQueryLimiter,
  isBudgetTimeout,
  runHeavyMcpQuery,
} from '../src/main/mcp/heavy_query_guard';
import { listUnreadConversationsForTool } from '../src/main/mcp/unread_tools';
import { sampleDbTableForTool } from '../src/main/mcp/db_sample_tool';
import { listCapabilityInput } from '../src/main/mcp/capability_tools';
import { isMcpTool, isReadOnlyTool, MCP_WRITE_TOOLS } from '../src/main/mcp/tool_permissions';
import { FRONTEND_CAPABILITIES } from '../src/main/mcp/frontend_capabilities';
import { AI_TOOLS } from '../src/main/mcp/tools';
import type { AccountServices } from '../src/main/context/app_context';

describe('heavy_query_guard (Issue #138)', () => {
  it('serializes concurrent heavy queries and drops aborted waiters without leaking slots', async () => {
    const limiter = createHeavyQueryLimiter(1);
    const releaseFirst = await limiter.acquire();
    expect(limiter.activeCount).toBe(1);

    const abort = new AbortController();
    const abortedWait = limiter.acquire(abort.signal);
    const thirdWait = limiter.acquire();
    expect(limiter.queuedCount).toBe(2);

    abort.abort(new DOMException('cancelled', 'AbortError'));
    await expect(abortedWait).rejects.toThrow();
    expect(limiter.queuedCount).toBe(1);

    releaseFirst();
    const releaseThird = await thirdWait;
    expect(limiter.activeCount).toBe(1);
    expect(limiter.queuedCount).toBe(0);

    releaseThird();
    expect(limiter.activeCount).toBe(0);
  });

  it('runs heavy queries under background priority and detects budget timeout vs caller abort', async () => {
    const limiter = createHeavyQueryLimiter(1);
    const observed = await runHeavyMcpQuery({ timeoutMs: 1_000, limiter }, async (ctx) => ({
      priority: databaseRequestPriority(),
      timedOut: ctx.timedOut(),
    }));
    expect(observed).toEqual({ priority: 'background', timedOut: false });

    const budgetOnly = new AbortController();
    budgetOnly.abort(new DOMException('timeout', 'TimeoutError'));
    expect(isBudgetTimeout(budgetOnly.signal.reason, budgetOnly.signal)).toBe(true);

    const caller = new AbortController();
    caller.abort(new DOMException('client closed', 'AbortError'));
    expect(isBudgetTimeout(caller.signal.reason, budgetOnly.signal, caller.signal)).toBe(false);
  });
});

describe('AiImageProcessor visionTimeoutMs fallback (Issue #138)', () => {
  it('passes custom visionTimeoutMs and falls back to OCR when vision times out', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((_url, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;

    try {
      const processor = new AiImageProcessor({
        mode: () => 'vision',
        vision: () => ({
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'secret-key',
          model: 'vision-test',
        }),
        load: async () => ({ dataUrl: 'data:image/png;base64,AAAA', key: 'img-k1' }),
        ocr: async () => ({ text: 'OCR 回退文本', notes: ['本地 OCR'] }),
      });

      const started = Date.now();
      const result = await processor.prepare({
        feature: 'assistant',
        text: '',
        visionTimeoutMs: 60,
        images: [{ id: '1:0' }],
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(2_000);
      expect(result.outcomes[0]?.mode).toBe('ocr');
      expect(result.outcomes[0]?.status).toBe('read');
      expect(result.outcomes[0]?.text).toBe('OCR 回退文本');
      expect(result.outcomes[0]?.notes.some((n) => n.includes('回退 OCR'))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('listUnreadConversationsForTool', () => {
  it('filters muted groups and scopes using unreadInfo single source of truth', async () => {
    const svc = {
      recentContacts: {
        getRecentContact: vi.fn(async () => [
          {
            chatType: 1,
            msgSeq: 12n,
            senderUid: 'u_friend',
            targetUid: 'u_friend',
            targetUin: 10001n,
            sendTime: 1_792_461_600n,
            topTime: 0n,
            pinned: false,
            preview: '今晚开会吗',
            senderDisplayName: '小明',
            senderNick: '小明',
            targetDisplayName: '小明',
            senderRemark: '',
            targetAvatar: '',
            targetRemark: '老朋友',
            targetGroupNick: '',
            notifyLevel: 0,
            tempSourceGroupCode: 0n,
          },
          {
            chatType: 2,
            msgSeq: 88n,
            senderUid: 'u_other',
            targetUid: '999001',
            targetUin: 0n,
            sendTime: 1_792_461_500n,
            topTime: 0n,
            pinned: true,
            preview: '群内公告',
            senderDisplayName: '群友',
            senderNick: '群友',
            targetDisplayName: '测试免打扰群',
            senderRemark: '',
            targetAvatar: '',
            targetRemark: '',
            targetGroupNick: '',
            notifyLevel: 4,
            tempSourceGroupCode: 0n,
          },
          {
            chatType: 8,
            msgSeq: 5n,
            senderUid: 'u_Wcc5rknRRqRO8y5gxMD6sA',
            targetUid: 'u_Wcc5rknRRqRO8y5gxMD6sA',
            targetUin: 0n,
            sendTime: 1_792_461_400n,
            topTime: 0n,
            pinned: false,
            preview: '[文件] demo.mp4',
            senderDisplayName: '',
            senderNick: '',
            targetDisplayName: '',
            senderRemark: '',
            targetAvatar: '',
            targetRemark: '',
            targetGroupNick: '',
            notifyLevel: 0,
            tempSourceGroupCode: 0n,
          },
        ]),
      },
      unreadInfo: {
        getUnreadInfos: vi.fn(async () => [
          {
            uid: 'u_friend',
            chatType: 1,
            peer: '1_u_friend',
            latestSeq: '12',
            readSeq: '10',
            unreadCount: 2,
            highlights: [],
          },
          {
            uid: '999001',
            chatType: 2,
            peer: '2_999001',
            latestSeq: '88',
            readSeq: '80',
            unreadCount: 8,
            groupNotifyLevel: 4,
            highlights: [
              {
                kind: 'atMe',
                rawKind: 1,
                msgSeq: 87n,
                senderUid: 'u_other',
                sendTime: 1_792_461_490n,
                text: '@我 看看这个',
              },
            ],
          },
          {
            uid: 'u_Wcc5rknRRqRO8y5gxMD6sA',
            chatType: 8,
            peer: '8_u_Wcc5rknRRqRO8y5gxMD6sA',
            latestSeq: '5',
            readSeq: '4',
            unreadCount: 1,
          },
        ]),
      },
      groupInfo: {
        listAllGroups: vi.fn(async () => [{ groupCode: 999001n, groupName: '测试免打扰群' }]),
      },
    } as unknown as AccountServices;

    const all = await listUnreadConversationsForTool(svc, {
      scope: 'all',
      includeMuted: true,
      scanLimit: 50,
      limit: 20,
      formatTime: (s) => `t:${String(s)}`,
    });
    expect(all.unreadConversations).toBe(3);
    expect(all.totalUnreadCount).toBe(11);
    expect(all.mutedUnreadConversations).toBe(1);
    expect(all.conversations[0]).toMatchObject({
      kind: 'c2c',
      conv: 'u_friend',
      name: '老朋友',
      unreadCount: 2,
      muted: false,
    });
    expect(all.conversations[1]).toMatchObject({
      kind: 'group',
      conv: '999001',
      unreadCount: 8,
      muted: true,
    });

    const unmutedOnly = await listUnreadConversationsForTool(svc, {
      scope: 'all',
      includeMuted: false,
      scanLimit: 50,
      limit: 20,
      formatTime: (s) => `t:${String(s)}`,
    });
    expect(unmutedOnly.unreadConversations).toBe(2);
    expect(unmutedOnly.totalUnreadCount).toBe(3);
  });
});

describe('sampleDbTableForTool', () => {
  it('validates column names, caps limit, and truncates long text and blob cells', async () => {
    const getRows = vi.fn(async () => ({
      columns: [],
      rows: [
        [
          { t: 'int' as const, v: '42' },
          'a'.repeat(300),
          { t: 'blob' as const, hex: 'ab'.repeat(100), bytes: 100 },
        ],
      ],
      keys: [],
      hasRowid: true,
      nextCursor: '42',
    }));
    const svc = {
      dbExplorer: {
        getColumns: vi.fn(async () => [
          { cid: 0, name: 'id', type: 'INTEGER', notNull: true, defaultValue: null, pk: 1 },
          { cid: 1, name: 'body', type: 'TEXT', notNull: false, defaultValue: null, pk: 0 },
          { cid: 2, name: 'raw', type: 'BLOB', notNull: false, defaultValue: null, pk: 0 },
        ]),
        getRows,
      },
    } as unknown as AccountServices;

    const badOrder = await sampleDbTableForTool(svc, {
      dbPath: '/tmp/nt_msg.db',
      dbName: 'nt_msg.db',
      table: 'c2c_msg_table',
      limit: 10,
      orderBy: 'nonexistent; DROP TABLE x',
      orderDir: 'desc',
    });
    expect(badOrder.ok).toBe(false);
    expect(getRows).not.toHaveBeenCalled();

    const okRes = await sampleDbTableForTool(svc, {
      dbPath: '/tmp/nt_msg.db',
      dbName: 'nt_msg.db',
      table: 'c2c_msg_table',
      limit: 999,
      orderBy: 'id',
      orderDir: 'desc',
      columns: ['id', 'body', 'raw'],
    });
    expect(okRes.ok).toBe(true);
    expect(getRows).toHaveBeenCalledWith(
      '/tmp/nt_msg.db',
      'c2c_msg_table',
      expect.objectContaining({ limit: 50, orderBy: 'id', orderDir: 'desc' }),
    );
    const first = (okRes as { rows: Array<Record<string, unknown>> }).rows[0]!;
    expect(first.id).toBe('42');
    expect(String(first.body)).toContain('共 300 字');
    expect(first.raw).toMatchObject({ type: 'blob', bytes: 100, truncated: true });
  });
});

describe('MCP permissions, schemas, and frontend capabilities', () => {
  it('registers new tools in the right permission tiers and accepts list_capabilities limit=200', () => {
    expect(isReadOnlyTool('list_unread_conversations')).toBe(true);
    expect(isMcpTool('list_unread_conversations')).toBe(true);

    for (const writeTool of ['recall_message', 'export_conversation', 'sample_db_table']) {
      expect(isReadOnlyTool(writeTool)).toBe(false);
      expect(MCP_WRITE_TOOLS.has(writeTool)).toBe(true);
    }

    expect(FRONTEND_CAPABILITIES.some((cap) => cap.name === 'list_qzone_album_photos')).toBe(true);
    expect(listCapabilityInput.parse({ source: 'weq', limit: 200 }).limit).toBe(200);
  });

  it('exposes timeoutMs on every heavy-scan MCP tool in AI_TOOLS', () => {
    const heavyToolNames = [
      'search_messages',
      'search_in_conversation',
      'find_people_who_mentioned',
      'get_buddy_analytics',
      'inspect_timeline',
      'rank_friends_by_activity',
      'rank_my_groups_by_activity',
      'get_group_activity',
      'get_daily_digest',
      'get_period_overview',
      'compare_periods',
      'sample_db_table',
    ];
    for (const name of heavyToolNames) {
      const entry = AI_TOOLS.find((tool) => tool.name === name);
      expect(entry, `missing tool ${name}`).toBeDefined();
      expect(entry?.input.shape).toHaveProperty('timeoutMs');
    }
  });
});
