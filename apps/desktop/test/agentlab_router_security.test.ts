// @vitest-environment node
import { EventEmitter } from 'node:events';
import { DEFAULT_APP_SETTINGS } from '@weq/service';
import type { AgentLabProviderConfig } from '@weq/agentlab';
import { beforeEach, expect, it, vi } from 'vitest';
import { accountRouter } from '../src/main/ipc/routers/account';
import { aiApiStatus } from '../src/main/ipc/routers/ai_api_status';

const f = vi.hoisted(() => ({
  get: vi.fn<() => { id: string; name?: string }>(() => ({ id: 'valid-old_id-123' })),
  update: vi.fn((_id: string, patch: { name?: string }) => ({
    id: _id,
    name: patch.name?.trim() || '旧克隆',
  })),
  groupDetail: vi.fn(() => ({ group: { name: '旧群' } })),
  renameGroup: vi.fn((_id: string, name: string) => ({ id: _id, name: name.trim() })),
  remove: vi.fn(() => true),
  refresh: vi.fn(async () => ({ id: 'valid-old_id-123' })),
  saveConfig: vi.fn(() => ({})),
  build: vi.fn(),
  createGroup: vi.fn(),
  createSession: vi.fn(),
  cloneSend: vi.fn(),
  assistantSend: vi.fn(),
}));
vi.mock('../src/main/context/app_context', () => {
  const record = { uin: '10001', configId: 'fixture' };
  const context = {
    account: { context: { uin: record.uin }, msgDbPath: '/fixture/msg.db' },
    services: {
      accountConfig: { getRecord: () => record },
      agentLab: Object.assign(new EventEmitter(), {
        getPersona: f.get,
        updatePersona: f.update,
        getGroupDetail: f.groupDetail,
        renameGroup: f.renameGroup,
        deletePersona: f.remove,
        refreshFromC2c: f.refresh,
        buildFromC2c: f.build,
        createGroup: f.createGroup,
        submitCloneMessage: f.cloneSend,
      }),
      assistant: {
        setConfig: f.saveConfig,
        createSession: f.createSession,
        bindRuntime() {},
        submitMessage: f.assistantSend,
      },
    },
  };
  return {
    accountEventBus: new EventEmitter(),
    accountRuntimeCacheRoot: () => undefined,
    getAppContext: () => context,
    requireBootstrap: () => ({
      userConfig: { getSetting: () => ({ providers: [] }) },
    }),
  };
});
beforeEach(() => vi.clearAllMocks());

it('名称实际保存后向原数据源订阅发送更名事件，普通配置保存和失败不发送', async () => {
  const caller = accountRouter.createCaller({});
  const receive = vi.fn();
  const subscription = (
    await caller.onGeneratedReply({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'fixture',
    })
  ).subscribe({ next: receive });
  try {
    f.get.mockReturnValueOnce({ id: 'valid-old_id-123', name: '旧克隆' });
    await caller.updateAgentLabPersona({ personaId: 'valid-old_id-123', name: '新克隆' });
    expect(receive).toHaveBeenLastCalledWith({
      kind: 'renamed',
      conversationKind: 'persona',
      conversationId: 'valid-old_id-123',
      name: '新克隆',
    });
    await caller.renameAgentLabGroup({ groupId: 'g', name: '  新群  ' });
    expect(receive).toHaveBeenLastCalledWith({
      kind: 'renamed',
      conversationKind: 'group',
      conversationId: 'g',
      name: '新群',
    });
    await caller.updateAgentLabPersona({ personaId: 'valid-old_id-123', customPrompt: '新提示' });
    f.get.mockReturnValueOnce({ id: 'valid-old_id-123', name: '新克隆' });
    await caller.updateAgentLabPersona({ personaId: 'valid-old_id-123', name: '新克隆' });
    f.renameGroup.mockImplementationOnce(() => {
      throw new Error('保存失败');
    });
    await expect(caller.renameAgentLabGroup({ groupId: 'g', name: '失败名称' })).rejects.toThrow(
      '保存失败',
    );
    expect(receive).toHaveBeenCalledTimes(2);
  } finally {
    subscription.unsubscribe();
  }
});

it.each([
  '../outside',
  '..\\outside',
  '/tmp/outside',
  'C:\\outside',
  '%2e%2e%2foutside',
  '.',
  'a\0b',
])('actual persona routes reject %j before calling a service', async (personaId) => {
  const caller = accountRouter.createCaller({});
  await expect(caller.getAgentLabPersona({ personaId })).rejects.toThrow('克隆 ID 无效');
  await expect(caller.deleteAgentLabPersona({ personaId })).rejects.toThrow('克隆 ID 无效');
  await expect(
    caller.refreshAgentLabFromC2c({ personaId, expectedAccountUin: '10001' }),
  ).rejects.toThrow('克隆 ID 无效');
  expect(f.get).not.toHaveBeenCalled();
  expect(f.remove).not.toHaveBeenCalled();
  expect(f.refresh).not.toHaveBeenCalled();
});

it('preserves valid historical opaque IDs', async () => {
  const caller = accountRouter.createCaller({});
  expect(await caller.getAgentLabPersona({ personaId: 'valid-old_id-123' })).toEqual({
    id: 'valid-old_id-123',
  });
  expect(await caller.deleteAgentLabPersona({ personaId: 'valid-old_id-123' })).toBe(true);
  await caller.refreshAgentLabFromC2c({
    personaId: 'valid-old_id-123',
    expectedAccountUin: '10001',
  });
  expect(f.refresh).toHaveBeenCalledWith('valid-old_id-123', expect.any(String));
});

it('更新克隆请求到达前账号已切换时拒绝操作', async () => {
  const caller = accountRouter.createCaller({});
  await expect(
    caller.refreshAgentLabFromC2c({ personaId: 'valid-old_id-123', expectedAccountUin: '10002' }),
  ).rejects.toThrow('账号已切换');
  expect(f.refresh).not.toHaveBeenCalled();
});

it('validates permission mode and forwards explicit risk acknowledgment to the service', async () => {
  const caller = accountRouter.createCaller({});
  await expect(
    caller.setAssistantConfig(JSON.parse('{"permissionMode":"arbitrary"}')),
  ).rejects.toThrow();
  expect(f.saveConfig).not.toHaveBeenCalled();
  await caller.setAssistantConfig({ permissionMode: 'unrestricted', confirmUnrestricted: true });
  expect(f.saveConfig).toHaveBeenCalledWith(
    expect.objectContaining({ permissionMode: 'unrestricted', confirmUnrestricted: true }),
  );
});

it('未配置聊天 API 时在创建或写入消息前拒绝操作', async () => {
  const caller = accountRouter.createCaller({});
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  const message = {
    ...binding,
    requestId: 'e7bb6695-0a0a-4673-8aa2-6d70492e759a',
    text: '合成草稿',
  };
  await expect(
    caller.buildAgentLabFromC2c({
      ...binding,
      personaId: 'persona',
      targetUid: 'buddy',
      models: { chat: { useDefault: true } },
    }),
  ).rejects.toThrow('尚未配置 API');
  await expect(
    caller.createAgentLabGroup({ name: '合成群', personaIds: ['persona'] }),
  ).rejects.toThrow('尚未配置 API');
  await expect(caller.createAssistantSession(binding)).rejects.toThrow('尚未配置 API');
  await expect(
    caller.submitCloneMessage({ ...message, kind: 'persona', id: 'persona' }),
  ).rejects.toThrow('尚未配置 API');
  await expect(caller.submitAssistantMessage({ ...message, sessionId: 'session' })).rejects.toThrow(
    '尚未配置 API',
  );
  for (const write of [f.build, f.createGroup, f.createSession, f.cloneSend, f.assistantSend])
    expect(write).not.toHaveBeenCalled();
});

it('任一 AI 功能开启且没有聊天 API 时提示，本地无密钥的聊天服务也可解除提示', () => {
  const provider: AgentLabProviderConfig = {
    id: 'synthetic',
    name: '合成服务商',
    baseUrl: 'http://localhost:1234',
    apiKey: '',
    vendor: 'openai-compatible',
    models: [{ id: 'embedding', capabilities: ['embedding'] }],
    createdAt: 1,
    updatedAt: 1,
  };
  const settings = {
    ...DEFAULT_APP_SETTINGS,
    agentLab: { ...DEFAULT_APP_SETTINGS.agentLab, providers: [provider] },
  };
  expect(aiApiStatus(settings)).toMatchObject({
    pending: false,
    blockedReason: expect.any(String),
  });
  for (const feature of ['enabled', 'suggestionsEnabled', 'profileEnabled'] as const) {
    settings.sharedPreferences = { intent: { featureSettingsVersion: 2, [feature]: true } };
    expect(aiApiStatus(settings).pending).toBe(true);
  }
  provider.models.push({ id: 'chat', capabilities: ['chat'] });
  expect(aiApiStatus(settings)).toEqual({ blockedReason: null, pending: false });
});
