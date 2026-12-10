import { withQqFileWrite } from '@weq/db';
/**
 * 维护与诊断工具 router — 设置页中各工具入口的后端。
 *
 *   - `overview`   遍历 login.db 的全部历史账号，逐个解析数据库目录
 *                  (`nt_msg.db`) 与在线状态（pid 反查），供密钥扫描面板
 *                  点亮/置灰账号卡片。
 *   - `scanKey`    对单个账号做零注入内存扫描（nt_helper 的
 *                  `scanKeyFromDatabase`），以该账号自己的 `nt_msg.db`
 *                  作为候选密钥的验证过滤。
 *   - `pickDatabase` / `peekDatabaseHeader` / `fetchOtherDeviceKey`
 *                  「其它设备密钥」：选一个其它设备导出的 `nt_msg.db`，
 *                  先展示其头部 hexdump（高亮发包用的 db_salt），再按
 *                  bootstrap 的实例取密钥流程（唯一区别：不注入，直接向
 *                  在线 QQ 发 OIDB 0xCDE_2）要密钥。
 *
 * 平台差异（win32 / linux）由 `platform.resolveQqPid` 封装：
 *   - win32: Restart Manager 句柄枚举
 *   - linux: /proc fcntl 写锁持有者 + uid 哈希目录解析
 *
 * 在线判定以 db 锁探测为准：探测成功但没有 QQ 持有者 = 离线；只有在探测
 * 本身报错（如无权限、会话隔离）或找不到数据库文件时才回退端口扫描，所以
 * 离线账号列表可以秒出，不会被逐进程端口探测拖慢。
 */

import { z } from 'zod/v3';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { connectLongTermAuthorization } from '../../authorization/client';
import { open as openFile, writeFile } from 'node:fs/promises';
import { observable } from '@trpc/server/observable';
import type { KeyScanProgress, KeyScanResult } from '@weq/native';
import { rvNodesToJson, tryDecodeAuto } from '@weq/codec/raw';
import {
  fetchOtherDeviceDatabaseKey,
  getHost,
  LoginAccountToolService,
  loginDbPaths,
  resolveLoginAccountDir,
} from '@weq/service';
import {
  getAppContext,
  rememberAccountUid,
  requireBootstrap,
  requirePlatform,
} from '../../context/app_context';
import { fullModeAllowed } from '../../context/full_mode';
import { procedure, router } from '../trpc';
import { ensureUidForUin } from './bootstrap';
import type { CaptureBatchWire, CaptureStatsWire } from '../../capture_protocol';
import {
  probeCaptureBackend,
  resolveAccountRows,
  resolveOnlineInstances,
  startAccountCapture,
  stopAccountCapture,
  takeAccountFrames,
  type AccountCaptureRow,
} from '../../capture_session';

// 退出时清理提权抓包子进程 —— 保持旧出口名不变（main/index.ts 依赖它）。
export { disposeElevatedCaptures } from '../../capture_session';
import { scanKeyElevated } from '../../key_scan_elevation';
import { isPermissionError } from '../../attach_elevation';

/** 展示给用户的数据库头部字节数：≥192 字节，取 16 的倍数整行展示。 */
const HEADER_READ_BYTES = 192;
/** nt_helper 发包前从数据库头提取的 db_salt 所在字节区间（含头不含尾）。 */
const DB_SALT_START = 0x2f;
const DB_SALT_END = 0xaf;

/** 抓包后端可用性（Windows 缺 Npcap 时用于引导安装）。 */
export interface CaptureSupportWire {
  available: boolean;
  backend: string;
  elevated: boolean;
  hint: string;
  platform: string;
  longTermAuthorized?: boolean;
}

/** 导出抓包结果时落盘的文件格式。 */
const CAPTURE_EXPORT_FORMATS = ['json', 'jsonl'] as const;

/**
 * 渲染层提交的一帧导出数据 —— 就是抓包线上协议的 hex 形态（`CaptureFrameWire`）。
 * 主进程拿到后用 `@weq/codec/raw` 自己把 `bodyHex` 解析成 `{tag: value}` 树，渲染层
 * 不必再复制一份解析结果过来。
 */
const captureExportFrameSchema = z.object({
  cursor: z.number(),
  ts: z.number(),
  direction: z.enum(['c2s', 's2c']),
  proto: z.number(),
  encryptType: z.number(),
  seq: z.number(),
  cmd: z.string().nullable(),
  rawHex: z.string(),
  plainHex: z.string(),
  bodyHex: z.string(),
});

/** 导出结果：`saved=false` 且 `canceled=true` 表示用户在保存框里点了取消。 */
export interface CaptureExportResult {
  saved: boolean;
  canceled?: boolean;
  /** 桌面端 = 落盘路径；Web 端 = `/_download/<id>` 下载地址。 */
  path?: string;
  downloadId?: string | null;
  /** 本次导出的字节数。 */
  bytes?: number;
  /** 导出的帧数。 */
  frames?: number;
  error?: string;
}

/** 一个账号在密钥扫描面板里的状态行（与抓包会话共用同一份账号行结构）。 */
export type WonderfulToolAccountWire = AccountCaptureRow;

/** 密钥扫描进度事件（订阅用；带上 uin 好让面板过滤出自己那次扫描）。 */
export interface WonderfulToolScanProgressWire extends KeyScanProgress {
  uin: string;
}

/**
 * 密钥扫描进度总线。扫描在 `scanKey` 里同步跑（长任务），进度通过
 * `onKeyScanProgress` 订阅推给渲染进程 —— 与 `db_repair` / `update` 同一套
 * EventEmitter→observable 桥接方式。
 */
const scanProgressBus = new EventEmitter();

/** 把实例取密钥的失败原因转成用户可读文案（OIDB 1006 = 无权获取）。 */
function humanizeKeyFetchError(error: string): string {
  if (error.includes('1006')) {
    return `无权获取该数据库的密钥：${error}`;
  }
  return error;
}

/** 用 `@weq/codec/raw` 把正文按「去长度前缀 → protobuf → JCE」解析成 JSON 树。 */
function decodeCaptureBody(bytes: Uint8Array): {
  kind: 'protobuf' | 'jce';
  json: ReturnType<typeof rvNodesToJson>;
} | null {
  const hit = tryDecodeAuto(bytes);
  return hit ? { kind: hit.kind, json: rvNodesToJson(hit.nodes) } : null;
}

/** 加密类型文案（native：0 = 不加密，1 = d2key，2 = 全零 key）。 */
function captureEncryptLabel(type: number): string {
  if (type === 0) return 'plain';
  if (type === 1) return 'd2key';
  if (type === 2) return 'zero-key';
  return `#${type}`;
}

/** `20261008-153012` 形态的时间戳，用于默认文件名（避免非法字符）。 */
function captureFileStamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(
    d.getMinutes(),
  )}${p(d.getSeconds())}`;
}

/** 默认文件名主体：把账号 / 网卡里的路径分隔符与控制字符换成下划线。 */
function safeCaptureName(raw: string, fallback: string): string {
  const cleaned = (raw || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  return cleaned || fallback;
}

export const wonderfulToolsRouter = router({
  exportAccountEnv: procedure.mutation(async () => {
    const account = getAppContext().account;
    if (!account) throw new Error('请先打开账号。');
    const value = (text: string) => {
      if (
        /[\r\n]/.test(text) ||
        (text.includes("'") && (text.includes('"') || /\\[nr]/.test(text)))
      )
        throw new Error('账号路径包含无法写入 .env 的字符。');
      const quote = text.includes("'") ? '"' : "'";
      return `${quote}${text}${quote}`;
    };
    const content = [
      '# 当前账号的本地测试配置，包含数据库密钥，请妥善保管。',
      `WEQ_TEST_QQ_ROOT=${value(dirname(dirname(account.msgDbPath)))}`,
      `WEQ_TEST_DB_PATH=${value(account.msgDbPath)}`,
      `WEQ_TEST_DB_KEY=${value(account.context.dbKey)}`,
      `WEQ_TEST_UIN=${value(account.context.uin)}`,
      `WEQ_TEST_UID=${value(account.selfUid)}`,
      '',
    ].join('\n');
    const target = await getHost().pickSaveTarget({
      locationKey: 'account-env',
      defaultName: '.env',
      extension: 'env',
    });
    if (!target) return { saved: false as const };
    if (getAppContext().account !== account) throw new Error('账号或数据源已切换，请重新导出。');
    await withQqFileWrite(target.path, () => writeFile(target.path, content, { mode: 0o600 }));
    return { saved: true as const, path: target.path, downloadId: target.downloadId };
  }),
  /**
   * 列出全部历史账号 + 各自的在线状态。逐个账号容错：单个账号探测失败
   * 不会拖垮整个列表。
   */
  overview: procedure.query(async (): Promise<WonderfulToolAccountWire[]> => {
    const boot = requireBootstrap();
    const platform = requirePlatform();
    return resolveAccountRows(boot, platform);
  }),

  /**
   * 对单个账号做零注入密钥扫描。离线（反查不到 pid）或数据库目录缺失时
   * 直接返回失败原因，不发起扫描。
   */
  scanKey: procedure.input(z.object({ uin: z.string().min(1) })).query(async ({ input }) => {
    const boot = requireBootstrap();
    const platform = requirePlatform();
    await ensureUidForUin(boot, input.uin);

    let dbPath: string | null = null;
    try {
      dbPath = platform.ntMsgDbPath(input.uin);
    } catch {
      dbPath = null;
    }
    if (!dbPath) {
      return {
        success: false,
        key: undefined,
        error: `未找到账号 ${input.uin} 的数据库目录（nt_msg.db）`,
      };
    }

    let pid: number | null = null;
    try {
      pid = platform.resolveQqPid(input.uin);
    } catch {
      pid = null;
    }
    if (pid === null) {
      return {
        success: false,
        key: undefined,
        error: `账号 ${input.uin} 当前离线，无法扫描其进程内存中的密钥`,
      };
    }

    // 下面几个闭包里要用的、已经过非空校验的值（闭包不保留 let 的收窄结果）。
    const dbFile = dbPath;
    const qqPid = pid;
    const nt = platform.native.ntHelper;
    const emit = (progress: KeyScanProgress): void => {
      scanProgressBus.emit('progress', {
        uin: input.uin,
        ...progress,
      } satisfies WonderfulToolScanProgressWire);
    };
    // 新产物：扫描时持续推两阶段进度（锚点 → 回退全内存）。老产物没有这个方法，
    // 退回无进度的扫描 —— 面板那边会显示成不确定进度。
    const scanWithProgress = nt.scanKeyFromDatabaseWithProgress?.bind(nt);
    const runInProcess = (): Promise<KeyScanResult> =>
      scanWithProgress
        ? scanWithProgress(dbFile, qqPid, (error, progress) => {
            if (error) return; // 单次投递失败不影响扫描本身
            emit(progress);
          })
        : nt.scanKeyFromDatabase(dbFile, qqPid);

    let result: KeyScanResult;
    try {
      result = await runInProcess();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const failed = { success: false, key: undefined, error: failure.message };
      if (!isPermissionError(failure)) return failed;
      result = failed;
    }
    if (result.success) return { ...result, pid };

    // unix 上读别的进程内存（Linux `process_vm_readv` / macOS `task_for_pid`）基本都要
    // root：普通用户跑的内存扫描多半「读不到 / 没候选」而失败。这时像 attach / 抓包
    // 一样弹密码框，起一个 root 子进程重扫一遍。已 root 或非 unix 平台直接返回。
    const isUnix = process.platform === 'linux' || process.platform === 'darwin';
    if (!isUnix || process.geteuid?.() === 0) return { ...result, pid };

    try {
      const elevated = await scanKeyElevated({
        dbPath: dbFile,
        pid: qqPid,
        runInProcess,
        onProgress: emit,
      });
      return { ...elevated, pid };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const base = result.error ?? '内存扫描未成功';
      return { success: false, key: undefined, pid, error: `${base}；提权重试未完成：${message}` };
    }
  }),

  /**
   * 密钥扫描进度流。`scanKey` 是长任务（强力模式回退扫全内存时更久），面板在
   * 扫描期间挂上它，按 `uin` 过滤自己那次；事后解绑。
   */
  onKeyScanProgress: procedure.subscription(() => {
    return observable<WonderfulToolScanProgressWire>((emit) => {
      const handler = (progress: WonderfulToolScanProgressWire): void => emit.next(progress);
      scanProgressBus.on('progress', handler);
      return () => {
        scanProgressBus.off('progress', handler);
      };
    });
  }),

  /**
   * 让用户挑一个其它设备导出的 `nt_msg.db`。取消时返回 null。
   */
  pickDatabase: procedure.mutation(async (): Promise<string | null> => {
    return getHost().pickFile({ title: '选择其它设备的 nt_msg.db', extensions: ['db'] });
  }),

  /**
   * 读取数据库头部字节（≥192B，实际读 256B）并提取发包用的 db_salt
   * （文件偏移 0x2f..0xaf，与 nt_helper `request_decrypt_key` 一致）。
   */
  peekDatabaseHeader: procedure.input(z.object({ dbPath: z.string().min(1) })).query(
    async ({
      input,
    }): Promise<
      | {
          ok: true;
          /** 头部字节小写 hex，长度 = byteLength * 2。 */
          hex: string;
          /** 实际读到的字节数（文件不足时小于 HEADER_READ_BYTES）。 */
          byteLength: number;
          /** 发包时用的 db_salt 文本（128 个 ASCII hex 字符）。 */
          dbSalt: string;
          /** db_salt 是否为 128 位合法 hex。 */
          saltValid: boolean;
          saltStart: number;
          saltEnd: number;
        }
      | { ok: false; error: string }
    > => {
      if (!existsSync(input.dbPath)) {
        return { ok: false, error: `未找到数据库文件：${input.dbPath}` };
      }
      try {
        const handle = await openFile(input.dbPath, 'r');
        try {
          const buf = Buffer.alloc(HEADER_READ_BYTES);
          const { bytesRead } = await handle.read(buf, 0, HEADER_READ_BYTES, 0);
          const bytes = buf.subarray(0, bytesRead);
          const saltBytes = bytes.subarray(DB_SALT_START, DB_SALT_END);
          const dbSalt = saltBytes.toString('utf8');
          return {
            ok: true,
            hex: bytes.toString('hex'),
            byteLength: bytes.length,
            dbSalt,
            saltValid: /^[0-9a-fA-F]{128}$/.test(dbSalt),
            saltStart: DB_SALT_START,
            saltEnd: Math.min(DB_SALT_END, bytes.length),
          };
        } finally {
          await handle.close();
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  ),

  // ── ntqq 抓包 ─────────────────────────────────────────────────────────

  /**
   * 抓包后端可用性（Windows 上缺 Npcap 时前端弹窗引导安装）。
   *
   * 走 `probeCaptureBackend()` 而不是直接调 native —— 老产物里没有
   * `probeCaptureSupport` 时也返回一条带引导的「不可用」，别把 TypeError 抛给界面。
   */
  captureSupport: procedure.query(async (): Promise<CaptureSupportWire> => {
    const connection = await connectLongTermAuthorization();
    const longTermAuthorized = connection !== null;
    connection?.close();
    return { ...probeCaptureBackend(), platform: process.platform, longTermAuthorized };
  }),

  /**
   * 开始抓包：先给该账号登记 SSO 会话物料（拿 d2key），再 armed 网卡会话。
   * 失败原因（未提权 / 缺 Npcap / 账号离线）原样抛出，前端展示。
   */
  captureStart: procedure
    .input(
      z.object({
        uin: z.string().min(1),
        iface: z.string().optional(),
        port: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const handle = await startAccountCapture(input.uin, {
        iface: input.iface,
        port: input.port,
      });
      return {
        ...handle.session,
        pid: handle.pid,
        elevated: handle.elevated,
        hasD2Key: handle.hasD2Key,
        sessionId: handle.sessionId,
      };
    }),

  /**
   * 拉取新增帧（长轮询）：`waitMs` 内一直收集，到窗口结束一次性取回。
   * 前端把上一次返回的 `nextCursor` 原样传回即可续取。
   */
  capturePoll: procedure
    .input(
      z.object({
        pid: z.number().int().positive(),
        sessionId: z.string().min(1).max(128).optional(),
        cursor: z.number().int().nonnegative().optional(),
        waitMs: z.number().int().min(0).max(10_000).optional(),
      }),
    )
    .query(async ({ input }): Promise<CaptureBatchWire> => {
      return await takeAccountFrames(input.pid, {
        cursor: input.cursor,
        waitMs: input.waitMs ?? 1200,
        sessionId: input.sessionId,
      });
    }),

  /** 停止抓包并释放网卡会话。会话已不存在时返回 null（前端幂等停止）。 */
  captureStop: procedure
    .input(
      z.object({
        pid: z.number().int().positive(),
        sessionId: z.string().min(1).max(128).optional(),
      }),
    )
    .mutation(async ({ input }): Promise<CaptureStatsWire | null> => {
      return await stopAccountCapture(input.pid, input.sessionId);
    }),

  /**
   * 把当前抓到的帧导出成文件（桌面端弹保存框落盘；Web 端写进导出目录并回带
   * 下载地址）。`frames` 由渲染层把当前列表（或过滤后可见的列表）原样递过来，
   * 主进程按与面板一致的 protobuf / JCE 解析口径补上 `decoded` 树再序列化。
   *
   * 格式：
   *   - `json`  —— 一份自包含的文档（meta + frames），适合直接看 / 发给别人；
   *   - `jsonl` —— 每行一帧，方便用 jq / grep 流式筛。
   */
  captureExport: procedure
    .input(
      z.object({
        /** 建议文件名主体（不含扩展名），如 `capture_14000_20261008-153012`。 */
        name: z.string().min(1).max(120).optional(),
        /** 账号 / 环境说明，只写进 meta，不参与解析。 */
        uin: z.string().max(64).optional(),
        iface: z.string().max(120).optional(),
        port: z.string().max(120).optional(),
        format: z.enum(CAPTURE_EXPORT_FORMATS).default('json'),
        frames: z.array(captureExportFrameSchema).max(20_000),
      }),
    )
    .mutation(async ({ input }): Promise<CaptureExportResult> => {
      if (input.frames.length === 0) {
        return { saved: false, error: '没有可导出的帧' };
      }

      const frames = input.frames.map((f) => {
        // 与面板「解密数据」栏一致：优先正文，退回完整明文。
        const payloadHex = f.bodyHex || f.plainHex;
        const payload = payloadHex ? Buffer.from(payloadHex, 'hex') : new Uint8Array(0);
        const decoded = decodeCaptureBody(payload);
        return {
          cursor: f.cursor,
          time: new Date(f.ts).toISOString(),
          ts: f.ts,
          direction: f.direction,
          directionLabel: f.direction === 'c2s' ? '客户端 → 服务端' : '服务端 → 客户端',
          proto: f.proto,
          encryptType: f.encryptType,
          encrypt: captureEncryptLabel(f.encryptType),
          seq: f.seq,
          cmd: f.cmd,
          rawBytes: Math.floor(f.rawHex.length / 2),
          plainBytes: Math.floor(f.plainHex.length / 2),
          bodyBytes: Math.floor(f.bodyHex.length / 2),
          /** 解析结果：`{kind, json}`；解不开 / 无正文时为 null。 */
          decoded: decoded ? { kind: decoded.kind, json: decoded.json } : null,
          /** 原始 / 解密 / 正文的十六进制，便于二次分析。 */
          rawHex: f.rawHex,
          plainHex: f.plainHex,
          bodyHex: f.bodyHex,
        };
      });

      const meta = {
        tool: 'weq-wonderful-tools-capture',
        version: 1,
        exportedAt: new Date().toISOString(),
        uin: input.uin ?? null,
        iface: input.iface ?? null,
        port: input.port ?? null,
        frameCount: frames.length,
      };

      let bytes: Buffer;
      if (input.format === 'jsonl') {
        const lines = frames.map((f) => JSON.stringify(f));
        bytes = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      } else {
        bytes = Buffer.from(JSON.stringify({ meta, frames }, null, 2), 'utf8');
      }

      const defaultName = `${safeCaptureName(
        input.name ?? '',
        `capture_${captureFileStamp()}`,
      )}.${input.format}`;

      try {
        const target = await getHost().pickSaveTarget({
          locationKey: 'capture',
          defaultName,
          extension: input.format,
        });
        if (!target) return { saved: false, canceled: true };
        await withQqFileWrite(target.path, () => writeFile(target.path, bytes));
        return {
          saved: true,
          path: target.path,
          downloadId: target.downloadId,
          bytes: bytes.length,
          frames: frames.length,
        };
      } catch (error) {
        return {
          saved: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),

  /**
   * 「其它设备密钥」：按 bootstrap 的实例取密钥流程，但跳过注入，
   * 直接向在线 QQ 发 OIDB 0xCDE_2。db_salt 由 TS 侧从 dbPath 头部自行
   * 提取并发包；这里逐个尝试在线实例，第一个成功即返回。
   */
  fetchOtherDeviceKey: procedure
    .input(z.object({ dbPath: z.string().min(1) }))
    .mutation(
      async ({
        input,
      }): Promise<
        { success: true; key: string; pid: number } | { success: false; error: string }
      > => {
        const boot = requireBootstrap();
        const platform = requirePlatform();
        if (!existsSync(input.dbPath)) {
          return { success: false, error: `未找到数据库文件：${input.dbPath}` };
        }
        if (!fullModeAllowed(getAppContext())) {
          return {
            success: false,
            error: '已开启完全离线模式（自动读取 QQ 内存 已关闭），无法向在线 QQ 请求密钥。',
          };
        }
        const result = await fetchOtherDeviceDatabaseKey(
          platform,
          boot.userConfig.listAccountConfigs(),
          boot.attachHook,
          input.dbPath,
          {
            enabled: true,
            resolveOnline: () => resolveOnlineInstances(boot, platform),
          },
        );
        return result.success
          ? { success: true, key: result.key, pid: result.pid }
          : { success: false, error: humanizeKeyFetchError(result.error) };
      },
    ),

  // ── QQ 登录账号管理 ──────────────────────────────────────────────────

  /**
   * 「QQ 登录账号管理」页的数据：login.db 里的全部历史账号（含「有 a1 = 快速登录」
   * 标记）、本机设备 guid、以及**当前 QQ 实例数**。
   *
   * 实例数是整页的闸门：所有写操作（删账号 / 移除快登 / 换 guid）都要求它等于 0
   * —— 这些文件由 QQ 自己维护，在线时改会被它覆盖回去。用 QQ 自己记的
   * `launcherCounts` 探测（`probeOnline`），不数进程。
   */
  loginAccountsOverview: procedure.query(async () => {
    const boot = requireBootstrap();
    const platform = requirePlatform();
    const tool = makeLoginAccountTool();
    const [accounts, online] = await Promise.all([
      tool.list(),
      Promise.resolve(boot.globalConfig.probeOnline()),
    ]);
    return {
      accounts,
      guid: tool.readGuid(),
      qqInstanceCount: online.count,
      canWrite: online.count === 0,
      dataRoot: platform.qqDataRoot(),
      supported: typeof platform.native.ntHelper.writeDeviceGuid === 'function',
    };
  }),

  /**
   * 移除快登：清掉该账号缓存的 a1（`login.db [1004]`）。
   *
   * 只回写操作结论 —— 界面拿到结果后会自己重新拉一次 overview（那里同时还要
   * 重探实例数），这里再列一遍数据库就是白解密一遍。
   */
  loginAccountRemoveA1: procedure
    .input(z.object({ uin: z.string().min(1) }))
    .mutation(async ({ input }) => {
      assertNoQqRunning();
      return makeLoginAccountTool().removeQuickLogin(input.uin);
    }),

  /** 真删账号：把该行从 login.db 删掉（账号目录 / 聊天记录不动）。 */
  loginAccountDelete: procedure
    .input(z.object({ uin: z.string().min(1) }))
    .mutation(async ({ input }) => {
      assertNoQqRunning();
      return makeLoginAccountTool().deleteAccount(input.uin);
    }),

  /**
   * 随机更换设备 guid（让本机在服务端眼里变成新设备）。
   *
   * 换完顺带把 WeQ 账号配置里那份 guid / a1 payload 同步（`sync` 钩子），否则
   * 我们自己发包时会拿旧 guid 冒充新设备。
   */
  loginAccountRotateGuid: procedure.mutation(async () => {
    assertNoQqRunning();
    return { guid: await makeLoginAccountTool().rotateGuid() };
  }),
});

/**
 * 写操作的前置闸门：有 QQ 在跑就直接拒绝。
 *
 * 这不是保守 —— `login.db` 与 `msf` 下的设备标识文件都是 QQ 常驻读写并缓存在
 * 内存里的，在线时改完会被它覆盖（Windows 的硬件回退还会立刻重写自己的缓存），
 * 用户看到的是"点了没反应"。与其做一个静默失效的按钮，不如明确要求先退出 QQ。
 */
function assertNoQqRunning(): void {
  const probe = requireBootstrap().globalConfig.probeOnline();
  if (probe.count === null)
    throw new Error(
      '暂时无法确认 QQ 是否已退出，请恢复 QQ 数据读取权限并重新检查后再修改登录数据。',
    );
  if (probe.count > 0) {
    throw new Error(
      `检测到本机有 ${probe.count} 个 QQ 实例在运行，修改登录数据会被 QQ 覆盖。请先完全退出 QQ 再试。`,
    );
  }
}

/** 组装「QQ 登录账号管理」用的服务（每次现取配置，避免持有过期路径）。 */
function makeLoginAccountTool(): LoginAccountToolService {
  const boot = requireBootstrap();
  const platform = requirePlatform();
  return new LoginAccountToolService({
    nt: platform.native.ntHelper,
    loginDbPaths: loginDbPaths(platform),
    dataRoot: platform.qqDataRoot(),
    // 数据目录名在 linux / macOS 上由 login.db 里的 uid 派生 —— 这个号可能
    // 还没在 WeQ 里打开过（uin→uid 的配置没落盘），所以把 uid 一起给它现算。
    accountDir: (uin, uid) => {
      const dir = resolveLoginAccountDir(platform, uin, uid);
      if (dir && uid) rememberAccountUid(uin, uid);
      return dir;
    },
    sync: {
      // guid 变了：WeQ 每个账号配置里都存着一份（发包身份用），必须跟着换，
      // 同时作废按旧 guid 解出来的 A1 payload 缓存。账号服务的记录是每次都从
      // 磁盘现读的，所以写完文件它下一次读就是新值。
      onGuidRotated: (guid) => boot.userConfig.rotateAccountGuids(guid),
      // 某账号的 a1 被清掉：WeQ 缓存的那份 payload 同步作废，否则下次快登会拿
      // 一个 QQ 那边已经不认的凭据去换票据。
      onA1Removed: (uin) => boot.userConfig.clearAccountA1Payload(uin),
      // 真删账号：WeQ 自己那份账号配置也清掉 —— login.db 已经不认识它了，留着
      // 只会让人在账号列表里点进去打开一个 QQ 都没有的号。**只删配置**，
      // 聊天记录 / 数据目录一律不动。
      onAccountRemoved: (uin) => {
        for (const cfg of boot.userConfig.listAccountConfigs()) {
          if (cfg.uin === uin) boot.userConfig.deleteAccountConfig(cfg.configId);
        }
      },
    },
  });
}

export type WonderfulToolsRouter = typeof wonderfulToolsRouter;
