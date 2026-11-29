/**
 * 合并转发（合成聊天记录）前端数据模型 —— **分段（segment）模型**。
 *
 * 这是「核心组件 + 两个使用场景」共用的那一份模型：
 *   1. 聊天里多选消息 → 合并转发；
 *   2. 左栏「更多 → 合成聊天记录」→ 从空白卡片拼一份聊天记录。
 *
 * 为什么是「分段」而不是直接存元素？因为一条合并转发的消息要同时活在三处：
 *   - **编辑 / 预览**：需要分段（文本一段、表情一段、图片一张…）才能逐段编辑；
 *   - **发送**：协议要的是 `SendElement[]`（见 @weq/service 的 `SendElement`），
 *     媒体是 `source`（本机路径），发之前会真实上传 NTV2；
 *   - **渲染**：前端渲染层要的是渲染视图元素（`{type,data}`，见 QqMessageContent）。
 *
 * 所以这里把「分段」当唯一真源，另外提供两组纯函数做转换：
 *   {@link segsToRenderElements}  分段 → 渲染视图（预览用）
 *   {@link segsToSendElements}    分段 → 协议发送元素（发送用，媒体带本机路径）
 * 以及反向（导入已有消息时）：
 *   {@link codecElementsToSegs}   本库原始 wire 元素 → 分段（可再次上传发送）
 *
 * 传输结构：一份草稿 = 一串「预览消息（{@link MfNode}）」。合并转发的惯例是
 * **所有消息都在左侧显示**，发送者只作为「头像 + 昵称」展示，与真实会话无关。
 * 一个节点（{@link MfNode}）的内容是分段数组；**当分段全是 `node` 时，这个节点
 * 本身是一段嵌套的合并转发**（对齐协议里的 `ForwardNode.innerForward`，也即
 * SnowLuma 的 `node` 段套 `node` 段）。
 */

import { decodeElement } from '@weq/codec';
import type { SendElement, SendForwardNodeInput } from '@weq/service';
import {
  chatFileForwardInput,
  type ChatFileForwardSource,
} from '../../../../shared/chat_file_forward';

/** 渲染视图元素（`{type, data}`）—— 与 ForwardWindow / QqMessageContent 同形。 */
export type MfElement = { type?: string; data?: Record<string, unknown> };

/** 一条预览消息的发送者。合并转发里 uin 是头像来源；uid 可能为空（手工输入）。 */
export interface MfSender {
  uid: string;
  uin: string;
  name: string;
}

// ───────────────────────────── 分段（segment） ─────────────────────────────

/** 纯文本。 */
export interface MfTextSeg {
  t: 'text';
  id: string;
  text: string;
}

/** @ 某人 / @全体成员。`uid`（可能为 'all'）比 uin 可靠，优先带上。 */
export interface MfAtSeg {
  t: 'at';
  id: string;
  uid: string;
  uin: string;
  name: string;
  all?: boolean;
}

/**
 * 引用（回复）—— 指向同一条聊天记录里另一条消息。
 *
 * 保留引用指针和可独立显示的正文摘要，即使被引消息没有选入这张卡片。
 */
export interface MfReplySeg {
  t: 'reply';
  id: string;
  /** 群内序号或私聊发送方的 clientSeq。0 = 还没填。 */
  origMsgSeq: number;
  /** 私聊原消息的会话序号，转发到群时用于匹配包内节点。 */
  origMsgIndex?: number;
  origSenderUin?: number;
  origMsgTime?: number;
  /** 引用条上显示的发送人。 */
  senderName?: string;
  /** 预览和发送共用的引用正文。 */
  summary?: string;
}

/** 系统表情（小黄脸）。 */
export interface MfFaceSeg {
  t: 'face';
  id: string;
  faceId: number;
  faceText: string;
}

/** 商城表情（贴纸）。`marketEmoticonId` 是 32 位 hex。 */
export interface MfMfaceSeg {
  t: 'mface';
  id: string;
  marketEmoticonId: string;
  emojiPackId: number;
  faceName?: string;
  encryptKey?: string;
  previewWidth?: number;
  previewHeight?: number;
}

/**
 * 媒体「免字节上传」指纹 —— md5 + sha1 + 尺寸。
 *
 * 资源**已经在服务端**时（转发一条已有消息里的图片 / 语音 / 视频）带它，发送走 NTV2
 * fast-upload，不需要本机文件。对应协议的 `MediaFingerprint`。
 */
export interface MfMediaFingerprint {
  md5Hex: string;
  sha1Hex: string;
  fileSize: number;
  fileName?: string;
  width?: number;
  height?: number;
  picFormat?: number;
}

/** 无本机文件时，预览退回的原始渲染元素（媒体卡片走 CDN / 占位）。 */
export interface MfMediaPreview {
  preview?: MfElement;
}

/** 图片：`path` 是本机绝对路径，发送时真实上传 NTV2；给 `fingerprint` 时可没本机文件。 */
export interface MfImageSeg extends MfMediaPreview {
  t: 'image';
  id: string;
  path: string;
  fileName?: string;
  size?: number;
  width?: number;
  height?: number;
  /** 0 普通图 / 1 动画表情；缺省 0。 */
  subType?: number;
  fingerprint?: MfMediaFingerprint;
  download?: { fileToken: string; originalUrl?: string };
}

/** 语音：`path` 是本机 SILK / 音频文件路径；给 `fingerprint` 时可没有本机文件。 */
export interface MfRecordSeg extends MfMediaPreview {
  t: 'record';
  id: string;
  path: string;
  fileName?: string;
  size?: number;
  /** 时长（秒）。 */
  duration?: number;
  fingerprint?: MfMediaFingerprint;
}

/** 视频：`path` 是本机视频路径；`thumbPath` 可选封面；给 `fingerprint` 时可没有本机文件。 */
export interface MfVideoSeg extends MfMediaPreview {
  t: 'video';
  id: string;
  path: string;
  fileName?: string;
  size?: number;
  thumbPath?: string;
  duration?: number;
  width?: number;
  height?: number;
  fingerprint?: MfMediaFingerprint;
}

/** 文件：`path` 是本机绝对路径，发送时走文件管线真实上传（群/私聊各有编码）。 */
export interface MfFileSeg {
  t: 'file';
  id: string;
  path: string;
  fileName?: string;
  size?: number;
  chatFile?: ChatFileForwardSource;
}

/** JSON / Ark 卡片（一段 JSON 文本）。 */
export interface MfArkSeg {
  t: 'ark';
  id: string;
  arkData: string;
}

/** XML 卡片。 */
export interface MfXmlSeg {
  t: 'xml';
  id: string;
  xmlContent: string;
  subType?: number;
}

/** Markdown 卡片。 */
export interface MfMarkdownSeg {
  t: 'markdown';
  id: string;
  content: string;
  summary?: string;
  flashTransferInfo?: Extract<SendElement, { kind: 'markdown' }>['flashTransferInfo'];
}

/** 表情弹射。 */
export interface MfEmojiBounceSeg {
  t: 'emojiBounce';
  id: string;
  faceId: number;
  count?: number;
  name?: string;
}

/** 引用一个**已存在**的长消息（resId）—— 即「转发一张聊天记录卡片」。 */
export interface MfCardSeg {
  t: 'card';
  id: string;
  resId: string;
  /**
   * 原卡片 JSON 里的 `uniseq` —— Ark 的 `meta.detail.uniseq` / MULTI_MSG 的
   * `sessionId`(48603，XML 里是 `m_fileName`)。
   *
   * 再转发时必须**原样**交给协议层的 `forwardUuid`：收端展开外层长消息时按
   * `uniseq ↔ actionCommand` 找随包带下来的内层（piggyback），丢了就只能看到一张
   * 打不开的空卡。
   */
  uniseq?: string;
  /** 原卡片 XML / Ark 里的预览：标题（source）。 */
  source?: string;
  /** 原卡片预览的摘要（`查看N条转发消息`）。 */
  summary?: string;
  /** 原卡片预览的前几行（`昵称: 内容`）。 */
  news?: { text: string }[];
  /** 原卡片的条数（XML 的 `tSum`）。 */
  tSum?: number;
}

/**
 * 原样保留的「已渲染元素」段 —— 渲染与发送解耦的那一层。
 *
 * 渲染层（QqMessageContent）认识的每一种元素都能原封不动地进来，不再因为「这个分段
 * 模型没有对应的可发送分支」而在导入时被丢弃或拍扁成文本。`element` 就是渲染视图
 * （`{type,data}`），{@link segsToRenderElements} 把它原样交给 QqMessageContent ——
 * 画出来和主消息面板一模一样：图片走 CDN、文件卡显示图标 + 文件名 + 大小、红包 /
 * 通话 / 在线文件 / 位置共享 / 长消息 / 群收款 / 动态 / 机器人按钮各走自己的组件。
 *
 * **发送**与渲染刻意分开：协议只有 text/at/face/mface/reply/ark/xml/markdown/poke/
 * emojiBounce/forward 这些可直接表达的元素，外加需要本机文件才能上传的
 * image/record/video/file；像「红包卡片」「通话记录」「位置共享」这类没有对应发送
 * 形态、或本机没有缓存文件的媒体，协议层发不出**它本身**。这时 `sendText` 给出一个
 * 等价文本（`[文件: 报表.xlsx]` / `[红包/转账]`…），发送时按它降级 —— 与改造前完全
 * 一致的行为，只是**预览不再跟着一起降级**。`sendText` 为空表示不参与发送（例如
 * 纯展示用的灰条）；{@link validateSeg} 会据此决定要不要拦下。
 */
export interface MfOpaqueSeg {
  t: 'opaque';
  id: string;
  /** 渲染视图元素：预览原样交给 QqMessageContent。 */
  element: MfElement;
  /** 发送时的等价文本（协议发不出这个元素本体的降级）；空 = 不发送这一段。 */
  sendText?: string;
}

/**
 * 嵌套转发节点：内容是一串分段。**当 {@link MfNodeSeg.segs} 全是 `node` 段时，
 * 这个节点就是一段嵌套的合并转发**（对齐协议的 `ForwardNode.innerForward`）。
 */
export interface MfNodeSeg {
  t: 'node';
  id: string;
  userUin: string;
  nickname: string;
  time: number;
  msgSeq?: number;
  clientSeq?: number;
  segs: MfSeg[];
  sourceCompositionId?: string;
  decoration?: MfDecoration;
}

export type MfSeg =
  | MfTextSeg
  | MfAtSeg
  | MfReplySeg
  | MfFaceSeg
  | MfMfaceSeg
  | MfImageSeg
  | MfRecordSeg
  | MfVideoSeg
  | MfFileSeg
  | MfArkSeg
  | MfXmlSeg
  | MfMarkdownSeg
  | MfEmojiBounceSeg
  | MfCardSeg
  | MfOpaqueSeg
  | MfNodeSeg;

/**
 * 可**手工新建**的分段类型（「添加段」菜单 / {@link blankSeg} 用）。
 *
 * 刻意排除 `opaque`：它是「从真实消息原样导入」的容器段，只能由
 * {@link codecElementToSeg} / {@link renderElementsToSegs} 生成，编辑器不提供入口
 * （它没有可编辑的字段，编辑它就等于把它降级成别的段、丢掉原始数据）。
 */
export type MfSegKind = Exclude<MfSeg['t'], 'opaque'>;

/**
 * 逐条消息装扮（列 40801 解出）。
 *
 * `fontId1Raw` / `fontId2Raw` 是字体两个槽位的**原始 wire 值**（可选 —— 旧草稿
 * 里没有），转发时原样抄进节点，绝不用 `fontId` 反推（那样会丢 bit 16 标志位，
 * 见 codec 的 `MsgDecoration.fontId2Raw`）。
 */
export interface MfDecoration {
  bubbleId: number;
  fontId: number;
  widgetId: number;
  /** 41525 原值 → elem `font.fontId1`(tag 56)。0 / 缺省 = 未设置。 */
  fontId1Raw?: number;
  /** 41531 原值 → elem `font.fontId2`(tag 15)，含标志位。0 / 缺省 = 未设置。 */
  fontId2Raw?: number;
}

/** 一条预览消息。 */
export interface MfNode {
  /** 本地稳定 id（排序 / React key）。 */
  id: string;
  sender: MfSender;
  /** 内容分段，原样保留。 */
  segs: MfSeg[];
  /** 展示时间（unix 秒）。 */
  time: number;
  msgSeq?: number;
  clientSeq?: number;
  /** 逐条消息装扮（列 40801）。0 = 未设置。 */
  decoration?: MfDecoration;
  /** 来源消息 msgId（从真实消息带入时存在）。 */
  sourceMsgId?: string;
  sourceCompositionId?: string;
}

/** 一份「合成聊天记录」草稿。 */
export interface MfDraft {
  version?: string | null;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  nodes: MfNode[];
}

/** 转发目标（一个会话）。 */
export interface MfTarget {
  /** 会话稳定 id（模板层 Conversation.id）。 */
  id: string;
  kind: 'c2c' | 'group';
  /** c2c → 对方 uid；group → 群号。 */
  conv: string;
  name: string;
  aliases?: readonly string[];
  avatarUrl: string | null;
  /** 在转发目标选择器中归入独立的群助手入口。 */
  groupAssistant?: boolean;
}

export type ForwardedConversationTarget = MfTarget & { messageId?: string; seq?: string };

let idSeq = 0;

/** 本地唯一 id。`crypto.randomUUID` 可用就用它，否则退化为递增序号。 */
export function mfId(prefix = 'mf'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* fall through */
  }
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq}`;
}

/** unix 秒（缺省现在）。 */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** 一份空草稿。 */
export function createEmptyDraft(): MfDraft {
  const now = nowSeconds();
  return { id: mfId('draft'), title: '', createdAt: now, updatedAt: now, nodes: [] };
}

/** 由发送者信息造一条空消息。 */
export function createNode(
  sender: MfSender,
  segs: MfSeg[] = [],
  time = nowSeconds(),
  source?: { msgSeq?: string; clientSeq?: string },
): MfNode {
  return { id: mfId('node'), sender, segs, time, ...forwardSequences(source) };
}

export function forwardSequence(value: unknown): number | undefined {
  const seq = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof seq === 'number' && Number.isInteger(seq) && seq > 0 && seq <= 0xffff_ffff) return seq;
}

function forwardSequences(source?: { msgSeq?: unknown; clientSeq?: unknown }) {
  const msgSeq = forwardSequence(source?.msgSeq);
  const clientSeq = forwardSequence(source?.clientSeq);
  return { ...(msgSeq ? { msgSeq } : {}), ...(clientSeq ? { clientSeq } : {}) };
}

/** 新建一个空白分段（带稳定 id）。 */
export function blankSeg(t: MfSegKind): MfSeg {
  const id = mfId('seg');
  switch (t) {
    case 'text':
      return { t, id, text: '' };
    case 'at':
      return { t, id, uid: '', uin: '', name: '' };
    case 'reply':
      return { t, id, origMsgSeq: 0 };
    case 'face':
      return { t, id, faceId: 0, faceText: '' };
    case 'mface':
      return { t, id, marketEmoticonId: '', emojiPackId: 0 };
    case 'image':
      return { t, id, path: '' };
    case 'record':
      return { t, id, path: '' };
    case 'video':
      return { t, id, path: '' };
    case 'file':
      return { t, id, path: '' };
    case 'ark':
      return { t, id, arkData: '' };
    case 'xml':
      return { t, id, xmlContent: '' };
    case 'markdown':
      return { t, id, content: '' };
    case 'emojiBounce':
      return { t, id, faceId: 182, count: 10, name: '' };
    case 'card':
      return { t, id, resId: '' };
    case 'node':
      return { t, id, userUin: '', nickname: '', time: nowSeconds(), segs: [] };
  }
}

/**
 * 一段空白「聊天记录」（嵌套转发）。发送者默认沿用所在消息的发送人，用户可在
 * 卡片里改 —— 这样「插入聊天记录」只要点一下就能得到一个可编辑的空壳。
 */
export function blankNestedRecordSeg(sender?: { uin?: string; name?: string }): MfNodeSeg {
  return {
    t: 'node',
    id: mfId('seg'),
    userUin: sender?.uin ?? '',
    nickname: sender?.name ?? '',
    time: nowSeconds(),
    segs: [],
  };
}

/** 头像：永远按 uin 拼（不依赖数据库里可能过期 / 裂图的外链）。 */
export function senderAvatarUrl(uin: string | undefined | null): string | null {
  return uin && uin !== '0' ? `https://thirdqq.qlogo.cn/g?b=sdk&s=0&nk=${uin}` : null;
}

// ───────────────────────────── 展示 / 摘要 ─────────────────────────────

/** 单个分段的纯文本摘要（chip / 列表预览用）。 */
export function segLabel(seg: MfSeg): string {
  switch (seg.t) {
    case 'text':
      return seg.text;
    case 'at':
      return seg.all ? '@全体成员' : `@${seg.name || seg.uin || seg.uid}`;
    case 'reply':
      return `[引用${seg.summary ? `: ${seg.summary}` : ''}]`;
    case 'face':
      return seg.faceText ? `[${seg.faceText}]` : '[表情]';
    case 'mface':
      return '[商城表情]';
    case 'image':
      return '[图片]';
    case 'record':
      return seg.duration ? `[语音 ${Math.round(seg.duration)}"]` : '[语音]';
    case 'video':
      return '[视频]';
    case 'file':
      return `[文件${seg.fileName ? `: ${seg.fileName}` : ''}]`;
    case 'ark':
      return '[JSON卡片]';
    case 'xml':
      return '[XML卡片]';
    case 'markdown':
      return '[Markdown]';
    case 'emojiBounce':
      return '[表情弹射]';
    case 'card':
      return '[聊天记录]';
    case 'opaque':
      return opaqueLabel(seg.element) || '[消息]';
    case 'node':
      return '[聊天记录]';
  }
}

/** 一个分段「有内容」吗（空文本 / 空卡片不算）。 */
export function segHasContent(seg: MfSeg): boolean {
  switch (seg.t) {
    case 'text':
      return seg.text.trim().length > 0;
    case 'at':
      return Boolean(seg.uid || seg.uin);
    case 'reply':
      return seg.origMsgSeq > 0;
    case 'face':
      return seg.faceId > 0 || seg.faceText.length > 0;
    case 'mface':
      return seg.marketEmoticonId.length > 0;
    case 'image':
    case 'record':
    case 'video':
      // 有指纹（资源已在服务端）时不需要本机文件也算有内容。
      return seg.path.trim().length > 0 || Boolean(seg.fingerprint);
    case 'file':
      return seg.path.trim().length > 0 || Boolean(seg.chatFile);
    case 'ark':
      return seg.arkData.trim().length > 0;
    case 'xml':
      return seg.xmlContent.trim().length > 0;
    case 'markdown':
      return seg.content.trim().length > 0;
    case 'emojiBounce':
      return seg.faceId > 0;
    case 'card':
      return seg.resId.trim().length > 0;
    case 'opaque':
      // 只要渲染元素在，这一段就画得出来（媒体有没有本机文件不影响「有内容」——
      // 这正是以前把「没下载的文件」判成空、进而拍扁成文本的那处错误）。
      return Boolean(seg.element?.type);
    case 'node':
      return seg.segs.some(segHasContent);
  }
}

/** 一条预览消息的纯文本摘要（列表 / 卡片预览用）。 */
export function summarizeNode(node: MfNode): string {
  for (const seg of node.segs) {
    if (seg.t === 'text' && seg.text.trim()) return truncate(seg.text.trim(), 40);
    if (seg.t === 'at') return segLabel(seg);
    if (seg.t !== 'text') {
      const label = segLabel(seg);
      if (label) return label;
    }
  }
  return '[消息]';
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 由一组预览消息生成卡片标题（QQ 同款）。
 *
 * 群聊来源固定使用「群聊的聊天记录」，不受发送目标或发言人数影响。
 * 其他来源取不同的昵称去重：
 *   - 0 个 → 「聊天记录」；
 *   - 1 ~ 2 个 → 「A的聊天记录」/「A和B的聊天记录」；
 *   - 3 个及以上 → 「群聊的聊天记录」（不再拼一串「A和B和C…」）。
 *
 * 与协议层 `deriveInnerSource` 同口径，乐观卡片和收端真卡片才不会看出差异。
 */
export function draftTitle(nodes: MfNode[], sourceKind?: 'c2c' | 'group'): string {
  if (sourceKind === 'group') return '群聊的聊天记录';
  const names: string[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const name = node.sender?.name?.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= 4) break;
  }
  if (names.length === 0) return '聊天记录';
  if (names.length > 2) return '群聊的聊天记录';
  return `${names.join('和')}的聊天记录`;
}

/** 一条消息内容里是否「只有嵌套节点」（= 它本身就是一段嵌套转发）。 */
export function isNestedContent(segs: MfSeg[]): boolean {
  return segs.length > 0 && segs.every((seg) => seg.t === 'node');
}

// ──────────────────── 外层卡片预览（乐观渲染用） ────────────────────

/** 外层「聊天记录」卡片的预览（标题 / 摘要 / 前 4 行）。 */
export interface MfCardPreview {
  /** `A和B的聊天记录`。 */
  source: string;
  /** `查看N条转发消息`。 */
  summary: string;
  /** 前 4 行 `昵称: 内容摘要`。 */
  news: string[];
  /** 总条数。 */
  tSum: number;
}

/**
 * 一条消息的**卡片预览行文本** —— 与协议层 `previewFromElements` 同口径。
 *
 * 只处理收端卡片摘要认识的那几类（文本 / 图片 / 语音 / 视频 / 文件 / 聊天记录 /
 * Markdown / 卡片 / 表情），其余返回 ''（这一行退回只显示昵称）。刻意与
 * `@weqbot/protocol` 的实现对齐，乐观卡片和同步回来的真卡片才不会看出差异。
 */
function previewTextOfSegs(segs: MfSeg[]): string {
  for (const seg of segs) {
    switch (seg.t) {
      case 'text':
        if (seg.text.trim()) return seg.text.slice(0, 30);
        break;
      case 'image':
        return '[图片]';
      case 'record':
        return '[语音]';
      case 'video':
        return '[视频]';
      case 'file':
        return '[文件]';
      case 'card':
      case 'node':
        return '[聊天记录]';
      case 'markdown':
        return '[Markdown]';
      case 'ark':
      case 'xml':
        return '[卡片]';
      case 'emojiBounce':
        return '[表情弹射]';
      case 'face':
      case 'mface':
        return '[表情]';
      case 'opaque':
        return opaqueLabel(seg.element);
      default:
        break;
    }
  }
  return '';
}

/**
 * 草稿 → 外层卡片预览（乐观渲染用）。
 *
 * 标题沿用草稿并透传到发送卡片；预览行与 `@weqbot/protocol` 的
 * buildForwardCardMeta 同口径，同步到位时不会出现视觉跳变。
 */
export function draftCardPreview(draft: MfDraft): MfCardPreview {
  const nodes = draft.nodes.filter((node) => node.segs.some(segHasContent));
  return {
    source: draft.title || draftTitle(nodes),
    summary: `查看${nodes.length}条转发消息`,
    tSum: nodes.length,
    news: nodes.slice(0, 4).map((node) => {
      const name = node.sender?.name?.trim() || node.sender?.uin?.trim() || 'QQ用户';
      const preview = previewTextOfSegs(node.segs);
      return preview ? `${name}: ${preview}` : name;
    }),
  };
}

// ───────────────────────── 分段 → 渲染视图（预览） ─────────────────────────

const MEDIA_LABEL: Record<string, string> = {
  pic: '[图片]',
  video: '[视频]',
  ptt: '[语音]',
  file: '[文件]',
  mface: '[商城表情]',
  ark: '[卡片]',
  multiMsg: '[聊天记录]',
  markdown: '[Markdown]',
  call: '[通话]',
  wallet: '[红包/转账]',
  qqDynamic: '[动态]',
  onlineFile: '[在线文件]',
  onlineFolder: '[在线文件夹]',
  grayTipRevoke: '[撤回]',
  grayTipPoke: '[戳一戳]',
  grayTipGroup: '[群提示]',
  grayTipXml: '[提示]',
  grayTipFileRecv: '[文件传输完成]',
  grayTipTempSession: '[临时会话]',
  shareLocation: '[位置共享]',
  emojiBounce: '[表情弹射]',
  unknown: '[消息]',
};

/**
 * 一个**渲染元素**的纯文本摘要 —— 供 {@link segLabel} / {@link previewTextOfSegs} 给
 * opaque 段（以及任何没有专用分段类型的元素）生成一行说明。
 *
 * 优先取元素自带的可见文本（文本 / 提示 / 文件名 / 卡片摘要），取不到才退到
 * {@link MEDIA_LABEL} 的固定标签 —— 这样「文件」会显示成 `[文件: 报表.xlsx]` 而不是
 * 干巴巴的 `[文件]`，长文本消息也能显示出正文的开头。
 */
function opaqueLabel(element: MfElement | undefined): string {
  const type = element?.type ?? '';
  const data = (element?.data ?? {}) as Record<string, unknown>;
  const text =
    str(data, 'textContent') ||
    str(data, 'markdownTextSummary') ||
    str(data, 'markdownContent') ||
    str(data, 'fileName') ||
    str(data, 'callSummary') ||
    str(data, 'shareLocationText');
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized) {
    if (type === 'file') return `[文件: ${normalized}]`;
    if (type === 'pic') return `[图片] ${normalized}`;
    if (type === 'video') return `[视频] ${normalized}`;
    if (type === 'ptt') return '[语音]';
    return normalized.slice(0, 40);
  }
  return MEDIA_LABEL[type] ?? (type ? `[${type}]` : '');
}

/** 图片渲染元素：带上 `localPath`，预览层据此直接从本机文件取图（见 QqImage）。 */
function imageRenderElement(seg: MfImageSeg): MfElement {
  // 没有本机文件（免字节转发）时退回原始渲染元素：图片卡走 CDN / 占位，别画个空框。
  if (!seg.path && seg.preview) return seg.preview;
  return {
    type: 'pic',
    data: {
      fileName: seg.fileName ?? basename(seg.path),
      fileSize: seg.size ?? 0,
      imgWidth: seg.width ?? 0,
      imgHeight: seg.height ?? 0,
      // imgType / isOriginal 只为渲染层不取值错误，给合理默认。
      imgType: 1001,
      isOriginal: true,
      subType: seg.subType ?? 0,
      localPath: seg.path,
    },
  };
}

/**
 * 语音渲染元素：`ptt` 走 QqVoice。`localPath` 让预览从本机取音频（SILK 由主进程解码
 * 成 WAV，见 media_protocol 的 `localfilevoice`），`pttDuration` 决定时长文案与波形宽度。
 */
function recordRenderElement(seg: MfRecordSeg): MfElement {
  if (!seg.path && seg.preview) return seg.preview;
  return {
    type: 'ptt',
    data: {
      fileName: seg.fileName ?? basename(seg.path),
      fileSize: seg.size ?? 0,
      pttDuration: seg.duration ?? 0,
      localPath: seg.path,
    },
  };
}

/** 视频渲染元素：`localPath` 让预览直接播本机文件（封面用 `thumbLocalPath`）。 */
function videoRenderElement(seg: MfVideoSeg): MfElement {
  if (!seg.path && seg.preview) return seg.preview;
  return {
    type: 'video',
    data: {
      fileName: seg.fileName ?? basename(seg.path),
      fileSize: seg.size ?? 0,
      videoWidth: seg.width ?? 0,
      videoHeight: seg.height ?? 0,
      videoDuration: seg.duration ?? 0,
      localPath: seg.path,
      ...(seg.thumbPath ? { thumbLocalPath: seg.thumbPath } : {}),
    },
  };
}

/** 文件渲染元素：`file` 走 QqFile 卡片（图标按后缀 + 文件名 + 大小）。 */
function fileRenderElement(seg: MfFileSeg): MfElement {
  return {
    type: 'file',
    data: {
      fileName: seg.fileName ?? basename(seg.path),
      fileSize: seg.size ?? 0,
      localPath: seg.path,
      ...(seg.chatFile ? { fileToken: seg.chatFile.token, chatFile: seg.chatFile } : {}),
    },
  };
}

/**
 * 分段 → 渲染视图元素（**预览**用）。
 *
 * 渲染层认识 text / at / face / pic / ptt / video / file / mface / ark / markdown /
 * multiMsg / emojiBounce —— 每个分段都映射成**和消息查看页面同一套**渲染元素
 * （媒体带 `localPath`，预览直接读本机文件），预览因此与真实消息渲染一致。
 *
 * 嵌套节点（`node` 段）不在这里处理：调用方应先看 {@link isNestedContent}，
 * 是嵌套内容就交给专门的预览组件。
 */
export function segsToRenderElements(segs: MfSeg[]): MfElement[] {
  const out: MfElement[] = [];
  for (const seg of segs) {
    // 空段（还没选文件的媒体、还没填序号的引用…）发送时会被过滤掉，预览也不画 ——
    // 否则会出现一个「未找到」占位，和发出去的样子对不上。
    if (!segHasContent(seg)) continue;
    switch (seg.t) {
      case 'text':
        out.push({ type: 'text', data: { textContent: seg.text } });
        break;
      case 'at':
        out.push({
          type: 'at',
          data: {
            textContent: seg.all ? '@全体成员 ' : `@${seg.name || seg.uin || seg.uid} `,
            atTargetUid: seg.all ? 'all' : seg.uid,
          },
        });
        break;
      case 'face':
        out.push({
          type: 'face',
          data: { faceId: seg.faceId, faceText: seg.faceText || '表情', subType: 1 },
        });
        break;
      case 'mface':
        out.push({
          type: 'mface',
          data: {
            marketEmoticonIdHex: seg.marketEmoticonId.toLowerCase(),
            emojiPackId: seg.emojiPackId,
            encryptKey: seg.encryptKey ?? '',
            previewWidth: seg.previewWidth ?? 300,
            previewHeight: seg.previewHeight ?? 300,
            isAnimated: true,
          },
        });
        break;
      case 'image':
        out.push(imageRenderElement(seg));
        break;
      case 'reply':
        out.push({
          type: 'reply',
          data: {
            origMsgSeq: seg.origMsgSeq,
            ...(seg.origSenderUin !== undefined ? { origSenderUin: seg.origSenderUin } : {}),
            ...(seg.origMsgTime !== undefined ? { origMsgTime: seg.origMsgTime } : {}),
            ...(seg.senderName ? { origSenderDisplayName: seg.senderName } : {}),
            origElements: seg.summary ? [{ type: 'text', data: { textContent: seg.summary } }] : [],
          },
        });
        break;
      case 'ark':
        out.push({ type: 'ark', data: { arkData: seg.arkData } });
        break;
      case 'xml':
        // XML 卡片发出去后收端是 richMsg(serviceId=35) → 解成 multiMsg，视图层靠
        // 同一段 XML 出卡片（标题 / 预览行 / 摘要），所以预览也走 multiMsg。
        out.push({
          type: 'multiMsg',
          data: { xmlContent: seg.xmlContent, resId: '', sessionId: '' },
        });
        break;
      case 'markdown':
        out.push({
          type: 'markdown',
          data: {
            markdownContent: seg.content,
            markdownTextSummary: seg.summary ?? '',
            markdownMeta: {},
            ...(seg.flashTransferInfo ? { flashTransferInfo: seg.flashTransferInfo } : {}),
          },
        });
        break;
      case 'card':
        out.push({
          type: 'multiMsg',
          data: { resId: seg.resId, xmlContent: '', sessionId: seg.uniseq ?? '' },
        });
        break;
      case 'record':
        out.push(recordRenderElement(seg));
        break;
      case 'video':
        out.push(videoRenderElement(seg));
        break;
      case 'file':
        out.push(fileRenderElement(seg));
        break;
      case 'emojiBounce':
        out.push({
          type: 'emojiBounce',
          data: {
            emojiBounceId: seg.faceId,
            ...(seg.name ? { emojiBounceName: seg.name } : {}),
            emojiBounceTextSummary: seg.name ? `[${seg.name}]` : '[表情弹射]',
          },
        });
        break;
      case 'opaque':
        // 原样交给 QqMessageContent：它认识的所有元素（图片 / 视频 / 文件 / 语音 /
        // 红包 / 通话 / 在线文件 / 位置共享 / 长消息 / 群收款 / 动态 / 机器人按钮 /
        // 灰条…）都由它自己选合适的组件画，这里一个字都不改。
        out.push(seg.element);
        break;
      case 'node':
        // 嵌套内容由调用方先判 isNestedContent 交给专门的卡片组件，走不到这里；
        // 万一是混排残渣也退化成标签，至少不静默丢内容。
        out.push({ type: 'text', data: { textContent: segLabel(seg) } });
        break;
    }
  }
  return out;
}

// ─────────────────────── 分段 → 协议发送元素（发送） ───────────────────────

/**
 * 把一个普通分段转成协议发送元素（媒体给本机绝对路径 `source`，发送时真实上传）。
 * 嵌套节点 / 空分段不应该走到这里。
 */
export function segToSendElement(seg: MfSeg, kind?: 'c2c' | 'group'): SendElement {
  switch (seg.t) {
    case 'text':
      return { kind: 'text', textContent: seg.text };
    case 'at':
      return seg.all
        ? { kind: 'at', all: true, textContent: '@全体成员 ' }
        : {
            kind: 'at',
            ...(seg.uin ? { atTargetUin: Number(seg.uin) || undefined } : {}),
            ...(seg.uid ? { atTargetUid: seg.uid } : {}),
            ...(seg.name ? { textContent: `@${seg.name} ` } : {}),
          };
    case 'face':
      return {
        kind: 'face',
        faceId: seg.faceId,
        ...(seg.faceText ? { faceText: seg.faceText } : {}),
      };
    case 'mface':
      return {
        kind: 'mface',
        marketEmoticonId: seg.marketEmoticonId,
        emojiPackId: seg.emojiPackId,
        ...(seg.faceName ? { faceName: seg.faceName } : {}),
        ...(seg.encryptKey ? { encryptKey: seg.encryptKey } : {}),
        ...(seg.previewWidth ? { previewWidth: seg.previewWidth } : {}),
        ...(seg.previewHeight ? { previewHeight: seg.previewHeight } : {}),
      };
    case 'image': {
      // 有 fingerprint 就是「转发已有图片」：source 可以是空的（协议层走免字节上传）。
      const fileToken = seg.preview?.data ? str(seg.preview.data, 'fileToken') : '';
      const originalUrl = seg.preview?.data ? str(seg.preview.data, 'originalUrl') : '';
      const download =
        seg.download ??
        (fileToken ? { fileToken, ...(originalUrl ? { originalUrl } : {}) } : undefined);
      return {
        kind: 'image',
        source: seg.path,
        ...(download ? { download } : {}),
        ...(seg.fileName ? { fileName: seg.fileName } : {}),
        ...(seg.subType !== undefined ? { subType: seg.subType } : {}),
        ...(seg.width ? { width: seg.width } : {}),
        ...(seg.height ? { height: seg.height } : {}),
        ...(!seg.path.trim() && seg.fingerprint ? { fingerprint: seg.fingerprint } : {}),
      };
    }
    case 'record':
      return {
        kind: 'record',
        source: seg.path,
        ...(seg.fileName ? { fileName: seg.fileName } : {}),
        ...(seg.duration !== undefined ? { duration: seg.duration } : {}),
        ...(!seg.path.trim() && seg.fingerprint ? { fingerprint: seg.fingerprint } : {}),
      };
    case 'video':
      return {
        kind: 'video',
        source: seg.path,
        ...(seg.thumbPath ? { thumb: seg.thumbPath } : {}),
        ...(seg.fileName ? { fileName: seg.fileName } : {}),
        ...(seg.duration !== undefined ? { duration: seg.duration } : {}),
        ...(seg.width ? { width: seg.width } : {}),
        ...(seg.height ? { height: seg.height } : {}),
        ...(!seg.path.trim() && seg.fingerprint ? { fingerprint: seg.fingerprint } : {}),
      };
    case 'file':
      return {
        kind: 'file',
        source: seg.path,
        ...(seg.fileName ? { fileName: seg.fileName } : {}),
        ...(seg.chatFile ? { chatFile: seg.chatFile } : {}),
      };
    case 'ark':
      return { kind: 'ark', arkData: seg.arkData };
    case 'xml':
      return {
        kind: 'xml',
        xmlContent: seg.xmlContent,
        ...(seg.subType ? { subType: seg.subType } : {}),
      };
    case 'markdown':
      return {
        kind: 'markdown',
        markdownContent: seg.content,
        ...(seg.summary ? { markdownTextSummary: seg.summary } : {}),
        ...(seg.flashTransferInfo ? { flashTransferInfo: seg.flashTransferInfo } : {}),
      };
    case 'emojiBounce':
      return {
        kind: 'emojiBounce',
        faceId: seg.faceId,
        ...(seg.count !== undefined ? { count: seg.count } : {}),
        ...(seg.name ? { name: seg.name } : {}),
      };
    case 'reply':
      return {
        kind: 'reply',
        origMsgSeq:
          kind === 'group' ? (forwardSequence(seg.origMsgIndex) ?? seg.origMsgSeq) : seg.origMsgSeq,
        ...(seg.origSenderUin !== undefined ? { origSenderUin: seg.origSenderUin } : {}),
        ...(seg.origMsgTime !== undefined ? { origMsgTime: seg.origMsgTime } : {}),
        ...(seg.summary?.trim()
          ? { origElements: [{ kind: 'text', textContent: seg.summary }] }
          : {}),
      };
    case 'card':
      // uniseq + 原卡片预览一并带过去：协议层把它当 `forwardUuid`（收端按它匹配
      // 随包 piggyback 的内层），预览字段让再转发出去的卡片仍有封面预览行。
      return {
        kind: 'forward',
        resId: seg.resId,
        ...(seg.uniseq?.trim() ? { forwardUuid: seg.uniseq.trim() } : {}),
        ...(seg.source ? { forwardSource: seg.source } : {}),
        ...(seg.summary ? { forwardSummary: seg.summary } : {}),
        ...(seg.news && seg.news.length > 0 ? { forwardNews: seg.news } : {}),
        ...(seg.tSum ? { forwardTSum: seg.tSum } : {}),
      };
    case 'opaque':
      // 协议发不出这个元素本体，退化成它等价的一段文本 —— 与改造前的发送行为一致。
      // 调用方（{@link segsToSendElements}）已保证走到这里的 opaque 都有 sendText。
      return { kind: 'text', textContent: seg.sendText ?? segLabel(seg) };
    case 'node':
      throw new Error('嵌套转发节点不能作为普通发送元素（应走 innerForward）');
  }
}

/**
 * 这一段**能发出去**吗。
 *
 * 与 {@link segHasContent} 的分工：那个决定「画不画」（包括 protocol 发不出、但收端
 * 能显示的灰条 / 红包卡之类），这个决定「发不发」。opaque 段没有 `sendText` 时只能
 * 渲染、不能发送（典型是各类灰条）—— 它照样画在预览里，只是不参与这次转发，
 * 和改造前「导入时就把它丢掉」的结果在收端一致，但用户在预览里能看见它没被带上。
 */
export function segIsSendable(seg: MfSeg): boolean {
  if (seg.t !== 'opaque') return segHasContent(seg);
  return segHasContent(seg) && Boolean(seg.sendText?.trim());
}

/** 一组分段里有没有**能发送**的内容。 */
export function segsHaveSendableContent(segs: MfSeg[]): boolean {
  return segs.some(segIsSendable);
}

/** 分段数组 → 发送元素数组（要求全部是非 node 段；不可发送的 opaque 段被跳过）。 */
export function segsToSendElements(segs: MfSeg[], kind?: 'c2c' | 'group'): SendElement[] {
  const usable = segs.filter(segIsSendable);
  if (usable.length === 0) throw new Error('转发节点内容为空');
  if (usable.some((seg) => seg.t === 'node')) {
    throw new Error('一个节点里不能把嵌套转发和普通内容混在一起');
  }
  return usable.map((seg) => segToSendElement(seg, kind));
}

/**
 * 逐条消息装扮（列 40801 的 `{bubbleId,fontId,widgetId}`）→ 协议节点的 `dress`。
 *
 * 三项全 0 / 缺省时返回 undefined —— 不传 `dress` 就不会往节点里多写一个字节
 * （见 @weqbot/protocol 的 `buildDressElems`）。
 *
 * 字体走 **原值透传**（`fontId1Raw` / `fontId2Raw`），不做任何换算：40801 的
 * `41525` / `41531` 与 elem 的 tag 56 / tag 15 是恒等映射，`fontId` 只是解码出来给
 * 人看 / 查资源的，用它反推会丢掉 `41531` 的 bit 16 标志位。
 */
function decorationToDress(
  decoration: MfDecoration | undefined,
): SendForwardNodeInput['dress'] | undefined {
  if (!decoration) return undefined;
  const dress: NonNullable<SendForwardNodeInput['dress']> = {};
  if (decoration.bubbleId > 0) dress.bubbleId = decoration.bubbleId;
  const fontId1Raw = decoration.fontId1Raw ?? 0;
  const fontId2Raw = decoration.fontId2Raw ?? 0;
  // 只在**真的有字体**时透传：`41531 = 65536`（低 16 位为 0）只是标志位、没有字体，
  // 写出去只会多一个空字体 elem。
  const hasFont = fontId1Raw > 0 || (fontId2Raw & 0xffff) > 0;
  if (hasFont) {
    if (fontId1Raw > 0) dress.fontId1Raw = fontId1Raw;
    if (fontId2Raw > 0) dress.fontId2Raw = fontId2Raw;
  }
  if (decoration.widgetId > 0) dress.widgetId = decoration.widgetId;
  return Object.keys(dress).length > 0 ? dress : undefined;
}

/** 一个普通预览消息 → 协议节点（内容为元素）。 */
export function nodeToSendNode(node: MfNode, kind?: 'c2c' | 'group'): SendForwardNodeInput {
  const uin = Number(node.sender?.uin) || 0;
  const inner = isNestedContent(node.segs) ? nestedSegsToSendNodes(node.segs, kind) : undefined;
  const dress = decorationToDress(node.decoration);
  return {
    ...(uin > 0 ? { userUin: uin } : {}),
    ...(node.sender?.name ? { nickname: node.sender.name } : {}),
    ...(node.time ? { time: node.time } : {}),
    ...forwardSequences(node),
    ...(dress ? { dress } : {}),
    elements: inner ? [] : segsToSendElements(node.segs, kind),
    ...(inner ? { innerForward: inner } : {}),
  };
}

/** 嵌套转发内容（全是 node 段）→ 协议 `innerForward` 节点数组。 */
export function nestedSegsToSendNodes(
  segs: MfSeg[],
  kind?: 'c2c' | 'group',
): SendForwardNodeInput[] {
  const nodes: SendForwardNodeInput[] = [];
  for (const seg of segs) {
    if (seg.t !== 'node') continue;
    // 记录里还没写内容的消息不占位置（用户随手加了一条空消息也能发）。
    if (!seg.segs.some(segHasContent)) continue;
    const uin = Number(seg.userUin) || 0;
    const inner = isNestedContent(seg.segs) ? nestedSegsToSendNodes(seg.segs, kind) : undefined;
    const dress = decorationToDress(seg.decoration);
    nodes.push({
      ...(uin > 0 ? { userUin: uin } : {}),
      ...(seg.nickname ? { nickname: seg.nickname } : {}),
      ...(seg.time ? { time: seg.time } : {}),
      ...forwardSequences(seg),
      ...(dress ? { dress } : {}),
      elements: inner ? [] : segsToSendElements(seg.segs, kind),
      ...(inner ? { innerForward: inner } : {}),
    });
  }
  if (nodes.length === 0) throw new Error('嵌套转发内容为空');
  return nodes;
}

/** 草稿 → 协议节点数组。发送前会先做 {@link validateDraft} 校验。 */
export function draftToSendNodes(draft: MfDraft, kind?: 'c2c' | 'group'): SendForwardNodeInput[] {
  if (draft.nodes.length === 0) throw new Error('合并转发至少需要一条预览消息');
  // 只发**发得出去**的消息：一条消息如果全是纯展示元素（灰条…），它在服务端会变成
  // 一个空节点，不如整条跳过 —— 这与改造前「这些元素根本进不来」的收端结果一致。
  const sendable = draft.nodes.filter((node) => segsHaveSendableContent(node.segs));
  if (sendable.length === 0) throw new Error('这些内容发不出去');
  return sendable.map((node) => nodeToSendNode(node, kind));
}

/** 「复制 JSON」用的可读载荷（协议发送形状；校验不过时给出原因而不是抛错）。 */
export function draftToJson(draft: MfDraft): string {
  try {
    return JSON.stringify(
      {
        title: draft.title || draftTitle(draft.nodes),
        nodes: draftToSendNodes(draft),
      },
      null,
      2,
    );
  } catch (error) {
    return JSON.stringify(
      { error: error instanceof Error ? error.message : String(error) },
      null,
      2,
    );
  }
}

// ─────────────────────── 本库原始 wire 元素 → 分段 ───────────────────────

/** `{type:'Buffer', data:[...]}` 盒子 → hex 字符串（其它原样返回）。 */
function boxedBytesToHex(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) {
    return Array.from(value)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  if (value && typeof value === 'object') {
    const box = value as { type?: unknown; data?: unknown };
    if (box.type === 'Buffer' && Array.isArray(box.data)) {
      return (box.data as number[]).map((b) => (b & 0xff).toString(16).padStart(2, '0')).join('');
    }
  }
  return '';
}

/**
 * 从 wire 元素里取媒体指纹（md5 / sha1 hex）。
 *
 * md5：优先 45406 `md5Bytes`，退回 45424 `md5`（大写 hex 字符串）。
 * sha1：45408 `contentHash`（内容校验 hash，20 字节）。
 *
 * 两个都齐了才能走「免字节上传」（转发已有的媒体，不需要本机文件）。
 */
function fingerprintOf(element: Record<string, unknown>): Partial<MfMediaFingerprint> {
  const md5Hex = (boxedBytesToHex(element.md5Bytes) || str(element, 'md5')).trim().toLowerCase();
  const sha1Hex = boxedBytesToHex(element.contentHash).trim().toLowerCase();
  return {
    ...(md5Hex.length === 32 ? { md5Hex } : {}),
    ...(sha1Hex.length === 40 ? { sha1Hex } : {}),
  };
}

/** 指纹齐了就算「可免字节」。 */
function hasFingerprint(fp: Partial<MfMediaFingerprint>): fp is MfMediaFingerprint {
  return fp.md5Hex !== undefined && fp.sha1Hex !== undefined;
}

/** wire 元素 → 可发送的媒体指纹（md5 / sha1 齐了才返回，否则 undefined）。 */
function mediaFingerprintOf(element: Record<string, unknown>): MfMediaFingerprint | undefined {
  const fp = fingerprintOf(element);
  if (!hasFingerprint(fp)) return undefined;
  const fileName = str(element, 'fileName').trim();
  const width = num(element, 'imgWidth');
  const height = num(element, 'imgHeight');
  return {
    md5Hex: fp.md5Hex,
    sha1Hex: fp.sha1Hex,
    fileSize: num(element, 'fileSize'),
    ...(fileName ? { fileName } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
  };
}

function str(data: Record<string, unknown>, key: string): string {
  const value = data[key];
  return typeof value === 'string' ? value : '';
}

function num(data: Record<string, unknown>, key: string): number {
  const value = data[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 把一个渲染元素包成 opaque 段（渲染原样、发送用等价文本）。 */
function opaqueSeg(element: MfElement, sendText?: string): MfOpaqueSeg {
  const text = sendText ?? opaqueLabel(element);
  return { t: 'opaque', id: mfId('seg'), element, ...(text ? { sendText: text } : {}) };
}

/** Ark lightApp 的 `data` 是 JSON 文本；解析失败 / 非对象返回 null。 */
function parseArk(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 从「聊天记录」元素里抠出服务端 resId —— 再转发时只有拿着它才能把卡片编译成
 * `{kind:'forward', resId}`。三个来源（与 `ForwardWindow.forwardResIdOf` 同规则）：
 *   1. `resId`（codec MULTI_MSG / structLongMsg 的 48601）；
 *   2. `xmlContent` 里的 `m_resid`（部分卡片 48601 为空，只有 XML）；
 *   3. `com.tencent.multimsg` Ark 包装的 `meta.detail.resid`。
 *
 * 取不到时返回 `''` —— 没有 resId 的卡片发不出去，调用方退成只读的 opaque 段。
 */
export function forwardResIdOf(element: Record<string, unknown>): string {
  const direct = str(element, 'resId').trim();
  if (direct) return direct;
  const xml = str(element, 'xmlContent');
  if (xml) {
    const match = /m_resid\s*=\s*["']([^"']+)["']/i.exec(xml);
    if (match?.[1]) return match[1].trim();
  }
  // 只认 multimsg 卡：其它 Ark 的 detail 里也可能有 resid，但那是别的东西。
  const detail = multiMsgArkDetail(element);
  const resid = detail?.resid ?? detail?.resId;
  if (typeof resid === 'string') return resid.trim();
  return '';
}

/** `com.tencent.multimsg` Ark 卡的 `meta.detail`；不是这种卡就返回 null。 */
function multiMsgArkDetail(element: Record<string, unknown>): Record<string, unknown> | null {
  const ark = parseArk(element.arkData);
  if (ark?.app !== 'com.tencent.multimsg') return null;
  const meta = ark.meta as Record<string, unknown> | undefined;
  const detail = meta?.detail as Record<string, unknown> | undefined;
  return detail ?? null;
}

/**
 * 从「聊天记录」元素里抠出原卡片的 `uniseq`（Ark `meta.detail.uniseq` /
 * `extra.filename`，或 MULTI_MSG 的 `sessionId`(48603) / XML `m_fileName`）。
 *
 * 再转发时它就是协议层的 `forwardUuid`：收端按它匹配随包 piggyback 的内层。
 */
function forwardUniseqOf(element: Record<string, unknown>): string {
  const direct = str(element, 'sessionId').trim();
  if (direct) return direct;
  const xml = str(element, 'xmlContent');
  if (xml) {
    const match = /m_fileName\s*=\s*["']([^"']+)["']/i.exec(xml);
    if (match?.[1]) return match[1].trim();
  }
  const detail = multiMsgArkDetail(element);
  if (detail) {
    const uniseq = detail.uniseq;
    if (typeof uniseq === 'string' && uniseq.trim()) return uniseq.trim();
  }
  // `extra` 是我们 / NapCat 自己写进去的 JSON 文本 `{filename, tsum}`。
  const ark = parseArk(element.arkData);
  const extra = parseArk(ark?.extra);
  const filename = extra?.filename;
  return typeof filename === 'string' ? filename.trim() : '';
}

/**
 * 解析 MULTI_MSG 的 XML 预览（48602）。
 *
 * XML 里带着收端卡片要显示的标题 / 摘要 / 前几行，重新上传一张卡片时把它们一并带过去，
 * 收端才有「预览」而不是一个只有标题的空卡：
 *   - `<source name="A和B的聊天记录">` → source
 *   - `<summary>查看N条转发消息</summary>` → summary
 *   - `<item>` 里第一个 `<title>` 是卡片标题，其余是预览行（`昵称: 内容`）→ news
 *   - `tSum` 属性 → 条数
 */
function parseForwardXmlPreview(
  xml: string,
): Pick<MfCardSeg, 'source' | 'summary' | 'news' | 'tSum'> {
  const out: Pick<MfCardSeg, 'source' | 'summary' | 'news' | 'tSum'> = {};
  const source = /<source\b[^>]*\bname\s*=\s*["']([^"']*)["']/i.exec(xml);
  if (source?.[1]?.trim()) out.source = source[1].trim();
  const summary = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(xml);
  if (summary?.[1]?.trim()) out.summary = summary[1].trim();
  const tSum = /\btSum\s*=\s*["'](\d+)["']/i.exec(xml);
  if (tSum?.[1]) {
    const n = Number(tSum[1]);
    if (Number.isFinite(n) && n > 0) out.tSum = n;
  }
  const titles = [...xml.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)]
    .map((m) => (m[1] ?? '').replace(/<[^>]*>/g, '').trim())
    .filter(Boolean);
  // 第一个 title 是卡片标题（与 source 重复），从第二个起才是预览行。
  const news = titles.slice(1).map((text) => ({ text }));
  if (news.length > 0) out.news = news;
  return out;
}

/** Ark 卡的预览元信息（`meta.detail` 里的 source / summary / news + extra 的 tsum）。 */
function arkPreviewOf(
  element: Record<string, unknown>,
): Pick<MfCardSeg, 'source' | 'summary' | 'news' | 'tSum'> {
  const out: Pick<MfCardSeg, 'source' | 'summary' | 'news' | 'tSum'> = {};
  const detail = multiMsgArkDetail(element);
  if (detail) {
    const source = str(detail, 'source').trim();
    if (source) out.source = source;
    const summary = str(detail, 'summary').trim();
    if (summary) out.summary = summary;
    const rawNews = detail.news;
    if (Array.isArray(rawNews)) {
      const news = rawNews
        .map((item) =>
          item && typeof item === 'object' ? str(item as Record<string, unknown>, 'text') : '',
        )
        .map((text) => text.trim())
        .filter(Boolean)
        .map((text) => ({ text }));
      if (news.length > 0) out.news = news;
    }
  }
  const ark = parseArk(element.arkData);
  const extra = parseArk(ark?.extra);
  const tsum = extra?.tsum;
  if (typeof tsum === 'number' && Number.isFinite(tsum) && tsum > 0) out.tSum = tsum;
  return out;
}

/** 「聊天记录」元素 → 统一的卡片预览元信息（MULTI_MSG 走 XML，Ark 走 detail）。 */
function forwardPreviewOf(
  element: Record<string, unknown>,
): Pick<MfCardSeg, 'source' | 'summary' | 'news' | 'tSum'> {
  const xml = str(element, 'xmlContent');
  const fromXml = xml ? parseForwardXmlPreview(xml) : {};
  const fromArk = arkPreviewOf(element);
  const source = fromArk.source ?? fromXml.source;
  const summary = fromArk.summary ?? fromXml.summary;
  const news = fromArk.news ?? fromXml.news;
  const tSum = fromArk.tSum ?? fromXml.tSum;
  return {
    ...(source ? { source } : {}),
    ...(summary ? { summary } : {}),
    ...(news ? { news } : {}),
    ...(tSum ? { tSum } : {}),
  };
}

/** 由 resId + 原卡片元信息组装一个 card 段。 */
function cardSegOf(element: Record<string, unknown>, resId: string): MfCardSeg {
  const uniseq = forwardUniseqOf(element);
  return {
    t: 'card',
    id: mfId('seg'),
    resId,
    ...(uniseq ? { uniseq } : {}),
    ...forwardPreviewOf(element),
  };
}

/** 一个原始元素退成 opaque 段（画得出就画，画不出才返回 null）。 */
function opaqueFor(rendered: MfElement | undefined, sendText: string): MfSeg | null {
  if (!rendered?.type) return null;
  return opaqueSeg(rendered, sendText);
}

/** 引用元素里「被引消息」的摘要（origElements 的文本部分；媒体取占位标签）。 */
function replySummary(element: Record<string, unknown>): string | undefined {
  const list = Array.isArray(element.origElements) ? element.origElements : [];
  const text = list
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      const box = item as Record<string, unknown>;
      const { type, data } = box as MfElement;
      const fields =
        typeof box.elementType === 'number' && !box.kind
          ? decodeElement(box as Parameters<typeof decodeElement>[0])
          : (data ?? box);
      const kind = type ?? str(fields, 'kind');
      if (kind === 'text' || kind === 'at') return str(fields, 'textContent');
      if (kind === 'face') return str(fields, 'faceText') || '[表情]';
      return MEDIA_LABEL[kind] ?? '';
    })
    .join('');
  return text.trim()
    ? text
    : str(element, 'replyTextSummary') || str(element, 'origText') || undefined;
}

function replySegment(
  element: Record<string, unknown>,
  rendered?: Record<string, unknown>,
): MfReplySeg {
  const origMsgIndex = forwardSequence(element.origMsgIndex);
  const origMsgSeq =
    forwardSequence(element.origClientSeq) ??
    forwardSequence(element.origMsgSeq) ??
    origMsgIndex ??
    0;
  const origSenderUin = forwardSequence(element.origSenderUin);
  const origMsgTime = forwardSequence(element.origMsgTime);
  const summary = replySummary(element) ?? (rendered && replySummary(rendered));
  const senderName =
    str(element, 'replyOrigSenderNick') ||
    str(element, 'origSenderDisplayName') ||
    str(element, 'origSenderNick');
  return {
    t: 'reply',
    id: mfId('seg'),
    origMsgSeq,
    ...(origMsgIndex ? { origMsgIndex } : {}),
    ...(origSenderUin ? { origSenderUin } : {}),
    ...(origMsgTime ? { origMsgTime } : {}),
    ...(senderName ? { senderName } : {}),
    ...(summary ? { summary } : {}),
  };
}

function markdownSegOf(element: Record<string, unknown>): MfMarkdownSeg {
  const info = element.flashTransferInfo;
  const fileSetId =
    info && typeof info === 'object' ? str(info as Record<string, unknown>, 'fileSetId') : '';
  return {
    t: 'markdown',
    id: mfId('seg'),
    content: str(element, 'markdownContent'),
    ...(str(element, 'markdownTextSummary')
      ? { summary: str(element, 'markdownTextSummary') }
      : {}),
    ...(fileSetId ? { flashTransferInfo: { fileSetId } } : {}),
  };
}

/**
 * 本库原始 wire 元素（`account.getRawElements` 的产物，bytes 已被 box 成
 * `{type:'Buffer',data}`）→ 分段。
 *
 * **两条原则**：
 *   1. **一个元素都不丢**。渲染层能画的（图片 / 视频 / 文件 / 语音 / 红包 / 通话 /
 *      在线文件 / 位置共享 / 长消息 / 机器人按钮 / 动态 / 灰条…）全部产出分段；
 *      没有专用分段类型的走 {@link MfOpaqueSeg}，渲染原样交给 QqMessageContent。
 *   2. **能上传的走专用分段**。图片 / 语音 / 视频 / 文件本机有文件时仍映射成
 *      `image` / `record` / `video` / `file` 段（发送时真实上传）；本机没有的退成
 *      opaque 段 —— 预览照样画出真图（走 CDN），发送按等价文本降级（与改造前一致）。
 *
 * 返回 null 只在「连 kind 都没有」时发生 —— 那种元素画不出也发不出，留着只会在
 * 预览里变成一个空占位。
 *
 * `renderElement` 是**同一位置**上的渲染视图元素（主时间线的 `qqElements[i]`）。
 * 有它就能把「本机没有文件的图片 / 视频 / 文件 / 语音」也画成真卡片，而不是一段
 * `[图片]` 文本。
 */
export function codecElementToSeg(
  element: Record<string, unknown>,
  renderElement?: MfElement,
): MfSeg | null {
  const kind = str(element, 'kind');
  switch (kind) {
    case 'text':
      return { t: 'text', id: mfId('seg'), text: str(element, 'textContent') };
    case 'at':
      return {
        t: 'at',
        id: mfId('seg'),
        uid: str(element, 'atTargetUid'),
        uin: '',
        name: str(element, 'textContent').replace(/^@/, '').trim(),
      };
    case 'reply':
      return replySegment(element, renderElement?.data);
    case 'face':
      return {
        t: 'face',
        id: mfId('seg'),
        faceId: num(element, 'faceId'),
        faceText: str(element, 'faceText'),
      };
    case 'mface': {
      const hex = boxedBytesToHex(element.marketEmoticonId);
      // 拿不到贴纸 GUID 就发不出去（发送必须给 id），但预览仍能按渲染元素画出贴图。
      if (!hex) return opaqueFor(renderElement, '[商城表情]');
      return {
        t: 'mface',
        id: mfId('seg'),
        marketEmoticonId: hex,
        emojiPackId: num(element, 'emojiPackId'),
        ...(str(element, 'faceName') ? { faceName: str(element, 'faceName') } : {}),
        ...(str(element, 'encryptKey') ? { encryptKey: str(element, 'encryptKey') } : {}),
        ...(num(element, 'previewWidth') ? { previewWidth: num(element, 'previewWidth') } : {}),
        ...(num(element, 'previewHeight') ? { previewHeight: num(element, 'previewHeight') } : {}),
      };
    }
    case 'pic': {
      const path = cleanNtPath(str(element, 'localPath') || str(element, 'filePath'));
      const fingerprint = mediaFingerprintOf(element);
      const fileToken = str(element, 'fileToken');
      const originalUrl = str(element, 'originalUrl');
      // 本机没有原图也能画（QqImage 走 CDN / 代理按 fileToken + 发送时间取）：有指纹
      // 就还能「免字节」转发出去，没指纹就只能退成只读的 opaque 段。
      if (!path && !fingerprint) return opaqueFor(renderElement, '[图片]');
      return {
        t: 'image',
        id: mfId('seg'),
        path,
        fileName: str(element, 'fileName') || basename(path),
        size: num(element, 'fileSize'),
        width: num(element, 'imgWidth'),
        height: num(element, 'imgHeight'),
        subType: num(element, 'subType'),
        ...(fingerprint ? { fingerprint } : {}),
        ...(fileToken ? { download: { fileToken, ...(originalUrl ? { originalUrl } : {}) } } : {}),
        ...(!path && renderElement ? { preview: renderElement } : {}),
      };
    }
    case 'ptt': {
      const path = cleanNtPath(str(element, 'filePath'));
      const fingerprint = mediaFingerprintOf(element);
      // 语音没有本机 SILK 时放不出声，但气泡（时长 / 波形 / 转文字）画得出来；
      // 有指纹就还能免字节转发。
      if (!path && !fingerprint) return opaqueFor(renderElement, '[语音]');
      return {
        t: 'record',
        id: mfId('seg'),
        path,
        fileName: str(element, 'fileName') || basename(path),
        size: num(element, 'fileSize'),
        duration: num(element, 'pttDuration'),
        ...(fingerprint ? { fingerprint } : {}),
        ...(!path && renderElement ? { preview: renderElement } : {}),
      };
    }
    case 'video': {
      const path = cleanNtPath(
        str(element, 'filePath') ||
          str(element, 'videoCoverLocalPath') ||
          str(element, 'fileThumbLocalPath'),
      );
      const fingerprint = mediaFingerprintOf(element);
      // 没有本地文件时 QqVideo 用封面 / CDN 出缩略图，照样是一张视频卡；有指纹就还能
      // 免字节转发。
      if (!path && !fingerprint) return opaqueFor(renderElement, '[视频]');
      return {
        t: 'video',
        id: mfId('seg'),
        path,
        fileName: str(element, 'fileName') || basename(path),
        size: num(element, 'fileSize'),
        duration: num(element, 'videoDuration'),
        width: num(element, 'videoWidth'),
        height: num(element, 'videoHeight'),
        ...(fingerprint ? { fingerprint } : {}),
        ...(!path && renderElement ? { preview: renderElement } : {}),
      };
    }
    case 'file': {
      const path = cleanNtPath(str(element, 'filePath'));
      const source = chatFileForwardInput.safeParse(renderElement?.data?.chatFile).data;
      const chatFile =
        source?.token === str(element, 'fileToken') && source?.name === str(element, 'fileName')
          ? source
          : undefined;
      // 本机没有这个文件：**画成真正的文件卡**（图标 + 文件名 + 大小），而不是
      // `[文件: xxx]` 那样一段纯文本。点它还能走 OIDB 下载（QqFile 自带那条链路）。
      if (!path && !chatFile) {
        const name = str(element, 'fileName');
        return opaqueFor(renderElement, name ? `[文件: ${name}]` : '[文件]');
      }
      return {
        t: 'file',
        id: mfId('seg'),
        path,
        fileName: str(element, 'fileName') || basename(path),
        size: num(element, 'fileSize'),
        ...(chatFile ? { chatFile } : {}),
      };
    }
    case 'ark': {
      // `com.tencent.multimsg` 卡片本质就是一段「聊天记录」：再转发时应该继续是
      // 一张记录卡（发送编译成 forward 元素），把 Ark 原样塞进节点收端只会打不开。
      const resId = forwardResIdOf(element);
      if (resId) return cardSegOf(element, resId);
      return { t: 'ark', id: mfId('seg'), arkData: str(element, 'arkData') };
    }
    case 'markdown':
      return markdownSegOf(element);
    case 'multiMsg': {
      // resId 不一定就在 48601：部分卡片只有 XML 的 m_resid（见 forwardResIdOf），
      // 不给这层兜底的话，从聊天记录里再转一次会整段丢掉（resId 空 ⇒ 分段没内容）。
      const resId = forwardResIdOf(element);
      if (resId) return cardSegOf(element, resId);
      // 没有 resId 只能看、不能再转（发送要 resId）—— 预览照样是那张记录卡。
      return opaqueFor(renderElement, '[聊天记录]');
    }
    case 'emojiBounce':
      return {
        t: 'emojiBounce',
        id: mfId('seg'),
        faceId: num(element, 'emojiBounceId'),
        ...(str(element, 'emojiBounceName') ? { name: str(element, 'emojiBounceName') } : {}),
      };
    // 灰条 / 通话记录 / 群收款 / 在线文件 / 位置共享 / 动态 / 机器人按钮 / 长消息…
    // 全部走 opaque：预览由 QqMessageContent 按各自组件画（与主面板一致），发送按
    // 等价文本降级。旧版在这里把灰条与 call 直接丢掉、其余拍成标签文本，正是
    // 「大量元素没适配」的根因。
    default: {
      const rendered = renderElement;
      // `unknown` 是 codec 的「没认出这个 elementType」标记，渲染层也画不出来 ——
      // 留着只会变成一个空占位，仍然跳过。
      if (!rendered || rendered.type === 'unknown') return null;
      // 协议发不出这些元素本体（红包 / 通话 / 在线文件 / 位置共享 / 灰条…），
      // 所以只渲染、不参与发送。它们照样出现在预览里，只是不会被带到对方。
      return opaqueSeg(rendered, '');
    }
  }
}

/**
 * 一条消息的原始 wire 元素数组 → 分段数组。
 *
 * `renderElements` 是**同一位置**上的渲染视图元素（主时间线的 `qqElements`），
 * 两者都是同一条 40800 列按顺序解出来的，所以按下标一一对应。有了它，「本机没有
 * 缓存文件的媒体」也能导成能画出真卡片的 opaque 段，而不是一段文本。
 */
export function codecElementsToSegs(elements: unknown[], renderElements?: MfElement[]): MfSeg[] {
  const segs: MfSeg[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    const element = elements[i];
    if (!element || typeof element !== 'object') continue;
    const seg = codecElementToSeg(element as Record<string, unknown>, renderElements?.[i]);
    if (seg && segHasContent(seg)) segs.push(seg);
  }
  return segs;
}

/** 渲染视图元素 → 分段（旧草稿迁移用；媒体取不到本机路径时退化为文本标签）。 */
export function renderElementsToSegs(elements: MfElement[]): MfSeg[] {
  const segs: MfSeg[] = [];
  for (const element of elements ?? []) {
    const data = (element?.data ?? {}) as Record<string, unknown>;
    switch (element?.type) {
      case 'text':
        if (str(data, 'textContent'))
          segs.push({ t: 'text', id: mfId('seg'), text: str(data, 'textContent') });
        break;
      case 'at':
        segs.push({
          t: 'at',
          id: mfId('seg'),
          uid: str(data, 'atTargetUid'),
          uin: '',
          name: str(data, 'textContent').replace(/^@/, '').trim(),
        });
        break;
      case 'reply':
        segs.push(replySegment(data));
        break;
      case 'face':
        segs.push({
          t: 'face',
          id: mfId('seg'),
          faceId: num(data, 'faceId'),
          faceText: str(data, 'faceText'),
        });
        break;
      case 'pic': {
        const path = cleanNtPath(str(data, 'localPath') || str(data, 'filePath'));
        if (path) {
          segs.push({
            t: 'image',
            id: mfId('seg'),
            path,
            fileName: str(data, 'fileName') || basename(path),
            size: num(data, 'fileSize'),
            width: num(data, 'imgWidth'),
            height: num(data, 'imgHeight'),
          });
        } else {
          // 没有本机原图：照旧能画（QqImage 走 CDN / 代理），只是发不出去。
          segs.push(opaqueSeg(element, '[图片]'));
        }
        break;
      }
      case 'ptt': {
        const path = cleanNtPath(str(data, 'localPath') || str(data, 'filePath'));
        if (path) {
          segs.push({
            t: 'record',
            id: mfId('seg'),
            path,
            fileName: str(data, 'fileName') || basename(path),
            size: num(data, 'fileSize'),
            duration: num(data, 'pttDuration'),
          });
        } else {
          segs.push(opaqueSeg(element, '[语音]'));
        }
        break;
      }
      case 'video': {
        const path = cleanNtPath(
          str(data, 'localPath') || str(data, 'filePath') || str(data, 'videoCoverLocalPath'),
        );
        if (path) {
          const thumb = str(data, 'thumbLocalPath') || str(data, 'fileThumbLocalPath');
          segs.push({
            t: 'video',
            id: mfId('seg'),
            path,
            fileName: str(data, 'fileName') || basename(path),
            size: num(data, 'fileSize'),
            duration: num(data, 'videoDuration'),
            width: num(data, 'videoWidth'),
            height: num(data, 'videoHeight'),
            ...(thumb ? { thumbPath: thumb } : {}),
          });
        } else {
          segs.push(opaqueSeg(element, '[视频]'));
        }
        break;
      }
      case 'file': {
        const path = cleanNtPath(str(data, 'localPath') || str(data, 'filePath'));
        const chatFile = chatFileForwardInput.safeParse(data.chatFile).data;
        if (path || chatFile) {
          segs.push({
            t: 'file',
            id: mfId('seg'),
            path,
            fileName: str(data, 'fileName') || basename(path),
            size: num(data, 'fileSize'),
            ...(chatFile ? { chatFile } : {}),
          });
        } else {
          // 没有本机文件：画成真正的文件卡（图标 + 名称 + 大小），不再是 `[文件: x]`。
          const name = str(data, 'fileName');
          segs.push(opaqueSeg(element, name ? `[文件: ${name}]` : '[文件]'));
        }
        break;
      }
      case 'emojiBounce': {
        segs.push({
          t: 'emojiBounce',
          id: mfId('seg'),
          faceId: num(data, 'emojiBounceId'),
          ...(str(data, 'emojiBounceName') ? { name: str(data, 'emojiBounceName') } : {}),
        });
        break;
      }
      case 'mface':
        if (/^[0-9a-fA-F]{32}$/.test(str(data, 'marketEmoticonIdHex'))) {
          segs.push({
            t: 'mface',
            id: mfId('seg'),
            marketEmoticonId: str(data, 'marketEmoticonIdHex'),
            emojiPackId: num(data, 'emojiPackId'),
          });
        } else {
          segs.push(opaqueSeg(element, '[商城表情]'));
        }
        break;
      case 'ark': {
        const resId = forwardResIdOf(data);
        segs.push(
          resId
            ? cardSegOf(data, resId)
            : { t: 'ark', id: mfId('seg'), arkData: str(data, 'arkData') },
        );
        break;
      }
      case 'markdown':
        segs.push(markdownSegOf(data));
        break;
      case 'multiMsg': {
        const resId = forwardResIdOf(data);
        if (resId) segs.push(cardSegOf(data, resId));
        else segs.push(opaqueSeg(element, '[聊天记录]'));
        break;
      }
      default:
        // 其余全部原样保留：灰条 / 通话 / 红包 / 在线文件 / 位置共享 / 长消息 /
        // 机器人按钮 / 动态… 由 QqMessageContent 按各自组件画（与主面板一致）。
        // `unknown` 是 codec 的「没认出这个 elementType」标记，渲染层也画不出来。
        if (element?.type && element.type !== 'unknown') segs.push(opaqueSeg(element, ''));
    }
  }
  return segs;
}

function basename(path: string): string {
  if (!path) return '';
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/**
 * 剥掉 QQ NT 本地路径的 `::NTOSFull::` 虚拟前缀。
 *
 * 它只是 NT 的「路径根标记」，不是文件系统的一部分；带前缀的路径拿去 `stat`/
 * `readFile` 必然 ENOENT（不只是预览，发送时也会炸）。所有从 wire 元素读出来的本机
 * 路径都要先过这里。
 */
export function cleanNtPath(path: string): string {
  const p = (path ?? '').trim();
  return p.startsWith('::NTOSFull::') ? p.slice('::NTOSFull::'.length) : p;
}

// ───────────────────────────── 草稿校验 ─────────────────────────────

/** 逐条消息 / 逐段检查，返回第一条问题；没问题返回 null。 */
export function validateDraft(draft: MfDraft): string | null {
  const usable = draft.nodes.filter((node) => node.segs.some(segHasContent));
  if (usable.length === 0) return '至少要有一条有内容的预览消息';
  // 预览里有东西 ≠ 发得出去：整份草稿里至少要有一段**能发送**的内容，否则这次
  // 转发在服务端会变成一张空卡片。
  if (!draft.nodes.some((node) => segsHaveSendableContent(node.segs))) {
    return '这些内容只能显示、发不出去（例如系统提示、红包 / 通话卡片）。请再加一条文本或图片再转发';
  }
  for (const node of usable) {
    const problem = validateSegs(node.segs);
    if (problem) return `「${node.sender?.name || '未命名'}」的消息：${problem}`;
  }
  return null;
}

/** 校验一组分段（递归进嵌套节点）。 */
export function validateSegs(segs: MfSeg[]): string | null {
  const usable = segs.filter(segHasContent);
  if (usable.length === 0) {
    return segs.some((seg) => seg.t === 'node') ? '聊天记录里还没有内容' : '内容为空';
  }
  const hasNode = usable.some((seg) => seg.t === 'node');
  const hasPlain = usable.some((seg) => seg.t !== 'node');
  if (hasNode && hasPlain) return '嵌套转发不能和普通内容混在一条里';
  for (const seg of usable) {
    const problem = validateSeg(seg);
    if (problem) return problem;
  }
  return null;
}

function validateSeg(seg: MfSeg): string | null {
  switch (seg.t) {
    case 'at':
      if (!seg.all && !seg.uid && !seg.uin) return '@ 段没有选择对象';
      return null;
    case 'reply':
      if (!(seg.origMsgSeq > 0)) return '引用段还没有填被引用消息的序号';
      return null;
    case 'image':
    case 'record':
    case 'video':
      // 有指纹（资源已在服务端）时不需要本机文件。
      if (!seg.path.trim() && !seg.fingerprint) return `${segLabel(seg)}没有选择本机文件`;
      return null;
    case 'file':
      if (!seg.path.trim() && !seg.chatFile) return '文件没有选择本机文件';
      return null;
    case 'mface':
      if (!/^[0-9a-fA-F]{32}$/.test(seg.marketEmoticonId)) return '商城表情的 id 不合法';
      return null;
    case 'card':
      if (!seg.resId.trim()) return '聊天记录卡片缺少 resId';
      return null;
    case 'opaque':
      // 纯展示元素（灰条、红包卡…）可以留在预览里，但这次转发带不走它 —— 只要
      // 这条消息里还有别的能发的内容就放行，全靠它撑着的消息由 {@link validateDraft}
      // 在整体层面拦下。
      return null;
    case 'node':
      // 发送者 QQ 允许为空（协议里可省略，卡片会退化成「QQ用户」）。
      return validateSegs(seg.segs);
    default:
      return null;
  }
}

// ───────────────────────────── 草稿持久化 ─────────────────────────────

export const MAX_COMPOSITION_DEPTH = 8;
const MAX_COMPOSITION_ITEMS = 10000;
const optionalSegmentStrings = [
  'fileName',
  'thumbPath',
  'faceName',
  'encryptKey',
  'senderName',
  'summary',
  'uniseq',
  'source',
  'name',
  'sendText',
  'sourceCompositionId',
] as const;

/** 旧素材先迁移再校验；结构损坏时整项拒绝，不能让半结构进入预览或覆盖当前草稿。 */
function coerceSegments(
  raw: unknown,
  depth: number,
  path: Set<object>,
  budget: { items: number },
): MfSeg[] {
  if (depth >= MAX_COMPOSITION_DEPTH)
    throw new Error(`合成内容最多支持 ${MAX_COMPOSITION_DEPTH} 层嵌套`);
  if (!Array.isArray(raw)) throw new Error('素材分段列表损坏');
  return raw.flatMap<MfSeg>((value) => {
    if (++budget.items > MAX_COMPOSITION_ITEMS) throw new Error('素材内容过多，请拆分后再插入');
    if (typeof value === 'string') return [{ t: 'text' as const, id: mfId('seg'), text: value }];
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('素材分段损坏');
    if (path.has(value)) throw new Error('素材包含循环嵌套');
    path.add(value);
    try {
      const source = value as Record<string, unknown>;
      if (!('t' in source))
        return coerceSegments(renderElementsToSegs([source as MfElement]), depth, path, budget);
      if (source.t === 'opaque') {
        if (source.sendText !== undefined && typeof source.sendText !== 'string')
          throw new Error('素材分段字段 sendText 损坏');
        const element = source.element as MfElement | undefined;
        if (
          !element ||
          typeof element !== 'object' ||
          typeof element.type !== 'string' ||
          (element.data !== undefined &&
            (!element.data || typeof element.data !== 'object' || Array.isArray(element.data)))
        )
          throw new Error('素材原始元素损坏');
        return [
          {
            ...source,
            t: 'opaque' as const,
            id: typeof source.id === 'string' && source.id ? source.id : mfId('seg'),
            element,
          },
        ];
      }
      const defaults = blankSeg(source.t as MfSegKind);
      if (!defaults) throw new Error('素材分段类型不支持');
      const next: Record<string, unknown> = { ...defaults, ...source };
      if (
        source.t === 'text' &&
        source.text === undefined &&
        typeof source.textContent === 'string'
      )
        next.text = source.textContent;
      next.id = typeof source.id === 'string' && source.id ? source.id : defaults.id;
      for (const [key, original] of Object.entries(defaults)) {
        if (key === 'id' || key === 'segs') continue;
        if (typeof original === 'string' && typeof next[key] !== 'string')
          throw new Error(`素材分段字段 ${key} 损坏`);
        if (
          typeof original === 'number' &&
          (typeof next[key] !== 'number' || !Number.isFinite(next[key]))
        )
          throw new Error(`素材分段字段 ${key} 损坏`);
      }
      for (const key of optionalSegmentStrings)
        if (next[key] !== undefined && typeof next[key] !== 'string')
          throw new Error(`素材分段字段 ${key} 损坏`);
      if (source.t === 'node') {
        next.time = source.time ?? 0;
        next.segs = coerceSegments(next.segs, depth + 1, path, budget);
      }
      if (source.t === 'file' && next.chatFile !== undefined)
        next.chatFile = chatFileForwardInput.parse(next.chatFile);
      return [next as unknown as MfSeg];
    } finally {
      path.delete(value);
    }
  });
}

/**
 * 兼容旧 elements、字符串和 textContent 分段，再检查结构与递归边界。
 * 损坏时抛错，由列表读取边界逐项反馈；不能把坏记录静默变成空记录。
 */
export function coerceDraft(raw: {
  version?: string | null;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  nodes: Array<{
    id: string;
    sender: MfSender;
    segs?: unknown[];
    elements?: unknown[];
    time: number;
    msgSeq?: number;
    clientSeq?: number;
    decoration?: MfDecoration;
    sourceMsgId?: string;
    sourceCompositionId?: string;
  }>;
}): MfDraft {
  if (
    !raw ||
    !Array.isArray(raw.nodes) ||
    typeof raw.id !== 'string' ||
    !raw.id ||
    typeof raw.title !== 'string' ||
    !Number.isFinite(raw.createdAt) ||
    !Number.isFinite(raw.updatedAt)
  )
    throw new Error('合成记录元信息损坏');
  const budget = { items: 0 };
  const path = new Set<object>();
  return {
    id: raw.id,
    ...(raw.version !== undefined ? { version: raw.version } : {}),
    title: raw.title,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    nodes: raw.nodes.map((node) => {
      if (++budget.items > MAX_COMPOSITION_ITEMS) throw new Error('素材内容过多，请拆分后再插入');
      if (
        !node?.sender ||
        typeof node.sender.uid !== 'string' ||
        typeof node.sender.uin !== 'string' ||
        typeof node.sender.name !== 'string' ||
        !Number.isFinite(node.time) ||
        !Number.isFinite(new Date(node.time * 1000).getTime())
      )
        throw new Error('素材发送者或时间损坏');
      const segs = coerceSegments(
        node.segs ?? renderElementsToSegs((node.elements ?? []) as MfElement[]),
        0,
        path,
        budget,
      );
      return {
        id: node.id,
        sender: node.sender,
        segs,
        time: node.time,
        ...forwardSequences(node),
        ...(node.decoration ? { decoration: node.decoration } : {}),
        ...(node.sourceMsgId ? { sourceMsgId: node.sourceMsgId } : {}),
        ...(node.sourceCompositionId ? { sourceCompositionId: node.sourceCompositionId } : {}),
      };
    }),
  };
}
