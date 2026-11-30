import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { Platform } from '@weq/platform';
import {
  AntiRecallDb,
  QqDb,
  configureQqDatabaseReadOnly,
  scheduleDatabase,
  type RecallBaseline,
  type RecallLogRow,
} from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { AntiRecallService } from '../src/account/anti_recall';
import type { DbChange, DbWatchTask } from '../src/account/db_watch';

const state = vi.hoisted(() => ({ tasks: [] as DbWatchTask[] }));
vi.mock('../src/account/db_watch', () => ({
  DbWatchService: class {
    mount(task: DbWatchTask) {
      state.tasks.push(task);
      return { unmount: vi.fn() };
    }
  },
}));
const roots: string[] = [];
const services: AntiRecallService[] = [];
const change: DbChange = {
  dbPath: '/fixture/msg.db',
  prevTotal: 0,
  total: 1,
  delta: 1,
  files: [],
  at: 1,
};
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const baselineAt = (recallTs: number): RecallBaseline => ({ recallTs, seen: new Set() });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function fixture(
  notificationsEnabled?: () => boolean,
  withArchive = false,
  enabled = true,
  withPreferences = false,
) {
  const root = mkdtempSync(join(tmpdir(), 'weq-recall-monitor-'));
  roots.push(root);
  const path = join(root, 'msg.db');
  fixtureDb(path).exec(`CREATE TABLE weq_recall_log (
    msgid INTEGER PRIMARY KEY, conv TEXT, table_kind TEXT, sender_uid TEXT, revoke_uid TEXT,
    orig_seq INTEGER, recall_ts INTEGER);`);
  const config = join(root, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      enabled,
      mode: 'all',
      targets: [],
      notifyEnabled: !notificationsEnabled,
      notifyTargets: notificationsEnabled ? [] : ['group:123456'],
    }),
  );
  const nt = createSqliteStub();
  const close = vi.spyOn(nt, 'closeDb');
  const notify = vi.fn();
  const observed = vi.fn();
  const resolveQqPid = vi.fn<() => number | null>(() => null);
  const service = new AntiRecallService(
    {
      msgDbPath: path,
      context: { dbKey: '', algos: {}, uin: '10001' },
      recentContacts: { listSeqWatermarks: async () => [] },
    } as unknown as AccountSession,
    {
      native: { ntHelper: nt },
      resolveQqPid,
    } as unknown as Platform,
    config,
    {
      onRecall: notify,
      onObservedRecall: observed,
      notificationsEnabled,
      preferences: withPreferences
        ? {
            read: () => JSON.parse(readFileSync(config, 'utf8')),
            write: (value) => writeFileSync(config, JSON.stringify(value)),
          }
        : undefined,
      archivePath: withArchive ? join(root, 'retained.db') : undefined,
    },
  );
  services.push(service);
  return { service, nt, path, close, notify, observed, resolveQqPid };
}
function rows(count: number, start = 1): RecallLogRow[] {
  return Array.from({ length: count }, (_, index) => ({
    msgid: String(start + index),
    kind: 'group',
    conv: '123456',
    senderUid: 'u_sender',
    revokeUid: 'u_revoker',
    origSeq: String(index + 1),
    recallTs: 1,
  }));
}
const poll = () => state.tasks.at(-1)!.onDbFileChangeHook(change);
afterEach(() => {
  configureQqDatabaseReadOnly(() => false);
  for (const service of services.splice(0)) service.stopMonitor();
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  state.tasks.length = 0;
});

it('连续落库只触发一次补查，停止监听会取消冷却期内的补查', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service } = fixture(undefined, true);
  const firstScan = deferred<[]>();
  const scan = vi
    .spyOn(service.archive!, 'pendingNativeIdPages')
    .mockImplementationOnce(async function* () {
      yield await firstScan.promise;
    })
    .mockImplementation(async function* () {
      yield [];
    });
  service.startMonitor();
  expect(scan).toHaveBeenCalledOnce();
  await poll();
  await poll();
  firstScan.resolve([]);
  await turn();
  await vi.advanceTimersByTimeAsync(4999);
  expect(scan).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(scan).toHaveBeenCalledTimes(2);

  await poll();
  service.stopMonitor();
  await vi.advanceTimersByTimeAsync(5000);
  expect(scan).toHaveBeenCalledTimes(2);
});

it('防撤回补查到预算后缩小同一批目标，每个待查 ID 仍处理一次', async () => {
  const { service, nt } = fixture(undefined, true);
  const wanted = Array.from({ length: 128 }, (_, index) => String(index + 1));
  vi.spyOn(service.archive!, 'pendingNativeIdPages').mockImplementation(async function* () {
    yield wanted.map((id) => ({ kind: 'group', conv: '123456', id }));
  });
  const attempted: number[] = [];
  const accepted: string[] = [];
  nt.executeSqlBudgeted = vi.fn(async (_path, _sql, params) => {
    const ids = JSON.parse(String(params?.[0])) as string[];
    attempted.push(ids.length);
    if (ids.length > 32) throw new Error('database_query_execution_timeout');
    accepted.push(...ids);
    return [];
  });
  service.startMonitor();
  await vi.waitFor(() => expect(accepted).toEqual(wanted));
  expect(attempted).toEqual([128, 64, 32, 32, 32, 32]);
  await service.dispose();
});

it('统一渠道开启但名单为空不通知；选择后以渠道为准而非旧总开关', async () => {
  let enabled = true;
  const f = fixture(() => enabled);
  f.service.startMonitor();
  await turn();
  const insert = fixtureDb(f.path).prepare(
    "INSERT INTO weq_recall_log VALUES (?, '123456', 'group', 'u_sender', 'u_revoker', ?, 1)",
  );
  expect((await f.service.getStatus()).notifyEnabled).toBe(true);
  insert.run(1, 1);
  await poll();
  expect(f.notify).not.toHaveBeenCalled();
  await f.service.setNotify({ targets: ['c2c:123456', 'group:234567'] });
  const group = { kind: 'group', id: '123456' } as const;
  expect(await f.service.setConversationNotify(group, true)).toMatchObject({
    notifyTargets: ['c2c:123456', 'group:234567', 'group:123456'],
    enabled: true,
    mode: 'all',
    targets: [],
  });
  insert.run(2, 2);
  await poll();
  expect(f.notify.mock.calls.map(([event]) => event.msgId)).toEqual(['2']);
  enabled = false;
  insert.run(3, 3);
  await poll();
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.observed.mock.calls.map(([event]) => event.msgId)).toEqual(['1', '2', '3']);
  expect(await f.service.setConversationNotify(group, false)).toMatchObject({
    notifyEnabled: false,
    notifyTargets: ['c2c:123456', 'group:234567'],
  });
  enabled = true;
  insert.run(4, 4);
  await poll();
  expect(f.notify).toHaveBeenCalledOnce();
});

it('撤回监听交付晚到的小 ID 和同秒插入的记录，历史及重复轮询不交付', async () => {
  const f = fixture();
  const old = 9007199254740993n;
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (${old},'123456','group','u_sender','u_revoker',1,1)`);
  f.service.startMonitor();
  await turn();
  await poll();
  expect(f.notify).not.toHaveBeenCalled();
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (${old - 1n},'123456','group','u_sender','u_revoker',2,2)`);
  await poll();
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (${old - 2n},'123456','group','u_sender','u_revoker',3,2)`);
  await poll();
  await poll();
  expect(f.notify.mock.calls.map(([event]) => event.msgId)).toEqual([
    String(old - 1n),
    String(old - 2n),
  ]);
  expect(f.observed.mock.calls).toEqual(f.notify.mock.calls);
  expect(f.notify.mock.calls[0]![0]).toMatchObject({
    kind: 'group',
    msgId: String(old - 1n),
    origSeq: '2',
  });
  expect(f.close).not.toHaveBeenCalled();
});

it('停止后迟到整页不通知、不补后页，也不关闭新读者共用的连接', async () => {
  const f = fixture();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline').mockResolvedValue(baselineAt(0));
  const waiting = deferred<RecallLogRow[]>();
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockReturnValueOnce(waiting.promise);
  f.service.startMonitor();
  await turn();
  f.close.mockClear();
  const pending = poll();
  f.service.stopMonitor();
  waiting.resolve(rows(200));
  await pending;
  expect(f.notify.mock.calls.length).toBe(0);
  expect(page).toHaveBeenCalledOnce();
  expect(f.close).not.toHaveBeenCalled();
});

it('重启后旧基线迟到返回不能覆盖新游标', async () => {
  const f = fixture();
  const old = deferred<RecallBaseline>();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue(baselineAt(2000));
  const page = vi.spyOn(AntiRecallDb.prototype, 'listRecallsSince').mockResolvedValue([]);
  f.service.startMonitor();
  f.service.stopMonitor();
  f.service.startMonitor();
  await turn();
  old.resolve(baselineAt(1));
  await turn();
  await poll();
  expect(page).toHaveBeenLastCalledWith({ recallTs: 2000 });
});

it('重新启用时换代基线，旧分页不能发通知或覆盖新水位', async () => {
  const f = fixture();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockResolvedValueOnce(baselineAt(0))
    .mockResolvedValue(baselineAt(2000));
  const waiting = deferred<RecallLogRow[]>();
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockReturnValueOnce(waiting.promise)
    .mockResolvedValue([]);
  f.service.startMonitor();
  await turn();
  const pending = poll();
  await f.service.setEnabled(true);
  await turn();
  waiting.resolve(rows(200, 1000));
  await pending;
  await poll();
  expect(f.notify.mock.calls.length).toBe(0);
  expect(page).toHaveBeenLastCalledWith({ recallTs: 2000 });
});

it('基线未完成时的文件变化等待同一基线，不再重复发查询', async () => {
  const f = fixture();
  const gate = deferred<RecallBaseline>();
  const baseline = vi
    .spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockReturnValue(gate.promise);
  vi.spyOn(AntiRecallDb.prototype, 'listRecallsSince').mockResolvedValue([]);
  f.service.startMonitor();
  const pending = poll();
  expect(baseline).toHaveBeenCalledOnce();
  gate.resolve(baselineAt(1000));
  await pending;
  expect(baseline).toHaveBeenCalledOnce();
});

it('基线还排队时停止监听，会撤销尚未执行的原生查询', async () => {
  const f = fixture();
  const gate = deferred<[]>();
  const blocking = scheduleDatabase(f.path, () => gate.promise, f.nt);
  const execute = vi.spyOn(f.nt, 'executeSql');
  f.service.startMonitor();
  f.service.stopMonitor();
  gate.resolve([]);
  await blocking;
  await turn();
  await turn();
  expect(execute).not.toHaveBeenCalled();
});

it('当前监听正常补齐整页后续记录，游标推进后不重复通知', async () => {
  const f = fixture();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline').mockResolvedValue(baselineAt(0));
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockResolvedValueOnce(rows(200, 1000))
    .mockResolvedValueOnce(rows(1, 1200))
    .mockResolvedValue([]);
  f.service.startMonitor();
  await turn();
  await poll();
  expect(f.notify).toHaveBeenCalledTimes(201);
  expect(page.mock.calls).toEqual([[{ recallTs: 0 }], [{ recallTs: 1, msgId: 1199n }]]);
  await poll();
  expect(page).toHaveBeenLastCalledWith({ recallTs: 1 });
  expect(f.notify).toHaveBeenCalledTimes(201);
});

it('监听未启动时更新配置不额外读取通知基线，启动后才建立', async () => {
  const f = fixture();
  const baseline = vi
    .spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockResolvedValue(baselineAt(0));
  const status = await f.service.setEnabled(true);
  expect(status.enabled).toBe(true);
  expect(baseline).not.toHaveBeenCalled();
  f.service.startMonitor();
  await turn();
  expect(baseline).toHaveBeenCalledOnce();
});

it('撤回状态、列表和目录只借用账号连接，仍保留数据线合并与空会话过滤', async () => {
  const f = fixture();
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (1,'u_peer','c2c','u_sender','u_revoker',1,10),
    (2,'u_peer','dataline','u_sender','u_revoker',2,20),
    (3,'123456','group','u_sender','u_revoker',3,30),
    (4,'','group','u_sender','u_revoker',4,40)`);
  expect((await f.service.getStatus()).installed).toEqual([]);
  expect((await f.service.listRecalls('c2c', 'u_peer')).map((row) => row.msgid)).toEqual([
    '2',
    '1',
  ]);
  expect((await f.service.listRecalls('group', '123456')).map((row) => row.msgid)).toEqual(['3']);
  expect((await f.service.listRecallConversations()).map((row) => row.conv)).toEqual([
    '123456',
    'u_peer',
    'u_peer',
  ]);
  expect([...(await f.service.getRecallMap('c2c', 'u_peer', [1n, 2n])).keys()].sort()).toEqual([
    '1',
    '2',
  ]);
  expect(f.close).not.toHaveBeenCalled();
});

it('触发器写入路径仍关闭连接释放锁，不受只读连接复用影响', async () => {
  const f = fixture();
  const reconcile = vi
    .spyOn(AntiRecallDb.prototype, 'reconcile')
    .mockResolvedValue({ changed: false, installed: [] });
  await f.service.applyTriggers('install');
  expect(reconcile).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it('只读档可保存防撤回设置，但明确操作也不能写入 QQ 数据库', async () => {
  const { service, nt, path } = fixture();
  fixtureDb(path).exec(`
    CREATE TABLE group_msg_table (id INTEGER);
    CREATE TRIGGER weq_anti_recall_group AFTER INSERT ON group_msg_table BEGIN SELECT 1; END;
  `);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  configureQqDatabaseReadOnly(() => true);
  await expect(service.applyTriggers('install')).rejects.toThrow('只读模式');
  await service.setMethod('off');
  await expect(service.applyTriggers('remove')).rejects.toThrow('只读模式');
  const db = new QqDb(nt, { dbPath: path });
  await expect(db.write('INSERT INTO group_msg_table VALUES (1)')).rejects.toThrow('只读模式');
  expect(writes).not.toHaveBeenCalled();
  expect(await service.getStatus()).toMatchObject({
    enabled: false,
    method: 'database',
    databaseReadOnly: true,
    triggerNotice: { state: 'residual', action: 'remove' },
  });
  expect(
    fixtureDb(path).prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all(),
  ).toContainEqual({ name: 'weq_anti_recall_group' });
});

it('打开可写账号保留旧触发器，多个窗口低频共用核对结果，只有明确移除才写库', async () => {
  const { service, nt, path } = fixture(undefined, false, false, true);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  fixtureDb(path).exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TRIGGER weq_anti_recall_group AFTER UPDATE ON group_msg_table BEGIN SELECT 1; END;`);
  const query = vi.spyOn(nt, 'executeSql');
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  expect(await service.getStatus(false)).toMatchObject({
    enabled: false,
    databaseRules: { state: 'residual' },
  });
  expect(
    await Promise.all([
      service.getTriggerNotice(),
      service.getTriggerNotice(),
      service.getTriggerNotice(),
    ]),
  ).toEqual(Array.from({ length: 3 }, () => ({ state: 'residual', action: 'remove' })));
  expect(query).toHaveBeenCalledOnce();
  expect(writes).not.toHaveBeenCalled();
  clock.mockReturnValue(59_000);
  await service.getTriggerNotice();
  expect(query).toHaveBeenCalledOnce();
  clock.mockReturnValue(60_000);
  await service.getTriggerNotice();
  expect(query).toHaveBeenCalledTimes(2);
  expect((await service.applyTriggers('remove')).triggerNotice).toBeNull();
  expect(writes).toHaveBeenCalledOnce();
});

it('QQ 运行时确实改动触发器才提示重启，QQ 换进程后自然消除提示', async () => {
  const { service, nt, path, resolveQqPid } = fixture(undefined, false, true, true);
  fixtureDb(path).exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TABLE c2c_msg_table (id INTEGER);
    CREATE TABLE dataline_msg_table (id INTEGER);`);
  resolveQqPid.mockReturnValue(123);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  expect(await service.getTriggerNotice()).toEqual({ state: 'missing', action: 'install' });
  expect(writes).not.toHaveBeenCalled();
  await service.applyTriggers('install');
  expect(await service.getStatus()).toMatchObject({
    restartSuggested: true,
    databaseRules: { state: 'installed' },
  });
  resolveQqPid.mockReturnValue(456);
  expect(await service.getStatus(false)).toMatchObject({
    restartSuggested: false,
    qqRunning: true,
  });
  await service.applyTriggers('install');
  expect(await service.getStatus(false)).toMatchObject({ restartSuggested: false });

  const before = service.statusSnapshot().triggerRevision;
  writes.mockClear();
  expect(await service.setMethod('off')).toMatchObject({ triggerNotice: { action: 'remove' } });
  expect(writes).not.toHaveBeenCalled();
  await expect(service.applyTriggers('install', before)).rejects.toThrow('设置已变化');
  expect(await service.applyTriggers('remove')).toMatchObject({
    applying: false,
    restartSuggested: true,
    databaseRules: { state: 'none' },
  });
});

it('恢复设置的移除确认绑定到原触发器，账号关闭后也只移除已确认的规则', async () => {
  const { service, nt, path } = fixture(undefined, false, false);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const db = fixtureDb(path);
  db.exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TRIGGER weq_anti_recall_group AFTER UPDATE ON group_msg_table BEGIN SELECT 1; END;
    CREATE TRIGGER unrelated AFTER UPDATE ON group_msg_table BEGIN SELECT 1; END;`);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  const offered = (await service.previewResetTriggerRemoval())!.confirmation!;
  expect(writes).not.toHaveBeenCalled();
  configureQqDatabaseReadOnly(() => true);
  expect(await service.previewResetTriggerRemoval()).toEqual({ confirmation: null });
  await expect(service.prepareResetTriggerRemoval(offered)()).rejects.toThrow('只读模式');
  configureQqDatabaseReadOnly(() => false);
  db.exec(`DROP TRIGGER weq_anti_recall_group;
    CREATE TRIGGER weq_anti_recall_group AFTER UPDATE ON group_msg_table BEGIN SELECT 2; END;`);
  await expect(service.prepareResetTriggerRemoval(offered)()).rejects.toThrow('已变化');
  expect(writes).not.toHaveBeenCalled();
  clock.mockReturnValue(3_000);
  const verified = (await service.previewResetTriggerRemoval())!.confirmation!;
  const remove = service.prepareResetTriggerRemoval(verified);
  await service.dispose();
  await remove();
  expect(writes).toHaveBeenCalledOnce();
  expect(
    fixtureDb(path).prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all(),
  ).toContainEqual({ name: 'unrelated' });
});
