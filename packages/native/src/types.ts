/**
 * Public type surface of the `@weq/native` package.
 *
 * Mirrors `Qrypt-Native/nt_helper/src/lib.rs` (DB / detect / send-recv /
 * wtlogin).
 *
 * The actual .node files live under `<repo>/native/<platform>/<arch>/` and
 * are loaded by `loader.ts`. Nothing in this file does I/O — it's purely
 * type-level + a few runtime tag enums.
 */

// ---------- SQL value plumbing (mirrors database/value.rs) ---------------

/**
 * One cell value that crosses the napi boundary.
 *   INTEGER → bigint (i64 precision)
 *   REAL    → number
 *   TEXT    → string
 *   BLOB    → Uint8Array (Node Buffer also accepted on encode)
 *   NULL    → null
 */
export type SqlValue = null | bigint | number | string | Uint8Array;
export type SqlRow = SqlValue[];

// ---------- Init / health ------------------------------------------------

/** Mirrors `InitStatus` in lib.rs. */
export enum InitStatus {
  Success = 0,
  Expired = -1,
  Damaged = -200,
  Tampered = -201,
  UnknownError = 99,
}

/**
 * Build time / validity window reported by the binary itself. Mirrors
 * `BuildInfo` in `nt_helper/src/lib.rs`.
 *
 * `expireTime` is `buildTime + validitySecs`. Local dev builds (no
 * `BUILD_TIMESTAMP`) report `null` for both times and `isDev: true`.
 */
export interface NativeBuildInfo {
  /**
   * Unix seconds baked in at compile time. **Absent** (undefined) for dev builds —
   * napi renders Rust's `Option<i64>` as an optional field, not `null`.
   */
  buildTime?: number;
  /** Unix seconds at which the build stops being valid; absent for dev builds. */
  expireTime?: number;
  /** Length of the validity window in seconds. */
  validitySecs: number;
  /** True for local dev builds (no expiry check). */
  isDev: boolean;
  /**
   * 权限助手接口版本。WeQ 用它与已安装的长期授权助手比对；缺失说明是还没带
   * 接口版本的旧 `.node`。
   */
  authorizationInterface?: number;
}

// ---------- QQ process / login detection ---------------------------------

/**
 * Login account row decrypted from `login.db`. Mirrors `LoginAccount` in
 * `Qrypt-Native/nt_helper/src/detect/login_db.rs` (napi-rs converts the
 * Rust snake_case fields to camelCase).
 */
export interface LoginAccount {
  /** QQ number (account uin). */
  uin: string;
  /** Long uid used as a routing handle inside the protocol. */
  uid: string;
  /** Absolute URL of the cached avatar (CDN, may 404 if old). */
  avatarUrl: string;
  /** Display name set on the account. */
  userName: string;
  /** A1 cred token (empty if not cached). */
  a1Key: string;
  /** Unix seconds. 0 if never seen. */
  lastLoginAt: number;
  /**
   * `[1004]` 里那段 A1 payload 用设备 guid 解密后的内层 TGTGT 结构（hex）。
   * 缺失 = 该行没有 A1，或 guid 取不到 / 解密失败（失败不阻断其它字段）。
   */
  a1Payload?: string;
  /**
   * 解密 A1 时顺带算出的设备 guid（32 位小写 hex）。`undefined` = 该数据根下
   * 没有可用的 guid 来源。
   */
  guid?: string;
}

/**
 * One process holding an account's database open / locked. Mirrors
 * `DbLockHolder` in `Qrypt-Native/nt_helper/src/detect/db_lock.rs`.
 */
export interface DbLockHolder {
  pid: number;
  /** Windows: Restart Manager `strAppName`; Linux: `/proc/<pid>/comm`. Empty when unavailable. */
  name: string;
}

/**
 * Outcome of `probeDbLock`. Mirrors `DbLockProbeResult` in
 * `Qrypt-Native/nt_helper/src/detect/db_lock.rs`.
 */
export interface DbLockProbeResult {
  /** Whether the probe itself ran. false = file missing / API failed — treat as "not locked / unknown". */
  success: boolean;
  msg: string;
  /** True when at least one process holds the file (i.e. `holders` is non-empty). */
  locked: boolean;
  holders: DbLockHolder[];
}

/**
 * 一次内存扫描的产出：该会话的 a2 / d2 / d2key。全部是十六进制字符串
 * （a2/d2 为原文 hex，d2key 为 32 位 hex）。任何一项没扫到就是 `undefined`，
 * 不影响其它项。
 *
 * **不含 guid**：guid 与登录无关（它是设备标识），另走 `readDeviceGuid`
 * 从 QQ 数据根路径离线计算/读取。
 */
export interface SessionMaterial {
  a2?: string;
  d2?: string;
  d2Key?: string;
  /**
   * `SecToken`（12 字符 base64 **原文**，不是 hex）。与 a2/d2/d2key 同批从 QQ
   * 进程内存里扫出——它同样只存在于登录后的会话里，签名时填进
   * `SsoSecureInfo.sec_token`。扫不到就是 `undefined`。
   */
  secToken?: string;
  /**
   * `SecToken` 的过期时间（Unix 秒）。只有 Linux 从会话物料表里读得到；
   * 其余来源 / 平台没有这一项，调用方应退回固定间隔重扫。
   */
  secTokenExpire?: number;
  /** token 来源，诊断用：`session-map` / `token-field` / `uin` / `proto-identity` / `vote`。 */
  secTokenSource?: string;
}

/** `signPacket` 的返回：三个字段都是大写十六进制（对齐 Lagrange 的 SsoSecureInfo）。 */
export interface SignOutput {
  token: string;
  extra: string;
  sign: string;
}

/** `signerRvas` 的返回：已加载签名器的实际 RVA（见 `warmupSigner`）。 */
export interface SignerRvas {
  /** sign core 的 RVA；定位失败为 undefined。 */
  signCoreRva?: number;
  /** VM 入口的 RVA；没有可用 VM 时缺省（签名走完整签名函数）。 */
  vmRva?: number;
  /** 命中的切片描述，例如 `ELF64 (little-endian, x86-64)`。 */
  describe?: string;
}

/** 签名器自检结果，镜像 `nt_helper` 的 `SignCheckReport`。 */
export interface SignCheckReport {
  /** 命中的切片描述，例如 `Mach-O 64 (x86-64)`。 */
  describe: string;
  /** sign_core 的 RVA；定位失败为缺省。 */
  signCoreRva?: number;
  signCoreError?: string;
  signCoreMs: number;
  /** VM 的 RVA；定位失败为缺省。 */
  vmRva?: number;
  /** `linux-vm-entry` / `macos-vm-dispatcher` / `windows-vm-dispatcher`。 */
  vmKind?: string;
  vmError?: string;
  vmMs: number;
  /** 实际签名路径：`vm` 或 `sign-core`；没跑签名时为缺省。 */
  pathUsed?: string;
  /** 每次签名的长度。 */
  signLengths: number[];
  /** 第一次成功签名的十六进制（便于肉眼核对）。 */
  sampleSign?: string;
  failures: number;
  lastError?: string;
}

/**
 * 一场原生 SSO 会话的物料：内存里读到的密钥（{@link SessionMaterial}）加上
 * 离线读出的 guid、账号 uid 与 PC 端的 `subAppId`。
 *
 * 除 `traceParent` 外每一项都会被用到：`traceParent` 只给 `buildSsoPacket` 用
 * （钉死 tag 15 便于逐字节比对抓包），正常发包时每包的 trace 由原生随机生成。
 */
export interface SsoSessionConfig {
  /** 账号 UIN 十进制串。 */
  uin: string;
  /** a2（tgt）原文。 */
  a2: Buffer;
  /** d2 原文。 */
  d2: Buffer;
  /** d2key，必须 16 字节。 */
  d2Key: Buffer;
  /** 设备 guid（32 位小写 hex）。 */
  guid: string;
  /** 账号 uid（`u_...`）。 */
  uid: string;
  /**
   * SSO 的 `subAppId`。**必须等于当前运行 QQ 构建的 appid**
   * （`major.node` 的 `QQAppId/537xxxxxx`，见 {@link resolveAppidFromMajor}）。
   * 用错值服务端会直接回 `-10003 身份验证失败`。别硬编码：QQ 每次更新都会换
   * appid（9.9.35 → 537382819，9.9.36 → 537391628）。
   */
  subAppId: number;
  /** Current QQ client version, e.g. `7.0.1-52892`. */
  clientVersion?: string;
  /**
   * 完整的 QUA（如 `V1_LNX_NQ_3.2.34_53644_GW_B`），由 WeQ 从 `major.node` 扫出后传入。
   *
   * 签名时需要它拼 `SecExtra`（protobuf `{2: QUA}`）——原生侧在 WeQ 进程里
   * 算不出这个值（没有 QQ 的登录会话），也必须避免在签名路径上重新扫 major。
   */
  qua?: string | null;
  /** 覆盖会话常量 `clientConnSeq`；不传 = 取建连时的 unix 秒。 */
  clientConnSeq?: string | null;
  /** 覆盖 tag 15 `traceParent`（仅离线比对用）。 */
  traceParent?: string | null;
  /**
   * `SecToken`（12 字符 base64 **原文**），来自 `scanSessionMaterial`。
   *
   * 签名函数在 WeQ 进程里算出的 token 恒为空（没有 QQ 的登录会话），所以必须
   * 由这里把真值传下去，否则签出来的 `SsoSecureInfo.sec_token` 是空的。
   */
  secToken?: string | null;
}

/** Native images actually mapped by a QQ process, including macOS hot updates. */
export interface QqRuntimeModules {
  wrapperPath: string;
  majorPath: string;
}

/** 一次原生 SSO 组帧请求（{@link NtHelperBinding.buildSsoPacket} 的入参）。 */
export interface SsoPacketRequest {
  /** 会话物料。 */
  session: SsoSessionConfig;
  /** SSO 命令，如 `MessageSvc.PbSendMsg`。 */
  command: string;
  /** 12 = D2Auth（带 a2/guid/保留字段），13 = Simple。 */
  requestType: number;
  /** 0 = 不加密，1 = 用 d2key，2 = 用全零 key。 */
  encryptType: number;
  /** 明文包体。 */
  body: Buffer;
  /** 序号；不传则消费一次全局序号。 */
  sequence?: number | null;
  /** 是否需要签名（决定是否写 reserved tag 24）。 */
  needSign: boolean;
  /**
   * 签名器 VM mode（不传 = 精简签名 3）。只在 `needSign` 为 true、且平台是
   * macOS / Windows 时生效；Linux 的 VM ABI 没有这个参数。
   */
  mode?: number | null;
  /** `wrapper.node` 路径；`needSign` 为 true 时必填。 */
  wrapperPath?: string | null;
}

/**
 * pt_login 本地快速登录端口探测结果。Mirrors `PtLoginPortProbeResult` in
 * `Qrypt-Native/nt_helper/src/detect/port.rs`（napi-rs 自动把 snake_case 转 camelCase）。
 */
export interface PtLoginPortProbeResult {
  /** 探测是否成功（进程监听候选端口且 TCP 可达）。 */
  success: boolean;
  /** 成功 / 失败原因。 */
  msg: string;
  /** 可用端口：奇数 = HTTPS，偶数 = HTTP；失败时为 0。 */
  port: number;
}

/** `ptFetchSkey` 的返回：通过 ptlogin2 本地快速登录拿 skey（无需注入 hook）。 */
export interface PtFetchSkeyResult {
  success: boolean;
  msg: string;
  skey: string;
}

/** `ptFetchPskey` 的返回：通过 ptlogin2 本地快速登录拿指定域 p_skey（无需注入 hook）。 */
export interface PtFetchPskeyResult {
  success: boolean;
  msg: string;
  skey: string;
  pskey: string;
  /** 登录该域时取得的域专用 CookieJar。OIDB 获取不返回 Cookie。 */
  cookie: string;
}

/** clientKey Web 跳转返回的全局 skey 与 QZone 专用 CookieJar。 */
export interface PtFetchWebSkeyResult {
  success: boolean;
  msg: string;
  skey: string;
  cookie: string;
}

/** 通过 OIDB `0x102a_1` 获取的 clientKey。 */
export interface PtClientKeyResult {
  success: boolean;
  msg: string;
  clientKey: string;
  keyIndex: string;
  ttlSeconds: number;
}

/** ptlogin2 免登录跳转地址。 */
export interface PtJumpUrlResult {
  success: boolean;
  msg: string;
  url: string;
  clientKey: string;
  keyIndex: string;
}

/** QQ 邮箱登录会话。 */
export interface PtMailSessionResult {
  success: boolean;
  msg: string;
  sid: string;
  panelPskey: string;
  cookie: string;
  errorKind: string;
}

export interface DatabaseAlgorithms {
  pageHmacAlgorithm: string;
  kdfHmacAlgorithm: string;
}

export interface DatabaseProbeResult {
  success: boolean;
  pageHmacAlgorithm?: string;
  kdfHmacAlgorithm?: string;
}

export interface DatabaseHealthResult {
  /** false 时 healthy 只描述已检查部分。 */
  complete?: boolean;
  unverifiedTables?: string[];
  healthy: boolean;
  corruptedTables: string[];
}

/**
 * Outcome of a `scanKeyFromDatabase` run (zero-injection memory scan).
 * Mirrors `KeyScanResult` in `Qrypt-Native/nt_helper/src/key_scan/mod.rs`.
 */
export interface KeyScanResult {
  /** Whether the scan succeeded (a candidate verified against `db_path`). */
  success: boolean;
  /** The recovered 16-byte raw master key as a string, `None` on failure. */
  key?: string;
  /**
   * Lowercase hex of the memory context around the recovered key: the 256
   * bytes before it and the 256 bytes after it (clamped to the containing
   * memory region). Present only when `success` and the context read worked.
   */
  keyContextHex?: string;
  /** Failure reason when `success` is `false`, `None` on success. */
  error?: string;
}

/**
 * One progress tick from a `scanKeyFromDatabaseWithProgress` run. Mirrors
 * `KeyScanProgress` in nt_helper (`key_scan/mod.rs`).
 */
export interface KeyScanProgress {
  /** `"anchor"`（锚点/簇扫描）或 `"strong"`（回退全内存扫描）。 */
  phase: string;
  /** 当前阶段内的百分比（0–100）；阶段切换时会从 0 重新开始。 */
  percent: number;
  /** 给用户看的短句，例如"扫描内存锚点"。 */
  message: string;
}

export interface WindowsHelloAvailabilityInfo {
  code: number;
  available: boolean;
}

export interface WindowsHelloVerifyInfo {
  code: number;
  success: boolean;
}

/**
 * appid / QUA extracted from QQ NT's `major.node`. `appid` is always present;
 * `qua` / `version` / `build` are absent when the QUA anchor isn't found.
 */
export interface AppidInfo {
  appid: string;
  qua?: string;
  version?: string;
  build?: string;
}

// ---------- market-face key (商城表情 图片解密密钥) ----------------------

/**
 * The decryption key for a market-face (商城表情) image package, recovered by
 * `getMarketFaceKey`. Mirrors the result struct in `nt_helper`.
 *
 * The key is the 16-char ASCII prefix of `md5(str(seed))`, where `seed` is a
 * unix-seconds timestamp the CDN used when generating the encrypted GIF. The
 * native side finds it either directly (metadata carried the seed) or by
 * brute-forcing a time window around the package's `updateTime` (TEA-decrypt
 * the first two blocks, check for a `GIF8` header).
 */
export interface MarketFaceKeyResult {
  /** 16-char ASCII hex key fed to the XOR/TEA image decryptor. */
  key: string;
  /** Unix-seconds timestamp whose `md5` prefix produced `key`. */
  timestamp: number;
  /**
   * How the key was recovered:
   *   - `'xydata'`      the seed came straight from package metadata (免费包)
   *   - `'brute-force'` scanned a time window around `updateTime`
   *                     (TEA-decrypt → `GIF8` check) — needed for 付费包
   */
  source: string;
}

// ---------- database repair (recoverDatabase) ----------------------------

/**
 * `checkpointWal` 的产出（SQLite `PRAGMA wal_checkpoint` 三列 + 它的结论）。
 *
 * 调用方只该看 `merged`：前三个数字是 SQLite 原样报上来的，用来留痕/排障。
 */
export interface WalCheckpointResult {
  /** 1 = 这次被别的连接挡住了（还有读快照 / 读写事务），帧没能全部写回。 */
  busy: number;
  /** `-wal` 里的帧数。`-1` = 这个库不在 WAL 模式（压根没有 WAL）。 */
  log: number;
  /** 成功写回主文件的帧数。`-1` = WAL 已被重置。 */
  checkpointed: number;
  /** checkpoint 之后 `-wal` 的字节数（0 = 已截断，或本来就没有 WAL）。 */
  walBytes: number;
  /** 帧是否已经完整回到主文件里了。`false` = 那批改动依然只在 `-wal` 里。 */
  merged: boolean;
}

/**
 * 修复流水线的阶段（与 `nt_helper` 的 `RecoverPhase` 字符串枚举一致）。
 *
 * TS 侧另外会在 native 前后补 `'backup' | 'swapping' | 'done'` 三个自有阶段
 * （见 `@weq/service` 的 `DbRepairPhase`），所以消费这个类型时用宽松字符串更稳妥。
 */
export type RecoverPhase = 'Scan' | 'Decrypt' | 'Repair' | 'Encrypt' | 'Restore' | 'Verify';

export interface SingleBytePageCorrection {
  page: number;
  offset: number;
  originalByte: number;
  replacementByte: number;
}

export interface QuickPageEvidence {
  freeLeaves: number[];
  backupMatches: number[];
  singleByteCorrection?: SingleBytePageCorrection;
}

export type QuickRepairFailure = 'scan-ineligible' | 'page-evidence-missing' | 'clone-unavailable';

export interface QuickRepairAssessment {
  evidence?: QuickPageEvidence;
  budgetBytes?: number;
  failure?: QuickRepairFailure;
}

/** `recoverDatabase` 的入参。 */
export interface RecoverOptions {
  /** 加密的 QQ 库路径（含 1024 字节自定义头）。**本函数不会修改它**。 */
  dbPath: string;
  /** 修复产物路径：加密库 + 已补回自定义头，可直接被 QQ / WeQ 打开。 */
  outPath: string;
  /** 明文中间件目录。会被创建；中间件在函数返回前删除。 */
  workDir: string;
  key: string;
  algo: DatabaseAlgorithms;
  /**
   * 严格页模式（默认 `false`）。
   *
   * `false`：坏页上"未通过 HMAC 的明文内容"照样写进新库 —— 恢复率最高，
   * 但那些字节可能已被 CBC 糊掉。
   * `true`：先把坏页清零再重建 —— 结构一定合法、不引入未校验内容，代价是那些行明确丢失。
   */
  strictPages?: boolean;
  /** 是否也从 freelist 上捞已删除的记录（默认 `false`，打开会"复活"已删除消息）。 */
  recoverFreelist?: boolean;
  /** 孤立页回收表名，默认 `lost_and_found`；空字符串表示不做孤立页回收。 */
  lostAndFoundName?: string;
  /** 先建索引再灌数据（默认 `false`）：进度更连续但整体更慢。 */
  slowIndexes?: boolean;
  /**
   * 源库逻辑页布局（`qq` / `standard`，默认 `qq`）。
   *
   * 旧版修复把 standard SQLite 的页布局写进了带 QQ 头的库；迁移时传 `standard`，
   * recover 会按显式页号读取源页，不再受当前进程 pager 布局影响。
   */
  sourceLayout?: 'qq' | 'standard';
  /** 目标库逻辑页布局（默认 `qq`；迁移固定为 `qq`）。 */
  targetLayout?: 'qq' | 'standard';
  /** 同一维护锁内已完成的源库扫描，修复不得重新扫描源库。 */
  sourceScan?: BadPageScanResult;
  singleByteCorrection?: SingleBytePageCorrection;
}

/** 一次进度回调（napi 的 TSFN 约定：第一个参数是投递失败的错误）。 */
export interface RecoverProgress {
  phase: RecoverPhase;
  /** 整体百分比（0–100，单调不回退；阶段内为估算值）。 */
  percent: number;
  /** 给用户看的短句，例如"正在恢复 group_msg_table（第 1024/22454 页）"。 */
  message: string;
  detail?: DatabaseProgress;
  /** 深度重建主产物的逻辑字节数，不含 QQ 文件头或日志。 */
  rebuiltBytes?: number;
}

/** 原生数据库维护的真实工作量；total 缺省表示没有可靠分母。 */
export interface DatabaseProgress {
  step: string;
  message: string;
  completed?: number;
  total?: number;
  unit?: string;
  objectName?: string;
  badPages?: number;
  zeroPages?: number;
  processedFields?: number;
  locatedPages?: number;
}

/** 单个阶段的耗时。 */
export interface RecoverPhaseTiming {
  phase: RecoverPhase;
  ms: number;
}

/** 产物自检结果。 */
export interface RecoverVerification {
  /** 结构复核覆盖是否完整；未核验项不能当作已经修复。 */
  complete?: boolean;
  unverifiedTables?: string[];
  /** `PRAGMA integrity_check`（经 offset VFS + 密钥）是否通过。 */
  healthy: boolean;
  /** 自检判定有问题的表（正常为空）。 */
  corruptedTables: string[];
  /** 产物里仍然页 HMAC 校验失败的页（正常为空）。 */
  badPages: number[];
  tables: number;
  indexes: number;
  ms: number;
}

/** 修复结果报告。 */
export interface RecoverReport {
  dbPath: string;
  outPath: string;
  durationMs: number;
  sourceBytes: number;
  /** 产物大小（字节，含自定义头）。 */
  outputBytes: number;
  /** 源库的自定义头长度（0 或 1024）。 */
  headerOffset: number;
  pageSize: number;
  sourcePages: number;
  outputPages: number;
  /** 源库**物理坏页**清单（页 HMAC 失败）—— 即"内容不可信"的那几页。 */
  badPages: number[];
  /** 源库全零页清单。 */
  zeroPages: number[];
  strictPages: boolean;
  /** 重建过程中扫过的 cell 数量（**不是行数**）。 */
  scannedCells: number;
  phases: RecoverPhaseTiming[];
  verification: RecoverVerification;
  /** 源库逻辑页布局（`qq` / `standard`）。 */
  sourceLayout: 'qq' | 'standard';
  /** 产物逻辑页布局（迁移后应为 `qq`）。 */
  targetLayout: 'qq' | 'standard';
}

// ---------- nt_helper.node — full surface --------------------------------

/**
 * Every function exported by `nt_helper.node` (see lib.rs).
 *
 * Methods that lib.rs marks `async` (return `napi::Result<…>` from an async
 * fn) are Promise-returning here. Sync-on-Rust-side methods return raw
 * values. Method names use camelCase because napi-rs auto-converts.
 */
/** One hit from the local dress bundle: full CDN URL + server-reported size. */
export interface DressResourceUrl {
  url: string;
  size: number;
}

/** `convertFont` 的可选开关（缺省即产品默认值：全开）。 */
export interface ConvertFontOptions {
  /** 生成彩色字体（`brsh`/`cglf` → `COLR` v1 + `CPAL` v0）。默认 `true`。 */
  color?: boolean;
  /** 额外强制上色的字符。QQ 皮肤端的逐字清单不在字体文件里，需要的话由调用方传入。 */
  colorChars?: string;
  /**
   * `eimg` 炫彩帧图片的导出目录。默认 `<输出文件同目录>/<输出名>_assets/`；
   * 传空串则「不导出」。
   */
  assetsDir?: string;
  /** 转换完成后用本机的 `ots-sanitize` 校验产物。默认 `true`（本机没装时自动跳过）。 */
  checkOts?: boolean;
}

// ---------- 网卡抓包（capture）---------------------------------------

/**
 * `startCapture` 选项。全部可选；省略即默认行为。
 *
 * 抓包会话是**长生命周期**的：要在发包**之前** `startCapture`（它直到网卡已
 * 打开、BPF 已装、读循环即将开始才 resolve），否则异步回来的首包会漏。
 */
export interface CaptureOptions {
  /**
   * d2key（32 字符 hex）。省略时回退到该 pid 已登记的 `setSsoSession` 物料。
   *
   * ⚠️ 字段名是 **`d2Key`**（不是 `d2key`）：napi 把 Rust 的 `d2key` 转成 `d2Key`
   * （数字与字母之间算词边界）。写成 `d2key` 会被**静默忽略**，于是密文全部解不开。
   */
  d2Key?: string;
  /** 抓包接口：默认 `auto`（自动选默认路由出口网卡）。 */
  iface?: string;
  /** MSF 端口：默认 `auto`（持续按帧签名识别）；也可 `14000` / `14000,443,80` / `auto,443`。 */
  port?: string;
  /** 环形缓冲可留住的帧数上限（默认 512）；超出后最旧的帧被淘汰并累加进 `dropped`。 */
  ringFrames?: number;
  /** 可选：同时把原始包旁路写成一个 pcap 文件。 */
  pcapFile?: string;
  /**
   * 传输层：`tcp`（默认，MSF 帧解密）或 `udp`（通用 UDP 抓包，不做协议解析）。
   *
   * UDP 模式下 `CapturedFrame.udp` 有值、`cmd` / `body` / `plain` 恒为空。
   * 端口策略的 `auto` 在 UDP 下表示「全部端口都收」。
   */
  transport?: 'tcp' | 'udp';
}

/** 一次已 armed 的抓包会话。 */
/** `encodeVideoFrame` 的结果。 */
export interface VideoFrameResult {
  /** Annex B 裸流（含 00 00 00 01 起始码）。 */
  data: Buffer;
  /** 是否关键帧（IRAP）。 */
  keyframe: boolean;
}

export interface CaptureSession {
  pid: number;
  /** 实际选中的网卡（含描述）。 */
  iface: string;
  /** 实际端口策略标签。 */
  port: string;
  linktype: number;
}

/** 一帧。`cmd` / `body` / `plain` 在 TEA 解密 + SSO 头解析成功后才有；`raw` 永远在。 */
export interface CapturedFrame {
  /** 全程单调递增的帧序号，用于 `takeFrames` 的游标续取。 */
  cursor: number;
  /** 捕获时间（Unix 毫秒）。 */
  ts: number;
  direction: 'c2s' | 's2c';
  proto: number;
  encryptType: number;
  seq: number;
  /** SSO 头里的命令字（如 `pttTrans.TransC2CPttReq`）。 */
  cmd?: string;
  /** 解密后的正文（protobuf 原始字节，展开交给 `@weqbot/protocol`）。 */
  body?: Buffer;
  /** 完整解密明文。 */
  plain?: Buffer;
  /** 完整原始帧（含 4 字节长度前缀）。UDP 数据报是完整 IP 包。 */
  raw: Buffer;
  /** UDP 五元组；TCP 帧为 undefined。 */
  udp?: CapturedUdp;
}

/** 一条 UDP 数据报的端点与载荷。 */
export interface CapturedUdp {
  /** 源地址（IPv4 / IPv6 文本）。 */
  src: string;
  srcPort: number;
  /** 目的地址。 */
  dst: string;
  dstPort: number;
  /** UDP 载荷（不含 IP / UDP 头）。 */
  payload: Buffer;
}

/** 一个加载了指定模块的进程（`listProcessesWithModule` 的返回项）。 */
export interface ProcessScanEntry {
  pid: number;
  ppid: number;
  /** 进程名（`/proc/<pid>/comm` 之类）。 */
  name: string;
  /** 完整命令行；读不到时为空串。 */
  cmdline: string;
  /** 命中的模块路径（含调用方给的 hint）。 */
  modules: string[];
}

/** `takeFrames` 选项。 */
export interface TakeOptions {
  /** 从哪个游标开始取；省略 = 从缓冲里最旧的帧开始。 */
  cursor?: number;
  /**
   * 最多等待多久（毫秒）再返回。`>0` 时会一直收集到窗口结束再一次性取回全部 ——
   * 「发包 → 监听 10 秒 → 自己筛结果」就靠它。
   */
  waitMs?: number;
  /** 攒够这么多帧就提前返回（配合 `waitMs`；设置了 `matchCmd` 时不生效）。 */
  minFrames?: number;
  /** 单次批量上限（默认 1024）。 */
  maxFrames?: number;
  /** 只回 `cmd` 含该子串的帧（可选糖）。 */
  matchCmd?: string;
}

/** 一批取回的帧。 */
export interface FrameBatch {
  frames: CapturedFrame[];
  /** 下一次 `takeFrames` 传回它即可续取。 */
  nextCursor: number;
  /**
   * 自会话开始以来因环形缓冲溢出被淘汰的帧数（累计值）。
   *
   * 这是「调用方取太慢」，**不是网络丢包** —— 数据一度在缓冲里，只是被更新的
   * 帧挤掉了。调大 `ringFrames` 或提高取帧频率即可避免。
   */
  dropped: number;
  /**
   * 内核 / 回调层丢掉的包数（累计值，仅 Linux BPF 后端会非零）。
   *
   * 这个才是「数据真的没了」。老产物没有这个字段，按 0 处理。
   */
  kernelLost?: number;
}

/** `stopCapture` 的统计。 */
export interface CaptureStats {
  frames: number;
  /** 环形缓冲淘汰数（取太慢），不是网络丢包。 */
  dropped: number;
  /** 内核 / 回调层丢包数（数据真的没了）。 */
  kernelLost?: number;
  /** 看到的原始网卡包数（含非 MSF 流量）。 */
  packets: number;
}

/** 抓包后端可用性（Windows 上用于引导安装 Npcap）。 */
export interface CaptureSupport {
  available: boolean;
  backend: string;
  elevated: boolean;
  hint: string;
}

export interface QqUnreadCapability {
  supported: boolean;
  readOnly: boolean;
  layouts: string[];
  coverage: string;
}

export interface QqUnreadReadOptions {
  pid: number;
  databasePath: string;
  targets?: Array<{ chatType: number; uid: string }>;
  timeoutMs?: number;
}

export interface QqUnreadSnapshot {
  success: boolean;
  code: string;
  message: string;
  rows: Array<{ chatType: number; uid: string; unreadCount: number }>;
  missingTargets: Array<{ chatType: number; uid: string }>;
  coverage: string;
  generation?: string;
  layout?: string;
  fromCache: boolean;
  locateMs: number;
  elapsedMs: number;
}

export interface TuringSignatureOutput {
  /** 直接放进 `x-turing-signature` 请求头的 Base64 JSON。 */
  header: string;
  /** 本次使用的 nonce（32 位小写 hex）。 */
  nonce: string;
  /** 本次使用的时间戳（毫秒）。 */
  timestamp: number;
}

export interface NtHelperBinding {
  getNetworkCost?(): Promise<{
    known: boolean;
    constrained: boolean;
    metered: boolean;
    source: string;
  }>;
  /** 可选：旧产物缺少导出时继续使用数据库未读。 */
  getQqUnreadCapability?(): QqUnreadCapability;
  readQqUnreadCounts?(options: QqUnreadReadOptions): Promise<QqUnreadSnapshot>;
  clearQqUnreadCache?(pid?: number): number;
  // --- init / health ---
  getInitStatus(): InitStatus;
  /**
   * Build time / validity window reported by the binary. Absent on older
   * `.node` builds (added alongside the version page) — always probe with
   * `typeof nt.getBuildInfo === 'function'`.
   */
  getBuildInfo?(): NativeBuildInfo;
  setLogPath(path: string): void;
  /**
   * 打开 / 关闭底层调试日志模式（运行时可调，无需重启）。**默认关闭**：不打印、
   * 不写额外的原始数据。打开后日志级别抬到 `trace`，并把收发包等原始字节整段写进
   * nt_helper 日志（供日志面板查看）。数据量非常大，仅供临时排查，用完请立刻关掉。
   */
  setDebugLog(enabled: boolean): void;
  /** 当前底层调试日志模式是否打开。 */
  isDebugLogEnabled(): boolean;

  // --- login detection ---
  /**
   * 探测 QQ 进程 pt_login 本地快速登录端口（4301-4310，奇数 = HTTPS、偶数 = HTTP，优先 HTTPS）。
   * 无需注入 hook，只要该账号的 QQ 客户端在线即可用。结果在 success / msg / port 字段。
   */
  probePtLoginPort(pid: number): PtLoginPortProbeResult;
  /**
   * 通过 ptlogin2 本地快速登录（qun.qq.com 配置）获取 skey，无需注入 hook。
   * 失败时 success=false 且 msg 带原因，不抛异常。
   */
  ptFetchSkey(port: number, uin: string): Promise<PtFetchSkeyResult>;
  /**
   * 通过 ptlogin2 本地快速登录获取指定域 p_skey，无需注入 hook。
   * 仅支持已验证的四域：qun.qq.com / qzone.qq.com / pd.qq.com / vip.qq.com。
   */
  ptFetchPskey(port: number, uin: string, domain: string): Promise<PtFetchPskeyResult>;
  /** 仅通过 OIDB `0x102a_0` 获取指定域的 p_skey。 */
  ptFetchOidbPskey(pid: number, domain: string): Promise<PtFetchPskeyResult>;
  /** 使用一次 clientKey Web 跳转获取全局 skey 和 QZone 专用 CookieJar。 */
  ptFetchWebSkey(uin: string, clientKey: string, keyIndex: string): Promise<PtFetchWebSkeyResult>;
  /** 仅通过 OIDB `0x102a_1` 获取 clientKey（不注入 hook）。 */
  ptFetchClientKey(pid: number, uin: string): Promise<PtClientKeyResult>;
  /** 生成 ptlogin2 免登录跳转 URL。`landingUrl` 必须是 https。 */
  ptFetchJumpUrl(pid: number, uin: string, landingUrl: string): Promise<PtJumpUrlResult>;
  /** QQ 邮箱登录：优先使用客户端 delegateCode 换取 sid，兼容 ptlogin；提醒 p_skey 独立获取。 */
  ptFetchMailSession(pid: number, uin: string): Promise<PtMailSessionResult>;
  /**
   * Probe which processes have an account's `nt_msg.db` open / locked — the
   * cross-platform way to attribute a running QQ to an account AND recover its
   * pid in one step. Windows enumerates Restart Manager open-handle holders;
   * macOS enumerates open files via `libproc` (`proc_pidfdinfo`); both list
   * every holder with a name (`strAppName` / `proc_name`), so non-QQ holders
   * like WeQ itself appear too. Linux reports the single `F_GETLK` holder via
   * `/proc/<pid>/comm`. The holder list is not filtered here: callers decide
   * which holder is QQ.
   */
  probeDbLock(dbPath: string): DbLockProbeResult;
  decryptLoginDb(loginDbPath: string, algo: DatabaseAlgorithms): LoginAccount[];
  /**
   * 某账号是否在线 —— 只认「该账号的 `nt_msg.db` 正被 QQ 持有」
   * （Windows：Restart Manager 打开句柄；macOS：libproc 打开文件枚举；
   * Linux：`F_GETLK` 锁持有者）。三端都按进程名（`strAppName` / `proc_name` /
   * `/proc/<pid>/comm`）只认名字像 QQ 的持有者 —— WeQ 自己读库也会出现在列表里，
   * 不筛名字会误判成在线。名字拿不到时按「未知 → 不在线」处理，不再退化成
   * 「有人持有即在线」。调用方负责解析出 `dbPath`。
   */
  isQqLoggedIn(dbPath: string): boolean;
  /**
   * Extract appid / QUA from QQ NT's `major.node`. Used to feed launchQQ's
   * `appid` / `qua` so they match the installed QQ build exactly. `appid` is
   * always present; the rest are absent when the QUA anchor isn't found.
   */
  resolveAppidFromMajor(majorPath: string): AppidInfo;
  checkWindowsHelloAvailability(): WindowsHelloAvailabilityInfo;
  verifyWindowsHello(message: string, hwnd?: bigint | number | null): WindowsHelloVerifyInfo;

  // --- key acquisition ---
  /**
   * Derive the SQLCipher key for a QQ Channel (频道 / guild) database.
   * Guild databases (`gpro_v1-6_u_*.db`) use a per-file key derived from the
   * path and the account uin, separate from the main account `dbKey`.
   */
  getGuildDbKey(dbPath: string, uin: string): string;

  /**
   * Recover the image decryption key for a market-face (商城表情) package by
   * its `packetId` (a.k.a. emojiPackId). Fetches the package metadata, then
   * either reads the seed directly or brute-forces a timestamp window around
   * `updateTime` (TEA-decrypt first blocks → check `GIF8` header) in native
   * Rust. Resolves `null` when no key can be recovered (unknown pack / network
   * failure / window exhausted). Fast (single-digit ms) and result is stable,
   * so callers should cache it per packetId.
   */
  getMarketFaceKey(packetId: string): Promise<MarketFaceKeyResult | null>;

  /**
   * Zero-injection key scan: read the memory of the QQ process `pid` for the
   * NTQQ raw master key (HMAC_SHA1 anchor scan) and verify candidates against
   * the caller-supplied encrypted database at `dbPath` (e.g. `nt_msg.db`).
   * Mirrors `scan_key_from_database` in nt_helper.
   */
  scanKeyFromDatabase(dbPath: string, pid: number): Promise<KeyScanResult>;
  /**
   * 同 `scanKeyFromDatabase`，但当锚点/簇扫描找不到可验证的密钥时，会回退扫描
   * 整个内存（nt_helper 的强力模式）；并通过 `onProgress` 持续回调两阶段的进度。
   *
   * **可选**：产物早于这个能力时可能不存在，调用方必须按"旧产物"处理（退回
   * 无进度的 `scanKeyFromDatabase`），而不是当成致命错误。
   */
  scanKeyFromDatabaseWithProgress?(
    dbPath: string,
    pid: number,
    onProgress?: (error: Error | null, progress: KeyScanProgress) => void,
  ): Promise<KeyScanResult>;
  testDatabaseKey(dbPath: string, key: string): Promise<DatabaseProbeResult>;
  checkDatabaseHealth(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
  ): Promise<DatabaseHealthResult>;

  // --- 内存扫描（attach） ---
  /**
   * 扫描某 QQ 进程的内存，取出该会话的 a2 / d2 / d2key 与 `SecToken`。
   *
   * 运行时 RTTI 自举，零硬编码 RVA。**权限要求与进程注入一致**：
   * Linux 需要 root（或 CAP_SYS_PTRACE）且 `/proc/sys/kernel/yama/ptrace_scope`
   * 放行；macOS 需要 root，且目标未启用强化运行时保护（QQ 启用了，所以得关
   * SIP）；Windows 需要管理员。失败时 reject，错误信息本身就是提权/版本变化的
   * 诊断提示。
   *
   * `uin` / `uid` 用于给 `SecToken` 精筛：内存里可能残留旧会话的 token，
   * 当前会话的记录附近带 uin（macOS / Linux）或 uid（Windows）。调用方通常
   * 两个都知道，**都传**；都不传时原生侧退回「命中次数投票」，在没有旧会话
   * 残留的情况下仍能得出正确结果。
   */
  scanSessionMaterial(pid: number, uin?: string, uid?: string): Promise<SessionMaterial>;
  /**
   * 从 QQ 数据根路径离线计算/读取设备 guid（32 位小写 hex），或 `null`。
   *
   * 与 `scanSessionMaterial` 不同，它**不需要任何权限、不碰进程**：
   * Linux 读 `/etc/machine-id` + `<root>/global/nt_data/msf/machine-info`；
   * macOS TEA 解密 `<root>/global/nt_data/msf/machineid-info`；
   * Windows 从 `<root>/All Users/QQ/Registry2.0.db` 取 `G3Info_migrate`。
   * 传 `null`/`undefined` 根路径时 native 抛错（调用方应先解析出根）。
   */
  readDeviceGuid(dataRoot: string): string | null;
  /**
   * 随机换一个设备 guid 并写回 QQ 数据目录，返回新 guid（32 位小写 hex）。
   *
   * 「让本机被服务端识别成一台新设备」就是这一步：三端各改写自己那份设备标识
   * 来源（Linux `global/nt_data/msf/machine-info` 的 MAC、macOS
   * `machineid-info` 的 machine_id、Windows `<msf>\Registry20` 或
   * `All Users/{QQ,TIM}/Registry2.0.db`）。不联网、不碰进程、不需要权限。
   *
   * **注意**：调用前必须确认没有 QQ 实例在跑 —— 这些文件由 QQ 自己维护，QQ
   * 在线时会被它覆盖回去。native 不做进程检查，由调用方（实例数探测）把关。
   *
   * 返回 `null` = 该根下没有可改写的来源（例如 Windows 三条路都没有缓存）。
   * 与 {@link readDeviceGuid} 一样是**同步**的（只改文件，不 await 任何东西）。
   * **可选**：老产物没有这个能力，调用方必须按"旧产物"处理。
   */
  writeDeviceGuid?(dataRoot: string): string | null;

  // --- 签名（qq 的 wrapper.node） ---
  /**
   * 静态扫描 QQ 的 `wrapper.node`，返回签名函数的 RVA（相对模块基址）。
   *
   * 只定位、不加载模块；`wrapperPath` 是 `…/resources/app/wrapper.node`
   * （Windows 在 `…/resources/app/versions/<ver>/wrapper.node`）。
   */
  locateSignFunction(wrapperPath: string): number;
  /**
   * 检查 `wrapper.node`：扫 sign core、扫 VM、连续签名 `repeat` 次。
   *
   * **只接受与本机架构相同的切片**——签名要真正执行代码，用错切片会崩进程；
   * 定位失败但能签名时 `pathUsed` 会写成 `sign-core`（降级路径）。
   *
   * **可选**：老产物没有这个能力。
   */
  checkSigner?(wrapperPath: string, repeat?: number | null): SignCheckReport;
  /**
   * 预热签名器：在后台 dlopen `wrapper.node` 并把 sign core / VM 定位做完。
   *
   * 给了 `signCoreRva` / `vmRva`（上次扫描的缓存）就跳过静态扫描（实测 2.5–3 s
   * 降到约 0.5 s）；缓存失效时 native 侧会静默重扫。**只加载、不签名**，所以
   * 不会因为服务端/版本问题在这里失败；失败返回 `false` 而不是抛错。
   *
   * **可选**：老产物没有这个能力，调用方必须探测 `typeof nt.warmupSigner`。
   */
  warmupSigner?(
    wrapperPath: string,
    signCoreRva?: number | null,
    vmRva?: number | null,
  ): Promise<boolean>;
  /**
   * 查询已加载签名器的**实际** RVA（给上层把重扫结果写回缓存）。
   * 该 `wrapper.node` 还没被加载过时返回 `null`。**可选**：老产物没有。
   */
  signerRvas?(wrapperPath: string): SignerRvas | null;
  /**
   * 用 `wrapper.node` 的签名函数计算一次 SSO 安全信息。
   *
   * 首次调用会 dlopen/LoadLibrary 该模块（Linux 会预载 gnutls 并提供
   * `qq_magic_napi_register` 桩），之后按路径进程内缓存。`src` 是 SSO 包体
   * （明文 protobuf 字节），返回值对齐 Lagrange 的
   * `SsoSecureInfo { SecToken, SecExtra, SecSign }`，三个字段都是大写十六进制。
   */
  signPacket(wrapperPath: string, cmd: string, src: Buffer, seq: number): SignOutput;
  /**
   * 初始化成功（登录/绑定完成）时重置发包序号起点（`now + 随机`）。
   *
   * 与 Lagrange 的固定区间随机起点不同；两个进程仍在推进同一账户的序号带，
   * 可能与 QQ 本体冲突，暂不做回退。
   */
  resetPacketSequence(): number;
  /** 当前发包序号（诊断用）。 */
  currentPacketSequence(): number;

  // --- 频道 turing 签名（pd.qq.com） ---
  /**
   * 生成 QQ 频道写接口需要的 `x-turing-signature`。
   *
   * `body` 必须与真正发出去的 HTTP body **逐字节一致**（字段顺序、转义、空白都
   * 会影响 MD5）；`signToken` / `signKey` 来自频道网页的 TDID 存储，两者必须成对。
   * 返回的 `header` 直接作为请求头的值。
   *
   * **可选**：老产物没有这个能力，调用方必须探测 `typeof nt.signTuring`。
   */
  signTuring?(
    body: string,
    signToken: string,
    signKey: string,
    nonce?: string | null,
    timestamp?: number | null,
  ): TuringSignatureOutput;
  /** 计算 TDID SDK 的 localStorage salt：`murmur2_32("saas_" + channel + "_")` 的 hex。 */
  turingStorageSalt?(channel: string): string;

  // --- 原生 SSO 会话（借 QQ 凭据发包） ---
  /**
   * 登记 `pid` 的**会话物料**：之后 {@link sendOidbPacket} / {@link sendPacket}
   * 就能用同一个 pid 直接发包。**只存不连** —— TCP 等到真要发包时才建，闲置一分钟
   * 就丢；不读内存、不发包时连一个 socket 都不存在。
   *
   * **刻意不做** Lagrange 那套「`SsoInfoSync` 上线注册 + 心跳」：同一台机器上 QQ 本体
   * 已经在维持那条会话的在线状态与心跳，我们再注册一次等于让服务端看到「同设备 guid +
   * 同一份 d2 的第二个客户端」。这里只借凭据组帧、签名、发包。
   *
   * `wrapperPath` 是 QQ 的 `wrapper.node`：所有需要签名的命令都靠它算
   * `SecToken/SecExtra/SecSign`；传 null 时只能发不需要签名的命令。
   *
   * `signCoreRva` / `vmRva` 是 {@link warmupSigner} / {@link checkSigner} 得到的
   * 缓存值：给了就跳过静态扫描；失效时 native 侧会重扫，实际值用
   * {@link signerRvas} 查。老产物会忽略这两个参数。
   */
  setSsoSession(
    pid: number,
    session: SsoSessionConfig,
    wrapperPath?: string | null,
    signCoreRva?: number | null,
    vmRva?: number | null,
  ): Promise<void>;
  /**
   * 忘掉 pid 的会话物料（账号下线 / QQ 重启），并关掉可能存在的连接。
   * 返回是否真的有这条登记。
   */
  clearSsoSession(pid: number): Promise<boolean>;
  /** pid 是否已登记会话物料（诊断用；不代表连接已经建好）。 */
  hasSsoSession(pid: number): Promise<boolean>;
  /** macOS libproc metadata; no administrator permission or memory attachment. */
  resolveQqRuntimeModules(pid: number): QqRuntimeModules | null;
  /**
   * 组一个原生 SSO 线上帧（协议 12/13），返回**自带 4 字节大端长度前缀**的整帧。
   *
   * 只组帧、不发：正常发包走 {@link setSsoSession} + {@link sendOidbPacket}，
   * 这个出口是给离线比对（`scripts/sso_smoke.mjs` 那类逐字节复现抓包的脚本）用的。
   */
  buildSsoPacket(req: SsoPacketRequest): Buffer;

  // --- SQL (cached connection per dbPath) ---
  /** 有界多连接读取；旧组件缺少此入口时维持串行调度。 */
  executeDatabaseRead?(input: DatabaseReadRequest): Promise<DatabaseReadResult>;
  configureDatabaseReads?(concurrency: number): void;
  configureQqReadOnlyRoots?(roots: string[]): boolean;
  cancelDatabaseRead?(requestId: string): boolean;
  executeSql(dbPath: string, sql: string, params?: SqlValue[] | null): Promise<SqlRow[]>;
  /** 可中断的有界只读查询；旧组件缺少此能力时不得退回普通长查询。 */
  executeSqlBudgeted?(
    dbPath: string,
    sql: string,
    params: SqlValue[] | null,
    budgetMs: number,
    key?: string | null,
    algo?: DatabaseAlgorithms | null,
  ): Promise<SqlRow[]>;
  executeSqlWithKey(
    dbPath: string,
    sql: string,
    key: string,
    algo: DatabaseAlgorithms,
    params?: SqlValue[] | null,
  ): Promise<SqlRow[]>;
  /** 原生年度报告群聊互动扫描（@ / 戳一戳原始事件 / 复读）；旧产物缺席时回退 JS/Worker。 */
  annualReportTallyInteractions?(
    dbPath: string,
    optionsJson: string,
    key?: string | null,
    algo?: DatabaseAlgorithms | null,
    layout?: string | null,
  ): Promise<string>;
  /** 原生年度报告「我的话」扫描（40800 零拷贝解码 + 结巴分词）；旧产物缺席时回退 JS/Worker。 */
  annualReportSummarizeVoice?(
    dbPath: string,
    optionsJson: string,
    key?: string | null,
    algo?: DatabaseAlgorithms | null,
    layout?: string | null,
  ): Promise<string>;
  executeSqlWrite(dbPath: string, sql: string, params?: SqlValue[] | null): Promise<number>;
  executeSqlWriteWithKey(
    dbPath: string,
    sql: string,
    key: string,
    algo: DatabaseAlgorithms,
    params?: SqlValue[] | null,
  ): Promise<number>;
  closeDb(dbPath: string): number;
  closeAllDb(): number;
  /**
   * 只释放该 dbPath 的宽容（salvage）只读连接，严格连接一律不动。
   * 用户把宽容级别调回严格时用它。返回释放的连接数。
   */
  closeSalvageDb(dbPath: string): number;

  // --- SQL: 损坏宽容（salvage）只读通道 ---
  /**
   * 宽容只读查询。与 `executeSql*` 的差别只有两处，且都必须由上层显式授权：
   * 走独立的 salvage 只读连接；遇到损坏且 `level >= 1` 时换访问路径重试。
   *
   * 契约：**不会**因为"损坏"抛异常，而是返回 `ok: false` + 错误码，让调用方
   * 自己决定放弃还是切更小的一段；其它错误照旧抛错。
   */
  executeSqlSalvage(
    dbPath: string,
    sql: string,
    params?: SqlValue[] | null,
    level?: number | null,
  ): Promise<SalvageQueryOutcome>;
  executeSqlSalvageWithKey(
    dbPath: string,
    sql: string,
    key: string,
    algo: DatabaseAlgorithms,
    params?: SqlValue[] | null,
    level?: number | null,
  ): Promise<SalvageQueryOutcome>;
  /**
   * 分块容错扫描（L2）：把 key 区间切块读取，读不出来的块二分到 `minSpan` 再记成
   * "跳过区间"；`hints` 里的已知坏区间**不查**直接记账。
   *
   * SQL 契约（native 不解析 SQL）：末两个 `?` 是区间边界、结果按 key 升序、
   * **第一列是整数 key**（一般是 `rowid`）。
   */
  executeSqlSalvageScan(
    dbPath: string,
    sql: string,
    params: SqlValue[] | undefined | null,
    options: SalvageScanOptions,
    level?: number | null,
  ): Promise<SalvageScanOutcome>;
  executeSqlSalvageScanWithKey(
    dbPath: string,
    sql: string,
    key: string,
    algo: DatabaseAlgorithms,
    params: SqlValue[] | undefined | null,
    options: SalvageScanOptions,
    level?: number | null,
  ): Promise<SalvageScanOutcome>;
  /** 逐页复算页 HMAC，产出物理坏页清单（"坏页地图"）。 */
  scanBadPages(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
  ): Promise<BadPageScanResult>;
  /** 返回从 firstPage 开始的扫描结果，并增量回报已完成的连续页区间。 */
  scanBadPagesFrom?(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
    firstPage: number,
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
    onCheckpoint?: (error: Error | null, checkpoint: BadPageScanCheckpoint) => void,
  ): Promise<BadPageScanResult>;
  /**
   * 列出当前被 L3（整表放弃）隔离的表。进程内状态，条目有存活时间（默认 300 秒）。
   */
  listQuarantinedTables(): QuarantinedTable[];
  /**
   * 清掉隔离记录：只给 `dbPath` → 清该库；再加 `table` → 只清那一张；都不给 → 清全部。
   * 返回清掉的条目数。
   */
  clearQuarantinedTables(dbPath?: string | null, table?: string | null): number;

  // --- bulk decrypt ---
  fastDecryptDatabase(dbPath: string, outPath: string, key: string, algo: DatabaseAlgorithms): void;
  /**
   * 解密产物是**标准布局**的明文 SQLite（保留页 262145），可以直接被任何
   * SQLite 工具打开，不需要额外标记。
   */
  safeDecryptDatabase(dbPath: string, outPath: string, key: string, algo: DatabaseAlgorithms): void;

  // --- database repair ---
  beginDatabaseMaintenance?(
    id: string,
    targets: Array<{ dbPath: string; key: string; algo: DatabaseAlgorithms }>,
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
  ): Promise<Array<{ dbPath: string; error?: string }>>;
  protectDatabaseMaintenanceProduct?(id: string, dbPath: string, product: string): void;
  endDatabaseMaintenance?(id: string): boolean;
  setDatabaseMaintenanceWriteBarrier?(id: string, paths: string[], enabled: boolean): void;
  /** 1 = 提前释放明文源库并直接写带头产物；旧模块没有该方法。 */
  databaseRepairStorageVersion?(): number;
  recoverDatabaseStreaming?(
    options: RecoverOptions,
    onProgress?: (error: Error | null, progress: RecoverProgress) => void,
  ): Promise<RecoverReport>;
  locateDatabaseBadPages?(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
    pages: number[],
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
  ): Promise<{ name: string; pagetype: string; badPageCount: number; samplePages: number[] }[]>;
  inspectDatabaseQuickPages?(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
    pages: number[],
    references: string[],
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
  ): Promise<QuickPageEvidence>;
  assessDatabaseQuickRepair?(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
    scan: BadPageScanResult,
    sourceLayout: 'qq' | 'standard',
    references: string[],
    onProgress?: (error: Error | null, progress: DatabaseProgress) => void,
  ): Promise<QuickRepairAssessment>;
  cloneDatabaseRepairBackup?(source: string, target: string): Promise<void>;
  probeDatabaseCloneBudget?(directory: string): Promise<number>;
  repairDatabaseQuick?(
    options: RecoverOptions,
    references: string[],
    onProgress?: (error: Error | null, progress: RecoverProgress) => void,
  ): Promise<RecoverReport>;
  /**
   * 消费同一维护锁内的 sourceScan，产出新库：解密（不校验页 HMAC，
   * 所以坏页也能救回大部分 cell）→ SQLite 官方 `recover` 重建 → 用 QQ 的参数
   * 重新加密 → 补回自定义头 → 自检。**源库只读**，产物写到 `options.outPath`。
   *
   * 进度通过 `onProgress` 持续回调（阶段 + 百分比 + 文案）。
   */
  recoverDatabase(
    options: RecoverOptions,
    onProgress?: (error: Error | null, progress: RecoverProgress) => void,
  ): Promise<RecoverReport>;
  /**
   * 把源库未合并的 WAL（`-wal` 里的帧）合并回主文件。
   *
   * QQ 的库是 WAL 模式：崩溃 / 被强杀后会留下带帧的 `-wal`，而解密、坏页扫描、修复都是
   * 页级读取，只看得到主文件 —— 修复前先调一次，最后那批改动才不会静默消失。合并不改
   * 内容（只是把帧里的整页镜像写回主文件对应的页）。
   *
   * **可选**：产物早于这个能力时不存在，调用方必须按"旧产物"处理（修复退回"如实告知
   * 用户 WAL 里的改动没进修复"），而不是当成致命错误。
   */
  checkpointWal?(
    dbPath: string,
    key: string,
    algo: DatabaseAlgorithms,
  ): Promise<WalCheckpointResult>;

  // --- custom packet send (protobuf-encoded body in, raw reply body out) ---
  /**
   * Send a custom OIDB packet. The body is wrapped in an OIDB envelope and the
   * command is formatted as `OidbSvcTrpcTcp.0x<command>_<subCommand>`.
   * `isUid` sets the UIN-form variant (reserved=1). Returns the inner reply body.
   *
   * 传输走原生 SSO：`pid` 必须先经 {@link setSsoSession} 登记过会话。
   * `needSign` / `mode` 由 `@weqbot/protocol` 的签名策略表解析后传入：
   * `needSign` 缺省 true；`mode` 是签名器 VM mode（2 = 完整签名，3 = 精简，
   * 缺省 3），只在 macOS / Windows 生效，Linux 的 VM ABI 没有这个参数。
   */
  sendOidbPacket(
    pid: number,
    command: number,
    subCommand: number,
    body: Buffer,
    isUid: boolean,
    needSign?: boolean,
    mode?: number,
  ): Promise<Buffer>;
  /**
   * Send a raw SSO packet with an explicit command string (no OIDB envelope) —
   * used for trpc services such as
   * `QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.GetMediaList`. The body must
   * already be protobuf-encoded; the raw reply body is returned.
   *
   * `needSign` / `mode` 同 {@link sendOidbPacket}。
   */
  sendPacket(
    pid: number,
    cmd: string,
    body: Buffer,
    needSign?: boolean,
    mode?: number,
  ): Promise<Buffer>;

  /** 新版 native 显式按 QQ 进程号发送；旧发布构建仍使用同名主入口。 */
  sendPacketByPid?: NtHelperBinding['sendPacket'];
  sendOidbPacketByPid?: NtHelperBinding['sendOidbPacket'];
  sendPacketBySession?: NtHelperBinding['sendPacket'];
  openSession?(options: {
    mode: 1;
    session: SsoSessionConfig;
    wrapperPath?: string | null;
    signCoreRva?: number | null;
    vmRva?: number | null;
  }): Promise<{ sessionId: number }>;
  closeSession?(sessionId: number): Promise<boolean>;
  attachPushSink?(
    sessionId: number,
    sink: (error: Error | null, frame: { command: string; body: Buffer }) => void,
  ): Promise<void>;
  detachPushSink?(sessionId: number): Promise<boolean>;

  // --- 语音通话的媒体编码 ---
  /**
   * 打开语音通话用的 Opus 编解码器。
   *
   * `modulesDir` 传 QQ 的 `resources/app` 目录（里面直接放 `AVSDKPlugin.dll`，
   * linux 下则在它的 `avsdk/` 子目录）。进程内只打开一次，重复调用幂等。
   *
   * 用 QQ 自带的那一版而不是系统 libopus：服务端协商的是腾讯改过码表的实现，
   * 两边不匹配时对端听到的是噪声。
   */
  openCallCodec(modulesDir: string): Promise<void>;
  /** 关掉编解码器，释放对 AVSDKPlugin 的引用。挂断时调用。 */
  closeCallCodec(): void;
  /** 当前是否已打开。 */
  isCallCodecOpen(): boolean;
  /**
   * 编一帧语音：输入 **640 字节**的 16 kHz 单声道 16-bit 小端 PCM
   * （一帧固定 20 ms / 320 个采样），输出 Opus 字节。
   */
  encodeCallFrame(pcm: Buffer): Buffer;
  /** 解一帧语音，输出 640 字节 PCM（16 kHz 单声道 16-bit，小端）。 */
  decodeCallFrame(opus: Buffer): Buffer;

  // --- 视频通话的 H.265 编码 ---
  /**
   * 打开视频通话用的 H.265 编码器。
   *
   *  与 `openCallCodec` 相同。宽高 / 帧率 / 码率不传则用与 QQ
   * 客户端一致的一档（640×360 / 15 fps / 400 kbps）。进程内只打开一次。
   *
   * 用 QQ 自带的 `t265`（腾讯改过的 x265）而不是系统 libx265：标准实现编出来的
   * 码流对端不一定能解。
   *
   * `keyint` 是关键帧间隔（帧数），不传按 QQ 客户端的 30。**t265 只接受 3 或
   * ≥5**：1 / 2 / 4 会在 `t265_encoder_open` 里报
   * "Intra period must be larger than GOP size for periodic IDR pictures" 并失败。
   *
   * `allIntra` 为 true 时**每帧都编成关键帧**，对端不依赖参考链，任何一帧
   * 丢失都不影响后续解码。ABR 码率控制下几乎不增加带宽。
   */
  openVideoEncoder(
    modulesDir: string,
    width?: number | null,
    height?: number | null,
    fps?: number | null,
    bitrateKbps?: number | null,
    keyint?: number | null,
    allIntra?: boolean | null,
  ): Promise<void>;
  /** 关掉视频编码器。挂断时调用。 */
  closeVideoEncoder(): void;
  /** 当前是否已打开。 */
  isVideoEncoderOpen(): boolean;
  /**
   * 编一帧视频。输入 I420 三个平面（Y 全尺寸、U/V 各四分之一）。
   *
   * 返回 Annex B 裸流；编码器还在内部 lookahead 里攒帧时返回 `null`，
   * 调用方下一帧再取。
   */
  encodeVideoFrame(y: Buffer, u: Buffer, v: Buffer): VideoFrameResult | null;

  // --- 群通话的 H.264 ---
  /**
   * 打开群通话用的 H.264 编码器。
   *
   * 与 {@link openVideoEncoder}（私聊的 H.265）并列：群通话抓包里的 SPS 是
   * `67 64 00 1f`（H.264 High 3.1），不是 t265 的 H.265。
   *
   * 用 QQ 自带的 `libopenh264.so`（linux `resources/app/avsdk/` 下）。
   * **目前只有 linux 支持**：macOS 的 openh264 静态链进 `libAVSDKPlugin.dylib`、
   * Windows 的编码走自有 `CVideoEncoder`，两端都要另外逆。
   *
   * `keyint` 是关键帧间隔（帧数），不传按 QQ 客户端的 30。
   */
  openH264Encoder(
    modulesDir: string,
    width?: number | null,
    height?: number | null,
    fps?: number | null,
    bitrateKbps?: number | null,
    keyint?: number | null,
  ): Promise<void>;
  /** 关掉 H.264 编码器。群通话结束时调用。 */
  closeH264Encoder(): void;
  /** 当前 H.264 编码器是否已打开。 */
  isH264EncoderOpen(): boolean;
  /**
   * 用 H.264 编一帧。输入 I420 三个平面，输出 Annex B 裸流。
   *
   * 实时模式下一般每帧都有输出，返回 `null` 表示这一帧没编出东西。
   */
  encodeH264Frame(y: Buffer, u: Buffer, v: Buffer): VideoFrameResult | null;

  /**
   * Sign a red bag pre-pack request (`hb_pc_pre_pack`) — the plaintext `f101`.
   *
   * `signInput` 是 `sender` 与 `pack` 两条子消息的 protobuf 字节直接拼接（没有外层
   * tag / 长度）。算法只在原生产物里，调用方不需要知道它是什么；收到 16 字节填回
   * `f101` 即可。
   */
  signRedBagRequest(signInput: Buffer): Buffer;

  // --- font conversion ---
  /**
   * Convert QQ's modified TTF (with FTFH/FTFG tables) to standard TTF.
   * Automatically detects if the input is already a standard TTF and copies it directly.
   *
   * 默认（不传 `options`）除了转换本身，还会：把私有的 `brsh`/`cglf` 编译成彩色字体
   * （`COLR` v1 + `CPAL` v0）、把 `eimg` 炫彩帧导到 `<输出名>_assets/`、并用本机的
   * `ots-sanitize` 预检产物。
   *
   * Returns a status string, e.g.:
   *   - "success: copied normal TTF" (standard TTF, no conversion needed)
   *   - "success: converted FTF to TTF; exported N eimg frame(s) (350x141) to …; OTS ok"
   *
   * 早于该开关的 nt_helper 会忽略第三个参数（只做转换），所以调用方不必探测版本。
   */
  convertFont(inputPath: string, outputPath: string, options?: ConvertFontOptions): string;
  convertFontAsync?(
    inputPath: string,
    outputPath: string,
    options?: ConvertFontOptions,
  ): Promise<string>;

  /**
   * 字体转换链的版本号（nt_helper 的 `FONT_PIPELINE_VERSION`）。
   *
   * 产出 `fonts/<id>.ttf` 时把它写进 sidecar，读缓存时对不上就地重解 —— native 侧改
   * 字体转换（比如修 hdmx/LTSH 那类被判 OTS 拒绝的表）不必再等 WeQ 这边手改
   * `DRESS_DERIVE_VERSION`，那正是「native 修好了、旧缓存却永远不重做」的根因。
   *
   * **可选**：早于这个导出的 native 构建里没有它（锚定的 tag 还没跟上时），调用方按
   * `typeof nt.getFontPipelineVersion !== 'function'` 探测，拿不到就当 0（未知）。
   */
  getFontPipelineVersion?(): number;

  // --- dress offline resource index (local .dat bundles, no protocol needed) ---
  /**
   * Look up one dress resource's download URL from the local bundle
   * (`resources/dress/{font|bubble|widget}.dat`; the AES key is baked into the
   * binary at build time and derived from the commit SHA in CI, so all
   * platforms share one key). Pure-local: works with no online QQ and in
   * fully-offline mode. Returns `null` when the bundle is missing,
   * undecryptable, or the record does not exist - callers fall back to the
   * protocol (scupdate) query.
   *
   * `dtype`: "font" | "bubble" | "widget"
   * `itemId`: dress item id
   * `name`: part name - config.json / static.zip / other.zip / aio_50.png /
   *   xydata.js / main / fzfont
   */
  queryDressResourceUrl(
    dtype: string,
    itemId: string,
    name: string,
    identity?: string,
  ): DressResourceUrl | null;
  validateDressResourceIndexes?(directory: string, identity?: string): boolean | Promise<boolean>;
  reloadDressResourceIndexes?(directory: string, identity?: string): boolean | Promise<boolean>;
  clearDressResourceIndexes?(): void;
  getDressResourceKeyId?(): string;
  /** NTDR v2 密钥标识，同时表明可按清单源 commit 读取旧 NTDR v1。 */
  getDressResourceKeyIds?(): string[];

  // --- 网卡抓包（capture） ---
  /**
   * 探测抓包后端是否就绪：Windows 检查 Npcap（`wpcap.dll`）；Linux/macOS 后端
   * 一定在，能否抓到取决于权限（`elevated`）。`hint` 是缺后端/缺权限时的引导。
   */
  probeCaptureSupport(): CaptureSupport;
  /**
   * 开启（或替换）某 pid 的抓包会话。**请在发包之前调用** —— 它直到网卡已
   * 打开、BPF 已装、读循环即将开始才 resolve，因此返回之后的包都不会漏。
   *
   * `onFrame` 是可选的推送回调 `(err, frame) => void`；它只是同一份数据的便利
   * 通道，可靠性以 `takeFrames` 的环形缓冲为准。
   */
  startCapture(
    pid: number,
    options?: CaptureOptions | null,
    onFrame?: ((error: Error | null, frame: CapturedFrame) => void) | null,
  ): Promise<CaptureSession>;
  /** 取帧（拉模型）；配合 `options.waitMs` 可"等到窗口结束再一次性取回全部"。 */
  takeFrames(pid: number, options?: TakeOptions | null): Promise<FrameBatch>;
  /** 停止并释放抓包会话，返回统计。 */
  stopCapture(pid: number): Promise<CaptureStats>;

  /**
   * 列出所有映射了路径含 `moduleHint` 的库的进程（大小写不敏感）。
   *
   * QQ 的通话媒体进程是 Chromium 的 `--type=ppapi` 子进程，稳定特征是加载了
   * `resources/app/avsdk/` 下的库 —— 传 `"avsdk"` 即可找到它。只读进程元数据，
   * 不附加、不读内存、不联网。
   *
   * 老产物没有这个导出，调用方要先用 `typeof` 探测。
   */
  listProcessesWithModule?(moduleHint: string): ProcessScanEntry[];

  // --- 纯协议登录（wtlogin，不注入 QQ） ---
  /**
   * PC 端**快速登录**：用本地 a1 + 设备 guid 直连登录服务器换 a2/d2/d2key，
   * 并在给了 keyMeta 时同连接发 `0xcde_2` 取数据库密钥。进度走 `onEvent`。
   */
  quickLogin(
    options: QuickLoginOptions,
    onEvent?: (err: Error | null, arg: QuickLoginEvent) => unknown,
  ): Promise<QuickLoginResult>;
  /**
   * PC 端**二维码登录**：本地没有可用 a1 时用，展示二维码等待手机确认，
   * 确认后换出 a2/d2/d2key（并可选取 dbkey）。
   */
  qrLogin(
    options: QuickLoginOptions,
    onEvent?: (err: Error | null, arg: QuickLoginEvent) => unknown,
  ): Promise<QuickLoginResult>;
}

// ---------- pure-protocol login (nt_helper wtlogin) ----------------------

/**
 * 纯协议登录入参。与 nt_helper 的 `QuickLoginOptions` 一一对应：a1 / guid 由
 * WeQ 从 login.db 解出后传入，`subAppId` 由 {@link resolveAppidFromMajor} 扫描
 * `major.node` 得到。本模块不碰磁盘上的 login.db，也不注入 QQ。
 */
export interface QuickLoginOptions {
  /** 账号 UIN（十进制串）。 */
  uin: string;
  /** a1（不透明凭据，176 字节）。 */
  a1: Buffer;
  /** 设备 guid（32 位小写 hex）。 */
  guid: string;
  /** EasyLogin `AppInfo.AppId`（按 OS 的常量；不是 SSO subAppId）。 */
  appId: number;
  /** SSO subAppId，必须等于当前 QQ 构建 `major.node/QQAppId/`。 */
  subAppId: number;
  /** 设备类型串：`Linux` / `Mac` / `Windows`。 */
  os: string;
  /** `NTLoginPlatform`：Linux=7 / Mac=5 / Windows=4。 */
  platform: number;
  /** 设备名（真机取系统 hostname）。 */
  deviceName: string;
  /** `AppInfo.Version`（真机取内核版本）。 */
  kernelVersion: string;
  /** `AppInfo.AppName`，缺省 `com.tencent.qq`。 */
  appName?: string;
  /**
   * EasyLogin `AppInfo.Qua`（真机如 `V1_LNX_NQ_3.2.31_51102_GW_B`）。由
   * {@link resolveAppidFromMajor} 从 `major.node` 扫描得到；缺省不写该字段。
   */
  qua?: string;
  /**
   * SSO 头里的客户端版本字段（`AppInfo.CurrentVersion`，如 `3.2.31-51102`）。
   * 缺省写空串（旧行为）。
   */
  clientVersion?: string;
  /** `wrapper.node` 路径（需要签名的命令靠它算 sec_info）。 */
  wrapperPath?: string;
  /** 账号 uid（`u_...`）。 */
  uid?: string;
  /** `nt_msg.db` 头 `0x2f..0xaf` 的 128 字节 key_meta（dbSalt）。 */
  keyMeta?: string;
  /**
   * 登录成功后顺带取这些域名的 `p_skey`（OIDB `0x102a_0`）。**一域一轮请求**
   * （服务端一轮只回一个域）；空 / 缺省则一轮都不发；取不到不是致命错误，
   * 也不会让登录失败。WeQ 侧默认要 `vip.qq.com`（首页装扮）、`qzone.qq.com`
   * （QQ 空间 Web CGI）与 `pd.qq.com`（QQ 频道）。
   */
  pskeyDomains?: string[];
}

/** 登录成功后的会话物料。 */
export interface QuickLoginResult {
  a2: Buffer;
  d2: Buffer;
  d2Key: Buffer;
  /** `0xcde_2` 返回的数据库密钥；未传 keyMeta 或该步失败时缺省。 */
  dbKey?: string;
  /** 登录账号 uin（二维码登录确认后才有）。 */
  uin?: string;
  /** 顺路取到的 Web 凭据：域名 → `p_skey`；未请求或没拿到时缺省。 */
  pskey?: Record<string, string>;
}

/**
 * 登录过程中的进度 / 交互事件。
 *
 * `kind`：`"state"`（阶段变化）/ `"qr-code"`（二维码）/ `"qr-state"`
 * （扫码状态）/ `"unusual-device"`（异常设备确认）/ `"info"`。
 *
 * 快登的异常设备确认路径同样可能推 `"qr-code"`：手机已登录该账号时用户只需
 * 点「确认登录」，尚未登录时这张码就是「先扫码登录」的入口。
 */
export interface QuickLoginEvent {
  kind: string;
  state?: string;
  message?: string;
  unusualDeviceCheckSig?: Buffer;
  unusualDeviceQrSig?: string;
  uinToken?: string;
  /** `kind == "qr-code"`：二维码内容（URL）与二维码图片（PNG 字节）。 */
  qrUrl?: string;
  qrImage?: Buffer;
  /** `kind == "qr-state"`：48=待扫描 / 53=待确认 / 0=已确认 / 17=已过期…。 */
  stateCode?: number;
  /** 已确认时带回的账号 uin。 */
  uin?: string;
}

// ---------- Loaded bundle -----------------------------------------------

/** `loadNative()` 的返回值：目前只有 nt_helper 这一个 addon。 */
export interface NativeBundle {
  ntHelper: NtHelperBinding;
}

// ---------- DB-subset alias used by @weq/db ------------------------------

/** 宽容（salvage）只读查询的结果。 */
export interface SalvageQueryOutcome {
  /** 查询到的行；`ok === false` 时为空。 */
  rows: SqlRow[];
  /** 是否拿到了可用结果。 */
  ok: boolean;
  /** 是否发生了降级（换了访问路径后成功）。`ok === false` 时为 false。 */
  degraded: boolean;
  /**
   * 实际用到的级别：0 = 原路径，1 = 索引退化，2 = 跳过了坏区间，3 = 该表已被隔离。
   */
  levelUsed: number;
  /** `'none'` | `'corrupt'` | `'not-a-database'` | `'quarantined'`。 */
  errorKind: string;
  /** SQLite 主错误码（11 = CORRUPT，26 = NOTADB）；无错误时缺省。 */
  errorCode?: number | null;
  /** 原始错误文案，与严格模式报出来的那条一致。短路时没有文案。 */
  errorMessage?: string | null;
  /** 本次是否真的用 `NOT INDEXED` 重试过。 */
  retriedWithNotIndexed: boolean;
  /** 这条语句针对的表（解析不出来时缺省）。整表放弃就是按它判定的。 */
  table?: string | null;
  /** 该表是否已被 L3 隔离（`true` 表示这次**根本没查**）。 */
  quarantined: boolean;
}

/**
 * 一个键区间，语义与扫描窗口一致（`(lo, hi]`）。
 *
 * 边界是 `bigint`：QQ 的 `rowid` 实测在 `7.7e18` 量级，越过 `2^53` 之后 `number` 会被
 * 静默取整（实测偏差 48），"从哪断的"会整个错位。超出 `2^53` 的数字**必须**用 `bigint`
 * 传，native 会报错而不是替你取整。
 */
export interface SalvageKeyRange {
  /** 区间下界（不含）。 */
  lo: bigint;
  /** 区间上界（含）。 */
  hi: bigint;
}

/**
 * 分块容错扫描的配置。
 *
 * `hints` 的**正确用法**是把上一次结果的 `skipped` 原样回填：那里的 `lo` / `hi` 就是
 * 当时查询用的窗口边界（`lo` 侧开、`hi` 侧闭），相邻的跳过区间会被自动合并成一段，
 * 正好盖住全部读不出来的 key，两侧可读区间也不会被多切一刀。
 */
export interface SalvageScanOptions {
  /** 扫描下界（不含）。 */
  lo: bigint;
  /**
   * 扫描上界（含）；省略 = **一直读到表尾**。
   *
   * 开放上界必须配 `seekSql`：否则扫描器不知道何时停，native 会直接报错（而不是
   * 跑一个永远跑不完的扫描）。
   */
  hi?: bigint | null;
  /** 每块覆盖的 key 跨度；默认 4096。 */
  chunk?: number;
  /** 二分的下限跨度：降到这里仍坏就记为跳过；默认 1。 */
  minSpan?: number;
  /** 预算：最多允许跳过几处**损坏区域**（相邻同类区间会合并）；默认 256。 */
  maxSkippedRanges?: number;
  /** 预算：最多允许跳过多少 key 跨度；默认 8192。注意它**不是行数**。 */
  maxSkippedSpan?: number;
  /** 已知坏区间（一般来自上一次扫描的结果）。只在 `level >= 2` 时生效。 */
  hints?: SalvageKeyRange[];
  /**
   * **已知键探针**：一条"取下一个存在的键"的 SQL，末尾追加**一个**参数（当前键），
   * 返回 `> 当前键` 的最小键（取第一列；没有更大的键就返回空/NULL）。
   *
   * 例：`SELECT MIN(rowid) FROM group_msg_table WHERE "40027" = ?1 AND rowid > ?2`。
   * 过滤条件必须与扫描语句一致，否则 native 会按契约违规报错。给了它，空键区间
   * **一次探针**就跳过去；没有它，稀疏键空间只能按固定步长走（不可用）。
   */
  seekSql?: string;
  /**
   * 最多允许多少个窗口（只在没有 `seekSql` 时检查）；默认 100000。
   *
   * 防呆而不是预算：没有探针时扫描器只能按固定步长推进，`hi = MAX(rowid)` 这种调用
   * 要切 `1.8e15` 个窗口。这种调用会被**开工前拒绝**。
   */
  maxWindows?: number;
}

/**
 * 一处"读不出来"的区间。
 *
 * 区间内部到底有多少行**无法得知**（读不出来就是读不出来），所以位置提示只能用前后
 * 邻居表达，**不报行数** —— 报告里不允许伪造精确数字。
 *
 * ⚠️ `hi - lo` 是**键跨度，不是行数上界**：同一个键可能对应多行（共享 `seq` 的灰条 /
 * 贴表情），实测就有"丢 21 行而跨度只有 18"。
 */
export interface SalvageSkippedRange {
  /** 左邻：跳过之前最后一条成功读出的 key；缺省 = 从头就坏。 */
  prevKey?: bigint | null;
  /** 右邻：跳过之后第一条成功读出的 key；缺省 = 一直坏到扫描结束。 */
  nextKey?: bigint | null;
  /** 实际执行失败的块的边界（诊断用）。 */
  lo: bigint;
  hi: bigint;
  /** `'corrupt'` | `'not-a-database'`；`'hint'` 表示按提示直接跳过、**根本没查**。 */
  errorKind: string;
  /** SQLite 主错误码（11 / 26）；提示区间没有错误码。 */
  errorCode?: number | null;
}

/**
 * 一次分块容错扫描的结果。
 *
 * `ok === false` 只有三种情况，且都会把 `rows` 清空 —— 绝不允许把部分数据当成完整数据：
 * 超出降级预算（`budgetExhausted`）；`level < 2`（损坏且 L1 也救不回来）；该表已被隔离
 * （`quarantined`）。
 *
 * 失败时 `skipped` / `skippedSpan` **照原样保留**："丢在哪一段"是失败报告里最有用的一句。
 */
export interface SalvageScanOutcome {
  /** 读出来的行（`ok === false` 时为空）。 */
  rows: SqlRow[];
  /** 是否拿到了可用结果。 */
  ok: boolean;
  /** 是否发生了降级（换过访问路径或跳过过区间）。 */
  degraded: boolean;
  /** 实际用到的级别：0 / 1 / 2 / 3。 */
  levelUsed: number;
  /** `'none'` | `'corrupt'` | `'not-a-database'` | `'quarantined'`。 */
  errorKind: string;
  errorCode?: number | null;
  /** 最早那处损坏的原始文案（根因，不是最后一次重试的结果）。 */
  errorMessage?: string | null;
  /** 跳过区间清单（`ok === true` 时才有意义）；每条都带自己的来源。 */
  skipped: SalvageSkippedRange[];
  /** 实际执行了多少次查询（含二分与 L1 重试），用来解释耗时。 */
  queries: number;
  /** 是否因为超出降级预算而整体放弃。 */
  budgetExhausted: boolean;
  /** 读出的行数（= `rows.length`）。 */
  rowCount: number;
  /**
   * 跳过区间的 key 跨度总和。
   *
   * ⚠️ **不是丢失行数的上界**：同一个键可能对应多行（共享 `seq` 的灰条、贴表情），
   * 实测"丢 21 行而跨度只有 18"。报告只能说"这一段读不出来"，不能说"最多丢 N 行"。
   */
  skippedSpan: number;
  /** 这条语句针对的表（解析不出来时缺省）。 */
  table?: string | null;
  /** 该表是否已被 L3 隔离（`true` 表示这次**根本没扫**）。 */
  quarantined: boolean;
}

/** 一张被 L3（整表放弃）隔离的表。 */
export interface QuarantinedTable {
  /** 数据库文件路径。 */
  dbPath: string;
  /** 表名。 */
  table: string;
  /** 触发隔离的损坏类型。 */
  errorKind: string;
  /** 首次隔离时间（Unix 秒）。 */
  since: number;
  /** 隔离时已连续失败次数。 */
  failures: number;
}

/** 已检查的连续页区间及本批新增的异常页，nextPage 不包含在本批内。 */
export interface BadPageScanCheckpoint {
  firstPage: number;
  nextPage: number;
  badPages: number[];
  zeroPages: number[];
}

/** 坏页扫描（"坏页地图"）的结果。 */
export interface BadPageScanResult {
  pageSize: number;
  pageCount: number;
  /** 物理坏页（1-based 页号，页 HMAC 校验失败）。 */
  badPages: number[];
  /**
   * 全零页。SQLCipher 把整页全零当作"读到文件尾之后的短读"，是否算损坏取决于
   * 库有没有开 autovacuum，所以单独列出。
   */
  zeroPages: number[];
  /** 文件尾不足一页的残余字节数。 */
  trailingBytes: number;
  /**
   * 本次是否真的校验了页 HMAC。`false` 表示该库没开页 HMAC，此时 `badPages`
   * 必然为空 —— 地图**没有意义**，界面必须如实告知，而不是当成"库是好的"。
   */
  usedHmac: boolean;
  /**
   * QQ 头之后就是一个**明文** SQLite 库（没有加密）。
   *
   * 实测：对明文库硬跑页 HMAC 会得到"1217 / 1217 页全坏"的误导结论，所以 native 认出
   * 这种情况后直接早退 —— `badPages` 为空、`usedHmac` 为 `false`。界面要说的是
   * "这不是加密库，坏页地图不适用"，而不是"全坏"。
   */
  plaintext: boolean;
  /** 文件里 QQ 自定义头的长度（0 或 1024）。 */
  headerOffset: number;
  /** 扫描结束时的文件大小（地图缓存的失效判据）。 */
  fileSize: number;
  /** 扫描时间（Unix 秒）。 */
  scannedAt: number;
}

/**
 * Subset of `NtHelperBinding` the db package uses for its `QqDb` handle.
 * Carved out so unit tests can construct `QqDb` with a stub binding
 * without depending on the full native surface.
 */
export type NativeBinding = Pick<
  NtHelperBinding,
  | 'executeSql'
  | 'executeSqlSalvageScan'
  | 'executeSqlSalvageScanWithKey'
  | 'listQuarantinedTables'
  | 'clearQuarantinedTables'
  | 'executeSqlWithKey'
  | 'executeSqlWrite'
  | 'executeSqlWriteWithKey'
  | 'closeDb'
  | 'closeAllDb'
>;
export interface DatabaseReadRequest {
  dbPath: string;
  sql: string;
  params?: SqlValue[] | null;
  key?: string;
  algo?: DatabaseAlgorithms;
  requestId: string;
  bulk?: boolean;
  budgetMs?: number;
  level?: number;
  scan?: SalvageScanOptions;
}
export interface DatabaseReadTiming {
  nativeQueueMs: number;
  connectionWaitMs: number;
  connectionOpenMs: number;
  executionMs: number;
}
export interface DatabaseReadResult {
  rows?: SqlRow[];
  salvage?: SalvageQueryOutcome;
  scan?: SalvageScanOutcome;
  error?: string;
  timing: DatabaseReadTiming;
}
