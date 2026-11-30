// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  selected: 'QWeQ-NineBird-v1',
  loaded: [] as string[],
  failNextLoad: false,
  killed: 0,
}));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({ bootstrap: { userConfig: { getLocalModelId: () => fixture.selected } } }),
}));
vi.mock('@weq/service', () => ({ getLogger: () => ({ child: () => ({ warn: vi.fn() }) }) }));
vi.mock('node:fs', () => ({ existsSync: () => true, default: { existsSync: () => true } }));
vi.mock('../src/main/intent_sense/model_files', () => ({
  isLayaBundleReady: () => true,
  downloadLayaBundle: vi.fn(),
  layaBundleStore: (dir: string) => ({ resolveModelDir: () => dir }),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const mock = {
    fork: () => {
      const worker = new EventEmitter();
      return Object.assign(worker, {
        connected: true,
        exitCode: null,
        signalCode: null,
        stderr: new EventEmitter(),
        kill: vi.fn(() => {
          fixture.killed += 1;
          worker.emit('exit', 0);
        }),
        send: (message: { type: string; modelDir?: string; id?: number }) => {
          if (message.type === 'load') fixture.loaded.push(message.modelDir!);
          void Promise.resolve().then(() => {
            if (message.type === 'close') worker.emit('exit', 0);
            if (message.type === 'load') {
              if (fixture.failNextLoad) {
                fixture.failNextLoad = false;
                worker.emit('message', { type: 'load-error', error: '合成加载失败' });
              } else worker.emit('message', { type: 'ready' });
            }
            if (message.type === 'analyze')
              worker.emit('message', {
                type: 'result',
                id: message.id,
                intent: 'chat',
                emotion: 'neutral',
                intensity: 40,
                sentiment: 0,
                confidence: 1,
              });
          });
        },
      });
    },
  };
  return { ...actual, ...mock, default: { ...actual.default, ...mock } };
});
import { getIntentSenseLocalEngine } from '../src/main/intent_sense/bridge';
import { downloadLayaBundle } from '../src/main/intent_sense/model_files';

afterEach(async () => {
  await getIntentSenseLocalEngine().stop();
  fixture.loaded.length = 0;
  fixture.failNextLoad = false;
  fixture.killed = 0;
  vi.useRealTimers();
});

it('意图与画像分别路由到所选资源，相同资源复用 worker，切换意图不改变画像端口', async () => {
  fixture.selected = 'QWeQ-NineBird-v1';
  const engine = getIntentSenseLocalEngine();
  const profile = engine.forModel!('laya-multilingual');
  await engine.analyze('合成意图输入');
  await profile.analyze('合成画像输入');
  expect(fixture.loaded).toHaveLength(2);
  expect(fixture.loaded[0]).toContain('QWeQ-NineBird-v1');
  expect(fixture.loaded[1]).toContain('laya-multilingual');
  expect(engine.forModel!('laya-multilingual')).toBe(profile);
  fixture.selected = 'laya-multilingual';
  await engine.analyze('切换后的合成输入');
  await profile.analyze('画像输入保持资源');
  expect(fixture.loaded).toHaveLength(2);
});

it('画像下载明确选择 Laya，不改写当前意图资源', async () => {
  fixture.selected = 'QWeQ-NineBird-v1';
  await getIntentSenseLocalEngine().download({ modelId: 'laya-multilingual', mirror: false });
  expect(downloadLayaBundle).toHaveBeenCalledWith(
    expect.objectContaining({
      destDir: expect.stringContaining('laya-multilingual'),
      mirror: false,
    }),
  );
  expect(fixture.selected).toBe('QWeQ-NineBird-v1');
});

it('模型加载失败立即回收子进程，显式重试可以重新启动', async () => {
  fixture.selected = 'QWeQ-NineBird-v1';
  fixture.failNextLoad = true;
  const engine = getIntentSenseLocalEngine();
  await expect(engine.start()).rejects.toThrow('合成加载失败');
  expect(fixture.killed).toBe(1);
  expect(fixture.loaded).toHaveLength(1);
  await engine.start();
  expect(fixture.loaded).toHaveLength(2);
  expect(await engine.analyze('恢复后的消息')).not.toBeNull();
});

it('画像资源空闲五分钟后释放，下次推断按原资源重新启动', async () => {
  vi.useFakeTimers();
  const engine = getIntentSenseLocalEngine().forModel!('laya-multilingual');
  await engine.analyze('合成输入');
  expect(fixture.loaded).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await engine.analyze('空闲后的合成输入');
  expect(fixture.loaded).toHaveLength(2);
  expect(fixture.loaded[1]).toBe(fixture.loaded[0]);
});
