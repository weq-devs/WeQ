import { observedBackgroundTask } from '../../../shared/task_archive';
import { JsonStore, OperationError } from '@weq/service';
import { z } from 'zod/v3';
import {
  createCalendarSources,
  generatedMessages,
} from '@weq/service/conversation-calendar-sources';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { CalendarCheckpointStore } from '@weq/service/conversation-calendar-store';
import type { AccountSession } from '@weq/account';
import { type CalendarMetadataDb, withDatabasePriority, withDatabaseReadBudget } from '@weq/db';
import {
  CALENDAR_CACHE_BYTES,
  ConversationCalendarJob,
  calendarMonthDays,
  calendarToday,
  calendarTargetKey,
  CALENDAR_SOURCE_ORDER,
  type CalendarTarget,
  type CalendarKind,
} from '@weq/service/conversation-calendar';
import {
  getAppContext,
  accountRuntimeCacheRoot,
  type AccountServices,
} from '../../context/app_context';
import { onAccountClosing } from '../../context/account_runtime';
import { procedure, router } from '../trpc';
import { exportAccountBindingInput } from './export_save';
import { c2cMsgToWire, groupMsgToWire, type ChatMsgWire } from '../serde';
import { roamingMsgToWire } from '../roaming_message_wire';
import { timelineRowKey } from '@weq/service/roaming-timeline';
import { backgroundTasks } from '../../background_tasks';
import type { BackgroundTask, BackgroundTaskScope } from '../../../shared/background_task';

const targetInput = z.object({
  kind: z.enum([
    'c2c',
    'group',
    'dataline',
    'official',
    'service',
    'guild',
    'persona',
    'cloneGroup',
    'assistant',
  ]),
  conv: z.string().min(1).max(256),
  name: z.string().max(512),
  avatar: z.string().max(2048).nullable(),
  ancestors: z.array(z.string().max(128)).max(8),
  hiddenIds: z.record(z.string().max(256), z.array(z.string().max(256)).max(1000)).optional(),
  searchText: z.string().max(4096).optional(),
  listingSearchText: z.string().max(4096).optional(),
});
const requestInput = exportAccountBindingInput.extend({ id: z.string().uuid() });
const dayInput = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();
const kindsInput = z.array(targetInput.shape.kind).max(CALENDAR_SOURCE_ORDER.length).optional();
const calendarStartInput = exportAccountBindingInput.extend({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  targets: z.array(targetInput).max(12000),
  day: dayInput,
  kinds: kindsInput,
  scopeLabel: z.string().max(128).optional(),
  refresh: z.boolean().default(false),
});
const calendarReceipt = z.object({
  id: z.string().uuid(),
  key: z.string(),
  request: calendarStartInput,
  startedAt: z.number(),
  updatedAt: z.number(),
  status: z.enum(['running', 'paused', 'completed', 'cancelled']),
  progress: z.number().optional(),
  note: z.string().optional(),
});
type CalendarReceipt = z.infer<typeof calendarReceipt>;
type CalendarReceipts = JsonStore<CalendarReceipt[]>;
const receipts = new WeakMap<AccountSession, CalendarReceipts>();
const restoredSessions = new WeakSet<AccountSession>();
const RECEIPT_LIMIT = 24;
interface Entry {
  loaded: boolean;
  ready?: Promise<void>;
  store?: CalendarCheckpointStore;
  key: string;
  taskId?: string;
  day?: string;
  scopeLabel?: string;
  taskKinds?: CalendarKind[];
  retiring?: boolean;
  receiptStore?: CalendarReceipts;
  job: ConversationCalendarJob;
  session: AccountSession;
  services: AccountServices;
  readers: Map<CalendarKind, CalendarMetadataDb>;
  targets: CalendarTarget[];
}
const sessions = new WeakMap<AccountSession, Map<string, Entry>>();
export async function flushConversationCalendarResults(): Promise<void> {
  const session = getAppContext().account;
  if (!session) return;
  const values = [...(sessions.get(session)?.values() ?? [])];
  for (const value of values) {
    value.retiring = true;
    value.job.cancel();
  }
  await Promise.all(
    values.map(async (value) => {
      await value.ready;
      await value.store?.flush();
    }),
  );
}
function retire(value: Entry | undefined) {
  if (!value) return;
  value.retiring = true;
  value.job.cancel();
  if (value.loaded) void value.store?.flush().catch(() => {});
  else void value.ready?.then(() => value.store?.flush()).catch(() => {});
}
function runJob(value: Entry, day = value.day, retry = false) {
  withDatabasePriority(
    'background',
    () =>
      withDatabaseReadBudget(
        10,
        () => value.job.keepAlive(day, retry),
        (ms) => value.job.observeRead(ms),
        () => value.job.noteWaiting(),
        (state) => value.job.observeState(state),
      ),
    value.job.controller.signal,
  );
}
onAccountClosing((session: AccountSession | null) => {
  if (session) {
    for (const value of sessions.get(session)?.values() ?? []) {
      retire(value);
    }
    for (const record of receipts.get(session)?.data ?? []) backgroundTasks.remove(record.id);
  }
});

function syncTask(value: Entry) {
  if (!value.taskId) return;
  const snapshot = value.job.snapshot(value.day, 0, true, 0);
  const { completedSources: done, totalSources: total, failedSources: failed } = snapshot.progress;
  const complete = done === total && snapshot.complete && !snapshot.hasPending;
  const status: CalendarReceipt['status'] = complete
    ? 'completed'
    : snapshot.cancelled
      ? value.retiring && value.receiptStore
        ? 'paused'
        : 'cancelled'
      : !snapshot.canRun || snapshot.controls.month.state === 'empty'
        ? 'paused'
        : 'running';
  const previous = backgroundTasks.snapshot().find((task) => task.id === value.taskId);
  if (!previous) return;
  const patch = {
    progress: total ? (done / total) * 100 : 0,
    note:
      snapshot.emptyReason ??
      `已完成 ${done}/${total} 个日期来源${failed ? `，${failed} 个暂停` : ''}`,
    logs: snapshot.logs,
    subtasks: [
      { label: '本月日期来源', done, total, failed },
      ...(snapshot.dayProgress
        ? [
            {
              label: `${value.day} 来源`,
              done: snapshot.dayProgress.completedSources,
              total: snapshot.dayProgress.totalSources,
              failed: 0,
            },
          ]
        : []),
    ],
  };
  let updatedAt = previous.updatedAt;
  if (
    status !== previous.status ||
    (status !== 'running' && patch.progress !== previous.progress)
  ) {
    updatedAt = Math.max(Date.now(), previous.updatedAt + 1);
    const scope = {
      uin: value.session.context.uin,
      configId: value.services.accountConfig.getRecord()?.configId,
    };
    backgroundTasks.project(
      {
        ...previous,
        ...patch,
        status,
        updatedAt,
        statusLabel: status === 'paused' ? '已暂停' : undefined,
      },
      calendarActions(value.session, scope, value.taskId, status),
    );
  } else if (status === 'running') {
    backgroundTasks.update(value.taskId, patch);
    if (!previous.actions.length && previous.scope)
      backgroundTasks.setActions(
        value.taskId,
        calendarActions(value.session, previous.scope, value.taskId, status),
      );
  }
  const record = value.receiptStore?.data.find((item) => item.id === value.taskId);
  if (record && (record.status !== status || value.retiring)) {
    const next = { ...record, status, updatedAt, progress: patch.progress, note: patch.note };
    try {
      value.receiptStore!.replace(
        value.receiptStore!.data.map((item) => (item === record ? next : item)),
        true,
      );
    } catch (error) {
      console.warn('[日历] 后台任务记录保存失败', error);
    }
  }
}

function runInBackground(value: Entry) {
  withDatabasePriority(
    'background',
    () =>
      withDatabaseReadBudget(
        10,
        () => value.job.continueInBackground(value.day),
        (ms) => value.job.observeRead(ms),
        () => value.job.noteWaiting(),
        (state) => value.job.observeState(state),
      ),
    value.job.controller.signal,
  );
  syncTask(value);
  void value.job.settled().then(() => syncTask(value));
}

function calendarActions(
  session: AccountSession,
  scope: BackgroundTaskScope,
  taskId: string,
  status: CalendarReceipt['status'],
) {
  const open = async () => {
    if (getAppContext().account !== session) throw new Error('请回到原账号继续统计');
    return (
      await openCalendarTask(taskId, {
        expectedAccountUin: scope.uin,
        expectedAccountConfigId: scope.configId,
      })
    )[1];
  };
  if (status === 'running')
    return [
      {
        id: 'pause',
        label: '暂停',
        run: async () => {
          const value = await open();
          value.job.suspend();
          syncTask(value);
          await value.job.settled();
          await value.store?.flush();
        },
      },
      { id: 'stop', label: '停止统计', run: async () => (await open()).job.cancel() },
    ];
  if (status === 'completed') return [];
  return [
    {
      id: status === 'paused' ? 'resume' : 'retry',
      label: status === 'paused' ? '继续' : '重试统计',
      run: async () => {
        const value = await open();
        await value.job.settled();
        if (getAppContext().account !== session) throw new Error('请回到原账号继续统计');
        if (value.job.controller.signal.aborted) {
          value.job.resume();
          value.job.controller.signal.addEventListener('abort', () => syncTask(value), {
            once: true,
          });
        }
        value.job.retryTimedOut();
        value.job.control('month', 'continue');
        runInBackground(value);
      },
    },
  ];
}

function current(input: { expectedAccountUin?: string; expectedAccountConfigId?: string }) {
  const ctx = getAppContext();
  if (!ctx.account || !ctx.services || !ctx.platform) throw new Error('账号尚未打开');
  if (
    (input.expectedAccountUin && input.expectedAccountUin !== ctx.account.context.uin) ||
    (input.expectedAccountConfigId &&
      input.expectedAccountConfigId !== ctx.services.accountConfig.getRecord()?.configId)
  )
    throw new Error('账号或数据源已切换');
  return { session: ctx.account, services: ctx.services, native: ctx.platform.native.ntHelper };
}
function calendarReceipts(session: AccountSession, scope: BackgroundTaskScope) {
  const cached = receipts.get(session);
  if (cached) return cached;
  const root = accountRuntimeCacheRoot(getAppContext());
  if (!root || !scope.configId) return undefined;
  const key = createHash('sha256')
    .update(JSON.stringify([scope.uin, scope.configId, resolve(session.msgDbPath)]))
    .digest('hex');
  const store = new JsonStore<CalendarReceipt[]>(
    join(root, 'conversation-calendar', `tasks-${key}.json`),
    () => [],
    {
      normalize: (raw) => z.array(calendarReceipt).max(RECEIPT_LIMIT).parse(raw),
    },
  );
  receipts.set(session, store);
  return store;
}

export function restoreCalendarTasks(scope: BackgroundTaskScope) {
  const ctx = getAppContext();
  const { account: session, services } = ctx;
  if (
    !session ||
    !services ||
    session.context.uin !== scope.uin ||
    !scope.configId ||
    services.accountConfig.getRecord()?.configId !== scope.configId
  )
    return;
  if (restoredSessions.has(session)) return;
  const store = calendarReceipts(session, scope);
  if (!store) return;
  restoredSessions.add(session);
  for (const record of store.data) {
    if (backgroundTasks.snapshot().some((task) => task.id === record.id)) continue;
    const status = record.status === 'running' ? 'paused' : record.status;
    backgroundTasks.project(
      {
        id: record.id,
        kind: 'calendar',
        name: `会话日历 · ${record.request.month}`,
        display: { action: '统计会话日历', subject: record.request.month, numericSubject: true },
        scope,
        status,
        statusLabel: status === 'paused' ? '等待继续' : undefined,
        progress: record.progress,
        note: record.note,
        startedAt: record.startedAt,
        updatedAt: record.updatedAt,
        actions: [],
      },
      calendarActions(session, scope, record.id, status),
    );
  }
}

export function removeCalendarTask(task: BackgroundTask) {
  const ctx = getAppContext();
  const scope = task.scope;
  if (
    !scope ||
    ctx.account?.context.uin !== scope.uin ||
    ctx.services?.accountConfig.getRecord()?.configId !== scope.configId
  )
    return false;
  const store = calendarReceipts(ctx.account, scope);
  if (store?.data.some((item) => item.id === task.id))
    store.replace(
      store.data.filter((item) => item.id !== task.id),
      true,
    );
  return true;
}

async function openCalendarTask(
  taskId: string,
  input: { expectedAccountUin?: string; expectedAccountConfigId?: string },
): Promise<[string, Entry]> {
  const { session, services } = current(input);
  const scope = {
    uin: session.context.uin,
    configId: services.accountConfig.getRecord()?.configId,
  };
  restoreCalendarTasks(scope);
  if (
    !backgroundTasks
      .snapshot()
      .some(
        (task) =>
          task.id === taskId &&
          task.scope?.uin === scope.uin &&
          task.scope.configId === scope.configId,
      )
  )
    throw new Error('日历任务已结束');
  const existing = [...(sessions.get(session) ?? [])].find(([, value]) => value.taskId === taskId);
  if (existing) {
    await existing[1].ready;
    if (current(input).session !== session) throw new Error('账号或数据源已切换');
    return existing;
  }
  const record = calendarReceipts(session, scope)?.data.find((item) => item.id === taskId);
  if (!record) throw new Error('日历任务已结束');
  const { id } = await startCalendar(record.request, true);
  return [id, entry({ ...input, id })];
}

function entry(input: z.infer<typeof requestInput>): Entry {
  const { session } = current(input);
  const value = sessions.get(session)?.get(input.id);
  if (!value) throw new Error('日历任务已结束，请重新打开日历');
  const cache = sessions.get(session)!;
  cache.delete(input.id);
  cache.set(input.id, value);
  while (
    cache.size > 1 &&
    [...cache.values()].reduce((sum, item) => sum + item.job.memoryBytes, 0) > CALENDAR_CACHE_BYTES
  ) {
    const first = cache.keys().next().value!;
    retire(cache.get(first));
    cache.delete(first);
  }
  return value;
}

async function startCalendar(input: z.infer<typeof calendarStartInput>, inspectOnly = false) {
  const { session, services, native } = current(input);
  const scope = {
    uin: session.context.uin,
    configId: services.accountConfig.getRecord()?.configId,
  };
  restoreCalendarTasks(scope);
  const receiptStore = calendarReceipts(session, scope);
  if (input.day && !calendarMonthDays(input.month).some((value) => value.day === input.day))
    throw new OperationError('日期不属于当前月份', 'expected');
  let cache = sessions.get(session);
  if (!cache) {
    cache = new Map();
    sessions.set(session, cache);
  }
  const unique = [
    ...new Map(input.targets.map((target) => [calendarTargetKey(target), target])).values(),
  ];
  const visibility = (target: CalendarTarget) =>
    Object.entries(target.hiddenIds ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, ids]) => [key, [...ids].sort()]);
  const key = JSON.stringify([
    input.month,
    unique
      .map((target) => [calendarTargetKey(target), visibility(target)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
  const receiptKey = createHash('sha256').update(key).digest('hex');
  const receipt = receiptStore?.data.find((item) => item.key === receiptKey);
  const existing = [...cache].find(([, value]) => value.key === key);
  if (existing) {
    const [id, value] = existing;
    await value.ready;
    if (current(input).session !== session) throw new Error('账号或数据源已切换');
    const status = backgroundTasks.snapshot().find((task) => task.id === value.taskId)?.status;
    if (!value.taskId) value.scopeLabel = input.scopeLabel;
    if (inspectOnly || (!input.refresh && status === 'paused')) {
      if (!inspectOnly && input.kinds) value.job.setKinds(input.kinds);
      return { id, day: value.day, background: value.job.inBackground };
    }
    if (input.refresh) value.job.cancel();
    if (value.job.controller.signal.aborted) {
      await value.job.settled();
      current(input);
      value.job.resume();
      value.job.controller.signal.addEventListener('abort', () => syncTask(value), {
        once: true,
      });
    }
    if (input.refresh) value.job.invalidate();
    value.job.retryTimedOut();
    value.job.setKinds(input.kinds ?? [...CALENDAR_SOURCE_ORDER]);
    runJob(value, value.day);
    syncTask(value);
    return { id, day: value.day, background: value.job.inBackground };
  }
  if (
    unique.some(
      (target) =>
        target.kind !== 'persona' && target.kind !== 'cloneGroup' && target.kind !== 'assistant',
    ) &&
    !native.executeSqlBudgeted
  )
    throw new OperationError(
      '会话日历需要支持短预算读取的原生组件，请更新原生组件后重试',
      'expected',
    );
  const value = {
    session,
    services,
    targets: unique,
    readers: new Map<CalendarKind, CalendarMetadataDb>(),
  };
  let tracked: Entry | undefined;
  const sources = createCalendarSources(value, native, () => {
    tracked?.job.controller.signal.throwIfAborted();
    if (getAppContext().account !== value.session)
      throw new DOMException('账号已切换', 'AbortError');
  });
  const id = randomUUID();
  const pool = cache;
  const reserve = (bytes: number) => {
    while (
      [...pool.values()].reduce((sum, item) => sum + item.job.memoryBytes, 0) + bytes >
      CALENDAR_CACHE_BYTES
    ) {
      const victim = [...pool.keys()].find((key) => key !== id);
      if (!victim) return false;
      retire(pool.get(victim));
      pool.delete(victim);
    }
    return true;
  };
  let lastSync = 0;
  const coverage = new Map(
    unique.map((target) => {
      const kind = target.kind;
      const hidden =
        kind === 'c2c' || kind === 'group' || kind === 'dataline'
          ? [
              ...services.msgs.getHiddenDeletedMsgIds(
                kind === 'group' ? 'group' : 'c2c',
                target.conv,
              ),
            ].sort()
          : [];
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([visibility(target), hidden]))
        .digest('hex');
      return [calendarTargetKey(target), fingerprint];
    }),
  );
  const job = new ConversationCalendarJob(
    input.month,
    unique,
    sources,
    reserve,
    () => {
      if (!tracked?.loaded) return;
      tracked.store?.schedule();
      if (tracked.taskId && Date.now() - lastSync >= 500) {
        lastSync = Date.now();
        syncTask(tracked);
      }
    },
    coverage,
  );
  tracked = {
    ...value,
    key,
    job,
    day: input.day,
    scopeLabel: receipt?.request.scopeLabel ?? input.scopeLabel,
    taskKinds: receipt?.request.kinds,
    loaded: true,
    taskId: receipt?.id,
    receiptStore,
  };
  cache.set(id, tracked);
  const entry = tracked;
  const root = accountRuntimeCacheRoot(getAppContext());
  if (root) {
    entry.loaded = false;
    const sourceScope = [session.context.uin, scope.configId, resolve(session.msgDbPath)];
    const store = new CalendarCheckpointStore(
      root,
      JSON.stringify([...sourceScope, key]),
      () => job.checkpoint(),
      (message) => {
        job.persistenceError = message;
      },
      JSON.stringify([...sourceScope, input.month]),
    );
    entry.store = store;
    entry.ready = (async () => {
      const saved = await store.load();
      if (saved !== undefined) {
        if (!job.restore(saved)) store.block('统计结果格式无效，原文件已保留');
      }
      if (!input.refresh && !inspectOnly && !job.persistenceError && job.canReuseCompleted) {
        for (const other of [...pool.values()].reverse()) {
          if (!job.canReuseCompleted) break;
          if (other !== entry && other.loaded && other.job.month === input.month)
            job.reuseCompleted(other.job.checkpoint());
        }
        if (job.canReuseCompleted)
          for await (const related of store.loadRelated()) {
            job.reuseCompleted(related);
            if (!job.canReuseCompleted) break;
          }
      }
      entry.day = job.day ?? input.day;
      if (receipt) {
        if (entry.taskKinds) job.setKinds(entry.taskKinds);
        else entry.taskKinds = job.snapshot(undefined, 0, false, 0).enabledKinds;
        if (receipt.status !== 'completed') job.suspend();
      }
      entry.loaded = true;
    })();
    await entry.ready;
    if (current(input).session !== session) throw new Error('账号或数据源已切换');
    if (cache.get(id) !== entry) throw new Error('日历缓存已变更，请重新打开');
  }
  job.controller.signal.addEventListener(
    'abort',
    () => {
      syncTask(entry);
    },
    { once: true },
  );
  while (cache.size > 12) {
    const first = cache.keys().next().value!;
    retire(cache.get(first));
    cache.delete(first);
  }
  if (!inspectOnly && (!receipt || input.refresh || receipt.status === 'completed')) {
    if (receipt && input.refresh) job.invalidate();
    job.retryTimedOut();
    job.setKinds(input.kinds ?? [...CALENDAR_SOURCE_ORDER]);
    runJob(tracked);
    entry.store?.schedule();
  }
  return { id, day: tracked.day, background: false };
}

const calendarTaskInput = exportAccountBindingInput.extend({ taskId: z.string().uuid() });

export const conversationCalendarRouter = router({
  start: procedure
    .input(z.union([calendarTaskInput, calendarStartInput]))
    .mutation(async ({ input }) => {
      if (!('taskId' in input)) return startCalendar(input);
      const [id, value] = await openCalendarTask(input.taskId, input);
      value.job.setKinds(value.taskKinds ?? [...CALENDAR_SOURCE_ORDER]);
      return { id, day: value.day, background: true };
    }),
  openTask: procedure.input(calendarTaskInput).query(async ({ input }) => {
    const [, value] = await openCalendarTask(input.taskId, input);
    return {
      month: value.job.month,
      day: value.day,
      targets: value.targets,
      scopeLabel: value.scopeLabel,
      kinds: value.taskKinds ?? [...CALENDAR_SOURCE_ORDER],
    };
  }),
  background: procedure.input(requestInput).mutation(({ input }) => {
    const value = entry(input);
    if (value.job.controller.signal.aborted) throw new Error('日历任务已停止，请重新打开日历');
    if (!value.taskId || !backgroundTasks.snapshot().some((task) => task.id === value.taskId)) {
      value.taskId = backgroundTasks.start({
        name: `会话日历 · ${value.job.month}`,
        display: { action: '统计会话日历', subject: value.job.month, numericSubject: true },
        kind: 'calendar',
        scope: {
          uin: value.session.context.uin,
          configId: value.services.accountConfig.getRecord()?.configId,
        },
      });
      value.taskKinds = value.job.snapshot(undefined, 0, false, 0).enabledKinds;
      const store = value.receiptStore;
      if (store) {
        const id = value.taskId;
        const key = createHash('sha256').update(value.key).digest('hex');
        const saved = store.data.filter((item) => item.key !== key);
        const discard =
          saved.length >= RECEIPT_LIMIT
            ? saved.findIndex((item) => item.status === 'completed' || item.status === 'cancelled')
            : -1;
        const now = Date.now();
        const record: CalendarReceipt = {
          id,
          key,
          status: 'running',
          startedAt: now,
          updatedAt: now,
          request: {
            expectedAccountUin: value.session.context.uin,
            expectedAccountConfigId: value.services.accountConfig.getRecord()?.configId,
            month: value.job.month,
            targets: value.targets,
            day: value.day,
            scopeLabel: value.scopeLabel,
            kinds: value.taskKinds,
            refresh: false,
          },
        };
        try {
          if (discard >= 0) saved.splice(discard, 1);
          if (saved.length >= RECEIPT_LIMIT) throw new Error('请先移除不再需要的日历任务');
          saved.push(record);
          if (Buffer.byteLength(JSON.stringify(saved)) > 8 * 1024 * 1024)
            throw new Error('日历任务记录超过保存上限，请缩小范围');
          store.replace(saved, true);
          value.store?.schedule();
        } catch (error) {
          backgroundTasks.finish(id, 'cancelled');
          backgroundTasks.remove(id);
          value.taskId = undefined;
          throw error;
        }
      }
    }
    runInBackground(value);
    return { taskId: value.taskId };
  }),
  poll: procedure
    .input(
      requestInput.extend({
        day: dayInput,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(12000).default(50),
        retry: z.boolean().default(false),
        includeLogs: z.boolean().default(false),
        kinds: kindsInput,
      }),
    )
    .query(({ input }) => {
      const value = entry(input);
      if (input.day && !input.day.startsWith(`${value.job.month}-`))
        throw new OperationError('日期不属于当前月份', 'expected');
      const changed = value.day !== input.day || input.retry;
      value.day = input.day;
      if (input.kinds) value.job.setKinds(input.kinds);
      runJob(value, input.day, input.retry);
      syncTask(value);
      if (changed) void value.job.settled().then(() => syncTask(value));
      const snapshot = value.job.snapshot(input.day, input.offset, input.includeLogs, input.limit);
      const task = value.taskId
        ? backgroundTasks.snapshot().find((item) => item.id === value.taskId)
        : undefined;
      return { ...snapshot, archiveRef: observedBackgroundTask(task) };
    }),
  task: procedure
    .input(
      calendarTaskInput.extend({
        day: dayInput,
        kinds: kindsInput,
        limit: z.number().int().min(0).max(12000).default(50),
        includeLogs: z.boolean().default(false),
      }),
    )
    .query(async ({ input }) => {
      const [id, value] = await openCalendarTask(input.taskId, input);
      if (input.limit > 0) {
        if (input.day && !calendarMonthDays(value.job.month).some(({ day }) => day === input.day))
          throw new OperationError('日期不属于当前月份', 'expected');
        value.day =
          input.day ??
          value.day ??
          (value.job.month === calendarToday().slice(0, 7)
            ? calendarToday()
            : `${value.job.month}-01`);
        const status = backgroundTasks.snapshot().find((task) => task.id === input.taskId)?.status;
        if (status === 'running' || (status === 'completed' && input.day)) {
          if (input.kinds) value.job.setKinds(input.kinds);
          runJob(value);
          syncTask(value);
        }
      }
      return {
        id,
        month: value.job.month,
        day: value.day,
        snapshot: value.job.snapshot(value.day, 0, input.includeLogs, input.limit),
      };
    }),
  stop: procedure.input(requestInput).mutation(({ input }) => {
    const value = entry(input);
    value.job.cancel();
    return value.store?.flush().then(() => true) ?? true;
  }),
  control: procedure
    .input(
      requestInput.extend({
        scope: z.enum(['month', 'day']),
        action: z.enum(['pause', 'continue', 'retry']),
        day: dayInput,
      }),
    )
    .mutation(async ({ input }) => {
      const value = entry(input);
      if (value.job.controller.signal.aborted && input.action !== 'pause') {
        await value.job.settled();
        if (current(input).session !== value.session) throw new Error('账号或数据源已切换');
        value.job.resume();
        value.job.controller.signal.addEventListener('abort', () => syncTask(value), {
          once: true,
        });
      }
      value.job.control(input.scope, input.action, input.day);
      if (
        input.action !== 'pause' &&
        value.taskId &&
        backgroundTasks.snapshot().some((task) => task.id === value.taskId)
      ) {
        runInBackground(value);
      } else {
        runJob(value);
        syncTask(value);
        void value.job.settled().then(() => syncTask(value));
      }
      await value.store?.flush();
      return value.job.snapshot(value.day);
    }),
  locate: procedure
    .input(
      requestInput.extend({
        target: targetInput,
        anchor: z.object({
          id: z.string().min(1).max(256),
          seq: z.string().max(64),
          time: z.number(),
          sessionId: z.string().nullable().optional(),
        }),
      }),
    )
    .mutation(async ({ input }) => {
      const value = entry(input);
      const target = value.targets.find(
        (candidate) => calendarTargetKey(candidate) === calendarTargetKey(input.target),
      );
      if (!target) throw new Error('该会话已不在日历范围内');
      const anchor = value.job.anchor(target, input.anchor.id);
      if (!anchor) throw new Error('该消息不是当前日历的定位目标，请刷新当天统计');
      const cachedMessage =
        anchor.id.startsWith('roaming:') &&
        (target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline')
          ? (
              await value.services.gapHistory.cachedTimeline(
                target.kind === 'group' ? 'group' : 'c2c',
                target.conv,
                Number(anchor.seq),
                Number(anchor.seq),
                256,
                false,
              )
            ).find((message) => timelineRowKey({ ...message, source: 'roaming' }) === anchor.id)
          : undefined;
      const exists =
        target.kind === 'persona' || target.kind === 'cloneGroup' || target.kind === 'assistant'
          ? generatedMessages(value.services, target, anchor.sessionId ?? null).some(
              (message) => message.id === anchor.id && message.ts / 1000 === anchor.time,
            )
          : anchor.id.startsWith('roaming:') &&
              (target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline')
            ? Boolean(cachedMessage)
            : await withDatabasePriority('interactive', () =>
                withDatabaseReadBudget(10, () =>
                  value.readers.get(target.kind)!.exists(anchor.id, target.conv, anchor.time),
                ),
              );
      current(input);
      if (!exists) throw new Error('该消息已不存在，请刷新当天统计');
      if (
        (target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline') &&
        value.services.msgs
          .getHiddenDeletedMsgIds(target.kind === 'group' ? 'group' : 'c2c', target.conv)
          .includes(anchor.id)
      )
        throw new Error('该消息已隐藏，请刷新当天统计');
      let record: ChatMsgWire | undefined = cachedMessage
        ? roamingMsgToWire(cachedMessage)
        : undefined;
      if (target.kind === 'group' && !anchor.id.startsWith('roaming:')) {
        const message = await value.services.msgs.getGroupMessageById(
          target.conv,
          BigInt(anchor.id),
        );
        if (!message) throw new Error('该消息已不存在，请刷新当天统计');
        record = groupMsgToWire(message);
      } else if (
        (target.kind === 'c2c' || target.kind === 'dataline') &&
        !anchor.id.startsWith('roaming:')
      ) {
        const message = await value.services.msgs.getC2cMessageById(target.conv, BigInt(anchor.id));
        if (!message) throw new Error('该消息已不存在，请刷新当天统计');
        record = c2cMsgToWire(message);
      }
      current(input);
      return { target, anchor, record };
    }),
});
