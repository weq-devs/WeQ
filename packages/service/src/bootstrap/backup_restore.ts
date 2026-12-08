import { assertQqFileWriteAllowed } from '@weq/db';
import {
  isQqCapabilityMode,
  legacyQqCapabilityMode,
  qqCapabilityAllowsOnline,
} from '../common/qq_capability_mode';
import { createHash, randomUUID } from 'node:crypto';
import { isDefaultModelSelection } from '@weq/agentlab';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { writeFileAtomicSync } from '../common/atomic_write';
import { accountOrderDefaults } from '../common/client_preferences';
import { SCOPED_NOTIFICATION_EVENTS } from '../common/notification_settings';
import {
  DRAFT_MEDIA_DIR,
  draftImageReferenceName,
  isDraftImageName,
  mapDraftImagePaths,
} from '../common/draft_media';
import {
  buildWeqBackup,
  readWeqBackup,
  parseWeqBackupJson,
  summarizeWeqBackup,
  weqBackupPart,
  isWeqBackupConfigId,
  WEQ_BACKUP_LIMITS,
  WEQ_BACKUP_PARTS,
  type WeqBackupBundle,
  type WeqBackupFile,
  type WeqBackupPart,
  type WeqBackupSummary,
  weqAccountBackupScope,
} from './backup_bundle';
import { validateWeqBackupData } from './backup_data';
import { readWeqBackupFile, relocateWeqCloneAssets } from './backup_clones';
import {
  snapshotWeqAccount,
  snapshotWeqSettings,
  validateWeqAccountSettings,
} from './backup_settings';
import { ClientStateStore, validateClientState } from './client_state';
import { backupPick, validateSelectiveAccount } from './backup_selective';
import { readBackupHost, validateBackupHost, type WeqBackupHost } from './backup_host';
import { weqAccountSettingPath } from './backup_accounts';
import {
  dressConversationBackgroundFiles,
  isDressConversationEntries,
} from '../account/dress_conversations';
import {
  WEQ_ACCOUNT_SETTING_FILES,
  isWeqBackgroundName,
  type WeqAccountSettingFile,
} from '../common/backup_account_paths';
import { DEFAULT_APP_SETTINGS, qqStatusIndicatorPreference } from './user_config';
import type { AccountConfig } from '../account/user_config';
import { validateWeqClientSettings } from '../common/backup_client';
import {
  weqDefaultsConfig,
  WEQ_DEFAULTS_PATHS,
  WEQ_DEFAULTS_CONNECTIONS,
  WEQ_DEFAULTS_GROUPS,
  type WeqDefaultsChoice,
} from './backup_defaults';
import { DEFAULT_INTENT_SENSE_CONFIG } from '../account/intent_sense';
import { mergeAssistantConfig, type AssistantConfig } from '../account/assistant';
import type { UserConfig } from './user_config';

export interface WeqRestoreChoice {
  parts: WeqBackupPart[];
  conflict: 'skip' | 'overwrite';
  accountConfigIds?: string[];
  cloneConfigIds?: string[];
  scopeMap?: Record<string, string>;
  keepLocalPaths?: boolean;
  clientId?: string;
  includeClient?: boolean;
  defaults?: WeqDefaultsChoice;
  activateServices?: boolean;
}
export interface WeqRestoreResult {
  id: string;
  status: 'applied' | 'failed';
  completedAt: string;
  applied: string[];
  skipped: string[];
  warnings: string[];
  clientPending: boolean;
  hostPending?: { options: WeqBackupHost; activateServices: boolean };
  error?: string;
  needsRecovery?: boolean;
}
interface Pending {
  id: string;
  phase: 'writing' | 'ready';
  sha256: string;
  createdAt: string;
  choice: WeqRestoreChoice;
  summary: WeqBackupSummary;
}
interface Operation {
  kind:
    | 'config'
    | 'client'
    | 'shared'
    | 'account'
    | 'clones'
    | 'clone-file'
    | 'account-setting'
    | 'shared-background';
  scope?: string;
  setting?: WeqAccountSettingFile | 'background' | typeof DRAFT_MEDIA_DIR;
  file?: string;
  hadOriginal: boolean;
  owned: boolean;
  /** null 表示移除账号记录，回滚时从 before 恢复。 */
  hash: string | null;
  originalHash?: string;
}
interface Journal {
  id: string;
  cacheRoot: string;
  phase: 'preparing' | 'applying' | 'committed' | 'rolled-back';
  operations: Operation[];
  result: WeqRestoreResult;
}
interface Prepared {
  operation: Operation;
  files: WeqBackupFile[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const stateRoot = (root: string) => join(root, 'restore');
const pendingPath = (root: string) => join(stateRoot(root), 'pending.json');
const journalPath = (root: string) => join(stateRoot(root), 'journal.json');
const resultPath = (root: string) => join(stateRoot(root), 'result.json');
const clientPath = (root: string) => join(stateRoot(root), 'client.json');
const archivePath = (root: string, id: string) => join(stateRoot(root), `${id}.zip`);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}
function syncDirectory(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
    if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF', 'EPERM', 'EACCES'].includes(String(code)))
      throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function ensureDirectory(path: string): void {
  if (present(path)) return;
  const parent = dirname(path);
  if (parent === path) throw new Error('恢复目标根目录不存在');
  ensureDirectory(parent);
  mkdirSync(path, { mode: 0o700 });
  syncDirectory(parent);
}
function move(from: string, to: string): void {
  assertQqFileWriteAllowed([
    { path: from, tree: true },
    { path: to, tree: true },
  ]);
  renameSync(from, to);
  syncDirectory(dirname(from));
  if (dirname(from) !== dirname(to)) syncDirectory(dirname(to));
}
function json(path: string, maxBytes = 4 * 1024 * 1024): unknown {
  return parseWeqBackupJson(readWeqBackupFile(path, maxBytes));
}
function save(path: string, value: unknown): void {
  writeFileAtomicSync(path, JSON.stringify(value));
  syncDirectory(dirname(path));
}
function validateChoice(value: unknown): asserts value is WeqRestoreChoice {
  if (
    !record(value) ||
    !Array.isArray(value.parts) ||
    !value.parts.length ||
    value.parts.length > WEQ_BACKUP_PARTS.length ||
    new Set(value.parts).size !== value.parts.length ||
    value.parts.some((part) => !WEQ_BACKUP_PARTS.includes(part)) ||
    (value.conflict !== 'skip' && value.conflict !== 'overwrite')
  )
    throw new Error('无效的恢复选择');
  if (value.defaults !== undefined) {
    const d = value.defaults;
    if (
      !record(d) ||
      (d.groups !== undefined &&
        (!Array.isArray(d.groups) ||
          d.groups.some((id) => !WEQ_DEFAULTS_GROUPS.includes(id)) ||
          ['clearAccountList', 'clearApi', 'resetPaths', 'resetConnections'].some(
            (key) => d[key] !== undefined,
          ))) ||
      (d.clearAccountList !== undefined && typeof d.clearAccountList !== 'boolean') ||
      (d.clearApi !== undefined && typeof d.clearApi !== 'boolean') ||
      (d.resetPaths !== undefined &&
        (!Array.isArray(d.resetPaths) ||
          d.resetPaths.some((id) => !WEQ_DEFAULTS_PATHS.includes(id)))) ||
      (d.resetConnections !== undefined &&
        (!Array.isArray(d.resetConnections) ||
          d.resetConnections.some((id) => !WEQ_DEFAULTS_CONNECTIONS.includes(id))))
    )
      throw new Error('无效的恢复默认选择');
  }
  for (const key of ['accountConfigIds', 'cloneConfigIds'])
    if (
      value[key] !== undefined &&
      (!Array.isArray(value[key]) ||
        value[key].some((id) => typeof id !== 'string' || !isWeqBackupConfigId(id)))
    )
      throw new Error('无效的恢复数据域');
  if (value.keepLocalPaths !== undefined && typeof value.keepLocalPaths !== 'boolean')
    throw new Error('无效的机器路径选择');
  if (value.activateServices !== undefined && typeof value.activateServices !== 'boolean')
    throw new Error('无效的服务启用选择');
  if (value.includeClient !== undefined && typeof value.includeClient !== 'boolean')
    throw new Error('无效的界面偏好选择');
  if (
    value.clientId !== undefined &&
    (typeof value.clientId !== 'string' || !UUID.test(value.clientId))
  )
    throw new Error('无效的界面恢复设备标识');
  if (value.scopeMap !== undefined) {
    if (!record(value.scopeMap)) throw new Error('无效的数据域映射');
    for (const [source, target] of Object.entries(value.scopeMap))
      if (
        !isWeqBackupConfigId(source) ||
        typeof target !== 'string' ||
        !isWeqBackupConfigId(target) ||
        source.split('_')[0] !== target.split('_')[0]
      )
        throw new Error('只允许映射到同 QQ 号的数据域');
  }
}
function validateResult(value: unknown): asserts value is WeqRestoreResult {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !UUID.test(value.id) ||
    (value.status !== 'applied' && value.status !== 'failed') ||
    !Array.isArray(value.applied) ||
    !Array.isArray(value.skipped) ||
    !Array.isArray(value.warnings) ||
    typeof value.clientPending !== 'boolean' ||
    typeof value.completedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.completedAt)) ||
    (value.error !== undefined && typeof value.error !== 'string') ||
    (value.needsRecovery !== undefined && typeof value.needsRecovery !== 'boolean') ||
    [...value.applied, ...value.skipped, ...value.warnings].some((item) => typeof item !== 'string')
  )
    throw new Error('恢复回执无效');
  if (value.hostPending !== undefined) {
    if (!record(value.hostPending) || typeof value.hostPending.activateServices !== 'boolean')
      throw new Error('待应用本机设置无效');
    validateBackupHost(value.hostPending.options);
  }
}
function validateSummary(value: unknown): void {
  if (
    !record(value) ||
    typeof value.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !Array.isArray(value.parts) ||
    !Array.isArray(value.accountConfigIds) ||
    !Array.isArray(value.cloneConfigIds) ||
    !Array.isArray(value.warnings)
  )
    throw new Error('暂存恢复摘要无效');
  for (const part of value.parts)
    if (
      !record(part) ||
      !WEQ_BACKUP_PARTS.includes(part.part as WeqBackupPart) ||
      typeof part.files !== 'number' ||
      !Number.isSafeInteger(part.files) ||
      part.files < 0 ||
      part.files > WEQ_BACKUP_LIMITS.maxEntries ||
      typeof part.bytes !== 'number' ||
      !Number.isSafeInteger(part.bytes) ||
      part.bytes < 0 ||
      part.bytes > WEQ_BACKUP_LIMITS.maxTotalBytes
    )
      throw new Error('暂存恢复摘要无效');
  if (
    [...value.accountConfigIds, ...value.cloneConfigIds].some(
      (id) => typeof id !== 'string' || !isWeqBackupConfigId(id),
    ) ||
    value.warnings.some((warning) => typeof warning !== 'string')
  )
    throw new Error('暂存恢复摘要无效');
}
function readPending(root: string): Pending | null {
  if (!present(pendingPath(root))) return null;
  const value = json(pendingPath(root));
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !UUID.test(value.id) ||
    typeof value.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    !record(value.choice) ||
    !Array.isArray(value.choice.parts) ||
    value.choice.parts.some((part) => !WEQ_BACKUP_PARTS.includes(part)) ||
    (value.choice.conflict !== 'skip' && value.choice.conflict !== 'overwrite') ||
    !record(value.summary)
  )
    throw new Error('暂存恢复记录无效，未修改数据');
  if (value.phase !== 'writing' && value.phase !== 'ready') throw new Error('暂存恢复阶段无效');
  validateChoice(value.choice);
  validateSummary(value.summary);
  return value as unknown as Pending;
}
function readResult(root: string): WeqRestoreResult | null {
  if (!present(resultPath(root))) return null;
  const value = json(resultPath(root));
  validateResult(value);
  return value;
}
function readJournal(root: string): Journal | null {
  if (!present(journalPath(root))) return null;
  const value = json(journalPath(root));
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !UUID.test(value.id) ||
    typeof value.cacheRoot !== 'string' ||
    !['preparing', 'applying', 'committed', 'rolled-back'].includes(String(value.phase)) ||
    !Array.isArray(value.operations) ||
    !record(value.result) ||
    value.result.id !== value.id
  )
    throw new Error('恢复事务记录无效，原始数据已保留');
  validateResult(value.result);
  if (value.operations.length > WEQ_BACKUP_LIMITS.maxEntries) throw new Error('恢复事务目标过多');
  const seen = new Set<string>();
  for (const item of value.operations) {
    if (
      !record(item) ||
      ![
        'config',
        'client',
        'shared',
        'account',
        'clones',
        'clone-file',
        'account-setting',
        'shared-background',
      ].includes(String(item.kind)) ||
      typeof item.hadOriginal !== 'boolean' ||
      typeof item.owned !== 'boolean' ||
      (item.hash === null
        ? item.kind !== 'account' || !item.hadOriginal || item.originalHash === undefined
        : typeof item.hash !== 'string' || !/^[0-9a-f]{64}$/.test(item.hash))
    )
      throw new Error('恢复事务目标无效');
    if (
      item.originalHash !== undefined &&
      (typeof item.originalHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.originalHash))
    )
      throw new Error('恢复事务原始配置校验无效');
    if (
      ['account', 'clones', 'clone-file', 'account-setting'].includes(String(item.kind))
        ? typeof item.scope !== 'string' || !isWeqBackupConfigId(item.scope)
        : item.scope !== undefined
    )
      throw new Error('恢复事务目标无效');
    if (item.kind === 'account-setting') {
      if (item.setting === 'background') {
        if (typeof item.file !== 'string' || !isWeqBackgroundName(item.file))
          throw new Error('恢复背景目标无效');
      } else if (item.setting === DRAFT_MEDIA_DIR) {
        if (typeof item.file !== 'string' || !isDraftImageName(item.file))
          throw new Error('恢复草稿图片目标无效');
      } else if (
        !WEQ_ACCOUNT_SETTING_FILES.includes(item.setting as WeqAccountSettingFile) ||
        item.file !== undefined
      )
        throw new Error('恢复偏好目标无效');
    } else if (item.kind === 'clone-file') {
      if (
        item.setting !== undefined ||
        typeof item.file !== 'string' ||
        item.file === 'assistant.json' ||
        weqBackupPart(`clones/${item.scope}/${item.file}`) !== 'clones'
      )
        throw new Error('恢复助手或克隆文件目标无效');
    } else if (item.kind === 'shared-background') {
      if (
        item.setting !== undefined ||
        typeof item.file !== 'string' ||
        !isWeqBackgroundName(item.file)
      )
        throw new Error('恢复共享背景目标无效');
    } else if (item.setting !== undefined || item.file !== undefined)
      throw new Error('恢复事务目标无效');
    const key = operationLabel(item as unknown as Operation);
    if (seen.has(key)) throw new Error('恢复事务目标重复');
    seen.add(key);
  }
  return value as unknown as Journal;
}

function target(root: string, cacheRoot: string, op: Operation): string {
  if (op.kind === 'config') return join(root, 'config.json');
  if (op.kind === 'client') return clientPath(root);
  if (op.kind === 'shared') return join(root, 'client-state', 'global.json');
  if (op.kind === 'shared-background') return join(root, 'config', 'appearance', op.file!);
  if (op.kind === 'account') return join(root, 'config', 'accounts', `${op.scope}.json`);
  if (op.kind === 'account-setting' && op.setting === DRAFT_MEDIA_DIR)
    return draftImageTarget(root, op.scope!, op.file!);
  if (op.kind === 'account-setting')
    return op.setting === 'background'
      ? join(root, 'config', 'accounts', op.scope!, op.file!)
      : weqAccountSettingPath(root, cacheRoot, op.scope!, op.setting as WeqAccountSettingFile);
  const cloneDir = join(cacheRoot, 'agentlab', op.scope!);
  if (op.kind !== 'clone-file') return cloneDir;
  let directory = cacheRoot;
  const components = ['agentlab', op.scope!, ...op.file!.split('/')];
  const file = components.pop()!;
  for (const component of components) {
    directory = join(directory, component);
    if (present(directory) && !lstatSync(directory).isDirectory())
      throw new Error('恢复助手或克隆数据的目录不是普通目录');
  }
  return join(directory, file);
}
function draftImageTarget(root: string, scope: string, name: string): string {
  let directory = root;
  for (const component of ['config', 'accounts', scope, DRAFT_MEDIA_DIR]) {
    directory = join(directory, component);
    if (present(directory) && !lstatSync(directory).isDirectory())
      throw new Error('恢复草稿图片目录不是普通目录，原件未改动');
  }
  return join(directory, name);
}
function operationLabel(op: Pick<Operation, 'kind' | 'scope' | 'setting' | 'file'>): string {
  return [op.kind, op.scope, op.setting, op.file].filter((part) => part !== undefined).join(':');
}
function work(root: string, cacheRoot: string, id: string, op: Operation): string {
  return join(
    dirname(target(root, cacheRoot, op)),
    `.weq-restore-${id}-${operationLabel(op).replaceAll(':', '-').replaceAll('/', '-')}`,
  );
}
function actual(path: string, directory: boolean): boolean {
  if (!present(path)) return false;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()))
    throw new Error('恢复目标不是可原子替换的普通文件或目录，原件未改动');
  return true;
}
function treeHash(files: readonly WeqBackupFile[]): string {
  return digest(
    Buffer.from(
      JSON.stringify(
        files
          .map((file) => [file.path.normalize('NFC'), file.data.length, digest(file.data)])
          .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0)),
      ),
    ),
  );
}
function installedHash(path: string, directory: boolean): string {
  if (!actual(path, directory)) throw new Error('恢复目标缺失，未改写其他路径');
  if (!directory) return digest(readWeqBackupFile(path));
  const files: WeqBackupFile[] = [];
  let size = 0;
  const visit = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const file = join(folder, name),
        stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('恢复目标出现未预期的链接，已保留现场');
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) {
        size += stat.size;
        if (size > WEQ_BACKUP_LIMITS.maxTotalBytes || files.length >= WEQ_BACKUP_LIMITS.maxEntries)
          throw new Error('恢复目标出现未预期的数据，已保留现场');
        files.push({
          path: relative(path, file).split('\\').join('/'),
          data: readWeqBackupFile(file),
        });
      } else throw new Error('恢复目标出现未预期的数据类型');
    }
  };
  visit(path);
  return treeHash(files);
}

function writePreparedFile(path: string, data: Buffer): void {
  ensureDirectory(dirname(path));
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function merge(current: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const out = record(current) ? { ...current } : {};
  for (const [key, value] of Object.entries(patch))
    out[key] = record(value) ? merge(out[key], value) : structuredClone(value);
  return out;
}
function mergeRows(
  current: unknown,
  incoming: unknown,
  conflict: WeqRestoreChoice['conflict'],
  skipped: string[],
  label: string,
): unknown[] {
  const rows = new Map<string, Record<string, unknown>>();
  if (Array.isArray(current))
    for (const row of current) if (record(row) && typeof row.id === 'string') rows.set(row.id, row);
  if (Array.isArray(incoming))
    for (const row of incoming)
      if (record(row) && typeof row.id === 'string') {
        if (conflict === 'skip' && rows.has(row.id)) skipped.push(`${label}:${row.id}`);
        else rows.set(row.id, row);
      }
  return [...rows.values()];
}
function mappedScope(choice: WeqRestoreChoice, source: string): string {
  return choice.scopeMap && Object.hasOwn(choice.scopeMap, source)
    ? choice.scopeMap[source]!
    : source;
}
function mappingRecords(root: string, bundle: WeqBackupBundle, choice: WeqRestoreChoice) {
  const sources = new Set(
    bundle.files.flatMap((file) =>
      file.path.startsWith('accounts/')
        ? [weqAccountBackupScope(file.path)]
        : file.path.startsWith('clones/')
          ? [file.path.split('/')[1]!]
          : [],
    ),
  );
  const targets = new Set<string>();
  const records = new Map<string, { account: AccountConfig; hash: string }>();
  for (const source of sources) {
    const scope = mappedScope(choice, source);
    if (targets.has(scope)) throw new Error('多个来源不能映射到同一数据域，请分别恢复');
    targets.add(scope);
    if (scope === source) continue;
    const path = join(root, 'config', 'accounts', `${scope}.json`);
    if (!actual(path, false)) throw new Error('映射目标必须是本机已有的同 QQ 号账号配置');
    const data = readWeqBackupFile(path),
      value = parseWeqBackupJson(data);
    validateWeqAccountSettings(value, scope);
    records.set(source, { account: value, hash: digest(data) });
  }
  return records;
}
function readLocalAccount(path: string, scope: string) {
  const data = readWeqBackupFile(path);
  const account = parseWeqBackupJson(data);
  validateWeqAccountSettings(account, scope);
  return { account, hash: digest(data) };
}

function selectiveServiceNames(bundle: WeqBackupBundle): string[] {
  if (!bundle.manifest.sections?.includes('services')) return [];
  const host = readBackupHost(bundle)?.services;
  const app = bundle.files.find(({ path }) => path === 'settings/app.json');
  const services = app ? (parseWeqBackupJson(app.data) as Record<string, unknown>) : {};
  const api = bundle.files.find(({ path }) => path === 'api/settings.json');
  const external = api ? (parseWeqBackupJson(api.data) as Record<string, unknown>) : {};
  return [
    host?.webEnabled || services.webServiceAutoStart ? 'Web' : '',
    host?.remoteEnabled ? 'Remote' : '',
    host?.tailscaleEnabled ? 'Tailscale' : '',
    host?.qqProxyEnabled ? 'QQ 代理' : '',
    record(services.weqAssistant) && services.weqAssistant.enabled ? '公众号本地推送' : '',
    record(external.mcp) && external.mcp.enabled ? 'MCP' : '',
    record(external.oneBotByUin) &&
    Object.values(external.oneBotByUin).some(
      (row) =>
        record(row) &&
        (row.enabled ||
          (record(row.networks) &&
            Object.values(row.networks).some(
              (items) => Array.isArray(items) && items.some((item) => record(item) && item.enabled),
            ))),
    )
      ? 'OneBot'
      : '',
    record(external.ssePush) && external.ssePush.enabledServerId ? 'SSE 推送' : '',
    record(external.externalRkey) && external.externalRkey.enabledServerId ? '外部 rKey' : '',
    record(external.sharedAssistant) && external.sharedAssistant.mcpServers ? '助手外部 MCP' : '',
  ].filter(Boolean);
}

function mappedAccount(source: AccountConfig, local: AccountConfig): AccountConfig {
  const merged: Record<string, unknown> = { ...local, ...source };
  for (const key of [
    'mailNotifications',
    'mailShowUnread',
    'mailPollIntervalMinutes',
    'annualReport',
    'groupKeyword',
    'nativeMediaEnabled',
    'homeDress',
    'vip',
    'vipCheckedAt',
  ])
    if (!Object.hasOwn(source, key)) delete merged[key];
  for (const key of [
    'configId',
    'uin',
    'uid',
    'dbKey',
    'algos',
    'dataDir',
    'backupAccountDir',
    'static',
    'mobile',
    'nativeMediaDir',
    'guid',
    'displayName',
    'avatarUrl',
    'lastLoginAt',
    'qqOnline',
    'qqPid',
    'session',
    'a1Payload',
    'rkeys',
    'rkeyUpdatedAt',
    'clientKey',
    'loginPskey',
  ] as const)
    merged[key] = local[key];
  return merged as unknown as AccountConfig;
}
function usableDirectory(value: unknown) {
  if (value === null || value === '') return true;
  if (typeof value !== 'string' || !isAbsolute(value)) return false;
  try {
    return lstatSync(value).isDirectory();
  } catch {
    return false;
  }
}

function restoreHostPaths(
  host: WeqBackupHost | undefined,
  bundle: WeqBackupBundle,
  root: string,
  cacheRoot: string,
  warnings: string[],
) {
  if (!host?.paths) return host;
  const paths = { ...host.paths };
  for (const [key, value] of Object.entries(paths)) {
    if (usableDirectory(value)) continue;
    delete paths[key as keyof typeof paths];
    warnings.push('有自定义目录在本机不可用，保留当前设置。');
  }
  if (
    paths.cacheDirOverride !== undefined &&
    resolve(paths.cacheDirOverride || join(root, 'cache')) !== cacheRoot &&
    bundle.files.some(
      ({ path }) =>
        path.startsWith('clones/') ||
        (path.startsWith('accounts/') &&
          ['anti-recall.json', 'intent.json'].includes(path.split('/')[2] ?? '')),
    )
  ) {
    delete paths.cacheDirOverride;
    warnings.push('账号规则与助手或克隆数据已定位到当前缓存根，请另行恢复缓存目录。');
  }
  return { ...host, paths };
}

function localQqProxyEnabled(root: string): boolean {
  try {
    const config: unknown = JSON.parse(
      readFileSync(join(root, 'qq-client-sync', 'config.json'), 'utf8'),
    );
    return record(config) && config.enabled !== false;
  } catch {
    return false;
  }
}

function configPlan(
  current: Record<string, unknown>,
  files: readonly WeqBackupFile[],
  choice: WeqRestoreChoice,
  skipped: string[],
  selective: boolean,
  host: WeqBackupHost | undefined,
  warnings: string[],
  root: string,
): Record<string, unknown> | null {
  if (choice.defaults)
    return weqDefaultsConfig(current as UserConfig, choice.defaults) as Record<string, unknown>;
  const app = files.find((file) => file.path === 'settings/app.json');
  const api = files.find((file) => file.path === 'api/settings.json');
  const presets = files.find((file) => file.path === 'settings/export-presets.json');
  const shared = files.find((file) => file.path === 'settings/shared.json');
  if (!app && !api && !presets && !shared && !host?.paths) return null;
  let settings = record(current.settings) ? structuredClone(current.settings) : {};
  if (app) {
    const imported = parseWeqBackupJson(app.data) as Record<string, unknown>;
    for (const row of [settings, imported]) {
      const indicator = qqStatusIndicatorPreference(row);
      if (indicator !== undefined) row.qqStatusIndicatorEnabled = indicator;
      delete row.restrictedModeIndicatorEnabled;
      delete row.qqProxyIndicatorEnabled;
    }
    if (selective) {
      const directories = [
        [imported, 'defaultExportDir'],
        [imported.externalChatpic, 'dir'],
        [imported.callRecording, 'dir'],
      ] as const;
      for (const [parent, key] of directories)
        if (record(parent) && Object.hasOwn(parent, key) && !usableDirectory(parent[key])) {
          delete parent[key];
          warnings.push('有自定义目录在本机不可用，保留当前设置。');
        }
      if (!choice.activateServices) {
        delete imported.webServiceAutoStart;
        if (record(imported.weqAssistant)) {
          delete imported.weqAssistant.enabled;
          if (record(settings.weqAssistant) && settings.weqAssistant.enabled === true) {
            delete imported.weqAssistant.port;
            skipped.push('公众号本地推送正在运行，保留端口');
          }
        }
      }
      if (
        record(imported.appLock) &&
        imported.appLock.enabled === true &&
        (imported.appLock.method !== 'totp' || typeof current.totpSecret !== 'string')
      ) {
        delete imported.appLock;
        skipped.push('应用锁需在目标设备确认解锁方式');
      }
    }
    if (
      !isQqCapabilityMode(imported.qqCapabilityMode) &&
      typeof imported.autoAttachQq === 'boolean'
    )
      imported.qqCapabilityMode = legacyQqCapabilityMode(
        imported.autoAttachQq,
        host?.services?.qqProxyEnabled ?? localQqProxyEnabled(root),
      );
    if (isQqCapabilityMode(imported.qqCapabilityMode))
      imported.autoAttachQq = qqCapabilityAllowsOnline(imported.qqCapabilityMode);
    if (!isQqCapabilityMode(settings.qqCapabilityMode))
      settings.qqCapabilityMode = legacyQqCapabilityMode(
        settings.autoAttachQq === true ||
          (settings.autoAttachQq === undefined && settings.autoInjectQq === true),
        localQqProxyEnabled(root),
      );
    settings = merge(
      // 旧备份缺字段时保留本机值；恢复默认提交完整默认快照，仍会显式覆盖。
      selective ? settings : merge(snapshotWeqSettings(DEFAULT_APP_SETTINGS), settings),
      imported,
    );
    if (record(imported.enhancementUpdates) && record(settings.enhancementUpdates)) {
      const { autoInstall, autoUpdatePacks } = imported.enhancementUpdates;
      if (autoInstall === false && autoUpdatePacks === undefined)
        settings.enhancementUpdates.autoUpdatePacks = [];
      if (autoInstall !== true && (autoUpdatePacks !== undefined || autoInstall === false))
        delete settings.enhancementUpdates.autoInstall;
    }
    if (record(imported.sharedPreferences)) {
      const groups = record(settings.sharedPreferences) ? settings.sharedPreferences : {};
      const previousGroups =
        record(current.settings) && record(current.settings.sharedPreferences)
          ? current.settings.sharedPreferences
          : {};
      settings.sharedPreferences = {
        ...groups,
        ...Object.fromEntries(
          Object.entries(imported.sharedPreferences).map(([key, value]) => [
            key,
            record(value)
              ? { ...(record(previousGroups[key]) ? previousGroups[key] : {}), ...value }
              : value,
          ]),
        ),
      };
    }
    if (!selective && choice.keepLocalPaths !== false) {
      const local = record(current.settings) ? current.settings : {};
      settings.defaultExportDir =
        typeof local.defaultExportDir === 'string' ? local.defaultExportDir : null;
      settings.exportSaveMode =
        typeof local.exportSaveMode === 'string'
          ? local.exportSaveMode
          : DEFAULT_APP_SETTINGS.exportSaveMode;
      settings.externalChatpic = merge(settings.externalChatpic, {
        dir:
          record(local.externalChatpic) && typeof local.externalChatpic.dir === 'string'
            ? local.externalChatpic.dir
            : '',
      });
    }
  }
  if (api) {
    const value = parseWeqBackupJson(api.data) as Record<string, unknown>;
    const base = structuredClone(settings);
    if (selective) {
      if (
        record(value.sharedAssistant) &&
        !choice.activateServices &&
        value.sharedAssistant.mcpServers
      ) {
        delete value.sharedAssistant.mcpServers;
        skipped.push('助手外部 MCP 需经确认启用');
      }
      if (
        record(value.sharedAssistant) &&
        value.sharedAssistant.permissionMode === 'unrestricted'
      ) {
        delete value.sharedAssistant.permissionMode;
        warnings.push('助手任意权限需在目标设备的助手设置中确认。');
      }
      if (record(value.mcp)) {
        const local = record(base.mcp) ? base.mcp : {};
        if (!value.mcp.token) delete value.mcp.token;
        if (!choice.activateServices && local.enabled === true) {
          delete value.mcp.port;
          delete value.mcp.token;
          skipped.push('MCP 正在运行，保留端口和令牌');
        }
        if (!choice.activateServices || local.enabled === true) delete value.mcp.enabled;
        if (value.mcp.enabled === true && !value.mcp.token && !local.token) {
          delete value.mcp.enabled;
          skipped.push('MCP 缺少令牌，请配置后启用');
        }
      }
      if (record(value.oneBotByUin)) {
        const existing = record(base.oneBotByUin) ? base.oneBotByUin : {};
        for (const [uin, incoming] of Object.entries(value.oneBotByUin)) {
          if (!record(incoming) || !record(incoming.networks)) continue;
          const local = record(existing[uin]) ? existing[uin] : {};
          const localNetworks = record(local.networks) ? local.networks : {};
          const known = Object.values(localNetworks)
            .flat()
            .filter(record)
            .some((entry) => entry.enabled);
          incoming.networks = Object.fromEntries(
            Object.entries(incoming.networks).map(([kind, rows]) => {
              const previous = Array.isArray(localNetworks[kind])
                ? localNetworks[kind].filter(record)
                : [];
              const names = new Set(previous.map((entry) => entry.name));
              const extra = Array.isArray(rows)
                ? rows.filter(record).filter((entry) => !names.has(entry.name))
                : [];
              return [
                kind,
                [
                  ...previous,
                  ...extra.map((entry) => {
                    const missingToken = kind.endsWith('Servers') && entry.accessToken === '';
                    if (choice.activateServices && entry.enabled && missingToken)
                      warnings.push('部分 OneBot 服务端缺少令牌，已保留为停用。');
                    return {
                      ...entry,
                      enabled: !missingToken && choice.activateServices ? entry.enabled : false,
                    };
                  }),
                ],
              ];
            }),
          );
          if (known && !choice.activateServices)
            for (const key of ['qzone', 'qzoneDomain']) delete incoming[key];
        }
      }
      for (const key of ['externalRkey', 'ssePush']) {
        const local = record(base[key]) ? base[key] : {};
        if (record(value[key]) && (!choice.activateServices || local.enabledServerId))
          value[key].enabledServerId = local.enabledServerId ?? null;
      }
    }
    settings = merge(settings, value);
    if (record(value.sharedAssistant)) {
      const groups = record(settings.sharedPreferences) ? settings.sharedPreferences : {};
      if (selective || choice.conflict !== 'skip' || groups.assistant === undefined)
        settings.sharedPreferences = {
          ...groups,
          assistant: mergeAssistantConfig(record(groups.assistant) ? groups.assistant : {}, {
            ...value.sharedAssistant,
            sendMode:
              value.sharedAssistant.sendMode === undefined
                ? undefined
                : mergeAssistantConfig(value.sharedAssistant as AssistantConfig, {}).sendMode,
            confirmUnrestricted: true,
          }),
        };
      else skipped.push('api:assistant');
      delete settings.sharedAssistant;
    }
    if (record(value.agentLab)) {
      const importedAgentLab = value.agentLab;
      const previous = record(base.agentLab) ? base.agentLab : {};
      const preserveDefault =
        value.agentLab.defaultModel === undefined ||
        (choice.conflict === 'skip' && previous.defaultModel !== undefined);
      const defaultModel = preserveDefault ? previous.defaultModel : value.agentLab.defaultModel;
      const preserveVision =
        value.agentLab.defaultVisionModel === undefined ||
        (choice.conflict === 'skip' && previous.defaultVisionModel !== undefined);
      const defaultVisionModel = preserveVision
        ? previous.defaultVisionModel
        : value.agentLab.defaultVisionModel;
      const preserveEmbedding =
        value.agentLab.defaultEmbeddingModel === undefined ||
        (choice.conflict === 'skip' && previous.defaultEmbeddingModel !== undefined);
      const defaultEmbeddingModel = preserveEmbedding
        ? previous.defaultEmbeddingModel
        : value.agentLab.defaultEmbeddingModel;
      const tokenDefaults = Object.fromEntries(
        (
          [
            'defaultContextWindowTokens',
            'defaultMaxOutputTokens',
            'defaultVisionReasoningEffort',
          ] as const
        ).flatMap((key) => {
          const incoming = importedAgentLab[key];
          if (
            incoming === undefined ||
            (choice.conflict === 'skip' && previous[key] !== undefined)
          ) {
            if (incoming !== undefined) skipped.push(`api:llm-${key}`);
            return previous[key] === undefined ? [] : [[key, previous[key]]];
          }
          return [[key, incoming]];
        }),
      );
      settings.agentLab = {
        providers: mergeRows(
          previous.providers,
          value.agentLab.providers,
          choice.conflict,
          skipped,
          'api:llm',
        ),
        ...(defaultModel !== undefined ? { defaultModel } : {}),
        ...(defaultVisionModel !== undefined ? { defaultVisionModel } : {}),
        ...(defaultEmbeddingModel !== undefined ? { defaultEmbeddingModel } : {}),
        ...tokenDefaults,
      };
      if (value.agentLab.defaultModel !== undefined && preserveDefault)
        skipped.push('api:llm-default');
      if (value.agentLab.defaultVisionModel !== undefined && preserveVision)
        skipped.push('api:llm-default-vision');
      if (value.agentLab.defaultEmbeddingModel !== undefined && preserveEmbedding)
        skipped.push('api:llm-default-embedding');
    }
    if (value.ttsProviders !== undefined) {
      settings.voiceTranscribe = merge(base.voiceTranscribe, {
        ttsProviders: mergeRows(
          record(base.voiceTranscribe) ? base.voiceTranscribe.ttsProviders : [],
          value.ttsProviders,
          choice.conflict,
          skipped,
          'api:tts',
        ),
      });
      delete settings.ttsProviders;
    }
    for (const key of ['externalRkey', 'ssePush'])
      if (record(value[key])) {
        const source = value[key],
          previous = record(base[key]) ? base[key] : {};
        settings[key] = {
          ...source,
          servers: mergeRows(
            previous.servers,
            source.servers,
            choice.conflict,
            skipped,
            `api:${key}`,
          ),
        };
      }
    if (
      !selective &&
      value.mcp !== undefined &&
      base.mcp !== undefined &&
      choice.conflict === 'skip'
    ) {
      settings.mcp = base.mcp;
      skipped.push('api:mcp');
    }
    if (
      !selective &&
      value.oneBotByUin !== undefined &&
      base.oneBotByUin !== undefined &&
      choice.conflict === 'skip'
    ) {
      settings.oneBotByUin = base.oneBotByUin;
      skipped.push('api:oneBotByUin');
    }
  }
  if (shared) {
    const legacy = parseWeqBackupJson(shared.data) as Record<string, unknown>;
    const groups = record(settings.sharedPreferences) ? settings.sharedPreferences : {};
    const imported = app ? (parseWeqBackupJson(app.data) as Record<string, unknown>) : {};
    const importedGroups = record(imported.sharedPreferences) ? imported.sharedPreferences : {};
    const values = record(legacy.values) ? legacy.values : {};
    for (const [key, value] of Object.entries(values))
      if (Object.hasOwn(DEFAULT_APP_SETTINGS, key) && !Object.hasOwn(imported, key))
        settings[key] = value;
    const clientValues = Object.fromEntries(
      Object.entries(values).filter(
        ([key]) => !Object.hasOwn(DEFAULT_APP_SETTINGS, key) && key !== 'contactOrder',
      ),
    );
    settings.sharedPreferences = {
      ...groups,
      client: {
        ...(record(groups.client) ? groups.client : {}),
        ...clientValues,
        ...(record(importedGroups.client) ? importedGroups.client : {}),
      },
      ...(record(values.contactOrder) ? { order: values.contactOrder } : {}),
    };
  }
  if (!selective) {
    delete settings.quitConfirmSuppressed;
    delete settings.reportReadEnabled;
    delete settings.manualReadReportEnabled;
  }
  return {
    ...current,
    settings,
    settingsRevision: Math.max(Date.now(), Number(current.settingsRevision ?? 0) + 1),
    ...(!selective
      ? { globalClientPreferencesMigrated: true, desktopPreferencesSeeded: true }
      : {}),
    ...(presets ? { exportPresets: parseWeqBackupJson(presets.data) } : {}),
    ...host?.paths,
  };
}

function prepare(
  root: string,
  cacheRoot: string,
  pending: Pending,
  bundle: WeqBackupBundle,
): { plans: Prepared[]; result: WeqRestoreResult } {
  const plans: Prepared[] = [];
  const result: WeqRestoreResult = {
    id: pending.id,
    status: 'applied',
    completedAt: new Date().toISOString(),
    applied: [],
    skipped: [],
    warnings: summarizeWeqBackup(bundle).warnings.slice(0, 200),
    clientPending: false,
  };
  const selective = bundle.manifest.sections !== undefined;
  const host = restoreHostPaths(readBackupHost(bundle), bundle, root, cacheRoot, result.warnings);
  const needsGlobal = bundle.files.some((file) => file.path !== 'settings/client.json');
  const hasConfig = needsGlobal && present(join(root, 'config.json'));
  const original = hasConfig ? readWeqBackupFile(join(root, 'config.json')) : Buffer.from('{}');
  const currentConfig = parseWeqBackupJson(original);
  if (!record(currentConfig)) throw new Error('当前全局配置不是有效对象，未覆盖原件');
  const mappings = mappingRecords(root, bundle, pending.choice);
  const add = (
    kind: Operation['kind'],
    files: WeqBackupFile[],
    scope?: string,
    details: Pick<Operation, 'setting' | 'file' | 'originalHash'> = {},
  ) => {
    const op: Operation = {
      kind,
      ...(scope ? { scope } : {}),
      ...details,
      hadOriginal: false,
      owned: false,
      hash: kind === 'clones' ? treeHash(files) : files[0] ? digest(files[0].data) : null,
    };
    op.hadOriginal = actual(target(root, cacheRoot, op), kind === 'clones');
    if (kind === 'config') {
      if (op.hadOriginal !== hasConfig) throw new Error('本机配置在准备期间发生变化，请重新预览');
      if (hasConfig) op.originalHash = digest(original);
    }
    const label = operationLabel(op);
    if (
      (kind === 'clones' || kind === 'clone-file') &&
      op.hadOriginal &&
      pending.choice.conflict === 'skip'
    ) {
      result.skipped.push(label);
      return;
    }
    result.applied.push(label);
    plans.push({ operation: op, files });
  };
  let config = configPlan(
    currentConfig,
    bundle.files,
    pending.choice,
    result.skipped,
    selective,
    host,
    result.warnings,
    root,
  );
  const typingByScope = new Map<
    string,
    NonNullable<ReturnType<typeof validateSelectiveAccount>['typing']>
  >();
  const accountFiles = bundle.files.filter((file) => file.path.startsWith('accounts/'));
  const draftImages = new Map(
    accountFiles
      .filter((file) => file.path.split('/')[2] === DRAFT_MEDIA_DIR)
      .map((file) => [file.path, file.data]),
  );
  const conversationBackgrounds = new Set<string>();
  for (const file of accountFiles) {
    if (!file.path.endsWith('/dress-conversations.json')) continue;
    const entries = parseWeqBackupJson(file.data);
    if (!isDressConversationEntries(entries)) throw new Error('会话装扮配置无效');
    const source = weqAccountBackupScope(file.path);
    for (const name of dressConversationBackgroundFiles(entries))
      conversationBackgrounds.add(`accounts/${source}/background/${name}`);
  }
  const hasClones = bundle.files.some((file) => file.path.startsWith('clones/'));
  const existingConfig = config ?? currentConfig;
  const client = bundle.files.find((file) => file.path === 'settings/client.json');
  for (const file of bundle.files.filter((file) => file.path.startsWith('settings/background/')))
    add('shared-background', [{ path: '', data: file.data }], undefined, {
      file: file.path.split('/')[2]!,
    });
  if (client) {
    add('client', [
      {
        path: '',
        data: Buffer.from(
          JSON.stringify({
            id: pending.id,
            values: parseWeqBackupJson(client.data),
            ...(pending.choice.clientId ? { clientId: pending.choice.clientId } : {}),
            ...(pending.choice.defaults ? { defaults: true } : {}),
            ...(selective ? { merge: true } : {}),
          }),
        ),
      },
    ]);
    result.clientPending = true;
  }
  if (pending.choice.defaults) {
    const { groups, clearAccountList } = pending.choice.defaults;
    const resetAccounts = groups === undefined || groups.includes('accountPreferences');
    const removeAccounts = groups ? groups.includes('accountList') : clearAccountList;
    const accountsRoot = join(root, 'config', 'accounts');
    const scopes = new Set<string>();
    if (present(accountsRoot))
      for (const name of readdirSync(accountsRoot)) {
        const scope = name.endsWith('.json') ? name.slice(0, -5) : name;
        if (!isWeqBackupConfigId(scope)) continue;
        scopes.add(scope);
        if (!name.endsWith('.json')) continue;
        if (!resetAccounts && !removeAccounts) continue;
        const original = readWeqBackupFile(join(accountsRoot, name));
        if (removeAccounts) {
          add('account', [], scope, { originalHash: digest(original) });
          continue;
        }
        const account = parseWeqBackupJson(original);
        if (!record(account)) throw new Error('账号配置无效，未恢复默认');
        const next = { ...account };
        for (const key of [
          'mailNotifications',
          'mailShowUnread',
          'mailPollIntervalMinutes',
          'qqClientSync',
          'annualReport',
          'groupKeyword',
          'nativeMediaEnabled',
        ])
          delete next[key];
        add('account', [{ path: '', data: Buffer.from(JSON.stringify(next)) }], scope, {
          originalHash: digest(original),
        });
      }
    // 也覆盖仍有功能配置、但账号记录已移除的数据域；绝不扫描或替换业务缓存。
    for (const category of ['anti_recall', 'intent_sense', 'db_tolerance']) {
      const directory = join(cacheRoot, category);
      if (present(directory))
        for (const scope of readdirSync(directory))
          if (isWeqBackupConfigId(scope)) scopes.add(scope);
    }
    for (const scope of scopes)
      for (const setting of WEQ_ACCOUNT_SETTING_FILES) {
        if (!resetAccounts && (setting === 'anti-recall.json' || setting === 'tolerance.json'))
          continue;
        const path = weqAccountSettingPath(root, cacheRoot, scope, setting);
        if (!present(path)) continue;
        let value: unknown = setting === 'intent.json' ? DEFAULT_INTENT_SENSE_CONFIG : {};
        if (setting === 'client-state.json') {
          const saved = parseWeqBackupJson(readWeqBackupFile(path));
          if (!record(saved)) throw new Error('跨端状态无效，未恢复默认');
          const records = record(saved.records) ? saved.records : {};
          const nextRecords = { ...records, order: accountOrderDefaults } as Record<
            string,
            unknown
          >;
          if (resetAccounts && record(records.notifications)) {
            const notifications = { ...records.notifications };
            for (const event of SCOPED_NOTIFICATION_EVENTS) delete notifications[event];
            nextRecords.notifications = notifications;
          }
          value = { ...saved, values: {}, records: nextRecords };
        }
        if (setting === 'dress.json') {
          const saved = parseWeqBackupJson(readWeqBackupFile(path));
          if (!record(saved)) throw new Error('装扮配置无效，未恢复默认');
          value = {
            ...saved,
            localAppearanceVersion: 1,
            activeBubble: 0,
            activeFont: 0,
            activeWidget: 0,
            scope: 'mine',
            scopes: { bubble: 'mine', font: 'mine', widget: 'mine' },
            background: 'none',
            backgroundFile: '',
            widgetId: '',
            backgroundOpacity: 1,
            widgetOpacity: 1,
          };
        }
        add('account-setting', [{ path: '', data: Buffer.from(JSON.stringify(value)) }], scope, {
          setting,
          originalHash: digest(readWeqBackupFile(path)),
        });
      }
  }
  const accountTargets = new Map<string, ReturnType<typeof readLocalAccount> | undefined>();
  const restorable = new Set<string>();
  if (selective) {
    for (const source of new Set(accountFiles.map((file) => weqAccountBackupScope(file.path)))) {
      const scope = mappedScope(pending.choice, source);
      const path = join(root, 'config', 'accounts', `${scope}.json`);
      const local =
        mappings.get(source) ?? (actual(path, false) ? readLocalAccount(path, scope) : undefined);
      accountTargets.set(scope, local);
      const entry = accountFiles.find(({ path }) => path === `accounts/${source}.json`);
      const incoming = entry
        ? validateSelectiveAccount(parseWeqBackupJson(entry.data), source)
        : undefined;
      if (local || incoming?.dbKey !== undefined) restorable.add(scope);
      else {
        result.skipped.push(`account:${scope}`);
        result.warnings.push(`${scope} 尚未关联 QQ 数据来源，请先在目标设备打开对应来源。`);
      }
    }
  }
  for (const file of accountFiles) {
    const sourceScope = weqAccountBackupScope(file.path),
      scope = mappedScope(pending.choice, sourceScope),
      parts = file.path.split('/');
    if (selective && !restorable.has(scope)) continue;
    if (selective && parts.length === 2) {
      const local = accountTargets.get(scope);
      const { typing, ...patch } = validateSelectiveAccount(
        parseWeqBackupJson(file.data),
        sourceScope,
      );
      if (typing)
        typingByScope.set(
          scope,
          typing.map((item) => ({ ...item, accountConfigId: scope })),
        );
      const preferences = backupPick(patch, ['groupKeyword', 'qqClientSync']);
      if (!local)
        for (const key of ['dataDir', 'backupAccountDir', 'nativeMediaDir'] as const)
          if (patch[key] !== undefined && !usableDirectory(patch[key])) delete patch[key];
      const value = local ? { ...local.account, ...preferences } : { lastLoginAt: 0, ...patch };
      if (!local || Object.keys(preferences).length)
        add(
          'account',
          [{ path: '', data: Buffer.from(JSON.stringify(value)) }],
          scope,
          local ? { originalHash: local.hash } : {},
        );
      if (local && patch.dbKey !== undefined) result.skipped.push(`database:${scope}`);
      continue;
    }
    if (parts.length === 2) {
      let value = snapshotWeqAccount(parseWeqBackupJson(file.data) as unknown as AccountConfig);
      const local = mappings.get(sourceScope);
      if (local) value = mappedAccount(value, local.account);
      add(
        'account',
        [{ path: '', data: Buffer.from(JSON.stringify(value)) }],
        scope,
        local ? { originalHash: local.hash } : {},
      );
    } else {
      if (parts[2] === DRAFT_MEDIA_DIR) continue;
      const setting =
        parts[2] === 'background' ? 'background' : (parts[2] as WeqAccountSettingFile);
      if (setting === 'dress.json') continue;
      if (setting === 'background') {
        if (conversationBackgrounds.has(file.path)) {
          const name = parts[3]!;
          if (!name.startsWith(`bg-${digest(file.data)}.`))
            throw new Error('会话背景内容与文件名不匹配');
          add('account-setting', [{ path: '', data: file.data }], scope, { setting, file: name });
        }
        continue;
      }
      let data =
        setting === 'client-state.json'
          ? Buffer.from(
              JSON.stringify({ ...(parseWeqBackupJson(file.data) as object), epoch: randomUUID() }),
            )
          : file.data;
      if (setting === 'intent.json' || setting === 'anti-recall.json') {
        const keys =
          setting === 'intent.json'
            ? ['conversationOverrides']
            : ['enabled', 'method', 'mode', 'targets', 'notifyTargets'];
        data = Buffer.from(
          JSON.stringify(
            Object.fromEntries(
              Object.entries(parseWeqBackupJson(data) as Record<string, unknown>).filter(([key]) =>
                keys.includes(key),
              ),
            ),
          ),
        );
      }
      if (setting === 'client-state.json') {
        const state = parseWeqBackupJson(data) as Record<string, unknown>;
        if (record(state.records)) delete state.records.order;
        if (selective && pending.choice.conflict === 'skip') {
          const path = weqAccountSettingPath(root, cacheRoot, scope, 'client-state.json');
          if (actual(path, false)) {
            const previous = parseWeqBackupJson(readWeqBackupFile(path));
            validateClientState(previous);
            if (record(state.drafts))
              for (const key of Object.keys(state.drafts))
                if (Object.hasOwn(previous.drafts, key)) {
                  delete state.drafts[key];
                  result.skipped.push(`draft:${scope}:${key}`);
                }
          }
        }
        const plannedImages = new Set<string>();
        mapDraftImagePaths(state.drafts, (path) => {
          const name = draftImageReferenceName(path);
          if (!name) return;
          const image = draftImages.get(`accounts/${sourceScope}/${path}`);
          if (!image) throw new Error('备份缺少草稿引用的图片文件');
          const destination = draftImageTarget(root, scope, name);
          if (!plannedImages.has(name)) {
            if (present(destination)) {
              if (
                lstatSync(destination).size !== image.length ||
                !readWeqBackupFile(destination, image.length).equals(image)
              )
                throw new Error('目标草稿图片已有不同内容，已保留原件');
            } else {
              add('account-setting', [{ path: '', data: image }], scope, {
                setting: DRAFT_MEDIA_DIR,
                file: name,
              });
            }
            plannedImages.add(name);
          }
          return destination;
        });
        data = Buffer.from(JSON.stringify(state));
      }
      const path = weqAccountSettingPath(root, cacheRoot, scope, setting);
      let originalHash: string | undefined;
      if (selective && actual(path, false)) {
        const original = readWeqBackupFile(path);
        originalHash = digest(original);
        const previous = parseWeqBackupJson(original);
        const incoming = parseWeqBackupJson(data) as Record<string, unknown>;
        if (setting === 'client-state.json') {
          validateClientState(previous);
          const incomingDrafts = incoming.drafts as Record<string, unknown>;
          const newDrafts = Object.fromEntries(
            Object.entries(incomingDrafts).filter(
              ([key]) =>
                pending.choice.conflict === 'overwrite' || !Object.hasOwn(previous.drafts, key),
            ),
          );
          const base =
            Object.keys(newDrafts).length && previous.externalDrafts
              ? new ClientStateStore(path).exportState()
              : previous;
          data = Buffer.from(
            JSON.stringify({
              ...base,
              epoch: randomUUID(),
              revision: Math.max(base.revision, Number(incoming.revision)) + 1,
              records: merge(base.records, incoming.records as Record<string, unknown>),
              drafts: { ...base.drafts, ...newDrafts },
            }),
          );
        } else {
          data = Buffer.from(
            JSON.stringify(
              setting === 'dress-conversations.json'
                ? { ...(previous as object), ...incoming }
                : merge(previous, incoming),
            ),
          );
        }
      }
      add('account-setting', [{ path: '', data }], scope, {
        setting,
        ...(originalHash ? { originalHash } : {}),
      });
    }
  }
  for (const scope of new Set(
    bundle.files
      .filter((file) => file.path.startsWith('clones/'))
      .map((file) => file.path.split('/')[1]!),
  )) {
    const prefix = `clones/${scope}/`,
      destination = mappedScope(pending.choice, scope);
    const cloneFiles = bundle.files
      .filter((file) => file.path.startsWith(prefix) && file.path !== `${prefix}assistant.json`)
      .map((file) => ({
        path: file.path.slice(prefix.length),
        data: relocateWeqCloneAssets(
          { ...file, path: file.path.replace(prefix, `clones/${destination}/`) },
          join(cacheRoot, 'agentlab'),
        ).data,
      }));
    if (selective)
      for (const file of cloneFiles)
        add('clone-file', [{ ...file, path: '' }], destination, { file: file.path });
    else add('clones', cloneFiles, destination);
  }
  if (typingByScope.size) {
    const previous = config ?? currentConfig;
    const settings = record(previous.settings) ? previous.settings : {};
    const typing = record(settings.typingStatus) ? settings.typingStatus : {};
    const hidden = Array.isArray(typing.hidden) ? typing.hidden : [];
    config = {
      ...previous,
      settingsRevision: Math.max(Date.now(), Number(currentConfig.settingsRevision ?? 0) + 1),
      settings: {
        ...settings,
        typingStatus: {
          ...typing,
          hidden: [
            ...hidden.filter(
              (item) => !record(item) || !typingByScope.has(String(item.accountConfigId)),
            ),
            ...[...typingByScope.values()].flat(),
          ],
        },
      },
    };
  }
  if (!selective && pending.choice.conflict === 'skip') {
    const blocked = new Set(
      plans
        .filter(
          (plan) =>
            (plan.operation.kind === 'account' || plan.operation.kind === 'account-setting') &&
            plan.operation.hadOriginal,
        )
        .map((plan) => plan.operation.scope!),
    );
    for (const scope of blocked) {
      const labels = new Set(
        plans
          .filter(
            (plan) =>
              (plan.operation.kind === 'account' || plan.operation.kind === 'account-setting') &&
              plan.operation.scope === scope,
          )
          .map((plan) => operationLabel(plan.operation)),
      );
      for (let index = plans.length - 1; index >= 0; index--)
        if (labels.has(operationLabel(plans[index]!.operation))) plans.splice(index, 1);
      result.applied = result.applied.filter((label) => !labels.has(label));
      result.skipped.push(`account:${scope}`);
    }
  }
  const autoEnter = existingConfig.autoEnter;
  if (
    !selective &&
    record(autoEnter) &&
    plans.some(
      (plan) =>
        (plan.operation.kind === 'account' || plan.operation.kind === 'account-setting') &&
        plan.operation.scope === autoEnter.configId,
    )
  )
    config = { ...existingConfig, autoEnter: null };
  for (const [source, mapped] of mappings)
    result.warnings.push(`${source} 将恢复到 ${mapped.account.configId}，保留本机接入信息。`);
  if (!pending.choice.defaults && result.applied.some((label) => label.startsWith('account:')))
    result.warnings.push('账号配置不包含 QQ 数据库，原数据目录引用可能需要在本机重新选择。');
  if (config || hasClones || plans.some((plan) => plan.operation.kind === 'account-setting')) {
    const settings = record(existingConfig?.settings) ? existingConfig.settings : {};
    const agent = record(settings.agentLab) ? settings.agentLab : {};
    const voice = record(settings.voiceTranscribe) ? settings.voiceTranscribe : {};
    const providers = Array.isArray(agent.providers) ? agent.providers.filter(record) : [];
    const providerIds = new Set(providers.map((provider) => provider.id));
    const ttsIds = new Set(
      Array.isArray(voice.ttsProviders)
        ? voice.ttsProviders.filter(record).map((provider) => provider.id)
        : [],
    );
    const missingModel = (selection: unknown, capability = 'chat') => {
      const inherited = isDefaultModelSelection(selection);
      const ref = inherited ? agent.defaultModel : selection;
      if (
        !record(ref) ||
        !providerIds.has(ref.providerId) ||
        typeof ref.model !== 'string' ||
        !ref.model.trim()
      )
        return true;
      if (!inherited) return false;
      const provider = providers.find((provider) => provider.id === ref.providerId);
      return (
        !Array.isArray(provider?.models) ||
        !provider.models.some(
          (model) =>
            record(model) &&
            model.id === ref.model &&
            (!Array.isArray(model.capabilities) ||
              (model.capabilities.includes('chat') && model.capabilities.includes(capability))),
        )
      );
    };
    if (bundle.files.some((file) => file.path === 'settings/app.json')) {
      const groups = record(settings.sharedPreferences) ? settings.sharedPreferences : {};
      const intent = record(groups.intent) ? groups.intent : {};
      if (
        ['providerRef', 'profileProviderRef', 'suggestionProviderRef'].some(
          (key) => record(intent[key]) && missingModel(intent[key]),
        )
      )
        result.warnings.push('全局意图／画像／推荐回复有未配置的模型引用，未自动替换提供方。');
      const dress = record(groups.dress) ? groups.dress : {};
      if (
        ['installedBubbles', 'installedFonts', 'installedWidgets'].some(
          (key) => Array.isArray(dress[key]) && dress[key].length,
        )
      )
        result.warnings.push('全局装扮选择已包含，QQ 气泡、字体与挂件资源需在本机重新获取。');
    }
    for (const file of bundle.files.filter(
      (file) => file.path.startsWith('clones/') && file.path.endsWith('.json'),
    )) {
      if (
        result.skipped.includes(
          `clones:${mappedScope(pending.choice, file.path.split('/')[1]!)}`,
        ) ||
        (selective &&
          result.skipped.includes(
            `clone-file:${mappedScope(pending.choice, file.path.split('/')[1]!)}:${file.path.split('/').slice(2).join('/')}`,
          ))
      )
        continue;
      const value = parseWeqBackupJson(file.data);
      if (!record(value)) continue;
      const persona = record(value.persona) ? value.persona : null;
      const models =
        persona && record(persona.models)
          ? Object.entries(persona.models)
          : file.path.endsWith('/assistant.json') && record(value.model)
            ? [['chat', value.model]]
            : [];
      if (
        models.some(
          ([purpose, ref]) =>
            record(ref) &&
            missingModel(ref, purpose === 'embedding' || purpose === 'vision' ? purpose : 'chat'),
        )
      )
        result.warnings.push(`${file.path} 有未配置的模型引用，未自动替换提供方。`);
      if (persona && record(persona.voice) && !ttsIds.has(persona.voice.providerId))
        result.warnings.push(`${file.path} 有未配置的语音服务商引用。`);
    }
  }
  const warnings = [...new Set(result.warnings)];
  result.warnings =
    warnings.length > 200
      ? [...warnings.slice(0, 200), `另有 ${warnings.length - 200} 条警告未展开。`]
      : warnings;
  if (config) add('config', [{ path: '', data: Buffer.from(JSON.stringify(config)) }]);
  if (host?.device || host?.services) {
    result.applied.push('host');
    result.hostPending = {
      options: { device: host.device, services: host.services },
      activateServices: !!pending.choice.activateServices,
    };
  }
  return { plans, result };
}

export function previewWeqBackupRestore(
  appRoot: string,
  cacheBase: string,
  archive: Buffer,
  choice: WeqRestoreChoice,
) {
  validateChoice(choice);
  const source = readWeqBackup(archive);
  const files = selectFiles(source, choice);
  const bundle = { manifest: source.manifest, files };
  validateWeqBackupData(bundle);
  const pending: Pending = {
    id: randomUUID(),
    phase: 'ready',
    sha256: digest(archive),
    createdAt: new Date().toISOString(),
    choice,
    summary: summarizeWeqBackup(bundle),
  };
  const prepared = prepare(resolve(appRoot), resolve(cacheBase), pending, bundle);
  return {
    summary: pending.summary,
    planned: prepared.result.applied,
    skipped: prepared.result.skipped,
    warnings: prepared.result.warnings,
    ...(bundle.manifest.sections ? { services: selectiveServiceNames(bundle) } : {}),
  };
}

function selectFiles(source: WeqBackupBundle, choice: WeqRestoreChoice): WeqBackupFile[] {
  const files = source.files.filter((file) => {
    if (file.path === 'settings/client.json' && choice.includeClient === false) return false;
    const part = weqBackupPart(file.path);
    if (!choice.parts.includes(part)) return false;
    if (part === 'accounts' && choice.accountConfigIds)
      return choice.accountConfigIds.includes(weqAccountBackupScope(file.path));
    if (part === 'clones' && choice.cloneConfigIds)
      return choice.cloneConfigIds.includes(file.path.split('/')[1]!);
    return true;
  });
  if (!files.length) throw new Error('没有选择可恢复的数据');
  return files;
}

export function stageWeqBackupRestore(
  appRoot: string,
  archive: Buffer,
  choice: WeqRestoreChoice,
): { id: string; summary: WeqBackupSummary } {
  const root = resolve(appRoot);
  if (present(pendingPath(root)) || present(journalPath(root)) || present(clientPath(root)))
    throw new Error('已有待应用或待确认的恢复，请先完成或取消');
  validateChoice(choice);
  const source = readWeqBackup(archive);
  const files = selectFiles(source, choice);
  const bundle = { manifest: source.manifest, files };
  validateWeqBackupData(bundle);
  mappingRecords(root, bundle, choice);
  const selected = buildWeqBackup(files, source.manifest.createdAt, source.manifest.sections);
  const id = randomUUID();
  const pending: Pending = {
    id,
    phase: 'writing',
    createdAt: new Date().toISOString(),
    sha256: digest(selected),
    choice,
    summary: summarizeWeqBackup(bundle),
  };
  ensureDirectory(stateRoot(root));
  save(pendingPath(root), pending);
  writeFileAtomicSync(archivePath(root, id), selected);
  pending.phase = 'ready';
  save(pendingPath(root), pending);
  return { id, summary: pending.summary };
}

function rollback(root: string, cacheRoot: string, journal: Journal): void {
  for (const op of [...journal.operations].reverse()) {
    const directory = work(root, cacheRoot, journal.id, op),
      before = join(directory, 'before'),
      next = join(directory, 'next'),
      current = target(root, cacheRoot, op);
    if (!op.owned) {
      const owner = present(join(directory, 'owner.json'))
        ? json(join(directory, 'owner.json'))
        : null;
      if (
        record(owner) &&
        owner.id === journal.id &&
        owner.kind === op.kind &&
        owner.scope === op.scope &&
        owner.setting === op.setting &&
        owner.file === op.file
      )
        op.owned = true;
      else {
        if (present(before)) throw new Error('恢复前数据的工作区标记缺失，已保留现场');
        continue;
      }
    }
    const hasBefore = present(before),
      hasCurrent = present(current);
    if (hasBefore || (!op.hadOriginal && hasCurrent)) {
      if (hasCurrent) {
        if (
          op.hash === null ||
          present(next) ||
          installedHash(current, op.kind === 'clones') !== op.hash
        )
          throw new Error('恢复后的目标已变化，已保留原始数据与现场，未覆盖新变化');
        move(current, next);
      }
      if (hasBefore) move(before, current);
    }
  }
  journal.phase = 'rolled-back';
  save(journalPath(root), journal);
}
function cleanWork(root: string, cacheRoot: string, journal: Journal): void {
  for (const op of journal.operations)
    if (op.owned) rmSync(work(root, cacheRoot, journal.id, op), { recursive: true, force: true });
}
function finalize(root: string, cacheRoot: string, journal: Journal): WeqRestoreResult {
  const pending = readPending(root);
  if (pending && pending.id !== journal.id)
    throw new Error('暂存恢复目标已改变，未删除其他恢复数据');
  const previous = readResult(root);
  if (previous?.id === journal.id && previous.status === 'applied' && !previous.clientPending)
    journal.result.clientPending = false;
  save(resultPath(root), journal.result);
  cleanWork(root, cacheRoot, journal);
  rmSync(archivePath(root, journal.id), { force: true });
  rmSync(pendingPath(root), { force: true });
  rmSync(journalPath(root), { force: true });
  return journal.result;
}
function finalizeCommitted(root: string, cacheRoot: string, journal: Journal): WeqRestoreResult {
  try {
    return finalize(root, cacheRoot, journal);
  } catch (error) {
    const result = {
      ...journal.result,
      warnings: [
        ...journal.result.warnings,
        `恢复已应用，暂存清理尚未完成：${error instanceof Error ? error.message : String(error)}`,
      ],
    };
    try {
      save(resultPath(root), result);
    } catch {
      /* committed 事务记录仍是实际已应用的依据。 */
    }
    return result;
  }
}

/** 仅在服务构造前执行。原目录通过同卷 rename 暂存，异常或断电可按事务记录回滚。 */
export function applyPendingWeqBackupRestore(
  appRoot: string,
  cacheBase: string,
): WeqRestoreResult | null {
  const root = resolve(appRoot),
    cacheRoot = resolve(cacheBase);
  let journal = readJournal(root);
  if (journal) {
    if (journal.cacheRoot !== cacheRoot) throw new Error('恢复目标缓存根已改变，已保留事务现场');
    if (journal.phase === 'committed') return finalizeCommitted(root, cacheRoot, journal);
    const interrupted = journal.phase !== 'rolled-back';
    if (interrupted) {
      try {
        rollback(root, cacheRoot, journal);
      } catch (error) {
        const result: WeqRestoreResult = {
          ...journal.result,
          completedAt: new Date().toISOString(),
          status: 'failed',
          applied: [],
          clientPending: false,
          needsRecovery: true,
          error: `上次恢复中断，回滚尚未完成：${error instanceof Error ? error.message : String(error)}`,
        };
        save(resultPath(root), result);
        return result;
      }
    }
    const previous = readResult(root);
    const result: WeqRestoreResult = {
      ...journal.result,
      ...(previous?.id === journal.id && previous.status === 'failed' ? previous : {}),
      ...(interrupted ? { completedAt: new Date().toISOString() } : {}),
      status: 'failed',
      applied: [],
      clientPending: false,
      needsRecovery: false,
      error:
        previous?.id === journal.id && !previous.needsRecovery
          ? previous.error
          : '上次恢复中断，已回滚；请取消暂存后重新导入',
    };
    save(resultPath(root), result);
    return result;
  }
  const pending = readPending(root);
  const lastResult = readResult(root);
  if (!pending || (lastResult?.id === pending.id && lastResult.status === 'failed')) return null;
  let result: WeqRestoreResult = {
    id: pending.id,
    status: 'failed',
    completedAt: new Date().toISOString(),
    applied: [],
    skipped: [],
    warnings: [],
    clientPending: false,
  };
  try {
    if (pending.phase !== 'ready')
      throw new Error('上次暂存未完成，未修改当前数据；请取消后重新导入');
    const bytes = readWeqBackupFile(
      archivePath(root, pending.id),
      WEQ_BACKUP_LIMITS.maxArchiveBytes,
    );
    if (digest(bytes) !== pending.sha256) throw new Error('暂存备份内容校验失败');
    const bundle = readWeqBackup(bytes);
    validateWeqBackupData(bundle);
    if (
      bundle.files.some(
        (file) =>
          weqBackupPart(file.path) === 'clones' ||
          (file.path.startsWith('accounts/') &&
            ['anti-recall.json', 'intent.json', 'tolerance.json'].includes(
              file.path.split('/')[2] ?? '',
            )),
      ) &&
      !existsSync(cacheRoot)
    ) {
      if (cacheRoot !== join(root, 'cache')) throw new Error('目标缓存根不可用，未创建替代目录');
      ensureDirectory(cacheRoot);
    }
    const prepared = prepare(root, cacheRoot, pending, bundle);
    result = prepared.result;
    journal = {
      id: pending.id,
      cacheRoot,
      phase: 'preparing',
      operations: prepared.plans.map((plan) => plan.operation),
      result,
    };
    save(journalPath(root), journal);
    for (const plan of prepared.plans) {
      const op = plan.operation,
        directory = work(root, cacheRoot, pending.id, op);
      ensureDirectory(dirname(directory));
      const volume = statfsSync(dirname(directory));
      const size = plan.files.reduce((sum, file) => sum + file.data.length, 0);
      if (volume.bavail * volume.bsize < size + 16 * 1024 * 1024)
        throw new Error('恢复目标空间不足，未替换当前数据');
      mkdirSync(directory, { mode: 0o700 });
      syncDirectory(dirname(directory));
      save(join(directory, 'owner.json'), {
        id: pending.id,
        kind: op.kind,
        ...(op.scope ? { scope: op.scope } : {}),
        ...(op.setting ? { setting: op.setting } : {}),
        ...(op.file ? { file: op.file } : {}),
      });
      op.owned = true;
      if (op.kind === 'clones') ensureDirectory(join(directory, 'next'));
      const directories = new Set<string>();
      for (const file of plan.files) {
        const path = join(directory, 'next', ...(file.path ? file.path.split('/') : []));
        writePreparedFile(path, file.data);
        directories.add(dirname(path));
      }
      for (const path of directories) syncDirectory(path);
      if (
        op.hash !== null &&
        installedHash(join(directory, 'next'), op.kind === 'clones') !== op.hash
      )
        throw new Error('恢复暂存写入校验失败，当前数据未替换');
    }
    journal.phase = 'applying';
    save(journalPath(root), journal);
    for (const op of journal.operations) {
      const directory = work(root, cacheRoot, pending.id, op),
        current = target(root, cacheRoot, op);
      if (actual(current, op.kind === 'clones') !== op.hadOriginal)
        throw new Error('恢复目标在准备期间发生变化，已停止替换');
      if (op.originalHash && digest(readWeqBackupFile(current)) !== op.originalHash)
        throw new Error('本机配置在准备期间发生变化，未覆盖新修改');
      if (op.hadOriginal) move(current, join(directory, 'before'));
      if (op.hash === null) {
        if (present(current)) throw new Error('账号配置在清空期间重新出现，已停止提交');
      } else {
        move(join(directory, 'next'), current);
        if (installedHash(current, op.kind === 'clones') !== op.hash)
          throw new Error('恢复写入校验失败');
      }
      if (
        op.originalHash &&
        digest(readWeqBackupFile(join(directory, 'before'))) !== op.originalHash
      )
        throw new Error('本机配置在替换期间发生变化，已停止提交');
    }
    journal.phase = 'committed';
    journal.result.completedAt = new Date().toISOString();
    save(journalPath(root), journal);
    return finalizeCommitted(root, cacheRoot, journal);
  } catch (error) {
    result = {
      ...result,
      status: 'failed',
      applied: [],
      clientPending: false,
      error: error instanceof Error ? error.message : String(error),
    };
    if (journal) {
      try {
        if (journal.phase === 'committed') {
          const stored = readJournal(root);
          journal.phase = 'applying';
          if (stored?.id === journal.id && stored.phase === 'committed')
            save(journalPath(root), journal);
        }
        rollback(root, cacheRoot, journal);
      } catch (recovery) {
        result.needsRecovery = true;
        result.error = `${result.error ?? '恢复失败'}；回滚未完成：${recovery instanceof Error ? recovery.message : String(recovery)}`;
      }
    }
    result.completedAt = new Date().toISOString();
    save(resultPath(root), result);
    return result;
  }
}

export function weqBackupRestoreStatus(appRoot: string) {
  const root = resolve(appRoot);
  const pending = readPending(root);
  return {
    pending: pending ? { id: pending.id, phase: pending.phase, summary: pending.summary } : null,
    result: readResult(root),
  };
}

export function recordWeqRestoreWarnings(appRoot: string, result: WeqRestoreResult): void {
  const root = resolve(appRoot);
  const stored = readResult(root);
  if (stored?.id !== result.id || stored.status !== 'applied') throw new Error('恢复回执已变化');
  const journal = readJournal(root);
  if (journal?.id === result.id && journal.phase === 'committed') {
    journal.result.warnings = result.warnings;
    save(journalPath(root), journal);
  }
  save(resultPath(root), { ...stored, warnings: result.warnings });
}

export function finishWeqBackupHostRestore(appRoot: string, result: WeqRestoreResult): void {
  const root = resolve(appRoot);
  const stored = readResult(root);
  if (stored?.id !== result.id || stored.status !== 'applied') throw new Error('恢复回执已变化');
  const journal = readJournal(root);
  if (journal?.id === result.id && journal.phase === 'committed') {
    delete journal.result.hostPending;
    journal.result.warnings = result.warnings;
    save(journalPath(root), journal);
  }
  delete stored.hostPending;
  save(resultPath(root), { ...stored, warnings: result.warnings });
  delete result.hostPending;
}

export function hasPendingWeqBackupRestore(appRoot: string): boolean {
  const root = resolve(appRoot);
  return present(pendingPath(root)) || present(journalPath(root));
}

/** 根配置可能已被同卷移至 before；只读取已校验事务内的原件，不猜缓存目录。 */
export function readWeqRestoreStartupConfig(appRoot: string): Buffer | null {
  const root = resolve(appRoot),
    current = join(root, 'config.json');
  if (present(current)) return readWeqBackupFile(current);
  const journal = readJournal(root);
  const operation = journal?.operations.find((op) => op.kind === 'config' && op.hadOriginal);
  if (!journal || !operation) return null;
  const before = join(work(root, journal.cacheRoot, journal.id, operation), 'before');
  if (!present(before)) throw new Error('恢复现场缺少原始全局配置，未猜测缓存目录');
  const bytes = readWeqBackupFile(before);
  if (!operation.originalHash || digest(bytes) !== operation.originalHash)
    throw new Error('恢复现场原始全局配置校验失败');
  return bytes;
}

export function pendingWeqClientSettings(
  appRoot: string,
  clientId?: string,
  allowOtherClient = false,
): {
  id: string;
  values: Record<string, string>;
  clientId?: string;
  defaults?: boolean;
  merge?: boolean;
} | null {
  const root = resolve(appRoot);
  if (!present(clientPath(root))) return null;
  const value = json(clientPath(root), WEQ_BACKUP_LIMITS.maxEntryBytes);
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !UUID.test(value.id) ||
    !record(value.values)
  )
    throw new Error('待恢复界面偏好无效');
  validateWeqClientSettings(value.values);
  if (
    (value.defaults !== undefined && typeof value.defaults !== 'boolean') ||
    (value.merge !== undefined && typeof value.merge !== 'boolean')
  )
    throw new Error('待恢复默认偏好无效');
  if (
    value.clientId !== undefined &&
    (typeof value.clientId !== 'string' || !UUID.test(value.clientId))
  )
    throw new Error('待恢复界面设备标识无效');
  const result = readResult(root),
    journal = readJournal(root);
  if (journal?.id === value.id && journal.phase !== 'committed') return null;
  if (result?.id === value.id && result.status === 'applied') {
    if (!result.clientPending) {
      rmSync(clientPath(root));
      return null;
    }
  } else if (journal?.id !== value.id || journal.phase !== 'committed')
    throw new Error('缺少已提交的恢复回执，未应用界面偏好');
  if (!allowOtherClient && value.clientId !== undefined && value.clientId !== clientId) return null;
  return value as unknown as {
    id: string;
    values: Record<string, string>;
    clientId?: string;
    defaults?: boolean;
    merge?: boolean;
  };
}

export function acknowledgeWeqClientSettings(
  appRoot: string,
  id: string,
  clientId?: string,
): boolean {
  const root = resolve(appRoot),
    pending = pendingWeqClientSettings(root, clientId);
  if (!pending) {
    const result = readResult(root);
    return result?.id === id && result.status === 'applied' && !result.clientPending;
  }
  if (pending.id !== id) return false;
  const result = readResult(root),
    journal = readJournal(root);
  const receipt =
    result?.id === id
      ? result
      : journal?.id === id && journal.phase === 'committed'
        ? journal.result
        : null;
  if (!receipt) return false;
  save(resultPath(root), { ...receipt, clientPending: false });
  rmSync(clientPath(root));
  return true;
}

export function skipWeqClientSettings(appRoot: string, id: string): boolean {
  const root = resolve(appRoot),
    result = readResult(root),
    journal = readJournal(root);
  const receipt =
    result?.id === id && result.status === 'applied'
      ? result
      : journal?.id === id && journal.phase === 'committed'
        ? journal.result
        : null;
  if (!receipt || (journal?.id === id && journal.phase !== 'committed')) return false;
  if (!receipt.clientPending) {
    rmSync(clientPath(root), { force: true });
    return true;
  }
  save(resultPath(root), {
    ...receipt,
    clientPending: false,
    warnings: [...receipt.warnings, '已选择保留本机界面偏好，未应用包内界面偏好。'],
  });
  rmSync(clientPath(root), { force: true });
  return true;
}

export function reassignWeqClientSettings(appRoot: string, id: string, clientId: string): boolean {
  if (!UUID.test(clientId)) throw new Error('无效的界面恢复设备标识');
  const root = resolve(appRoot),
    pending = pendingWeqClientSettings(root, undefined, true);
  if (!pending || pending.id !== id) return false;
  save(clientPath(root), { ...pending, clientId });
  return true;
}

export function cancelWeqBackupRestore(appRoot: string, cacheBase: string): void {
  const root = resolve(appRoot),
    cacheRoot = resolve(cacheBase),
    journal = readJournal(root),
    pending = readPending(root);
  if (journal) {
    if (journal.phase !== 'rolled-back' || journal.cacheRoot !== cacheRoot)
      throw new Error('恢复事务尚未安全结束，不能丢弃原始数据');
    for (const op of journal.operations)
      if (present(join(work(root, cacheRoot, journal.id, op), 'before')))
        throw new Error('恢复现场仍含原始数据，不能丢弃');
    cleanWork(root, cacheRoot, journal);
    rmSync(journalPath(root));
  }
  if (pending) rmSync(archivePath(root, pending.id), { force: true });
  rmSync(pendingPath(root), { force: true });
}
