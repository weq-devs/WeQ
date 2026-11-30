import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import type { Platform } from '@weq/platform';
import { WeqBackupService } from '../src/bootstrap/backup_service';
import { UserConfigService, DEFAULT_APP_SETTINGS } from '../src/bootstrap/user_config';
import {
  buildWeqBackup,
  readWeqBackup,
  WEQ_BACKUP_LIMITS,
  type WeqBackupFile,
} from '../src/bootstrap/backup_bundle';
import {
  applyPendingWeqBackupRestore,
  pendingWeqClientSettings,
  acknowledgeWeqClientSettings,
  reassignWeqClientSettings,
  skipWeqClientSettings,
} from '../src/bootstrap/backup_restore';
import { weqAccountSettingPath } from '../src/bootstrap/backup_accounts';
import { DEFAULT_INTENT_SENSE_CONFIG } from '../src/account/intent_sense';
import { DEFAULT_ASSISTANT_SEND_MODE } from '../src/account/assistant_config';
import { normalizeSharedIntentPreferences } from '../src/common/shared_preferences';
import type { WeqSelectiveBackup } from '../src/common/backup_sections';
import { snapshotWeqApiSettings } from '../src/bootstrap/backup_settings';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const file = (path: string, value: unknown): WeqBackupFile => ({
  path,
  data: Buffer.from(JSON.stringify(value)),
});
function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'weq-backup-service-'));
  roots.push(root);
  const settings = structuredClone(DEFAULT_APP_SETTINGS);
  settings.renderTextMarkdown = false;
  settings.mcp.token = 'synthetic-local-token';
  settings.agentLab.providers = [
    {
      id: 'synthetic-provider',
      name: '合成服务',
      vendor: 'custom',
      baseUrl: 'https://synthetic.invalid',
      apiKey: 'synthetic-api-secret',
      models: [],
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  write(join(root, 'config.json'), { settings, totpSecret: 'synthetic-totp-secret' });
  write(join(root, 'config', 'accounts', '10001.json'), {
    configId: '10001',
    uin: '10001',
    dbKey: 'synthetic-db-key',
    algos: {},
    displayName: '合成账号',
    lastLoginAt: 1,
    qqOnline: true,
    session: { a2: 'synthetic-runtime-ticket', fetchedAt: 1 },
  });
  write(join(root, 'cache', 'agentlab', '10001', 'assistant.json'), {
    customPrompt: '合成助手配置',
  });
  const platform = { appDataRoot: () => root } as Platform;
  const config = new UserConfigService(platform);
  return {
    root,
    platform,
    config,
    service: new WeqBackupService(root, config),
    cache: config.cacheBaseDir(),
  };
}

it('真实 UserConfig 的四分区快照不改原配置，公开清单不回显密钥', () => {
  const f = fixture();
  write(join(f.cache, 'agentlab', '10001', 'assistant_sessions.json'), [
    { id: 'synthetic-session', title: '合成会话' },
  ]);
  const before = readFileSync(join(f.root, 'config.json'));
  const inventory = f.service.inventory();
  expect(inventory.accounts).toEqual([
    { configId: '10001', uin: '10001', displayName: '合成账号' },
  ]);
  expect(inventory.cloneScopes).toEqual(['10001']);
  expect(JSON.stringify(inventory)).not.toContain('secret');
  expect(JSON.stringify(inventory)).not.toContain('db-key');
  const result = f.service.snapshot(
    { parts: ['settings', 'api', 'accounts', 'clones'] },
    { 'weq.theme-preference': 'dark' },
  );
  const bundle = readWeqBackup(result.archive);
  expect(result.summary.parts.map((part) => part.part)).toEqual([
    'settings',
    'accounts',
    'api',
    'clones',
  ]);
  expect(JSON.stringify(result.summary)).not.toContain('secret');
  expect(Buffer.concat(bundle.files.map((entry) => entry.data)).toString()).not.toContain(
    'totp-secret',
  );
  expect(Buffer.concat(bundle.files.map((entry) => entry.data)).toString()).not.toContain(
    'runtime-ticket',
  );
  expect(readFileSync(join(f.root, 'config.json'))).toEqual(before);
});

it('未勾选的数据不进入包，也不因未勾选域的旧选择阻止设置备份', () => {
  const f = fixture();
  const result = f.service.snapshot(
    { parts: ['settings'], accountConfigIds: ['99999'], cloneConfigIds: ['99999'] },
    {},
  );
  const bundle = readWeqBackup(result.archive);
  expect(bundle.files.map((entry) => entry.path)).toEqual([
    'settings/app.json',
    'settings/client.json',
    'settings/export-presets.json',
  ]);
  expect(Buffer.concat(bundle.files.map((entry) => entry.data)).toString()).not.toContain(
    'synthetic-api-secret',
  );
  expect(() =>
    f.service.snapshot({ parts: ['accounts'], accountConfigIds: ['99999'] }, {}),
  ).toThrow('变化');
});

it('隐藏输入状态的范围与会话清单可备份并经冷启动恢复', () => {
  const f = fixture();
  f.config.setTypingStatusMode('selected');
  f.config.setTypingStatusHidden([
    { accountUin: '10001', accountConfigId: '10001', uid: 'u_synthetic', name: '' },
    {
      accountUin: '10001',
      accountConfigId: '10001',
      uid: 'u_other',
      name: '合成好友',
    },
  ]);
  const expected = f.config.getSettings().typingStatus;
  expect(expected).toEqual({
    mode: 'selected',
    hidden: [
      { accountUin: '10001', accountConfigId: '10001', uid: 'u_synthetic', name: '' },
      { accountUin: '10001', accountConfigId: '10001', uid: 'u_other', name: '合成好友' },
    ],
  });
  const snapshot = f.service.snapshot({ parts: ['settings'], includeClient: false }, {});
  const app = readWeqBackup(snapshot.archive).files.find(
    (entry) => entry.path === 'settings/app.json',
  );
  expect(JSON.parse(app!.data.toString()).typingStatus).toEqual(expected);
  f.config.setTypingStatusMode('off');
  f.config.setTypingStatusHidden([]);
  const source = f.service.inspect(snapshot.archive, 'synthetic.zip');
  const preview = f.service.prepare(source.id, { parts: ['settings'], conflict: 'overwrite' });
  f.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  expect(new UserConfigService(f.platform).getSettings().typingStatus).toEqual(expected);
});

it('确认使用冻结的源包与选择；外部缓冲变化和确认后改选不改变恢复目标', () => {
  const f = fixture();
  const archive = buildWeqBackup([
    file('accounts/10001.json', {
      configId: '10001',
      uin: '10001',
      dbKey: 'synthetic-imported-key',
      algos: {},
      lastLoginAt: 2,
      displayName: '导入账号',
    }),
  ]);
  const source = f.service.inspect(archive, 'synthetic.zip');
  archive.fill(0);
  const choice = { parts: ['accounts' as const], conflict: 'skip' as 'skip' | 'overwrite' };
  const preview = f.service.prepare(source.id, choice);
  expect(preview.skipped).toEqual(['account:10001']);
  choice.conflict = 'overwrite';
  f.service.stage(preview.id);
  expect(() => f.service.stage(preview.id)).toThrow('失效');
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.skipped).toEqual(['account:10001']);
  expect(
    JSON.parse(readFileSync(join(f.root, 'config', 'accounts', '10001.json'), 'utf8')).displayName,
  ).toBe('合成账号');
});

it('不同文件与已关闭预览的迟到确认不能使用别人的新源包', () => {
  const f = fixture();
  const archive = buildWeqBackup([file('settings/app.json', { renderTextMarkdown: true })]);
  const first = f.service.inspect(archive, 'first.zip');
  const preview = f.service.prepare(first.id, { parts: ['settings'], conflict: 'overwrite' });
  const second = f.service.inspect(archive, 'second.zip');
  expect(() => f.service.stage(preview.id)).toThrow('失效');
  f.service.dispose(first.id);
  expect(() =>
    f.service.prepare(second.id, { parts: ['settings'], conflict: 'overwrite' }),
  ).not.toThrow();
  f.service.dispose(second.id);
  expect(() =>
    f.service.prepare(second.id, { parts: ['settings'], conflict: 'overwrite' }),
  ).toThrow('失效');
  expect(f.service.inventory().restore.pending).toBeNull();
});

it.each([false, true])('全局复位的助手外部 MCP 服从清除 API 选项=%s', (clearApi) => {
  const f = fixture();
  f.config.setSettings({ agentLab: DEFAULT_APP_SETTINGS.agentLab, mcp: DEFAULT_APP_SETTINGS.mcp });
  expect(f.service.defaultsInfo().hasApi).toBe(false);
  const mcpServers = 'synthetic=https://example.invalid/synthetic-mcp-secret';
  f.config.patchSharedPreference('assistant', {
    customPrompt: '合成助手提示词',
    mcpServers,
    model: { providerId: 'synthetic', model: 'other' },
    sendMode: 'queue',
  });
  f.config.setSettings({ aiImages: { assistant: 'ocr' } });
  const before = f.config.getSettings();
  const upload = f.service.beginUpload('abandoned.zip', 1);
  expect(f.service.defaultsInfo().hasApi).toBe(true);
  expect(JSON.stringify(f.service.defaultsInfo())).not.toContain('synthetic-mcp-secret');
  const result = f.service.stageDefaults(undefined, { clearApi });
  expect(() => f.service.finishUpload(upload)).toThrow('失效');
  expect(f.config.getSettings().renderTextMarkdown).toBe(false);
  expect(applyPendingWeqBackupRestore(f.root, f.cache)).toMatchObject({
    status: 'applied',
    clientPending: true,
  });
  const reopened = new UserConfigService(f.platform);
  expect(reopened.getSettings().renderTextMarkdown).toBe(DEFAULT_APP_SETTINGS.renderTextMarkdown);
  expect(reopened.getSettings().agentLab).toEqual(before.agentLab);
  expect(reopened.getSharedPreference('assistant')).toMatchObject({
    model: { useDefault: true },
    customPrompt: '',
    mcpServers: clearApi ? '' : mcpServers,
    sendMode: DEFAULT_ASSISTANT_SEND_MODE,
  });
  expect(reopened.getSettings().aiImages.assistant).toBe(DEFAULT_APP_SETTINGS.aiImages.assistant);
  expect(reopened.getSettings().mcp).toEqual(before.mcp);
  expect(reopened.listAccountConfigs()[0]?.dbKey).toBe('synthetic-db-key');
  expect(reopened.getTotpSecret()).toBe('synthetic-totp-secret');
  expect(pendingWeqClientSettings(f.root)).toEqual({ id: result.id, values: {}, defaults: true });
});

it.each([false, true])('分组恢复总是重置默认模型，只按选择清除 API 接入=%s', (clearApi) => {
  const f = fixture();
  const model = { providerId: 'synthetic-provider', model: 'synthetic-model' };
  const tts = {
    id: 'synthetic-tts',
    name: '合成语音',
    vendor: 'minimax' as const,
    baseUrl: 'https://tts.synthetic.invalid',
    apiKey: 'synthetic-tts-key',
    model: 'custom-tts',
    cloneModel: 'custom-clone',
    voice: 'custom-voice',
    createdAt: 1,
    updatedAt: 1,
  };
  f.config.setSettings({
    agentLab: {
      defaultModel: model,
      defaultVisionModel: model,
      defaultEmbeddingModel: model,
      defaultMaxOutputTokens: 1234,
    },
    voiceTranscribe: { ttsProviders: [tts] },
    qqCapabilityMode: 'online',
    webServiceAutoStart: true,
    defaultExportDir: '/synthetic/export',
    windowCloseBehavior: 'quit',
  });
  f.config.patchSharedPreference('assistant', {
    model,
    mcpServers: 'synthetic=https://mcp.invalid',
  });
  f.config.patchSharedPreference('intent', { providerRef: model });
  const intent = weqAccountSettingPath(f.root, f.cache, '10001', 'intent.json');
  const recall = weqAccountSettingPath(f.root, f.cache, '10001', 'anti-recall.json');
  write(intent, { providerRef: model });
  write(recall, { enabled: true });
  const before = f.config.getSettings();

  f.service.stageDefaults(undefined, { groups: clearApi ? ['api'] : [] });
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  const restored = new UserConfigService(f.platform);
  const settings = restored.getSettings();
  expect(settings.agentLab).toEqual({
    ...DEFAULT_APP_SETTINGS.agentLab,
    providers: clearApi ? [] : before.agentLab.providers,
  });
  expect(settings.voiceTranscribe.ttsProviders).toEqual(
    clearApi
      ? []
      : [expect.objectContaining({ id: tts.id, baseUrl: tts.baseUrl, apiKey: tts.apiKey })],
  );
  if (!clearApi) expect(settings.voiceTranscribe.ttsProviders[0]).not.toHaveProperty('model');
  expect(restored.getSharedPreference('assistant')).toMatchObject({
    model: { useDefault: true },
    mcpServers: '',
  });
  expect(
    normalizeSharedIntentPreferences(restored.getSharedPreference('intent')).providerRef,
  ).toEqual({ useDefault: true });
  expect(JSON.parse(readFileSync(intent, 'utf8'))).toEqual(DEFAULT_INTENT_SENSE_CONFIG);
  expect(JSON.parse(readFileSync(recall, 'utf8'))).toEqual({ enabled: true });
  expect(settings).toMatchObject({
    mcp: before.mcp,
    qqCapabilityMode: 'online',
    webServiceAutoStart: true,
    defaultExportDir: '/synthetic/export',
    windowCloseBehavior: 'quit',
  });
});

it('服务、自启与账号恢复互不替代，也不清除 API 或浏览器访问', () => {
  const f = fixture();
  f.config.setSettings({
    mcp: { enabled: true, port: 43210 },
    weqAssistant: { enabled: true, port: 43211 },
    webServiceAutoStart: true,
    showWindowOnAutostart: true,
    defaultExportDir: '/synthetic/export',
    callRecording: { dir: '/synthetic/recordings' },
    qqCapabilityMode: 'online',
  });
  const recall = weqAccountSettingPath(f.root, f.cache, '10001', 'anti-recall.json');
  write(recall, { enabled: true });
  f.service.stageDefaults(undefined, { groups: ['services', 'startup', 'accountPreferences'] });
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  const restored = new UserConfigService(f.platform);
  expect(restored.getSettings()).toMatchObject({
    mcp: DEFAULT_APP_SETTINGS.mcp,
    weqAssistant: DEFAULT_APP_SETTINGS.weqAssistant,
    webServiceAutoStart: true,
    showWindowOnAutostart: false,
    defaultExportDir: null,
    callRecording: { dir: DEFAULT_APP_SETTINGS.callRecording.dir },
    qqCapabilityMode: DEFAULT_APP_SETTINGS.qqCapabilityMode,
    agentLab: { providers: [expect.objectContaining({ apiKey: 'synthetic-api-secret' })] },
  });
  expect(JSON.parse(readFileSync(recall, 'utf8'))).toEqual({});
  expect(restored.listAccountConfigs()[0]?.dbKey).toBe('synthetic-db-key');
});

it.each([false, true])('恢复所有账号偏好，API 清除选择=%s，数据与凭据保持原样', (clearApi) => {
  const f = fixture();
  f.config.setAutoEnter({ configId: '10001', uin: '10001' });
  f.config.setSettings({
    qqClientSyncEnabled: true,
    qqLiveMessagesEnabled: true,
    oneBot: {
      enabled: true,
      httpServers: [
        {
          id: 'synthetic-http',
          name: '合成 API',
          enabled: true,
          port: 48803,
          token: 'synthetic-http-token',
          enableCors: false,
        },
      ],
    },
    voiceTranscribe: {
      ttsProviders: [
        {
          id: 'synthetic-tts',
          name: '合成语音',
          vendor: 'custom',
          baseUrl: 'https://synthetic.invalid',
          apiKey: 'synthetic-tts-key',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    },
    externalRkey: {
      servers: [
        {
          id: 'synthetic-rkey',
          name: '合成 rkey',
          baseUrl: 'https://synthetic.invalid',
          accessToken: 'synthetic-rkey-token',
        },
      ],
      enabledServerId: 'synthetic-rkey',
    },
    ssePush: {
      servers: [
        {
          id: 'synthetic-sse',
          name: '合成推送',
          pushUrl: 'https://synthetic.invalid',
          accessToken: 'synthetic-sse-token',
        },
      ],
      enabledServerId: 'synthetic-sse',
    },
  });
  const beforeApi = snapshotWeqApiSettings(f.config.getSettings());
  const saved = f.config.listAccountConfigs()[0]!;
  for (const id of ['10001', '10002']) {
    write(join(f.root, 'config', 'accounts', `${id}.json`), {
      ...saved,
      configId: id,
      uin: id,
      mailNotifications: true,
      mailShowUnread: false,
      qqClientSync: { enabled: true, liveMessages: true },
      annualReport: { pages: [] },
      groupKeyword: { enabled: true },
      nativeMediaEnabled: false,
    });
    write(weqAccountSettingPath(f.root, f.cache, id, 'anti-recall.json'), {
      enabled: true,
      targets: [{ id: 'peer', kind: 'c2c' }],
    });
    write(weqAccountSettingPath(f.root, f.cache, id, 'client-state.json'), {
      records: {
        notifications: {
          mentionMe: { mode: 'selected', targets: [] },
          mentionAll: { mode: 'selected', targets: ['group:20001'] },
          replyMe: { mode: 'selected', targets: [] },
          redPacket: { mode: 'all', targets: [] },
          'mute:assistant:synthetic': true,
        },
        reads: { 'assistant:synthetic': '42' },
      },
    });
    write(weqAccountSettingPath(f.root, f.cache, id, 'intent.json'), {
      enabled: true,
      providerRef: { providerId: 'synthetic-provider', model: 'synthetic-model' },
    });
    write(weqAccountSettingPath(f.root, f.cache, id, 'tolerance.json'), { level: 3 });
    write(weqAccountSettingPath(f.root, f.cache, id, 'dress.json'), {
      installedBubbles: [123],
      bubbleMeta: { '123': { name: '合成气泡' } },
      activeBubble: 123,
      background: 'custom',
      backgroundFile: 'original.png',
    });
  }
  const data = [
    'agentlab/10001/assistant.json',
    'agentlab/10001/conversations.json',
    'conversation-calendar/10001.json',
    'contacts/10001.json',
    'db_tolerance/10001/salvage_ledger.jsonl',
  ];
  for (const name of data) write(join(f.cache, name), { original: name });
  const before = data.map((name) => readFileSync(join(f.cache, name)));
  expect(JSON.stringify(f.service.defaultsInfo())).not.toContain('synthetic-api-secret');
  expect(f.service.defaultsInfo().hasApi).toBe(true);
  f.service.stageDefaults(undefined, { clearApi });
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  const reopened = new UserConfigService(f.platform);
  expect(reopened.getAutoEnter()).toBeNull();
  expect(reopened.getSettings()).toMatchObject({
    qqClientSyncEnabled: false,
    qqLiveMessagesEnabled: false,
  });
  expect(reopened.listAccountConfigs()).toHaveLength(2);
  for (const account of reopened.listAccountConfigs()) {
    expect(account.dbKey).toBe(saved.dbKey);
    expect(account.session).toEqual(saved.session);
    for (const key of [
      'mailNotifications',
      'mailShowUnread',
      'qqClientSync',
      'annualReport',
      'groupKeyword',
      'nativeMediaEnabled',
    ])
      expect(account).not.toHaveProperty(key);
    const read = (name: Parameters<typeof weqAccountSettingPath>[3]) =>
      JSON.parse(
        readFileSync(weqAccountSettingPath(f.root, f.cache, account.configId, name), 'utf8'),
      );
    expect(read('anti-recall.json')).toEqual({});
    expect(read('client-state.json').records).toMatchObject({
      notifications: { 'mute:assistant:synthetic': true },
      reads: { 'assistant:synthetic': '42' },
    });
    expect(read('client-state.json').records.notifications).toEqual({
      'mute:assistant:synthetic': true,
    });
    expect(read('intent.json')).toEqual(DEFAULT_INTENT_SENSE_CONFIG);
    expect(read('tolerance.json')).toEqual({});
    expect(read('dress.json')).toMatchObject({
      installedBubbles: [123],
      activeBubble: 0,
      background: 'none',
      bubbleMeta: { '123': { name: '合成气泡' } },
    });
  }
  expect(reopened.getSettings().agentLab.providers).toHaveLength(clearApi ? 0 : 1);
  expect(reopened.getSettings().mcp.token).toBe(
    clearApi ? DEFAULT_APP_SETTINGS.mcp.token : 'synthetic-local-token',
  );
  expect(reopened.getTotpSecret()).toBe('synthetic-totp-secret');
  expect(reopened.read().performanceRecordingResetRevision).toBe(reopened.read().settingsRevision);
  expect(snapshotWeqApiSettings(reopened.getSettings())).toEqual(
    clearApi ? snapshotWeqApiSettings(DEFAULT_APP_SETTINGS) : beforeApi,
  );
  for (const [index, name] of data.entries())
    expect(readFileSync(join(f.cache, name))).toEqual(before[index]);
});

it.each([false, true])('全局恢复保留账号数据，清空账号列表=%s', (clearAccountList) => {
  const f = fixture();
  const saved = f.config.listAccountConfigs()[0]!;
  const staticId = '10001_abcdef01';
  const importedData = join(f.root, 'imported-data');
  write(join(f.root, 'config', 'accounts', `${staticId}.json`), {
    ...saved,
    configId: staticId,
    static: true,
    dataDir: importedData,
  });
  const preserved = [
    join(importedData, 'messages.db'),
    join(f.cache, 'agentlab', saved.configId, 'assistant_sessions.json'),
    join(f.root, 'config', 'accounts', staticId, 'draft-media', 'example.png'),
  ];
  for (const path of preserved) write(path, { original: path });

  f.service.stageDefaults(undefined, { clearAccountList });
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  expect(new UserConfigService(f.platform).listAccountConfigs()).toHaveLength(
    clearAccountList ? 0 : 2,
  );
  for (const path of preserved)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ original: path });
});

it('目录与连接逐项选择，先在旧缓存根恢复偏好；普通配置缺字段也能恢复', () => {
  const f = fixture();
  const oldCache = join(f.root, 'custom-cache');
  f.config.setCacheDirOverride(oldCache);
  f.config.write({
    tencentFilesRootOverride: '/synthetic/qq',
    dbRepairCacheDir: '/synthetic/repair',
  });
  f.config.setSettings({
    webServiceAutoStart: true,
    showWindowOnAutostart: true,
    defaultExportDir: '/synthetic/export',
    externalChatpic: { dir: '/synthetic/pictures' },
    callRecording: { dir: '/synthetic/recordings' },
  });
  write(weqAccountSettingPath(f.root, oldCache, '10001', 'intent.json'), { enabled: true });
  write(join(oldCache, 'conversation-calendar', '10001.json'), { total: 99 });
  expect(f.service.defaultsInfo().paths).toHaveLength(6);
  f.service.stageDefaults(undefined, {
    resetPaths: ['cacheDirOverride', 'defaultExportDir'],
    resetConnections: ['showWindowOnAutostart'],
  });
  expect(applyPendingWeqBackupRestore(f.root, oldCache)?.status).toBe('applied');
  const reopened = new UserConfigService(f.platform);
  expect(reopened.cacheBaseDir()).toBe(f.cache);
  expect(reopened.read()).toMatchObject({
    tencentFilesRootOverride: '/synthetic/qq',
    dbRepairCacheDir: '/synthetic/repair',
  });
  expect(reopened.getSettings()).toMatchObject({
    defaultExportDir: null,
    webServiceAutoStart: true,
    showWindowOnAutostart: DEFAULT_APP_SETTINGS.showWindowOnAutostart,
    externalChatpic: { dir: '/synthetic/pictures' },
    callRecording: { dir: '/synthetic/recordings' },
  });
  expect(
    JSON.parse(
      readFileSync(weqAccountSettingPath(f.root, oldCache, '10001', 'intent.json'), 'utf8'),
    ),
  ).toEqual(DEFAULT_INTENT_SENSE_CONFIG);
  expect(
    JSON.parse(readFileSync(join(oldCache, 'conversation-calendar', '10001.json'), 'utf8')),
  ).toEqual({ total: 99 });
});

it('未选 API 的导入只校验和暂存所选业务数据，不写入未选凭据', () => {
  const f = fixture();
  const source = f.service.inspect(
    buildWeqBackup([
      file('settings/app.json', { renderTextMarkdown: true }),
      file('api/settings.json', {
        agentLab: { providers: [{ apiKey: 'synthetic-not-selected' }] },
      }),
    ]),
    'synthetic.zip',
  );
  const preview = f.service.prepare(source.id, { parts: ['settings'], conflict: 'overwrite' });
  expect(preview.summary.parts.map((part) => part.part)).toEqual(['settings']);
  f.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  const reopened = new UserConfigService(f.platform);
  expect(reopened.getSettings().agentLab.providers[0]?.apiKey).toBe('synthetic-api-secret');
});

it('分片上传有界、顺序校验、重复幂等，结束后旧上传与旧预览失效', () => {
  const f = fixture();
  const archive = buildWeqBackup([file('settings/app.json', { renderTextMarkdown: true })]);
  expect(() => f.service.beginUpload('large.zip', WEQ_BACKUP_LIMITS.maxArchiveBytes + 1)).toThrow(
    '大小',
  );
  const id = f.service.beginUpload('synthetic.zip', archive.length);
  expect(() => f.service.finishUpload(id)).toThrow('尚未完成');
  expect(() => f.service.uploadChunk(id, 1, archive.subarray(0, 4).toString('base64'))).toThrow(
    '顺序',
  );
  expect(() => f.service.uploadChunk(id, 0, '%%%%')).toThrow('无效');
  const chunk = archive.subarray(0, 10).toString('base64');
  expect(f.service.uploadChunk(id, 0, chunk)).toBe(10);
  expect(f.service.uploadChunk(id, 0, chunk)).toBe(10);
  expect(() => f.service.uploadChunk(id, 0, Buffer.alloc(10).toString('base64'))).toThrow('顺序');
  f.service.uploadChunk(id, 10, archive.subarray(10).toString('base64'));
  const source = f.service.finishUpload(id);
  const preview = f.service.prepare(source.id, { parts: ['settings'], conflict: 'overwrite' });
  const next = f.service.beginUpload('next.zip', 1);
  expect(() => f.service.stage(preview.id)).toThrow('失效');
  expect(() => f.service.uploadChunk(id, 0, chunk)).toThrow('失效');
  f.service.dispose(next);
  expect(() => f.service.finishUpload(next)).toThrow('失效');
});

it('界面偏好可单独不导出或不导入，不创建待确认回执', () => {
  const f = fixture();
  const snapshot = f.service.snapshot(
    { parts: ['settings'], includeClient: false },
    { unknown: 'ignored' },
  );
  expect(readWeqBackup(snapshot.archive).files.map((entry) => entry.path)).not.toContain(
    'settings/client.json',
  );
  const source = f.service.inspect(
    f.service.snapshot({ parts: ['settings'] }, { 'weq.theme-preference': 'dark' }).archive,
    'synthetic.zip',
  );
  const preview = f.service.prepare(source.id, {
    parts: ['settings'],
    conflict: 'overwrite',
    includeClient: false,
  });
  f.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(f.root, f.cache)).toMatchObject({
    status: 'applied',
    clientPending: false,
  });
  expect(pendingWeqClientSettings(f.root)).toBeNull();
});

it('界面恢复绑定发起设备；其他设备不能确认，可明确转移或放弃', () => {
  const f = fixture();
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';
  const staged = f.service.stageDefaults(first);
  expect(pendingWeqClientSettings(f.root, first)).toBeNull();
  applyPendingWeqBackupRestore(f.root, f.cache);
  expect(pendingWeqClientSettings(f.root, second)).toBeNull();
  expect(acknowledgeWeqClientSettings(f.root, staged.id, second)).toBe(false);
  expect(reassignWeqClientSettings(f.root, staged.id, second)).toBe(true);
  expect(pendingWeqClientSettings(f.root, first)).toBeNull();
  expect(pendingWeqClientSettings(f.root, second)).toMatchObject({
    id: staged.id,
    clientId: second,
  });
  expect(acknowledgeWeqClientSettings(f.root, staged.id, second)).toBe(true);
  expect(acknowledgeWeqClientSettings(f.root, staged.id, second)).toBe(true);
  const next = f.service.stageDefaults(first);
  applyPendingWeqBackupRestore(f.root, f.cache);
  expect(skipWeqClientSettings(f.root, next.id)).toBe(true);
  expect(skipWeqClientSettings(f.root, next.id)).toBe(true);
  expect(pendingWeqClientSettings(f.root, first)).toBeNull();
  expect(f.service.inventory().restore.result?.warnings).toContain(
    '已选择保留本机界面偏好，未应用包内界面偏好。',
  );
});

function selected(sections: WeqSelectiveBackup['sections']): WeqSelectiveBackup {
  return {
    sections,
    accountConfigIds: ['10001'],
    databaseConfigIds: ['10001'],
    draftConfigIds: ['10001'],
    cloneConfigIds: ['10001'],
    includeApiKeys: false,
    includeServiceTokens: false,
  };
}

it('默认范围只备份所选来源的规则，不读取分文件草稿或携带凭据', () => {
  const f = fixture();
  f.config.setTypingStatusHidden([
    { accountUin: '10001', accountConfigId: '10001', uid: 'u_chosen', name: '' },
    { accountUin: '10002', accountConfigId: '10002', uid: 'u_other_account', name: '' },
  ]);
  write(weqAccountSettingPath(f.root, f.cache, '10001', 'client-state.json'), {
    revision: 1,
    values: {},
    records: { pins: { 'group:1': true } },
    drafts: { 'assistant:test': { version: 'v1', value: null } },
    externalDrafts: true,
  });
  const result = f.service.snapshotSelected(selected(['appearance', 'preferences', 'account']), {});
  const bundle = readWeqBackup(result.archive);
  expect(bundle.manifest.version).toBe(2);
  const payload = Buffer.concat(bundle.files.map(({ data }) => data)).toString();
  expect(payload).toContain('u_chosen');
  expect(payload).toContain('group:1');
  for (const omitted of [
    'u_other_account',
    'assistant:test',
    'synthetic-db-key',
    'synthetic-api-secret',
    'synthetic-local-token',
    'synthetic-runtime-ticket',
  ])
    expect(payload).not.toContain(omitted);
});

it('将外观和一份账号规则应用到已有账号，保留目标的日常偏好、凭据和草稿', () => {
  const source = fixture();
  source.config.patchSharedPreference('client', { accent: '#aabbcc' });
  source.config.setTypingStatusHidden([
    { accountUin: '10001', accountConfigId: '10001', uid: 'u_selected', name: '' },
  ]);
  const target = fixture();
  target.config.setSettings({ renderTextMarkdown: true });
  const existing = join(target.root, 'config', 'accounts', '10001.json');
  const account = JSON.parse(readFileSync(existing, 'utf8'));
  write(existing, { ...account, dbKey: 'target-db-key' });
  const statePath = weqAccountSettingPath(target.root, target.cache, '10001', 'client-state.json');
  write(statePath, {
    revision: 1,
    values: {},
    records: {},
    drafts: { 'assistant:local': { version: null, value: '本机草稿' } },
  });
  write(weqAccountSettingPath(source.root, source.cache, '10001', 'client-state.json'), {
    revision: 2,
    values: {},
    records: { pins: { 'group:1': true } },
    drafts: {},
  });
  const archive = source.service.snapshotSelected(selected(['appearance', 'account']), {}).archive;
  const inspect = target.service.inspect(archive, 'selected.zip');
  const preview = target.service.prepare(inspect.id, {
    parts: ['settings', 'accounts'],
    conflict: 'skip',
  });
  target.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(target.root, target.cache)?.status).toBe('applied');
  target.config.reload();
  expect(target.config.getSettings().renderTextMarkdown).toBe(true);
  expect(target.config.getSharedPreference('client').accent).toBe('#aabbcc');
  expect(target.config.getSettings().mcp.token).toBe('synthetic-local-token');
  expect(target.config.getSettings().typingStatus.hidden[0]?.uid).toBe('u_selected');
  expect(JSON.parse(readFileSync(existing, 'utf8')).dbKey).toBe('target-db-key');
  expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
    records: { pins: { 'group:1': true } },
    drafts: { 'assistant:local': { value: '本机草稿' } },
  });
});

it('API Key 与服务令牌可独立包含，布局导入只合并相应客户端键', () => {
  const f = fixture();
  const base = selected(['models', 'services']);
  const payload = (selection: WeqSelectiveBackup) =>
    Buffer.concat(
      readWeqBackup(f.service.snapshotSelected(selection, {}).archive).files.map(
        ({ data }) => data,
      ),
    ).toString();
  expect(payload(base)).not.toContain('synthetic-api-secret');
  expect(payload(base)).not.toContain('synthetic-local-token');
  expect(payload({ ...base, includeApiKeys: true })).toContain('synthetic-api-secret');
  expect(payload({ ...base, includeApiKeys: true })).not.toContain('synthetic-local-token');
  expect(payload({ ...base, includeServiceTokens: true })).not.toContain('synthetic-api-secret');
  expect(payload({ ...base, includeServiceTokens: true })).toContain('synthetic-local-token');

  const { archive } = f.service.snapshotSelected(selected(['layout']), {
    'weq.desktop.sidebarWidth.v2': '320',
    'weq.theme-preference': 'dark',
  });
  const source = f.service.inspect(archive, 'layout.zip');
  const preview = f.service.prepare(source.id, { parts: ['settings'], conflict: 'skip' });
  f.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(f.root, f.cache)?.status).toBe('applied');
  expect(pendingWeqClientSettings(f.root)).toMatchObject({
    values: { 'weq.desktop.sidebarWidth.v2': '320' },
    merge: true,
  });
  expect(pendingWeqClientSettings(f.root)?.values).not.toHaveProperty('weq.theme-preference');
});

it.each([false, true])('连接配置只在确认后启用服务（确认 %s）', (activateServices) => {
  const source = fixture();
  source.config.setSettings({
    mcp: { enabled: true, port: 49834 },
    weqAssistant: { enabled: true, port: 49835 },
    oneBotByUin: {
      '10001': {
        networks: {
          wsServers: [
            {
              enabled: true,
              name: '合成连接',
              port: 49836,
              accessToken: 'synthetic-onebot-token',
              messageFormat: 'array',
              reportSelfMessage: true,
            },
          ],
          wsClients: [],
          httpServers: [],
          httpClients: [],
        },
      },
    },
  });
  const receiver = fixture();
  const archive = source.service.snapshotSelected(selected(['services']), {}).archive;
  const bundle = receiver.service.inspect(archive, 'services.zip');
  const preview = receiver.service.prepare(bundle.id, {
    parts: ['settings', 'api'],
    conflict: 'skip',
    activateServices,
  });
  expect(preview.services).toEqual(['公众号本地推送', 'MCP', 'OneBot']);
  receiver.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(receiver.root, receiver.cache)?.status).toBe('applied');
  receiver.config.reload();
  expect(receiver.config.getSettings().mcp).toEqual({
    enabled: activateServices,
    port: 49834,
    token: 'synthetic-local-token',
  });
  expect(receiver.config.getSettings().weqAssistant).toEqual({
    enabled: activateServices,
    port: 49835,
  });
  expect(receiver.config.getSettings().oneBotByUin['10001']?.networks.wsServers[0]?.enabled).toBe(
    false,
  );
});

it('单独恢复助手会话，在已有克隆数据目录中保留克隆文件', () => {
  const source = fixture();
  const assistant = [{ id: 'synthetic-session', title: '合成会话' }];
  const relative = 'agentlab/10001/assistant_sessions.json';
  write(join(source.cache, relative), assistant);
  write(join(source.cache, 'agentlab/10001/notes.json'), {
    persona: { corrections: ['源'], episodes: [] },
  });
  const receiver = fixture();
  const notesPath = join(receiver.cache, 'agentlab/10001/notes.json');
  const notes = { persona: { corrections: ['目标'], episodes: [] } };
  write(notesPath, notes);
  const archive = source.service.snapshotSelected(selected(['assistant']), {}).archive;
  expect(readWeqBackup(archive).files.map(({ path }) => path)).toEqual([
    'clones/10001/assistant_sessions.json',
  ]);
  const bundle = receiver.service.inspect(archive, 'assistant.zip');
  const preview = receiver.service.prepare(bundle.id, { parts: ['clones'], conflict: 'skip' });
  receiver.service.stage(preview.id);
  expect(applyPendingWeqBackupRestore(receiver.root, receiver.cache)?.status).toBe('applied');
  expect(JSON.parse(readFileSync(notesPath, 'utf8'))).toEqual(notes);
  expect(JSON.parse(readFileSync(join(receiver.cache, relative), 'utf8'))).toEqual(assistant);
});

it('选择清单与备份内容不一致时在预览阶段拒绝', () => {
  const f = fixture();
  const archive = buildWeqBackup(
    [file('settings/app.json', { renderTextMarkdown: true })],
    undefined,
    ['appearance'],
  );
  const source = f.service.inspect(archive, 'mismatched.zip');
  expect(() => f.service.prepare(source.id, { parts: ['settings'], conflict: 'skip' })).toThrow(
    '与所选范围不一致',
  );
});
