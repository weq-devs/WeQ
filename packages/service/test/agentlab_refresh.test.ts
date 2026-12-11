import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { C2cMsg } from '@weq/db';
import {
  AgentLabStore,
  GROUP_SUPPLEMENT_THRESHOLD,
  runPersonaChat,
  type AiImagePort,
} from '@weq/agentlab';
import { AgentLabService, type AgentLabBuildProgress } from '../src/account/agentlab';
import { makeBackupPersona } from './fixtures/backup_persona';
import { buildWeqBackup, readWeqBackup } from '../src/bootstrap/backup_bundle';
import { validateWeqBackupData } from '../src/bootstrap/backup_data';

const mocks = vi.hoisted(() => ({
  card: vi.fn(),
  embed: vi.fn(),
  shots: vi.fn(),
  chunks: vi.fn(),
  chunk: vi.fn(),
}));
vi.mock('@weq/agentlab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weq/agentlab')>();
  return {
    ...actual,
    extractPersonaCard: mocks.card,
    embedTexts: mocks.embed,
    extractFewShots: mocks.shots,
    extractExpressions: async () => [],
    extractStyleVariants: async () => [],
    renderProfileChunks: mocks.chunks,
    extractProfileChunk: mocks.chunk,
  };
});
const roots: string[] = [];
beforeEach(() => {
  vi.resetAllMocks();
  mocks.card.mockResolvedValue({ ...makeBackupPersona().profile.card, tone: '最新语气' });
  mocks.embed.mockResolvedValue([]);
  mocks.shots.mockResolvedValue([]);
  mocks.chunks.mockReturnValue([]);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('单测禁止联网');
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(media?: ConstructorParameters<typeof AgentLabService>[3]) {
  const root = mkdtempSync(join(tmpdir(), 'weq-clone-refresh-'));
  roots.push(root);
  const store = new AgentLabStore(root);
  const persona = {
    ...makeBackupPersona(),
    name: '自定义名称',
    customPrompt: '保留提示',
    voiceCloneEnabled: true,
    voice: { providerId: 'synthetic-tts', mode: 'preset' as const, voice: 'synthetic' },
    willing: { level: 42 },
    typo: { enabled: false },
  };
  store.savePersona({ persona, pairs: [] });
  const messages = Array.from({ length: (GROUP_SUPPLEMENT_THRESHOLD + 1) * 2 }, (_, index) => ({
    msgId: BigInt(index + 1),
    targetUid: persona.sourceId,
    msgSeq: BigInt(index + 1),
    senderUin: index % 2 ? 10002n : 10001n,
    sendTime: BigInt(1000 + index * 60),
    elements: [
      { kind: 'text', textContent: index % 2 ? `最新回复内容${index}` : `合成问题内容${index}` },
    ],
  })).reverse() as unknown as C2cMsg[];
  const latest = vi.fn(async () => messages);
  const session = {
    context: { uin: '10001' },
    uidMap: { sortNoByUid: () => undefined },
    profileInfo: { getProfileByUin: async () => null, getProfile: async () => null },
    c2cMsgs: { listLatest: latest, listBefore: async () => [] },
  } as unknown as AccountSession;
  const service = new AgentLabService(
    session,
    root,
    () => ({
      baseUrl: 'https://synthetic.invalid',
      apiKey: 'synthetic',
      model: 'synthetic',
    }),
    media,
  );
  return { root, store, persona, service, latest, messages };
}

it('整理语料上报消息计数及图片处理阶段，并转发图片模型输出', async () => {
  const prepare = vi.fn<AiImagePort['prepare']>(async (input) => {
    input.onProgress?.({ stage: 'vision', text: '正在请求视觉模型 fixture 返回' });
    input.onOutput?.({
      requestId: 'image-fixture',
      feature: 'cloneTraining-image',
      model: 'fixture',
      status: 'running',
      channel: 'content',
      text: '合成图片输出',
    });
    return { text: '', content: '', outcomes: [] };
  });
  const f = fixture({ images: { prepare } } as unknown as ConstructorParameters<
    typeof AgentLabService
  >[3]);
  f.messages[0]!.elements.push({
    kind: 'pic',
    fileName: 'fixture.png',
  } as C2cMsg['elements'][number]);
  const progress: AgentLabBuildProgress[] = [];
  f.service.on('build-progress', (p) => progress.push(p));
  await f.service.refreshFromC2c(f.persona.id);
  expect(prepare).toHaveBeenCalled();
  expect(
    progress.some(
      (p) =>
        p.phase.includes('正在请求视觉模型 fixture 返回') &&
        p.phase.includes(`/${f.messages.length}`),
    ),
  ).toBe(true);
  expect(progress).toContainEqual(
    expect.objectContaining({ output: expect.objectContaining({ text: '合成图片输出' }) }),
  );
  expect(
    progress.some((p) => p.phase.includes(`整理语料 ${f.messages.length}/${f.messages.length}`)),
  ).toBe(true);
});

it('纯文本语料按时间片让出事件循环，交互回调能在提炼前执行', async () => {
  const f = fixture();
  let time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (time += 4));
  let serviced = false;
  const interaction = new Promise<void>((resolve) =>
    setImmediate(() => {
      serviced = true;
      resolve();
    }),
  );
  mocks.card.mockImplementationOnce(async () => {
    expect(serviced).toBe(true);
    return makeBackupPersona().profile.card;
  });
  await f.service.refreshFromC2c(f.persona.id);
  await interaction;
  expect(mocks.card).toHaveBeenCalledOnce();
});

it('关键提炼失败时取消并等待兄弟请求结束，错误携带具体原因且保留旧画像', async () => {
  const f = fixture();
  let release!: () => void;
  let signal: AbortSignal | undefined;
  mocks.shots.mockImplementationOnce(
    (endpoint) =>
      new Promise((resolve) => {
        signal = endpoint.signal;
        signal?.addEventListener(
          'abort',
          () => {
            release = () => resolve([]);
          },
          { once: true },
        );
      }),
  );
  mocks.card.mockRejectedValueOnce(new Error('合成 HTTP 502'));
  let settled = false;
  const pending = f.service.refreshFromC2c(f.persona.id).catch((error) => {
    settled = true;
    throw error;
  });
  const checked = expect(pending).rejects.toThrow('合成 HTTP 502');
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  expect(settled).toBe(false);
  await expect(f.service.refreshFromC2c(f.persona.id)).rejects.toThrow('正在创建或更新');
  release();
  await checked;
  expect(f.store.getPersona(f.persona.id)?.persona.profile).toEqual(f.persona.profile);
});

it('关闭账号会取消构建并等待读取收尾，不保存未完成画像', async () => {
  const f = fixture();
  mocks.card.mockImplementationOnce(
    (endpoint) =>
      new Promise((_resolve, reject) => {
        endpoint.signal.addEventListener('abort', () => reject(endpoint.signal.reason), {
          once: true,
        });
      }),
  );
  const pending = f.service.refreshFromC2c(f.persona.id);
  const checked = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(mocks.card).toHaveBeenCalled());
  await f.service.close();
  await checked;
  expect(f.store.getPersona(f.persona.id)?.persona.profile).toEqual(f.persona.profile);
});

it('深层画像取消不被单块降级吞掉，不继续启动后续分块', async () => {
  const f = fixture();
  mocks.chunks.mockReturnValue(['合成第一块', '合成第二块', '合成第三块', '合成第四块']);
  const signals: AbortSignal[] = [];
  mocks.chunk.mockImplementation(
    (endpoint) =>
      new Promise((_resolve, reject) => {
        const signal = endpoint.signal as AbortSignal;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  const checked = expect(f.service.refreshFromC2c(f.persona.id)).rejects.toThrow();
  // 默认 128K 模型同时提取三块，第四块应在取消后保持排队。
  await vi.waitFor(() => expect(mocks.chunk).toHaveBeenCalledTimes(3));
  await f.service.close();
  await checked;
  expect(signals).toHaveLength(3);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(mocks.chunk).toHaveBeenCalledTimes(3);
  expect(f.store.getPersona(f.persona.id)?.persona.profile).toEqual(f.persona.profile);
});

it('模型输出沿现有构建订阅分路发送，不把认证信息附入事件', async () => {
  const f = fixture();
  const progress: unknown[] = [];
  f.service.on('build-progress', (p) => progress.push(p));
  mocks.card.mockImplementationOnce(async (endpoint) => {
    endpoint.onOutput({
      requestId: 'fixture-request',
      feature: '画像卡',
      model: 'fixture',
      status: 'running',
      channel: 'content',
      text: '合成增量',
    });
    return makeBackupPersona().profile.card;
  });
  await f.service.refreshFromC2c(f.persona.id);
  expect(progress).toContainEqual({
    personaId: f.persona.id,
    phase: '模型输出',
    percent: 0,
    output: {
      requestId: 'fixture-request',
      feature: '画像卡',
      model: 'fixture',
      status: 'running',
      channel: 'content',
      text: '合成增量',
    },
  });
  expect(JSON.stringify(progress)).not.toContain('apiKey');
});

it('用最新真实语料路径重训并原位保存，配置、身份及所有独立历史文件不变', async () => {
  const f = fixture();
  const sidecars = ['conversations', 'sessions', 'memories', 'notes', 'groups', 'relations'];
  for (const name of sidecars)
    writeFileSync(join(f.root, `${name}.json`), `{"synthetic-${name}":[1]}`);
  const before = sidecars.map((name) => readFileSync(join(f.root, `${name}.json`), 'utf8'));
  const result = await f.service.refreshFromC2c(f.persona.id);
  expect(f.latest).toHaveBeenCalledWith({ uid: f.persona.sourceId }, 500);
  expect(result).toMatchObject({
    id: f.persona.id,
    ownerId: f.persona.ownerId,
    name: f.persona.name,
    models: f.persona.models,
    createdAt: f.persona.createdAt,
    customPrompt: f.persona.customPrompt,
    voice: f.persona.voice,
    voiceCloneEnabled: true,
    willing: f.persona.willing,
    typo: f.persona.typo,
    training: { mode: 'private', autoName: false },
  });
  expect(result.profile.card.tone).toBe('最新语气');
  expect(result.corpusMessageCount).toBe(f.messages.length);
  expect(result.updatedAt).toBeGreaterThan(f.persona.updatedAt);
  expect(result.trainedAt).toBe(result.updatedAt);
  expect(f.store.getPersona(f.persona.id)?.pairs.length).toBeGreaterThan(0);
  expect(sidecars.map((name) => readFileSync(join(f.root, `${name}.json`), 'utf8'))).toEqual(
    before,
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('沿用已保存的训练范围，并保留训练期间新保存的配置', async () => {
  const f = fixture();
  f.store.savePersona({
    persona: { ...f.persona, training: { mode: 'group', autoName: false, limit: 1000 } },
    pairs: [],
  });
  let finish!: (rows: C2cMsg[]) => void;
  f.latest.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = f.service.refreshFromC2c(f.persona.id);
  await vi.waitFor(() => expect(f.latest).toHaveBeenCalled());
  f.service.updatePersona(f.persona.id, {
    name: '更新期间改名',
    customPrompt: '最新提示',
    generation: { useLongTermMemory: false },
  });
  finish(f.messages);
  const result = await pending;
  expect(result.name).toBe('更新期间改名');
  expect(result.customPrompt).toBe('最新提示');
  expect(result.generation?.useLongTermMemory).toBe(false);
  expect(result.training).toEqual({ mode: 'group', autoName: false, limit: 1000 });
});

it('克隆回复默认不覆盖生成参数，只发送所选模型声明的思考档位', async () => {
  const f = fixture();
  const fetch = vi.fn(
    async (_url: unknown, _init: RequestInit) =>
      new Response(JSON.stringify({ choices: [{ message: { content: '合成回复' } }] })),
  );
  vi.stubGlobal('fetch', fetch);
  const endpoint = { baseUrl: 'https://synthetic.invalid', apiKey: '', model: 'synthetic-model' };
  const history = Array.from({ length: 25 }, (_, index) => ({
    role: 'user' as const,
    text: `合成历史${index}`,
  }));
  const generate = async (reasoningEfforts?: string[]) => {
    await runPersonaChat({ ...endpoint, reasoningEfforts }, null, {
      persona: f.store.getPersona(f.persona.id)!.persona,
      pairs: [],
      history,
      input: '合成问题',
    });
    return JSON.parse(String(fetch.mock.lastCall?.[1].body));
  };
  const defaults = await generate(['high']);
  for (const key of ['temperature', 'max_tokens', 'reasoning_effort'])
    expect(defaults).not.toHaveProperty(key);

  const legacy = {
    historyMessages: 0,
    temperature: 0.4,
    maxOutputTokens: 7,
    reasoningEffort: 'high',
  };
  f.store.savePersona({ persona: { ...f.persona, generation: legacy }, pairs: [] });
  const supported = await generate(['high']);
  expect(supported.reasoning_effort).toBe('high');
  expect(supported).not.toHaveProperty('temperature');
  expect(supported).not.toHaveProperty('max_tokens');
  expect(supported.messages.slice(1, -1)).toEqual(
    history.map(({ role, text }) => ({ role, content: text })),
  );
  expect(await generate(['low'])).not.toHaveProperty('reasoning_effort');
  expect(await generate()).not.toHaveProperty('reasoning_effort');
  f.service.updatePersona(f.persona.id, { generation: { reasoningEffort: 'off' } });
  expect(await generate(['high'])).not.toHaveProperty('reasoning_effort');
});

it('克隆本轮资料变化不改固定前缀、历史和最终用户输入', async () => {
  const persona = makeBackupPersona();
  persona.styleVariants = ['合成备用风格'];
  const fetch = vi.fn(
    async (_url: unknown, _init: RequestInit) =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '[{"type":"text","content":"合成回复"}]' } }],
        }),
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const history = [{ role: 'user' as const, text: '原历史' }];
  const generate = async (note: string, now: number) => {
    await runPersonaChat(
      { baseUrl: 'https://synthetic.invalid', apiKey: '', model: 'fixture' },
      null,
      {
        persona,
        pairs: [],
        history,
        input: '本轮原话',
        now,
        conversationKind: 'group',
        notes: { corrections: [note], episodes: [] },
      },
    );
    return JSON.parse(String(fetch.mock.lastCall?.[1].body)).messages;
  };
  const first = await generate('纠正甲', Date.parse('2026-11-26T16:01:00Z'));
  const second = await generate('纠正乙', Date.parse('2026-11-27T16:01:00Z'));
  expect(first[0]).toEqual(second[0]);
  expect(first[0].content).not.toContain('纠正甲');
  expect(first.at(-1).role).toBe('user');
  expect(first.at(-1).content).toContain('纠正甲');
  expect(second.at(-1).content).toContain('纠正乙');
  expect(second.at(-1).content).not.toContain('纠正甲');
  expect(first.at(-1).content).toContain('2026年11月27日');
  expect(second.at(-1).content).toContain('2026年11月28日');
  expect(first.at(-1).content).toContain('本轮原话');
  expect(first.slice(1, -1)).toEqual([{ role: 'user', content: '原历史' }]);
  expect(history).toEqual([{ role: 'user', text: '原历史' }]);
});

it.each([
  ['语料不足', '语料太少'],
  ['画像失败', '画像提炼失败'],
  ['向量失败', '向量索引更新失败'],
])('更新%s时原克隆文件保持完整', async (failure, message) => {
  const f = fixture();
  if (failure === '语料不足') f.latest.mockResolvedValueOnce([]);
  if (failure === '画像失败') mocks.card.mockRejectedValueOnce(new Error('合成模型失败'));
  if (failure === '向量失败') {
    f.store.savePersona({
      persona: {
        ...f.persona,
        models: { ...f.persona.models, embedding: { providerId: 'synthetic', model: 'embedding' } },
      },
      pairs: [],
    });
    mocks.embed.mockRejectedValueOnce(new Error('合成向量失败'));
  }
  const path = join(f.root, `${f.persona.id}.json`);
  const original = readFileSync(path, 'utf8');
  await expect(f.service.refreshFromC2c(f.persona.id)).rejects.toThrow(message);
  expect(readFileSync(path, 'utf8')).toBe(original);
  expect(fetch).not.toHaveBeenCalled();
  expect((await f.service.refreshFromC2c(f.persona.id)).id).toBe(f.persona.id);
});

it('拒绝并发更新，构建期间删除克隆体后不将其复活', async () => {
  const f = fixture();
  let finish!: (rows: C2cMsg[]) => void;
  f.latest.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = f.service.refreshFromC2c(f.persona.id);
  await vi.waitFor(() => expect(f.latest).toHaveBeenCalled());
  await expect(f.service.refreshFromC2c(f.persona.id)).rejects.toThrow('正在创建或更新');
  f.store.deletePersona(f.persona.id);
  finish(f.messages);
  await expect(pending).rejects.toThrow('已删除或替换');
  expect(f.store.getPersona(f.persona.id)).toBeNull();
  await expect(f.service.refreshFromC2c(f.persona.id)).rejects.toThrow('已不存在');
});

it('训练元数据不能覆盖原克隆 ID 或语料来源', async () => {
  const f = fixture();
  f.store.savePersona({
    persona: {
      ...f.persona,
      training: Object.assign(
        { mode: 'private' as const, autoName: false },
        { personaId: 'other-clone', targetUid: 'u_other' },
      ),
    },
    pairs: [],
  });
  const result = await f.service.refreshFromC2c(f.persona.id);
  expect(result.id).toBe(f.persona.id);
  expect(f.latest).toHaveBeenCalledWith({ uid: f.persona.sourceId }, 500);
  expect(f.store.getPersona('other-clone')).toBeNull();
});

it('新建克隆保存原训练方式供后续更新复用', async () => {
  const f = fixture();
  const result = await f.service.buildFromC2c({
    personaId: 'new-clone',
    targetUid: f.persona.sourceId,
    models: f.persona.models,
    mode: 'group',
    autoName: false,
    limit: 1000,
  });
  expect(f.store.getPersona(result.id)?.persona.training).toEqual({
    mode: 'group',
    autoName: false,
    limit: 1000,
  });
  expect(result.trainedAt).toBe(result.createdAt);
});

it('保存用户配置不改变画像训练时间，旧克隆首次编辑时固定原更新时间', () => {
  const f = fixture();
  const edited = f.service.updatePersona(f.persona.id, { name: '改名' });
  expect(edited?.trainedAt).toBe(f.persona.updatedAt);
  const editedAgain = f.service.updatePersona(f.persona.id, { customPrompt: '新提示' });
  expect(editedAgain?.trainedAt).toBe(f.persona.updatedAt);
});

it('克隆体更名同步更新群成员展示名，克隆群聊更名校验非空与存在性', () => {
  const f = fixture();
  const { group } = f.service.createGroup({ name: '原群名', personaIds: [f.persona.id] });
  expect(() => f.service.updatePersona(f.persona.id, { name: '   ' })).toThrow(/不能为空/);
  const updated = f.service.updatePersona(f.persona.id, { name: '  新克隆名  ' });
  expect(updated?.name).toBe('新克隆名');
  const members = f.service.getGroupDetail(group.id)?.members ?? [];
  expect(members.find((m) => m.memberId === f.persona.id)?.displayName).toBe('新克隆名');

  expect(() => f.service.renameGroup(group.id, '   ')).toThrow(/不能为空/);
  expect(() => f.service.renameGroup('missing-group', '新群名')).toThrow(/不存在/);
  const renamed = f.service.renameGroup(group.id, '  新群名  ');
  expect(renamed.name).toBe('新群名');
  expect(f.service.getGroupDetail(group.id)?.group.name).toBe('新群名');
});

it.each([
  { mode: 'private', autoName: false, limit: 1000 },
  { mode: 'outside', autoName: false },
  { mode: 'group', autoName: 'false' },
  { mode: 'private', autoName: false, limit: 20001 },
])('备份恢复校验训练配置 $mode / $limit', (training) => {
  const persona = makeBackupPersona();
  const bundle = readWeqBackup(
    buildWeqBackup([
      {
        path: `clones/10001/${persona.id}.json`,
        data: Buffer.from(JSON.stringify({ persona: { ...persona, training }, pairs: [] })),
      },
    ]),
  );
  if (training.limit === 1000) expect(() => validateWeqBackupData(bundle)).not.toThrow();
  else expect(() => validateWeqBackupData(bundle)).toThrow(/training/);
});
