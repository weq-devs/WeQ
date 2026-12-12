import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { useCallback, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import {
  legacyPreferenceKeys,
  displayPreferenceKeys,
  isRecord,
  preferenceDefaults,
  readingPositionJumpModeFallback,
  validatePreferencePatch,
  type PreferenceKey,
  type PreferencePatch,
  type PreferenceValues,
  type ClientStateSnapshot,
  type StateNamespace,
} from '@weq/service/client-preferences';
import { IS_WEB } from './target.shared';

export const PREFERENCES_CHANGED = 'weq-shared-preferences';
export const ACCOUNT_STATE_CHANGED = 'weq-shared-account-state';
type Binding = { expectedAccountUin: string; expectedAccountConfigId: string };
type Pending = {
  key: PreferenceKey;
  value: PreferenceValues[PreferenceKey];
  sequence: number;
  error?: string;
};
const prefix = 'weq.sync.v1:';
function read<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
let serverId = typeof window === 'undefined' ? '' : read<string>(`${prefix}server`, '');
function readSharedCache(): ClientStateSnapshot | null {
  const raw: unknown = read(`${prefix}${serverId}:shared`, {});
  try {
    if (
      isRecord(raw) &&
      typeof raw.revision === 'number' &&
      Number.isFinite(raw.revision) &&
      isRecord(raw.values)
    ) {
      validatePreferencePatch(raw.values);
      return {
        settingsRevision:
          typeof raw.settingsRevision === 'number' ? raw.settingsRevision : undefined,
        epoch: typeof raw.epoch === 'string' ? raw.epoch : undefined,
        revision: raw.revision,
        values: raw.values,
        records: {},
      };
    }
    validatePreferencePatch(raw);
    return { revision: -1, values: raw, records: {} };
  } catch {
    return null;
  }
}
const cached = readSharedCache();
let shared: PreferencePatch = cached?.values ?? {};
let revision = cached?.revision ?? -1;
let settingsCommit = cached?.settingsRevision ?? 0;
let epoch = cached?.epoch;
const retiredEpochs = new Set<string>();
let sequence = 0;
const legacyAtStartup = Object.fromEntries(
  Object.values(legacyPreferenceKeys).map((key) => [
    key,
    (() => {
      try {
        return typeof window === 'undefined'
          ? null
          : (globalThis.localStorage?.getItem(key) ?? null);
      } catch {
        return null;
      }
    })(),
  ]),
);
const pending = new Map<PreferenceKey, Pending>();
const preferenceWrites = new Set<Promise<boolean>>();
const retryActions = new Map<string, () => void | Promise<void>>();
export function rememberClientRetry(key: string, run: () => void | Promise<void>) {
  retryActions.set(key, run);
}
export function forgetClientRetry(key: string) {
  if (retryActions.delete(key) && !retryActions.size && !pending.size && !failedRecords.size)
    useClientPreferences.setState({ error: '' });
}
let binding: Binding | null = null;
let account: ClientStateSnapshot = { revision: 0, values: {}, records: {} };
let accountReady = false;
const failedRecords = new Map<
  string,
  { binding: Binding; namespace: StateNamespace; values: Record<string, unknown> }
>();
export function isAccountStateReady() {
  return accountReady;
}
export function currentAccountScope() {
  return binding
    ? JSON.stringify([binding.expectedAccountUin, binding.expectedAccountConfigId])
    : '';
}

export const useClientPreferences = create<{ tick: number; error: string; ready: boolean }>(() => ({
  tick: 0,
  error: '',
  ready: false,
}));
function notify(error?: string) {
  if (error === '') {
    const failure = [...pending.values()].find((operation) => operation.error)?.error;
    if (failure) error = failure;
    else if (failedRecords.size || retryActions.size)
      error = useClientPreferences.getState().error || '仍有内容未保存，请重试';
  }
  useClientPreferences.setState((state) => ({
    tick: state.tick + 1,
    ...(error === undefined ? {} : { error }),
  }));
  window.dispatchEvent(new Event(PREFERENCES_CHANGED));
}
// contactOrder 合并结果缓存：usePreferenceValue 依赖引用相等判断是否需要重渲染，
// 每次新拼一个对象会让订阅者在任何偏好变化时都重渲染。
let contactOrderCache: {
  shared: unknown;
  pending: unknown;
  merged: Record<string, unknown>;
} | null = null;
export function preferenceValue<K extends PreferenceKey>(
  key: K,
  fallback?: PreferenceValues[K],
): PreferenceValues[K] {
  const active = pending.get(key);
  if (key === 'contactOrder') {
    const sharedOrder = shared.contactOrder;
    const pendingOrder = active?.value as Record<string, unknown> | undefined;
    if (
      contactOrderCache &&
      contactOrderCache.shared === sharedOrder &&
      contactOrderCache.pending === pendingOrder
    )
      return contactOrderCache.merged as PreferenceValues[K];
    const merged = { ...sharedOrder, ...pendingOrder };
    contactOrderCache = { shared: sharedOrder, pending: pendingOrder, merged };
    return merged as PreferenceValues[K];
  }
  return (active?.value ??
    shared[key] ??
    fallback ??
    preferenceDefaults[key]) as PreferenceValues[K];
}

/**
 * 按 key 细粒度订阅单个偏好：只有该 key 的值（含未完成写入）变化时才重渲染，
 * 避免订阅裸 tick 导致任意偏好写入或账号状态同步都重渲染整棵树。
 */
export function usePreferenceValue<K extends PreferenceKey>(
  key: K,
  fallback?: PreferenceValues[K],
): PreferenceValues[K] {
  return useClientPreferences(() => preferenceValue(key, fallback));
}

/**
 * 多个偏好键的批量订阅（浅比较）：任一值变化才重渲染。
 * 供一次消费多个键的订阅点使用，键集合必须稳定。
 */
export function usePreferenceValues<K extends PreferenceKey>(
  keys: readonly K[],
): Pick<PreferenceValues, K> {
  return useClientPreferences(
    useShallow(() => Object.fromEntries(keys.map((key) => [key, preferenceValue(key)]))),
  ) as Pick<PreferenceValues, K>;
}
export function changePreference<K extends PreferenceKey>(
  key: K,
  value: PreferenceValues[K],
): Promise<boolean> {
  const operation = savePreference(key, value);
  preferenceWrites.add(operation);
  const done = () => preferenceWrites.delete(operation);
  void operation.then(done, done);
  return operation;
}

/** 与共享缓存、未完成写入及跨端更新使用同一份值；修改时读取最新值。 */
export function usePreferenceState<K extends PreferenceKey>(
  key: K,
): [PreferenceValues[K], Dispatch<SetStateAction<PreferenceValues[K]>>] {
  const current = usePreferenceValue(key);
  const set = useCallback<Dispatch<SetStateAction<PreferenceValues[K]>>>(
    (action) => {
      const previous = preferenceValue(key);
      const value =
        typeof action === 'function'
          ? (action as (previous: PreferenceValues[K]) => PreferenceValues[K])(previous)
          : action;
      if (!Object.is(value, previous)) void changePreference(key, value);
    },
    [key],
  );
  return [current, set];
}

export function readingPositionJumpMode() {
  const legacyToggle = pending.has('showReadingPositionButton')
    ? preferenceValue('showReadingPositionButton')
    : shared.showReadingPositionButton;
  return preferenceValue('readingPositionJumpMode', readingPositionJumpModeFallback(legacyToggle));
}

/** readingPositionJumpMode 的响应式版本：只在最终跳转模式变化时重渲染。 */
export function useReadingPositionJumpMode() {
  return useClientPreferences(() => readingPositionJumpMode());
}

/**
 * 订阅全部界面显示类偏好并返回生效设置：任一显示偏好变化时重算，
 * 其余偏好写入或账号状态同步不会触发重渲染。无设置数据时原样返回。
 */
export function useEffectiveDisplaySettings<T extends object | null | undefined>(settings: T): T {
  useClientPreferences(
    useShallow(() =>
      Object.fromEntries(displayPreferenceKeys.map((key) => [key, preferenceValue(key)])),
    ),
  );
  return settings ? effectiveDisplaySettings(settings) : settings;
}

/** 恢复前先收齐已发出的偏好写入，避免迟到的保存再次覆盖默认值。 */
export async function settlePreferenceWrites(timeoutMs = 15_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        while (preferenceWrites.size) await Promise.all([...preferenceWrites]);
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('等待设置保存超时，请稍后重试恢复默认')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (pending.size) throw new Error('仍有设置未保存，请重试保存后再恢复默认');
}

async function savePreference<K extends PreferenceKey>(
  key: K,
  value: PreferenceValues[K],
): Promise<boolean> {
  const patch = { [key]: value };
  validatePreferencePatch(patch);
  const operation: Pending = { key, value, sequence: ++sequence };
  pending.set(key, operation);
  notify('');
  try {
    if (key === 'accent') await new Promise((resolve) => setTimeout(resolve, 120));
    if (pending.get(key) !== operation) return true;
    const { client } = await import('../trpc/client');
    const snapshot = await client.clientState.patch.mutate(patch);
    if (pending.get(key) !== operation) return true;
    pending.delete(key);
    acceptPreferences(snapshot);
    return true;
  } catch (error) {
    if (pending.get(key) === operation) {
      operation.error = `设置未保存：${error instanceof Error ? error.message : String(error)}`;
      notify(operation.error);
    }
    return false;
  }
}
export function retryPreferences() {
  for (const run of [...retryActions.values()])
    void Promise.resolve(run()).catch((error) => notify(`尚未保存：${String(error)}`));
  for (const { key, value } of [...pending.values()]) void changePreference(key, value);
  for (const [key, failed] of failedRecords) {
    if (JSON.stringify(binding) !== JSON.stringify(failed.binding)) continue;
    void patchAccountRecords(failed.namespace, failed.values)
      .then(() => {
        if (failedRecords.get(key) === failed) failedRecords.delete(key);
        notify(failedRecords.size || pending.size || retryActions.size ? undefined : '');
      })
      .catch((error) => notify(`账号状态未保存：${String(error)}`));
  }
}
export function acceptPreferences(snapshot: ClientStateSnapshot, persist = true) {
  if (snapshot.epoch && retiredEpochs.has(snapshot.epoch)) return;
  if (snapshot.epoch !== epoch) {
    if (epoch) retiredEpochs.add(epoch);
    epoch = snapshot.epoch;
    revision = -1;
    settingsCommit = 0;
  }
  if (snapshot.revision < revision) return;
  revision = snapshot.revision;
  settingsCommit = Math.max(settingsCommit, snapshot.settingsRevision ?? 0);
  shared = snapshot.values;
  try {
    if (persist)
      write(`${prefix}${serverId}:shared`, {
        epoch,
        revision,
        settingsRevision: settingsCommit,
        values: shared,
      });
  } catch {
    /* 共享保存不依赖浏览器缓存。 */
  }
  useClientPreferences.setState({ ready: true });
  notify(pending.size || failedRecords.size || retryActions.size ? undefined : '');
}

/** 较早提交的慢响应不能覆盖已观察到的更新配置；旧服务无修订号时保持兼容。 */
export function acceptSettingsReply(reply: { settingsRevision?: number }): boolean {
  if (reply.settingsRevision === undefined) return true;
  if (reply.settingsRevision < settingsCommit) return false;
  settingsCommit = reply.settingsRevision;
  return true;
}
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key !== `${prefix}${serverId}:shared`) return;
    const snapshot = readSharedCache();
    if (!snapshot) return;
    if (snapshot.revision < revision) {
      write(`${prefix}${serverId}:shared`, {
        epoch,
        revision,
        settingsRevision: settingsCommit,
        values: shared,
      });
      return;
    }
    acceptPreferences(snapshot, false);
  });
export async function initializePreferences() {
  const { client } = await import('../trpc/client');
  let snapshot = await client.clientState.snapshot.query();
  serverId = snapshot.serverId;
  write(`${prefix}server`, serverId);
  const restoredShared = read<PreferencePatch | null>('weq.sync.restored-shared', null);
  if (restoredShared) {
    validatePreferencePatch(restoredShared);
    const receiptId = localStorage.getItem('weq.backup-client-applied');
    if (!receiptId) throw new Error('共享设置恢复缺少回执，请重新打开备份恢复');
    await client.clientState.restoreLegacyPreferences.mutate({ receiptId, values: restoredShared });
    snapshot = await client.clientState.snapshot.query();
    localStorage.removeItem('weq.sync.restored-shared');
  }
  const marker = `${prefix}${serverId}:shared-only-migrated`;
  let result: ClientStateSnapshot = snapshot;
  if (!read(marker, false)) {
    const legacy: PreferencePatch = {};
    for (const [name, storageKey] of Object.entries(legacyPreferenceKeys)) {
      const key = name as PreferenceKey;
      const raw = legacyAtStartup[storageKey];
      if (raw == null) continue;
      try {
        const value =
          key === 'accent' && /^#[\da-f]{3}$/i.test(raw)
            ? `#${[...raw.slice(1)].map((part) => part + part).join('')}`
            : ['privacyMode', 'capturePrivacy'].includes(key)
              ? raw === '1'
              : key === 'webNotifications'
                ? raw === 'true'
                : ['search', 'calendar'].includes(key)
                  ? JSON.parse(raw)
                  : raw;
        validatePreferencePatch({ [key]: value });
        Object.assign(legacy, { [key]: value });
      } catch {
        /* 无效旧值不覆盖共享配置。 */
      }
    }
    if (!IS_WEB) {
      await client.clientState.seed.mutate(legacy);
      result = await client.clientState.snapshot.query();
    }
    write(marker, true);
  }
  acceptPreferences(result);
}
export function effectiveDisplaySettings<T extends object>(settings: T): T {
  const result = { ...settings };
  for (const key of displayPreferenceKeys)
    if (typeof preferenceDefaults[key] === 'boolean' && (key in shared || pending.has(key)))
      Object.assign(result, { [key]: preferenceValue(key) });
  return result;
}
export function accountBinding() {
  return binding;
}
const emptyAccountRecords: Readonly<Record<string, unknown>> = Object.freeze({});
export function sharedAccountRecords(namespace: StateNamespace) {
  return account.records[namespace] ?? emptyAccountRecords;
}
function subscribeAccountRecords(listener: () => void) {
  window.addEventListener(ACCOUNT_STATE_CHANGED, listener);
  return () => window.removeEventListener(ACCOUNT_STATE_CHANGED, listener);
}
export function useAccountRecords(namespace: StateNamespace, scope: string) {
  return useSyncExternalStore(subscribeAccountRecords, () =>
    scope && scope === currentAccountScope()
      ? sharedAccountRecords(namespace)
      : emptyAccountRecords,
  );
}
export function useShowHistoricalNames(conversationKey?: string) {
  const scope = currentAccountScope();
  return useAccountRecords('conversationDisplay', scope)[conversationKey ?? ''] === true;
}

export function bindAccountState(next: Binding | null) {
  binding = next;
  const cached = next
    ? read<ClientStateSnapshot | null>(
        `${prefix}${serverId}:${currentAccountScope()}:account`,
        null,
      )
    : null;
  account = cached ?? { revision: 0, values: {}, records: {} };
  accountReady = Boolean(cached);
  window.dispatchEvent(new Event(ACCOUNT_STATE_CHANGED));
}
export function acceptAccountState(snapshot: ClientStateSnapshot, expected: Binding) {
  if (
    JSON.stringify(binding) !== JSON.stringify(expected) ||
    (snapshot.epoch === account.epoch && snapshot.revision < account.revision)
  )
    return;
  account = snapshot;
  accountReady = true;
  try {
    write(`${prefix}${serverId}:${currentAccountScope()}:account`, snapshot);
  } catch {
    /* 账号状态已由电脑保存。 */
  }
  useClientPreferences.setState((state) => ({ tick: state.tick + 1 }));
  window.dispatchEvent(new Event(ACCOUNT_STATE_CHANGED));
}
export async function patchAccountRecords(
  namespace: StateNamespace,
  values: Record<string, unknown>,
  seed = false,
) {
  const expected = binding;
  if (!expected) return;
  const { client } = await import('../trpc/client');
  if (JSON.stringify(binding) !== JSON.stringify(expected))
    throw new Error('账号已切换，请返回原账号重试');
  const snapshot = await client.clientState.accountPatch.mutate({
    ...expected,
    namespace,
    values,
    seed,
  });
  acceptAccountState(snapshot, expected);
}
export function saveAccountRecords(namespace: StateNamespace, values: Record<string, unknown>) {
  const previous = sharedAccountRecords(namespace);
  const patch = Object.fromEntries(
    Object.entries(values).filter(
      ([key, value]) => JSON.stringify(previous[key]) !== JSON.stringify(value),
    ),
  );
  if (!Object.keys(patch).length) return;
  const expected = binding;
  if (!expected) return;
  const key = `${JSON.stringify(expected)}:${namespace}`;
  void patchAccountRecords(namespace, patch).catch((error) => {
    failedRecords.set(key, {
      binding: expected,
      namespace,
      values: { ...failedRecords.get(key)?.values, ...patch },
    });
    notify(`账号状态未保存：${String(error)}`);
  });
}
export async function migrateAccountState(expected: Binding) {
  const { client } = await import('../trpc/client');
  const scope = JSON.stringify([expected.expectedAccountUin, expected.expectedAccountConfigId]);
  const marker = `${prefix}${serverId}:${scope}:migrated`;
  if (read(marker, false)) return;
  const patches: Partial<Record<StateNamespace, Record<string, unknown>>> = {
    pins: {},
    tasks: read(`weq:workspace-read:v1:${encodeURIComponent(scope)}:tasks`, {}),
    order: {},
    todos: {},
  };
  const ownerKey = `${prefix}${serverId}:legacy-pins:${expected.expectedAccountUin}`;
  const owner = read<string | null>(ownerKey, null);
  if (!owner || owner === expected.expectedAccountConfigId) {
    if (write(ownerKey, expected.expectedAccountConfigId))
      patches.pins = read(`weq:group-assistant-pins:${expected.expectedAccountUin}`, {});
  }
  for (const kind of ['friends', 'groups']) {
    const value = read(
      `weq.contacts.order.${expected.expectedAccountConfigId}.${expected.expectedAccountUin}.${kind}`,
      null,
    );
    if (value) patches.order![kind] = value;
  }
  const range = localStorage.getItem(
    `weq.contacts.refreshRange.${expected.expectedAccountConfigId}.${expected.expectedAccountUin}`,
  );
  if (range && ['older24h', 'all', 'none'].includes(range)) patches.order!.refreshRange = range;
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith('weq:completed-group-todos:v1:')) continue;
    try {
      const [uin, configId, groupId] = JSON.parse(
        key.slice('weq:completed-group-todos:v1:'.length),
      );
      if (uin === expected.expectedAccountUin && configId === expected.expectedAccountConfigId)
        for (const row of read<Array<{ sequence: string; sourceId?: string }>>(key, []))
          patches.todos![`${groupId}:${row.sourceId || row.sequence}`] = row;
    } catch {
      /* 不迁移其他数据源或无法识别的旧历史。 */
    }
  }
  for (const [namespace, values] of Object.entries(patches)) {
    if (!Object.keys(values).length) continue;
    const snapshot = await client.clientState.accountPatch.mutate({
      ...expected,
      namespace: namespace as StateNamespace,
      values,
      seed: true,
    });
    acceptAccountState(snapshot, expected);
  }
  write(marker, true);
}
