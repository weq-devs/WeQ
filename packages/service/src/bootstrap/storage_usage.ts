import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CACHE_DETAILS, storageDetail, storageParts } from './storage_details';
export { RUNTIME_CACHE_NAMES } from './storage_details';

export interface StorageRoot {
  path: string;
  label: string;
  category?: StorageUsageItem['category'];
  /** 宿主明确拥有的运行数据；安装资源不得开启。 */
  clearableAfterExit?: boolean;
  protected?: boolean;
  /** 独立业务根的损失说明，不能用通用运行缓存话术代替。 */
  confirmation?: string;
}

export interface StorageUsageItem {
  id: string;
  label: string;
  path: string;
  bytes: number;
  clearable: boolean;
  reason: string;
  incomplete: boolean;
  /** 统计拆分时仍须保留原根的排除范围，不再次累计嵌套数据根。 */
  excludedPaths?: string[];
  protected?: boolean;
  /** 混合目录采用细分清理，不能整目录删除。 */
  cleanupKind?:
    | 'dress-previews'
    | 'dress-shared'
    | 'dress-data'
    | 'business-data'
    | 'scoped-data'
    | 'db-backup';
  category?:
    | 'db-backups'
    | 'media'
    | 'dress'
    | 'cache'
    | 'persistent'
    | 'database-validation'
    | 'account-data'
    | 'work-products'
    | 'search-analysis'
    | 'assistant-data'
    | 'managed-qq'
    | 'app-resources'
    | 'desktop-data'
    | 'diagnostics'
    | 'updates'
    | 'program-backups'
    | 'repair-history'
    | 'repair-work'
    | 'unknown';
  management?: 'cleanup' | 'backup' | 'downloads' | 'repair' | 'runtime';
  action?: 'cache' | 'data' | 'db-backup' | 'program-backup' | 'none';
  backup?: {
    account: string;
    database: string;
    at: string;
    status: 'linked' | 'orphan' | 'unrecognized';
    historyPath?: string;
    recordId?: string;
  };
  /** 清理确认中需要额外告知的影响。 */
  confirmation?: string;
  requiresExit?: boolean;
  /** 这些文件可能正被宿主持有，交给退出助手清除。 */
  exitOnly?: boolean;
}

const DATA_LABELS: Readonly<Record<string, string>> = {
  ocr: '图片识别结果',
  agentlab: '好友克隆与助手数据',
  'weq-assistant': 'WeQ 助手数据',
  export: '导出文件与任务',
  'merge-forward': '合并转发草稿与归档',
  'search-index': '全文搜索索引',
  'content-search': '内容搜索记录',
  'roam-msg': '漫游消息数据库',
  'roaming-jobs': '漫游任务记录',
  'collection-history': '收藏历史',
  deleted: '本地删除记录',
  anti_recall: '防撤回配置',
  intent_sense: '意图感知结果',
  dress: '旧装扮资源与自定义背景',
  dress_shared: '共享装扮资源',
  flash: '闪传文件',
  db_tolerance: '数据库容错数据',
  'db-repair': '数据库修复工作区',
  db_repair: '数据库修复工作区',
  dbfix: '历史数据库修复数据',
  dbfix2: '历史数据库修复数据',
  qqshow: 'QQ 秀资源',
  'managed-qq': '托管 QQ 数据与运行环境',
  diagnostics: '诊断文件',
  'protocol-research': '协议调试数据',
  models: '本地模型',
  config: '账号与应用配置',
  'config.json': '全局配置',
  logs: '运行日志',
  'remote-network': '远程连接状态',
  'web-exports': 'Web 导出文件',
  restore: '设置恢复暂存数据',
};

export const RUNTIME_DATA_NAMES: ReadonlySet<string> = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
  'Local Storage',
  'Session Storage',
  'Service Worker',
  'SharedStorage',
  'SharedStorage-wal',
  'Network',
  'Cookies',
  'Cookies-journal',
  'Preferences',
  'Secure Preferences',
  'Local State',
  'Partitions',
  'IndexedDB',
  'blob_storage',
  'databases',
  'WebStorage',
  'VideoDecodeStats',
  'Trust Tokens',
  'Trust Tokens-journal',
  'DIPS',
  'DIPS-wal',
  'TransportSecurity',
  'Network Persistent State',
  'Crashpad',
  'Crash Reports',
  'Session Cookies',
  'Session Cookies-journal',
  'BrowserMetrics',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  'media_device_salt',
  'QuotaManager',
  'QuotaManager-journal',
  'Web Data',
  'Web Data-journal',
  'Extension State',
]);

const DATA_RISKS: Readonly<Record<string, string>> = {
  ocr: '将丢失已保存的文字识别结果；原图片过期或缺失时无法重新识别。',
  agentlab:
    '将删除克隆体、对话、记忆与训练数据，保留助手设置与机器人导出配置，已删除的数据无法自动恢复。',
  'weq-assistant': '将删除助手对话、记忆与本地资料，无法自动恢复。',
  export: '将删除应用内部的导出文件、任务和进度；未另存的导出成果会丢失。',
  'web-exports': '将删除 Web 导出文件，已有下载链接将失效。',
  'merge-forward': '将删除合并转发草稿、归档与本地附件，无法自动恢复。',
  'search-index': '将删除全文搜索索引，下次搜索需要重新建立。',
  'content-search': '将删除搜索观察记录及其保存的消息，未保存在原库中的内容可能无法恢复。',
  'roam-msg': '将删除已获取的漫游消息；云端过期后可能无法再次获取。',
  'roaming-jobs': '将删除漫游任务、进度与覆盖记录，未完成的任务不会继续。',
  'collection-history': '将删除收藏历史快照，云端已删除的内容可能无法恢复。',
  deleted: '将删除本地删除记录，原先隐藏的消息可能重新出现。',
  anti_recall: '将删除防撤回设置；不会修改 QQ 原库或替你卸载已安装的 QQ 触发器。',
  intent_sense: '将删除意图分析结果，保留模型选择、分析参数与会话设置；重新分析可能产生费用。',
  dress: '将删除旧装扮资源和自定义背景原件，保留装扮配置；未备份的背景无法恢复。',
  flash: '将删除本地闪传文件；云端已过期的文件无法重新下载。',
  db_tolerance: '将删除数据库容错记录，保留容错等级设置；不会修复损坏数据库。',
  models: '将删除本地模型，下次使用需重新下载，离线功能将暂时不可用。',
  'managed-qq':
    '请先完全退出托管 QQ 并备份需要的内容；此目录可能包含本地聊天数据库、媒体和登录状态，清除后可能永久丢失，不能只按安装缓存处理。',
  config: '将删除账号密钥、认证及应用配置，需要重新配置或登录。QQ 原始聊天库不会删除。',
  'config.json': '将重置全局设置，自动进入、服务、主题等偏好会丢失。',
  'remote-network': '将删除远程连接身份与状态，设备可能需要重新配对。',
  logs: '将删除运行日志，已发生问题的排查证据无法恢复。',
  diagnostics: '将删除诊断报告与故障证据，无法自动恢复。',
  'protocol-research': '将删除协议调试记录及捕获原件，无法自动恢复。',
};

function dataRisk(name: string): string {
  if (['db-repair', 'db_repair', 'dbfix', 'dbfix2'].includes(name)) {
    return '将删除修复备份、报告及历史记录，失去回滚能力；不会删除 QQ 原始数据库。';
  }
  return DATA_RISKS[name] ?? '将删除此项本地数据，可能失去登录状态或历史记录，无法保证恢复。';
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

/** 与 MediaCacheService.basePath / readFromDisk 的 sha1(URL) 图片命名一致。 */
export async function listDressPreviewFiles(
  path: string,
): Promise<{ files: string[]; bytes: number; incomplete: boolean }> {
  const files: string[] = [];
  let bytes = 0;
  let incomplete = false;
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) return { files, bytes, incomplete };
    const entries = await readdir(path, { withFileTypes: true });
    if (entries.length > 500_000) return { files, bytes, incomplete: true };
    for (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f]{40}\.(png|jpg|gif|webp)$/.test(entry.name)) continue;
      try {
        const file = join(path, entry.name);
        const stat = await lstat(file);
        if (!stat.isFile()) continue;
        files.push(file);
        bytes += stat.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
  }
  return { files, bytes, incomplete };
}

const MIXED_DATA_NAMES = new Set(['intent_sense', 'db_tolerance', 'agentlab', 'dress']);
const CONFIG_FILE_NAMES = ['config.json', 'assistant.json', 'bot_exports.json', 'manifest.json'];

/** 混合目录按文件清理，不删除配置或目录；执行时重新枚举，保留扫描后新增的配置。 */
export async function listStorageDataFiles(
  path: string,
  excludedPaths: readonly string[] = [],
  collectFiles = true,
  excludeDressPreviews = basename(path) === 'dress',
) {
  const files: string[] = [];
  let bytes = 0;
  let incomplete = false;
  let visited = 0;
  const stack = [path];
  const protectLegacyUsage = basename(path) === 'agentlab';
  const previews = excludeDressPreviews ? await listDressPreviewFiles(path) : undefined;
  const excluded = new Set([...excludedPaths, ...(previews?.files ?? [])]);
  incomplete ||= previews?.incomplete ?? false;
  while (stack.length) {
    const batch = stack.splice(-32).filter((file) => {
      const name = basename(file).toLowerCase();
      return (
        !excluded.has(file) &&
        name !== 'config' &&
        !(protectLegacyUsage && name === 'usage.json') &&
        !CONFIG_FILE_NAMES.some((config) => name === config || name.startsWith(`${config}.`))
      );
    });
    visited += batch.length;
    if (visited > 500_000) return { files, bytes, incomplete: true };
    await Promise.all(
      batch.map(async (file) => {
        try {
          const info = await lstat(file);
          if (info.isSymbolicLink()) return;
          if (info.isDirectory()) {
            const names = await readdir(file);
            if (names.length + stack.length + visited > 500_000) {
              incomplete = true;
              return;
            }
            for (const name of names) stack.push(join(file, name));
          } else if (info.isFile()) {
            if (collectFiles) files.push(file);
            bytes += info.size;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
        }
      }),
    );
  }
  return { files, bytes, incomplete };
}

/** 按最具体的根归属计数；自定义缓存、旧默认缓存、Electron profile 可以互相嵌套。 */
export async function listStorageUsage(
  dataRoot: string,
  cacheRoot: string,
  extraRoots: readonly StorageRoot[] = [],
): Promise<StorageUsageItem[]> {
  const roots: Array<StorageRoot & { cache: boolean; active: boolean; primary: boolean }> = [];
  for (const item of [
    { path: cacheRoot, label: '缓存', cache: true, active: true, primary: false },
    {
      path: join(dataRoot, 'cache'),
      label: '默认缓存',
      cache: true,
      active: false,
      primary: false,
    },
    { path: dataRoot, label: 'WeQ 数据', cache: false, active: false, primary: true },
    ...extraRoots.map((root) => ({ ...root, cache: false, active: false, primary: false })),
  ]) {
    const path = await canonical(item.path);
    const existing = roots.find((root) => root.path === path);
    if (!existing) roots.push({ ...item, path });
    else if (!existing.cache && item.clearableAfterExit) existing.clearableAfterExit = true;
  }
  const items: StorageUsageItem[] = [];
  for (const root of roots) {
    let entries: import('node:fs').Dirent[];
    try {
      const info = await lstat(root.path);
      if (!info.isDirectory()) {
        items.push({
          id: `storage:${root.path}`,
          label: root.label,
          path: root.path,
          bytes: info.size,
          category: root.category,
          clearable: !root.protected && root.clearableAfterExit === true && !info.isSymbolicLink(),
          requiresExit: !root.protected && root.clearableAfterExit === true,
          reason: root.clearableAfterExit
            ? '清除前需确认；文件无法保证恢复'
            : '应用安装资源，请通过系统卸载管理',
          ...(root.clearableAfterExit
            ? {
                confirmation:
                  root.confirmation ?? '此项是应用运行文件，删除后可能需要重新登录或下载。',
              }
            : {}),
          incomplete: false,
        });
        continue;
      }
      entries = await readdir(root.path, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        items.push({
          id: `storage:${root.path}`,
          label: root.label,
          path: root.path,
          bytes: 0,
          category: root.category,
          clearable: false,
          reason: '目录不可读取，占用统计不完整',
          incomplete: true,
        });
      }
      continue;
    }
    const names = new Set(entries.map((entry) => entry.name));
    if (root.cache && root.active) for (const name of Object.keys(CACHE_DETAILS)) names.add(name);
    const excluded = roots
      .filter((other) => other !== root && contains(root.path, other.path))
      .map((other) => other.path);
    for (const name of [...names].sort()) {
      const path = join(root.path, name);
      if (excluded.includes(path)) continue;
      const nested = excluded.filter((other) => contains(path, other));
      const entry = entries.find((entry) => entry.name === name);
      const detail = root.primary || root.cache ? storageDetail(name, root.cache) : undefined;
      const category = detail?.category ?? root.category;
      const parts =
        detail?.layout && entry?.isDirectory()
          ? await storageParts(path, detail.layout, nested).catch(() => undefined)
          : undefined;
      if (parts) {
        for (const part of parts) {
          const excludedPaths = part.excludedPaths.filter((excluded) =>
            contains(part.path, excluded),
          );
          const size = await measureStorage(part.path, new Set(excludedPaths));
          const info = await lstat(part.path).catch(() => undefined);
          const clearable = !!info && !info.isSymbolicLink() && !size.incomplete && size.bytes > 0;
          items.push({
            ...part,
            ...size,
            excludedPaths,
            id: `storage:${part.path}`,
            category,
            clearable,
            requiresExit: clearable,
            exitOnly: detail?.exitOnly,
            cleanupKind: excludedPaths.length ? 'scoped-data' : undefined,
            confirmation: clearable ? (part.confirmation ?? detail?.confirmation) : undefined,
            reason: size.incomplete
              ? '读取不完整，请刷新后重试'
              : info?.isSymbolicLink()
                ? '此项是链接，可在文件夹中定位'
                : '清理前请确认影响',
          });
        }
        continue;
      }
      const previews =
        root.cache && name === 'dress' && entry?.isDirectory() && nested.length === 0
          ? await listDressPreviewFiles(path)
          : undefined;
      const dataOnly = MIXED_DATA_NAMES.has(name) && entry?.isDirectory();
      const size = dataOnly
        ? await listStorageDataFiles(path, nested, false, Boolean(previews))
        : await measureStorage(
            path,
            new Set([
              ...nested,
              ...(previews?.files ?? []),
              ...(root.cache && name === 'dress_shared' ? [join(path, 'index')] : []),
            ]),
          );
      if (previews) {
        items.push({
          id: `storage:dress-previews:${path}`,
          label: root.active ? '装扮预览图片' : '装扮预览图片（默认目录）',
          path,
          bytes: previews.bytes,
          clearable: !previews.incomplete && !size.incomplete,
          reason: '只清理下载的预览图片，保留自定义背景和旧版装扮配置',
          incomplete: previews.incomplete || size.incomplete,
          cleanupKind: 'dress-previews',
        });
      }
      const safeCache =
        name !== 'contacts' &&
        root.cache &&
        Object.hasOwn(CACHE_DETAILS, name) &&
        nested.length === 0 &&
        !entry?.isSymbolicLink() &&
        (!entry || entry.isDirectory()) &&
        !size.incomplete;
      const persistent =
        !root.protected &&
        !detail?.layout &&
        name !== 'api-usage' &&
        name !== 'api_usage' &&
        name !== 'storage-maintenance' &&
        !['.ds_store', 'thumbs.db', 'desktop.ini'].includes(name.toLowerCase()) &&
        !safeCache &&
        (Boolean(detail?.confirmation) ||
          (!['contacts', 'models', 'enhancements'].includes(name) &&
            (Object.hasOwn(DATA_LABELS, name) ||
              (root.clearableAfterExit === true &&
                (!root.primary || RUNTIME_DATA_NAMES.has(name)))))) &&
        nested.length === 0 &&
        !entry?.isSymbolicLink() &&
        !size.incomplete;
      const clearable = safeCache || persistent;
      const label =
        detail?.label ??
        (name === 'contacts' ? '联系人与群资料历史' : undefined) ??
        (Object.hasOwn(DATA_LABELS, name) ? DATA_LABELS[name] : undefined) ??
        name;
      items.push({
        id: root.active ? name : `storage:${path}`,
        label:
          root.cache && !root.active
            ? `${label}（默认目录）`
            : root.category && !root.primary
              ? root.label
              : !root.cache && root.label !== 'WeQ 数据'
                ? `${root.label} / ${label}`
                : label,
        path,
        bytes: size.bytes,
        category,
        excludedPaths: nested,
        protected: root.protected,
        ...(RUNTIME_DATA_NAMES.has(name) ? { management: 'backup' as const } : {}),
        clearable,
        requiresExit: persistent,
        exitOnly: persistent && detail?.exitOnly,
        reason: persistent
          ? '清除前需确认；请保留需要的副本，占用项可重启后继续'
          : clearable
            ? name === 'dress_shared'
              ? '清理已下载的字体、气泡与挂件，保留账号装扮设置'
              : '清理后按需重新下载或生成'
            : detail?.layout && entry?.isDirectory()
              ? '读取明细失败，请刷新后重试。'
              : entry?.isSymbolicLink()
                ? '符号链接，仅统计链接本身，不清理目标'
                : size.incomplete
                  ? '读取不完整，暂不提供清理'
                  : root.protected
                    ? '这是应用本体。需要移除时，请通过系统卸载 WeQ。'
                    : nested.length
                      ? '其中有单独列出的目录，可分别选择对应项目清理。'
                      : detail
                        ? '此项由 WeQ 管理，可定位查看。'
                        : '用途尚未识别，可定位查看。',
        incomplete: size.incomplete || Boolean(detail?.layout && entry?.isDirectory()),
        ...(safeCache && name === 'dress_shared' ? { cleanupKind: 'dress-shared' as const } : {}),
        ...(persistent && previews ? { cleanupKind: 'dress-data' as const } : {}),
        ...(persistent && dataOnly && !previews ? { cleanupKind: 'business-data' as const } : {}),
        ...(persistent
          ? { confirmation: detail?.confirmation ?? root.confirmation ?? dataRisk(name) }
          : {}),
        ...(safeCache && name === 'dress_shared'
          ? {
              confirmation:
                '共享装扮资源清理后，当前字体、气泡与挂件可能暂时不可用，重新进入账号后按需下载；装扮设置不会删除。',
            }
          : {}),
      });
    }
  }
  return items;
}

/** 不跟随目录中的符号链接；上限或读取失败必须显式标记，不能把部分结果冒充总量。 */
export async function measureStorage(
  root: string,
  excluded = new Set<string>(),
): Promise<{ bytes: number; incomplete: boolean }> {
  let bytes = 0;
  let visited = 0;
  let incomplete = false;
  const stack = [root];
  while (stack.length) {
    const batch = stack.splice(-32).filter((path) => !excluded.has(path));
    visited += batch.length;
    if (visited > 500_000) return { bytes, incomplete: true };
    await Promise.all(
      batch.map(async (path) => {
        try {
          const info = await lstat(path);
          if (info.isDirectory()) {
            for (const name of await readdir(path)) stack.push(join(path, name));
          } else if (info.isFile() || info.isSymbolicLink()) bytes += info.size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
        }
      }),
    );
  }
  return { bytes, incomplete };
}
