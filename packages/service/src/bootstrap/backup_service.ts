import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { readWeqBackupFile } from './backup_clones';
import { isWeqBackgroundName } from '../common/backup_account_paths';
import { validateWeqBackground } from './backup_bundle';
import type { UserConfigService } from './user_config';
import { DEFAULT_APP_SETTINGS } from './user_config';
import { snapshotWeqSettings, snapshotWeqApiSettings, snapshotWeqAccount } from './backup_settings';
import {
  buildWeqBackup,
  readWeqBackup,
  summarizeWeqBackup,
  isWeqBackupConfigId,
  WEQ_BACKUP_PARTS,
  WEQ_BACKUP_LIMITS,
  type WeqBackupFile,
  type WeqBackupPart,
} from './backup_bundle';
import { backupAgentDataKind, snapshotWeqClones } from './backup_clones';
import { snapshotWeqAccountPreferences } from './backup_accounts';
import { validateWeqBackupData } from './backup_data';
import { isWeqBackupLayoutKey, validateWeqClientSettings } from '../common/backup_client';
import type { WeqBackupHost } from './backup_host';
import type { WeqSelectiveBackup } from '../common/backup_sections';
import {
  snapshotBackupPaths,
  snapshotSelectiveAccount,
  snapshotSelectiveSettings,
  validateSelectiveSelection,
} from './backup_selective';
import { preferenceDefaults } from '../common/client_preferences';
import { weqDefaultsPaths, type WeqDefaultsChoice } from './backup_defaults';
import {
  previewWeqBackupRestore,
  stageWeqBackupRestore,
  weqBackupRestoreStatus,
  cancelWeqBackupRestore,
  type WeqRestoreChoice,
} from './backup_restore';

export interface WeqBackupSelection {
  parts: WeqBackupPart[];
  accountConfigIds?: string[];
  cloneConfigIds?: string[];
  includeClient?: boolean;
}

/** UI 只持有不透明预览 ID；内存最多保留一份输入，不将归档或凭据回传渲染层。 */
export class WeqBackupService {
  private source: { id: string; archive: Buffer; name: string } | null = null;
  private preview: { id: string; sourceId: string; choice: WeqRestoreChoice } | null = null;
  private upload: { id: string; data: Buffer; received: number; name: string } | null = null;
  private exported: { id: string; path: string } | null = null;
  readonly root: string;
  constructor(
    appRoot: string,
    private readonly config: UserConfigService,
  ) {
    this.root = resolve(appRoot);
  }

  private cloneScopes(): string[] {
    const root = join(this.config.cacheBaseDir(), 'agentlab');
    return existsSync(root)
      ? readdirSync(root).filter(
          (id) => isWeqBackupConfigId(id) && lstatSync(join(root, id)).isDirectory(),
        )
      : [];
  }

  inventory() {
    const accounts = this.config
      .listAccountConfigs()
      .filter(
        (account) => typeof account.configId === 'string' && isWeqBackupConfigId(account.configId),
      );
    return {
      accounts: accounts.map(({ configId, uin, displayName, dataDir, static: isStatic }) => ({
        configId,
        uin,
        displayName: displayName ?? uin,
        ...(isStatic ? { static: true } : {}),
        ...(typeof dataDir === 'string' ? { dataDir } : {}),
      })),
      cloneScopes: this.cloneScopes(),
      restore: weqBackupRestoreStatus(this.root),
    };
  }

  snapshot(selection: WeqBackupSelection, client: unknown) {
    if (!selection.parts.length || selection.parts.some((part) => !WEQ_BACKUP_PARTS.includes(part)))
      throw new Error('请选择要备份的数据');
    const accounts = selection.parts.includes('accounts') ? this.config.listAccountConfigs() : [];
    const check = (selected: string[] | undefined, available: string[]) => {
      if (selected?.some((id) => !available.includes(id)))
        throw new Error('所选数据域已经变化，请重新读取后选择');
    };
    if (selection.parts.includes('accounts'))
      check(
        selection.accountConfigIds,
        accounts.map((account) => account.configId),
      );
    if (selection.parts.includes('clones')) check(selection.cloneConfigIds, this.cloneScopes());
    const files: WeqBackupFile[] = [];
    const add = (path: string, value: unknown) =>
      files.push({ path, data: Buffer.from(JSON.stringify(value)) });
    const settings = selection.parts.some((part) => part === 'settings' || part === 'api')
      ? this.config.getSettings()
      : DEFAULT_APP_SETTINGS;
    const warnings: string[] = [];
    if (selection.parts.includes('settings')) {
      const app = snapshotWeqSettings(settings);
      const background = app.sharedPreferences.dress?.backgroundFile;
      if (background) {
        if (background.includes('/') || background.includes('\\'))
          throw new Error('共享背景文件名无效');
        const source = join(this.config.sharedAppearanceDir(), background);
        if (existsSync(source)) {
          const bytes = readWeqBackupFile(source);
          validateWeqBackground(bytes, extname(background));
          const name = `bg-${createHash('sha256').update(bytes).digest('hex')}${extname(background).toLowerCase()}`;
          if (!isWeqBackgroundName(name)) throw new Error('共享背景格式无效');
          app.sharedPreferences.dress!.backgroundFile = name;
          files.push({ path: `settings/background/${name}`, data: bytes });
        } else warnings.push('共享自定义背景缺失，保留选择与文件引用。');
      }
      add('settings/app.json', app);
      if (selection.includeClient !== false) {
        validateWeqClientSettings(client);
        add('settings/client.json', client);
      }
      add('settings/export-presets.json', this.config.getExportPresets());
    }
    if (selection.parts.includes('api')) add('api/settings.json', snapshotWeqApiSettings(settings));
    if (selection.parts.includes('accounts'))
      for (const account of accounts) {
        if (selection.accountConfigIds && !selection.accountConfigIds.includes(account.configId))
          continue;
        add(`accounts/${account.configId}.json`, snapshotWeqAccount(account));
        const preferences = snapshotWeqAccountPreferences(
          this.root,
          this.config.cacheBaseDir(),
          account.configId,
          WEQ_BACKUP_LIMITS.maxTotalBytes -
            files.reduce((total, file) => total + file.data.length, 0),
        );
        files.push(...preferences.files);
        warnings.push(...preferences.warnings);
      }
    if (selection.parts.includes('clones')) {
      const clones = snapshotWeqClones(
        join(this.config.cacheBaseDir(), 'agentlab'),
        selection.cloneConfigIds,
      );
      files.push(...clones.files);
      warnings.push(...clones.warnings);
      if (selection.cloneConfigIds?.length && !clones.files.length)
        warnings.push('所选数据域没有可备份的克隆或助手数据。');
    }
    const archive = buildWeqBackup(files);
    const bundle = readWeqBackup(archive);
    validateWeqBackupData(bundle);
    const summary = summarizeWeqBackup(bundle);
    return {
      archive,
      summary: { ...summary, warnings: [...new Set([...summary.warnings, ...warnings])] },
    };
  }

  snapshotSelected(selection: WeqSelectiveBackup, client: unknown, host: WeqBackupHost = {}) {
    validateSelectiveSelection(selection);
    const { sections } = selection;
    const accounts = this.config.listAccountConfigs();
    const available = new Set(accounts.map((account) => account.configId));
    const cloneData = sections.includes('assistant') || sections.includes('clones');
    const knownClones = cloneData ? new Set(this.cloneScopes()) : new Set<string>();
    const accountIds = new Set([
      ...(sections.includes('account') ? selection.accountConfigIds : []),
      ...(sections.includes('database') ? selection.databaseConfigIds : []),
      ...(sections.includes('drafts') ? selection.draftConfigIds : []),
    ]);
    if (
      [...accountIds].some((id) => !available.has(id)) ||
      (cloneData && selection.cloneConfigIds.some((id) => !knownClones.has(id)))
    )
      throw new Error('所选数据来源已变化，请重新打开导出选项');

    const files: WeqBackupFile[] = [];
    const warnings: string[] = [];
    const add = (path: string, value: unknown) =>
      files.push({ path, data: Buffer.from(JSON.stringify(value)) });
    const { app, api, background } = snapshotSelectiveSettings(
      this.config.getSettings(),
      selection,
    );
    if (background) {
      const source = join(this.config.sharedAppearanceDir(), background);
      if (!isWeqBackgroundName(background)) throw new Error('共享背景文件名无效');
      if (existsSync(source)) {
        const data = readWeqBackupFile(source);
        validateWeqBackground(data, extname(background));
        files.push({ path: `settings/background/${background}`, data });
      } else warnings.push('共享自定义背景缺失，保留选择与文件引用。');
    }
    if (Object.keys(app).length) add('settings/app.json', app);
    if (Object.keys(api).length) add('api/settings.json', api);
    if (sections.includes('preferences'))
      add('settings/export-presets.json', this.config.getExportPresets());
    if (sections.includes('layout')) {
      validateWeqClientSettings(client);
      const layout = Object.fromEntries(
        Object.entries(client).filter(([key]) => isWeqBackupLayoutKey(key)),
      );
      if (Object.keys(layout).length) add('settings/client.json', layout);
    }
    const hostSettings = {
      ...host,
      ...(sections.includes('paths') ? { paths: snapshotBackupPaths(this.config.read()) } : {}),
    };
    if (Object.keys(hostSettings).length) add('settings/host.json', hostSettings);
    for (const account of accounts.filter((account) => accountIds.has(account.configId))) {
      const id = account.configId;
      const preferences = sections.includes('account') && selection.accountConfigIds.includes(id);
      const drafts = sections.includes('drafts') && selection.draftConfigIds.includes(id);
      const entry = snapshotSelectiveAccount(account, selection);
      if (preferences) {
        const typing = this.config
          .getSettings()
          .typingStatus.hidden.filter((item) => item.accountConfigId === id);
        add(`accounts/${id}.json`, { ...entry, typing });
      } else if (Object.hasOwn(entry, 'dbKey')) add(`accounts/${id}.json`, entry);
      const selected = snapshotWeqAccountPreferences(
        this.root,
        this.config.cacheBaseDir(),
        id,
        WEQ_BACKUP_LIMITS.maxTotalBytes -
          files.reduce((total, file) => total + file.data.length, 0),
        { preferences, drafts },
      );
      files.push(...selected.files);
      warnings.push(...selected.warnings);
    }
    if (cloneData) {
      const selected = snapshotWeqClones(
        join(this.config.cacheBaseDir(), 'agentlab'),
        selection.cloneConfigIds,
        {
          assistant: sections.includes('assistant'),
          clones: sections.includes('clones'),
        },
      );
      files.push(...selected.files);
      warnings.push(...selected.warnings);
      if (!selected.files.length) warnings.push('所选账号没有对应的助手或克隆数据。');
    }
    const actual = sections.filter((section) => {
      if (section === 'layout') return files.some(({ path }) => path === 'settings/client.json');
      if (section === 'drafts')
        return files.some(
          ({ path, data }) =>
            path.endsWith('/client-state.json') &&
            Object.keys((JSON.parse(data.toString('utf8')) as { drafts: object }).drafts).length >
              0,
        );
      if (section === 'assistant' || section === 'clones')
        return files.some(({ path }) => backupAgentDataKind(path) === section);
      return true;
    });
    for (const section of sections)
      if (!actual.includes(section) && section !== 'assistant' && section !== 'clones')
        warnings.push(
          section === 'layout' ? '当前设备没有可备份的布局调整。' : '所选账号没有已保存的草稿。',
        );
    const archive = buildWeqBackup(files, undefined, actual);
    const bundle = readWeqBackup(archive);
    validateWeqBackupData(bundle);
    const summary = summarizeWeqBackup(bundle);
    return {
      archive,
      summary: { ...summary, warnings: [...new Set([...summary.warnings, ...warnings])] },
    };
  }

  inspect(archive: Buffer, name: string) {
    this.upload = null;
    return this.inspectOwned(Buffer.from(archive), name);
  }

  private inspectOwned(archive: Buffer, name: string) {
    this.source = null;
    this.preview = null;
    const bundle = readWeqBackup(archive);
    this.source = { id: randomUUID(), archive, name };
    return { id: this.source.id, name, summary: summarizeWeqBackup(bundle) };
  }

  prepare(sourceId: string, choice: WeqRestoreChoice) {
    if (!this.source || this.source.id !== sourceId)
      throw new Error('备份预览已经失效，请重新选择文件');
    const result = previewWeqBackupRestore(
      this.root,
      this.config.cacheBaseDir(),
      this.source.archive,
      choice,
    );
    this.preview = { id: randomUUID(), sourceId, choice: structuredClone(choice) };
    return { id: this.preview.id, ...result };
  }

  stage(previewId: string) {
    if (
      !this.source ||
      !this.preview ||
      this.preview.id !== previewId ||
      this.preview.sourceId !== this.source.id
    )
      throw new Error('恢复确认已经失效，请重新预览');
    const result = stageWeqBackupRestore(this.root, this.source.archive, this.preview.choice);
    this.source = null;
    this.preview = null;
    return result;
  }

  dispose(sourceId: string): void {
    if (this.upload?.id === sourceId) this.upload = null;
    if (this.source?.id === sourceId) {
      this.source = null;
      this.preview = null;
    }
  }
  beginUpload(name: string, bytes: number): string {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > WEQ_BACKUP_LIMITS.maxArchiveBytes ||
      !name ||
      name.length > 512
    )
      throw new Error('备份上传大小或名称无效');
    this.upload = null;
    this.source = null;
    this.preview = null;
    this.upload = { id: randomUUID(), data: Buffer.alloc(bytes), received: 0, name };
    return this.upload.id;
  }
  uploadChunk(id: string, offset: number, encoded: string): number {
    const upload = this.upload;
    if (!upload || upload.id !== id) throw new Error('备份上传已失效');
    if (
      encoded.length > 87384 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
    )
      throw new Error('备份上传分片无效');
    const bytes = Buffer.from(encoded, 'base64');
    if (
      !bytes.length ||
      bytes.length > 65536 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset + bytes.length > upload.data.length
    )
      throw new Error('备份上传分片越界');
    if (
      offset < upload.received &&
      offset + bytes.length <= upload.received &&
      upload.data.subarray(offset, offset + bytes.length).equals(bytes)
    )
      return upload.received;
    if (offset !== upload.received) throw new Error('备份上传分片顺序不一致');
    bytes.copy(upload.data, offset);
    upload.received += bytes.length;
    return upload.received;
  }
  finishUpload(id: string) {
    const upload = this.upload;
    if (!upload || upload.id !== id || upload.received !== upload.data.length)
      throw new Error('备份上传尚未完成或已失效');
    this.upload = null;
    return this.inspectOwned(upload.data, upload.name);
  }
  rememberExport(path: string): string {
    this.exported = { id: randomUUID(), path };
    return this.exported.id;
  }
  exportPath(id: string): string {
    if (this.exported?.id !== id) throw new Error('导出记录已失效，已保存的文件不受影响');
    return this.exported.path;
  }
  cancel(): void {
    cancelWeqBackupRestore(this.root, this.config.cacheBaseDir());
  }

  defaultsInfo() {
    const settings = this.config.getSettings();
    const api = snapshotWeqApiSettings(settings);
    return {
      hasApi:
        api.agentLab.providers.length > 0 ||
        api.agentLab.defaultModel !== null ||
        api.agentLab.defaultVisionModel !== null ||
        api.agentLab.defaultEmbeddingModel !== null ||
        api.agentLab.defaultContextWindowTokens !==
          DEFAULT_APP_SETTINGS.agentLab.defaultContextWindowTokens ||
        api.agentLab.defaultMaxOutputTokens !==
          DEFAULT_APP_SETTINGS.agentLab.defaultMaxOutputTokens ||
        api.ttsProviders.length > 0 ||
        api.mcp.enabled ||
        Boolean(api.mcp.token) ||
        api.mcp.port !== DEFAULT_APP_SETTINGS.mcp.port ||
        JSON.stringify(api.oneBotByUin) !== JSON.stringify(DEFAULT_APP_SETTINGS.oneBotByUin) ||
        api.externalRkey.servers.length > 0 ||
        api.ssePush.servers.length > 0 ||
        Boolean(api.sharedAssistant?.mcpServers?.trim()),
      paths: weqDefaultsPaths(this.config.read()),
    };
  }

  stageDefaults(clientId?: string, defaults: WeqDefaultsChoice = { groups: [] }) {
    const status = weqBackupRestoreStatus(this.root);
    if (
      status.pending &&
      status.result?.id === status.pending.id &&
      status.result.status === 'failed' &&
      !status.result.needsRecovery
    )
      cancelWeqBackupRestore(this.root, this.config.cacheBaseDir());
    const result = stageWeqBackupRestore(
      this.root,
      buildWeqBackup([
        {
          path: 'settings/app.json',
          data: Buffer.from(JSON.stringify(snapshotWeqSettings(DEFAULT_APP_SETTINGS))),
        },
        { path: 'settings/client.json', data: Buffer.from('{}') },
        {
          path: 'settings/shared.json',
          data: Buffer.from(
            JSON.stringify({
              revision: 0,
              values: Object.fromEntries(
                Object.entries(preferenceDefaults).filter(
                  ([key]) => !Object.hasOwn(DEFAULT_APP_SETTINGS, key),
                ),
              ),
              records: {},
              drafts: {},
            }),
          ),
        },
        { path: 'settings/export-presets.json', data: Buffer.from('{}') },
      ]),
      {
        parts: ['settings'],
        conflict: 'overwrite',
        keepLocalPaths: false,
        defaults,
        ...(clientId ? { clientId } : {}),
      },
    );
    this.source = null;
    this.preview = null;
    this.upload = null;
    return result;
  }
}
