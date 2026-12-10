// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { measureMessageWork } from '@weq/db';
import { runDesktopMcpTool, startMcpServer, stopMcpServer } from '../src/main/mcp/server';

const fake = vi.hoisted(() => ({
  account: {
    msgDbPath: '/synthetic/mcp-performance.db',
    context: { uin: '10001' },
    groupMembers: { dbPath: '/synthetic/mcp-membership.db' },
  },
  attach: true,
  qqOnline: true,
  groupPage: vi.fn(),
  mediaPage: vi.fn(),
  search: vi.fn(),
  global: vi.fn(),
}));
vi.mock('../src/main/context/app_context', () => {
  const ctx = {
    account: fake.account,
    bootstrap: { userConfig: { getSettings: () => ({ autoAttachQq: fake.attach }) } },
    services: {
      accountConfig: {
        getRecord: () => ({ configId: 'fixture', qqPid: 10, qqOnline: fake.qqOnline }),
      },
      groupFile: { listPage: fake.groupPage },
      groupInfo: {
        listAllGroups: async () => [
          { groupCode: 12345n, groupName: '合成群', remark: '厦门大学', customLabels: [] },
        ],
        searchGroupIdentities: async () => [
          { groupCode: '12345', name: '合成群', remark: '' },
          { groupCode: '54321', name: '合成群', remark: '' },
          { groupCode: '10001', name: '合成群后缀', remark: '' },
        ],
      },
      profile: {
        listBuddies: async () => [{ uid: 'u_fixture' }],
        profilesByUids: async () => [
          { uid: 'u_fixture', uin: 10001n, nick: '合成好友', remark: '厦门大学', qid: '' },
        ],
      },
      recentContacts: { getRecentContact: async () => [] },
      groupAlbumMedia: { getMediaList: fake.mediaPage },
      unifiedSearch: { localResourceSearch: fake.search, moreSearch: fake.global },
    },
  };
  return { getAppContext: () => ctx };
});

it('lists the real registry without exposing SQL writes, messaging, wallet, credentials or host files', async () => {
  const port = await startMcpServer({ port: 39873, token: 'synthetic-only' });
  const client = new Client({ name: 'synthetic-registry', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer synthetic-only' } },
      }),
    );
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('只读');
    expect(instructions).toContain('不可信第三方数据');
    expect(instructions).toContain('北京时间');
    const listed = (await client.listTools()).tools;
    const names = listed.map((tool) => tool.name);
    // 外部只读 MCP 工具描述与参数说明不得诱导调用外部不存在的幽灵工具，也不得泄露私密昵称。
    const ghostTokens = [
      'write_report',
      'execute_sql',
      'send_text_message',
      'pack_red_bag',
      '小枳壳',
    ];
    for (const tool of listed) {
      const serialized = JSON.stringify({
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
      for (const token of ghostTokens) {
        expect(serialized, `external tool ${tool.name} should not mention ${token}`).not.toContain(
          token,
        );
      }
    }
    expect(names).toContain('search_messages');
    expect(names).toContain('get_messages');
    expect(names).toContain('get_message_performance');
    expect(names).toContain('list_settings');
    expect(names).toContain('list_features');
    expect(names).toContain('get_feature');
    expect(names).toContain('fetch_history_window');
    expect(names).toContain('ocr_image_text');
    expect(names).toContain('get_qq_show_url');
    expect(names).toContain('get_flash_share_link');
    const ocrTool = listed.find((tool) => tool.name === 'ocr_image_text');
    expect(ocrTool?.inputSchema?.properties).not.toHaveProperty('path');
    expect(ocrTool?.inputSchema?.required).toEqual(
      expect.arrayContaining(['kind', 'conv', 'msgId']),
    );
    const featureCall = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    };
    const candidates = await featureCall('list_capabilities', {
      query: 'search_global_content',
      limit: 1,
    });
    expect(candidates.entries).toMatchObject([{ name: 'search_global_content', access: 'read' }]);
    expect(candidates.entries[0]).not.toHaveProperty('inputSchema');
    expect(await featureCall('get_capability', { name: 'search_global_content' })).toMatchObject({
      found: true,
      featureIds: ['messages.history.search'],
      inputSchema: { required: ['keyword', 'category'] },
    });
    fake.global.mockResolvedValueOnce({ items: [], nextOffset: null });
    expect(
      await featureCall('call_capability', {
        name: 'search_global_content',
        arguments: { keyword: '合成', category: 'file' },
      }),
    ).toEqual({ items: [], nextOffset: null });
    expect(fake.global).toHaveBeenLastCalledWith('file', '合成', 0, 10, 'all', undefined);
    expect(await featureCall('get_capability', { name: 'send_text_message' })).toMatchObject({
      found: false,
    });
    for (const writeTool of [
      'send_file_message',
      'send_media_message',
      'send_rich_message',
      'send_forward_message',
    ]) {
      expect(await featureCall('get_capability', { name: writeTool })).toMatchObject({
        found: false,
      });
      expect(
        await runDesktopMcpTool(
          'get_capability',
          { source: 'weq', name: writeTool },
          fake.account,
          () => fake.account,
          new AbortController().signal,
          true,
        ),
      ).toMatchObject({ found: true, name: writeTool, access: 'write' });
    }
    expect(
      (
        await client.callTool({
          name: 'call_capability',
          arguments: { name: 'send_text_message', arguments: {} },
        })
      ).isError,
    ).toBe(true);
    const first = await featureCall('list_features', { domain: 'export', limit: 1 });
    expect(first.entries).toHaveLength(1);
    const next = await featureCall('list_features', {
      domain: 'export',
      limit: 1,
      offset: first.nextOffset,
    });
    expect(next.entries[0].id).not.toBe(first.entries[0].id);
    const group = await featureCall('get_feature', { id: 'groups.albums', client: 'remote' });
    expect(group.entry).toEqual({ status: 'needs-context', missing: ['group'] });
    expect(group.tools).toEqual([
      { name: 'get_group_albums', exposed: true },
      { name: 'get_group_album_photos', exposed: true },
    ]);
    expect((await featureCall('get_feature', { id: 'groups.files' })).tools).toContainEqual({
      name: 'list_group_files',
      exposed: true,
    });
    expect(
      await featureCall('find_contact', { query: '合成群', exactGroups: true, limit: 1 }),
    ).toMatchObject({ groups: [{ groupCode: '12345' }], groupsHaveMore: true });
    expect(await featureCall('search_buddies', { query: 'xmdx' })).toMatchObject([
      { uid: 'u_fixture', uin: '10001' },
    ]);
    expect(await featureCall('search_groups', { query: 'he cheng qun' })).toMatchObject([
      { groupCode: '12345', groupName: '合成群' },
    ]);
    expect(await featureCall('find_contact', { query: 'xmdx' })).toMatchObject({
      groups: [{ groupCode: '12345', remark: '厦门大学' }],
    });
    fake.groupPage
      .mockResolvedValueOnce({
        files: [{ fileId: 'doc-1' }],
        folders: [{ folderId: 'docs' }],
        isEnd: false,
      })
      .mockResolvedValueOnce({ files: [], folders: [], isEnd: true })
      .mockRejectedValueOnce(new Error('没有查看权限'));
    expect(await featureCall('list_group_files', { groupCode: '12345' })).toMatchObject({
      nextOffset: 50,
      hasMore: true,
      folders: [{ folderId: 'docs' }],
    });
    expect(
      await featureCall('list_group_files', { groupCode: '12345', folderId: 'docs' }),
    ).toMatchObject({ nextOffset: null, hasMore: false, files: [] });
    expect(fake.groupPage).toHaveBeenLastCalledWith(12345, 'docs', 0, 50);
    expect(
      (await client.callTool({ name: 'list_group_files', arguments: { groupCode: '12345' } }))
        .isError,
    ).toBe(true);
    fake.qqOnline = false;
    expect(
      (await client.callTool({ name: 'list_group_files', arguments: { groupCode: '12345' } }))
        .isError,
    ).toBe(true);
    expect(fake.groupPage).toHaveBeenCalledTimes(3);
    fake.qqOnline = true;
    const cursor = '{"Loc":{"batch_id":"1"}}';
    fake.mediaPage
      .mockResolvedValueOnce({
        albumId: 'a',
        mediaList: [{ batchId: '1', image: null, video: null }],
        nextAttachInfo: cursor,
        nextHasMore: true,
      })
      .mockResolvedValueOnce({
        albumId: 'a',
        mediaList: [{ batchId: '2', image: null, video: null }],
        nextAttachInfo: '{"Loc":{"batch_id":"2"}}',
        nextHasMore: false,
      });
    expect(
      await featureCall('get_group_album_photos', { groupId: '12345', albumId: 'a' }),
    ).toMatchObject({ nextCursor: cursor, hasMore: true });
    expect(
      await featureCall('get_group_album_photos', {
        groupId: '12345',
        albumId: 'a',
        cursor,
      }),
    ).toMatchObject({ nextCursor: null, hasMore: false });
    expect(fake.mediaPage).toHaveBeenLastCalledWith('12345', 'a', cursor);
    const needle = { source: 'groupFile', keyword: '合成' };
    const result = { source: 'groupFile', status: 'unavailable', items: [], nextOffset: null };
    fake.search.mockResolvedValueOnce(result);
    const resource = await client.callTool({ name: 'search_local_resources', arguments: needle });
    expect(resource.structuredContent).toEqual(result);
    expect(JSON.parse((resource.content as Array<{ text: string }>)[0]!.text)).toEqual(result);
    expect(fake.search).toHaveBeenCalledWith('groupFile', '合成', 0, 20);
    expect(group.navigation).not.toHaveProperty('url');
    const report = await featureCall('get_feature', { id: 'assistant.report-artifact' });
    expect(report.tools).toEqual([{ name: 'write_report', exposed: false }]);
    expect(names).not.toContain('write_report');
    expect(
      (await featureCall('get_feature', { id: 'maintenance.message-performance' })).navigation,
    ).toBeNull();
    const desktopSetting = await featureCall('get_feature', {
      id: 'setting:startup-enabled',
      client: 'remote',
    });
    expect(desktopSetting.entry.status).toBe('unsupported');
    expect((await featureCall('get_feature', { id: 'unknown.fixture' })).found).toBe(false);
    const settings = await client.callTool({
      name: 'list_settings',
      arguments: { page: 'appearance', query: '深色' },
    });
    expect(settings.isError).not.toBe(true);
    const definitions = JSON.parse((settings.content as Array<{ text: string }>)[0]!.text);
    expect(definitions.map((item: { id: string }) => item.id)).toEqual(['theme-mode']);
    expect(definitions[0].reset[0].defaultSource).toBe('client:preference');
    expect(definitions[0]).not.toHaveProperty('current');
    await measureMessageWork(fake.account.groupMembers.dbPath, 'contactMembership', async () => {});
    const snapshot = await client.callTool({ name: 'get_message_performance', arguments: {} });
    expect(snapshot.isError).not.toBe(true);
    const text = (snapshot.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
    expect(JSON.parse(text)).toMatchObject({
      database: { jsQueueWait: { count: 0 } },
      contactMembership: { count: 1 },
    });
    expect(text).not.toContain('/synthetic/mcp-performance.db');
    expect(text).not.toContain('/synthetic/mcp-membership.db');
    // 账号切换是显式审核过要暴露给外部客户端的（见 tool_permissions.ts 的说明），
    // 别被误标成 assistantOnly 而在界面上消失。
    expect(names).toContain('list_accounts');
    expect(names).toContain('switch_account');
    for (const name of [
      'execute_sql',
      'decode_db_blob',
      'query_sqlite_file',
      'decrypt_database',
      'send_text_message',
      'send_media_message',
      'send_rich_message',
      'send_file_message',
      'send_forward_message',
      'send_tuwen_ark',
      'send_poke',
      'set_message_reaction',
      'send_group_signup',
      'pack_red_bag',
      'grab_red_bag',
      'get_web_tokens',
      'get_client_key',
      'get_download_rkeys',
      'run_js',
      'export_conversation',
      'set_anti_recall',
    ])
      expect(names).not.toContain(name);
  } finally {
    await client.close();
    await stopMcpServer();
  }
});
