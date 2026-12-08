/**
 * Shared types & constants for the 导出 (export) hub.
 *
 * The page is a single screen with export *modes* in the left rail; each mode
 * drives the right pane (a picker) and an action that opens an export lightbox.
 * Backend wiring is partial — see ExportView for which flows run against real
 * tRPC procedures and which are recorded for a not-yet-built backend.
 */

import { classifyChatType } from '@weq/codec';

/** Left-rail modes. */
export type ExportMode =
  | 'full'
  | 'guild'
  | 'generated'
  | 'mail'
  | 'qzone'
  | 'contacts'
  | 'collection'
  | 'database'
  | 'scheduled'
  | 'album'
  | 'groupfile'
  | 'persona-bot'
  | 'emojipack';

/** Every output format the 完整消息 / 定时 flows can request. HTML is one of the
 *  完整消息 chips; `vcard` is contacts-only (导出联系人). */
export type ExportFormat =
  | 'json'
  | 'jsonl'
  | 'jsonl.gz'
  | 'chatlab.json'
  | 'chatlab.jsonl'
  | 'xlsx'
  | 'csv'
  | 'txt'
  | 'html'
  | 'vcard';
export type QzoneExportContent = 'posts' | 'both' | 'albums';

/** 格式集合也供本地生成会话使用。 */
export const BACKEND_FORMATS = ['json', 'jsonl', 'jsonl.gz', 'txt', 'csv', 'xlsx'] as const;
export type BackendFormat = (typeof BACKEND_FORMATS)[number];

export function isBackendFormat(f: ExportFormat): f is BackendFormat {
  return (BACKEND_FORMATS as readonly string[]).includes(f);
}

/** Format chips shown for the full-message / scheduled flows. HTML is a chip
 *  here now (merged from its old standalone mode). */
export const FULL_FORMATS: Array<{ value: Exclude<ExportFormat, 'vcard'>; label: string }> = [
  { value: 'json', label: 'JSON' },
  { value: 'jsonl', label: 'JSONL' },
  { value: 'jsonl.gz', label: 'JSONL.GZ' },
  { value: 'xlsx', label: 'XLSX' },
  { value: 'csv', label: 'CSV' },
  { value: 'txt', label: 'TXT' },
  { value: 'html', label: 'HTML' },
  { value: 'chatlab.json', label: 'ChatLab JSON' },
  { value: 'chatlab.jsonl', label: 'ChatLab JSONL' },
];

export function exportFormatLabel(format: ExportFormat): string {
  return FULL_FORMATS.find((option) => option.value === format)?.label ?? format.toUpperCase();
}

export function explicitChatlabFormats(
  formats: readonly ExportFormat[],
  legacyChatlab?: boolean,
): ExportFormat[] {
  return formats.map<ExportFormat>((format) =>
    legacyChatlab && (format === 'json' || format === 'jsonl') ? `chatlab.${format}` : format,
  );
}

/** QQ 空间导出：JSON / TXT / HTML（HTML 会强制下载配图到 media/ 并本地引用）。 */
export const QZONE_FORMATS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'json', label: 'JSON' },
  { value: 'jsonl', label: 'JSONL' },
  { value: 'jsonl.gz', label: 'JSONL.GZ' },
  { value: 'txt', label: 'TXT' },
  { value: 'html', label: 'HTML' },
];

/** 导出好友：表格类 + vCard 电子名片。 */
export const FRIEND_FORMATS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'json', label: 'JSON' },
  { value: 'jsonl', label: 'JSONL' },
  { value: 'jsonl.gz', label: 'JSONL.GZ' },
  { value: 'csv', label: 'CSV' },
  { value: 'xlsx', label: 'XLSX' },
  { value: 'txt', label: 'TXT' },
  { value: 'vcard', label: 'vCard' },
];

/** 导出群成员：表格类（无 vCard）。 */
export const MEMBER_FORMATS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'json', label: 'JSON' },
  { value: 'jsonl', label: 'JSONL' },
  { value: 'jsonl.gz', label: 'JSONL.GZ' },
  { value: 'csv', label: 'CSV' },
  { value: 'xlsx', label: 'XLSX' },
  { value: 'txt', label: 'TXT' },
];

/** 导出收藏：表格类四种（图片仅写 CDN URL，不下载）。 */
export const COLLECTION_FORMATS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'json', label: 'JSON' },
  { value: 'jsonl', label: 'JSONL' },
  { value: 'jsonl.gz', label: 'JSONL.GZ' },
  { value: 'csv', label: 'CSV' },
  { value: 'xlsx', label: 'XLSX' },
  { value: 'txt', label: 'TXT' },
];

/** A row in any of the right-pane pickers. */
export interface PickItem {
  /** Stable id — conversation uid / group code / db file path. */
  id: string;
  /** Display name. */
  name: string;
  /** Avatar URL, or null to render the default avatar. */
  avatarUrl: string | null;
  /** Secondary line (message count, member count, file size…). */
  meta?: string;
  /** Conversation kind, when relevant (drives the backend export `kind`). */
  kind?: 'group' | 'c2c';
  /** 好友 QQ 号（c2c 专用）—— 好友空间导出以此为目标 uin。 */
  uin?: string;
  /** Raw message-count estimate, used as the export task `total`. */
  total?: number;
}

/** Time-range presets for the picker. */
export type RangePreset = 'all' | 'today' | '7d' | '30d' | '1y' | 'custom';

/** A selected time window. `start`/`end` are unix *seconds*; null = open-ended. */
export interface TimeRange {
  preset: RangePreset;
  start: number | null;
  end: number | null;
}

export const DEFAULT_RANGE: TimeRange = { preset: 'all', start: null, end: null };

/** 导出装扮的类别勾选（全部默认关 = 不导出）。 */
export interface DressKinds {
  bubble: boolean;
  font: boolean;
  widget: boolean;
}

export const DEFAULT_DRESS: DressKinds = { bubble: false, font: false, widget: false };

/** 媒体资源按类别勾选（导出内容 → 媒体资源 的子选项）。 */
export interface MediaKinds {
  /** 图片 / 表情图片。 */
  image: boolean;
  /** 语音（含本地解码为 WAV）。 */
  voice: boolean;
  /** 视频。 */
  video: boolean;
  /** 文件 / 群文件。 */
  file: boolean;
  /** QQ 系统表情（小黄脸，参考 HTML 导出的 media/face/ 收集方式）。 */
  sysface: boolean;
}

export const DEFAULT_MEDIA_KINDS: MediaKinds = {
  image: true,
  voice: true,
  video: true,
  file: true,
  sysface: true,
};

/** 媒体子选项的展示文案（与后端 stage 一一对应）。 */
export const MEDIA_KIND_LABELS: Record<keyof MediaKinds, string> = {
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  sysface: 'QQ系统表情',
};

/** Media / content options collected in the export lightbox. */
export interface ExportOptions {
  useRecordedSenderName?: boolean;
  content?: import('@weq/service/export-content').ExportContentPolicy;
  exportMessages?: boolean;
  completeAvatar?: boolean;
  completeDressKinds?: DressKinds;
  profile?: 'basic' | 'full';
  extra?: import('@weq/service/export-content').ExportExtraOptions;
  incrementalSupport?: boolean;
  includeIntegrityReport?: boolean;
  range: TimeRange;
  /** Export media files alongside the messages. */
  exportMedia: boolean;
  /** 导出媒体时按类别筛选（图片 / 语音 / 视频 / 文件 / QQ 系统表情）。 */
  mediaKinds: MediaKinds;
  /** 好友 QQ 空间导出：按 tid 补全评论 + 点赞（空间动态页 HTML 解析，best-effort）。 */
  qzoneInteractions: boolean;
  qzonePosts?: boolean;
  qzoneAlbums?: boolean;
  /** 消息补全：扫描 seq 空窗，从 QQ 服务端拉取本机缺失的消息（需在线 QQ）。 */
  completeMessages: boolean;
  /** Export sender avatars. */
  exportAvatar: boolean;
  /** Re-download media missing from the local cache (needs rkey). */
  completeMedia: boolean;
  /** Include videos when downloading media. */
  downloadVideo: boolean;
  /** Include files when downloading media. */
  downloadFile: boolean;
  /** Include missing voice clips when downloading media (OIDB + SILK-decode). */
  downloadPtt: boolean;
  /** 下载本地未缓存的装扮资源（关闭时只导出已缓存的部分）。 */
  completeDress: boolean;
  /** Auto-transcribe voice messages to text. */
  transcribeVoice: boolean;
  /**
   * 在线转写：语音转录时优先向 QQ 服务端要文本（需 QQ 在线 + 抓包已 arm），
   * 漏包 / 过期的再用本地模型补全。
   */
  onlineTranscribe: boolean;
  /** 即时导出确认时从全局偏好填入。 */
  voicePriority?: 'local' | 'qq';
  /** 在线转写的并发请求数（默认 5）。 */
  onlineConcurrency: number;
  /**
   * 图片文字识别（自动 OCR）：把图片里的文字识别出来写进 `ocr.json`（含逐行文字与
   * 像素坐标框），并把消息文件里的 `[图片: 名字]` 锚点回写成文字。
   * 开启条件：QQ 在线，或已下载本地识别模型。
   */
  ocrImages: boolean;
  /**
   * 在线识别：优先把图交给 QQ 服务端的图片 OCR，没拿到的回退本地模型。
   * 前提是 QQ 在线且有发包物料；关掉就是纯本地识别。
   */
  onlineOcr: boolean;
  /** 即时导出确认时从全局偏好填入。 */
  ocrPriority?: 'local' | 'qq';
  /** 在线识别的并发请求数（默认 5）。 */
  ocrConcurrency: number;
  /** 导出装扮资源（气泡 / 字体 / 挂件，只导出会话实际用到的款）。 */
  dress: DressKinds;
  /** 导出完成后自动弹保存路径（不再记忆上次目录）。 */
  autoSave: boolean;
  /** ChatLab 交换格式（仅 JSON / JSONL 可选）。 */
  chatlab: boolean;
}

export const DEFAULT_OPTIONS: ExportOptions = {
  profile: 'full',
  incrementalSupport: false,
  includeIntegrityReport: false,
  range: DEFAULT_RANGE,
  exportMedia: true,
  qzoneInteractions: false,
  qzonePosts: true,
  qzoneAlbums: false,
  mediaKinds: { ...DEFAULT_MEDIA_KINDS },
  completeMessages: false,
  exportAvatar: true,
  completeMedia: false,
  downloadVideo: false,
  downloadFile: false,
  downloadPtt: false,
  completeDress: true,
  transcribeVoice: false,
  onlineTranscribe: false,
  onlineConcurrency: 5,
  ocrImages: false,
  onlineOcr: false,
  ocrConcurrency: 5,
  dress: { ...DEFAULT_DRESS },
  autoSave: false,
  chatlab: false,
};

/** Schedule config for the 定时导出 flow. */
export interface Schedule {
  mode: 'daily' | 'interval';
  /** HH:MM for daily mode. */
  time: string;
  /** Hours between runs for interval mode. */
  intervalHours: number;
}

export const DEFAULT_SCHEDULE: Schedule = { mode: 'daily', time: '03:00', intervalHours: 6 };

/** Preset window labels for scheduled templates. `custom` carries absolute
 *  bounds; the other presets are re-resolved at fire-time (so "最近 7 天"
 *  actually rolls forward every run). */
export type ScheduleRangePreset = 'all' | 'today' | '7d' | '30d' | '1y' | 'custom';

export interface ScheduleRange {
  preset: ScheduleRangePreset;
  /** Only meaningful for `custom`; otherwise null and re-computed at fire-time. */
  start: number | null;
  end: number | null;
}

/** Media / content switches baked into a scheduled template. */
export interface ScheduleOptions {
  content?: import('@weq/service/export-content').ExportContentPolicy;
  exportMessages?: boolean;
  completeAvatar?: boolean;
  completeDressKinds?: DressKinds;
  profile?: 'basic' | 'full';
  incrementalSupport?: boolean;
  savePolicy?: import('@weq/service').ExportSavePolicy;
  range: ScheduleRange;
  exportMedia: boolean;
  mediaKinds?: MediaKinds;
  /** 消息补全：扫描 seq 空窗，从 QQ 服务端拉取本机缺失的消息（需在线 QQ）。 */
  completeMessages: boolean;
  exportAvatar: boolean;
  completeMedia: boolean;
  downloadVideo: boolean;
  downloadFile: boolean;
  downloadPtt: boolean;
  completeDress?: boolean;
  transcribeVoice: boolean;
  /** 图片文字识别（自动 OCR）。 */
  ocrImages?: boolean;
  /** 导出装扮资源（气泡 / 字体 / 挂件）。 */
  dress?: DressKinds;
  /** 导出完成后自动弹保存路径。 */
  autoSave?: boolean;
}

/** One conversation target inside a scheduled template. */
export interface ScheduleConversation {
  id: string;
  name: string;
  kind: 'group' | 'c2c';
  total: number;
}

export type ScheduleOutcome =
  | 'running'
  | 'interrupted'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'skipped'
  | 'cancelled';

/** One past fire of a schedule. The renderer shows these in the history line. */
export interface ScheduleTrigger {
  at: number;
  taskIds: string[];
  outcome: ScheduleOutcome;
  skipReason?: string;
  note?: string;
}

/** Wire shape matching the tRPC `listSchedules` payload. */
export interface ScheduledTask {
  id: string;
  name: string;
  /** 灯箱多选的导出格式（向后兼容：无此字段时读 `format`）。 */
  formats?: ExportFormat[];
  format: ExportFormat;
  conversations: ScheduleConversation[];
  chatlab?: boolean;
  schedule: Schedule;
  options: ScheduleOptions;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  nextRunAt: number | null;
  history: ScheduleTrigger[];
}

/** Public-CDN avatar URL for a conversation row. */
export function convAvatarUrl(kind: 'group' | 'c2c', uid: string, uin?: string): string | null {
  if (kind === 'group') return uid ? `https://p.qlogo.cn/gh/${uid}/${uid}/0` : null;
  if (uin && uin !== '0') return `https://thirdqq.qlogo.cn/g?b=sdk&s=0&nk=${uin}`;
  return null;
}

/** Group avatar by group code. */
export function groupAvatarUrl(code: string): string | null {
  return code ? `https://p.qlogo.cn/gh/${code}/${code}/0` : null;
}

/**
 * chatType（40010，可能是枚举名字符串或数字）→ 导出选择列表的会话种类。
 *
 * 用 codec 的 `classifyChatType` 严格 allowlist，**不要**退回
 * `String(chatType).includes('GROUP')` —— `KCHATTYPETEMPC2CFROMGROUP`（100，
 * 群聊发起的临时会话）名字里同时含 'C2C' 和 'GROUP'，按子串判会把每一条临时
 * 会话误当成群聊：头像拼成群头像、计数去群消息表按 uid 查恒得 0、导出也走错
 * 消息表而导空。同一坑在 MainView 的 avatarSrc 已按「先判 C2C」绕过。
 *
 * 只分 'group' | 'c2c'：群聊（2）归 group；direct / dataline / 未知类型一律按
 * c2c 处理（与 `listConversationsWithCount` 的计数分流保持一致）。
 */
export function chatKind(chatType: string | number): 'group' | 'c2c' {
  return classifyChatType(chatType) === 'group' ? 'group' : 'c2c';
}

/** 与 `account.listConversationCounts` 的返回键对齐（`group` / `dataline` / `c2c` + `targetUid`）。 */
export function conversationCountKey(chatType: string | number, targetUid: string): string {
  const kind = classifyChatType(chatType);
  const bucket = kind === 'group' ? 'group' : kind === 'dataline' ? 'dataline' : 'c2c';
  return `${bucket}:${targetUid}`;
}

/** Compact thousands formatting (1234 → 1,234). */
export function fmtCount(n: number): string {
  return n.toLocaleString('en-US');
}

/** Human-readable byte size. */
export function fmtBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const v = bytes / 1024 ** i;
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
