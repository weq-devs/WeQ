import { OperationError } from '../common/operation_error';
import { assertDatabaseWritable } from '@weq/db';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
/**
 * MessageSendService —— 往群聊 / 私聊**发消息**（MessageSvc.PbSendMsg + 媒体上传）。
 *
 * 与 FlashTransferService / PeerStatsService 同构：nt 绑定与在线 pid 在账号
 * bootstrap 时注入，这里只负责把「业务参数」翻译成协议参数。QQ 离线、原生失败
 * 原样上抛，由调用方（MCP 工具 / IPC）转成用户提示。
 *
 * 三层能力，粒度从粗到细：
 *   - {@link sendText}     文本（可带 @ 与引用回复）；
 *   - {@link sendMedia}    图片 / 语音 / 视频（先上传 NTV2，见 @weqbot/protocol 的 highway）；
 *   - {@link sendElements} 逃生舱：直接给元素数组（表情 / 商城表情 / markdown / xml /
 *                          ark 卡片 / 合并转发 / 互动表情 / raw …）。
 *
 * 目标 `targetId` 的三种写法都收：
 *   - 群聊：群号；
 *   - 私聊：**QQ 号**（走本地 uid 目录补 uid）或 **uid**（反查 QQ 号）；
 *   - 群临时会话：私聊那种写法 + `tempGroupCode`（来源群号 60001），走 `grpTmp` 路由
 *     —— 见 {@link GroupTempSource}。
 *
 * 私聊的 uid 解析有两档宽松度：
 *   - 纯文本消息**不强制**要 uid（routingHead.c2c 只给 uin 也能发出去）——
 *     没聊过天的陌生人也能发第一条；
 *   - 媒体消息**必须**有 uid（NTV2 上传与 PbSendMsg 都按 uid 认人，SnowLuma 同），
 *     本地目录里查不到就如实报错并给出拿 uid 的办法，而不是发一条发不出去的消息。
 */
import type { AccountSession } from '@weq/account';
import type { NtHelperBinding } from '@weq/native';
import {
  DATALINE_SELF_UID,
  datalineDevice,
  encodeSelectedDressFont,
  isDatalineUid,
} from '@weq/codec';
import type { ComposerFontSize } from '../bootstrap/user_config';
import {
  READ_REPORT_BATCH_SIZE,
  ReadedReport,
  type C2cReadTarget,
  type GroupReadTarget,
  type ReadReportResult,
} from '@weqbot/protocol';
import {
  isSendUploadElement,
  copyForwardFile,
  getContactArk,
  publishForwardedFile,
  sendContactArk,
  sendForward as protocolSendForward,
  sendGroupFile,
  sendMessage,
  decode,
  decodeMessage,
  encode,
  PUSH_MSG_BODY,
  SEND_MESSAGE_REQUEST,
  sendPrivateFile,
  sendDatalineFile,
  FetchAiVoiceList,
  SendAiVoice,
  SendLocationArk,
  type ContactArkKind,
  type ForwardedFile,
  type ForwardFileSource,
  type MediaSource,
  type PttWaveformSource,
  type SendDress,
  type SendElement,
  type SendFaceElement,
  type SendForwardParams as ProtocolSendForwardParams,
  type SendMediaUploadReport,
  type MediaSendContext,
  type SendMessageReceipt,
  type SendScene,
} from '@weqbot/protocol';
import { getLogger } from '../common/logger';
import { bundledSystemFaceText, suppliedSystemFaceText } from '../common/system_face_text';
import { toGapMessage, type GapFetchedMessage } from './gap_history';
import type { SentFileRecord } from './roam_msg_cache';
import type { MediaDownloadService } from './media_download';
import type { SentMediaKind, StagedSentMedia } from './sent_media_cache';

const logger = getLogger().child({ scope: 'message-send' });

/**
 * 转发 @weqbot/protocol 的元素相关类型：调用方（MCP 工具 / IPC）只依赖 @weq/service，
 * 不必自己加一条对 @weqbot/protocol 的依赖（与 media_url.ts 转发 GroupFileDownload 同）。
 */
export type {
  MediaSource,
  PttWaveformSource,
  SendDress,
  SendElement,
  SendMediaUploadReport,
  SendScene,
} from '@weqbot/protocol';

/** 发送目标类型。 */
export type SendPeerType = 'c2c' | 'group';

/**
 * 群临时会话的来源群号 —— 传了就走 `routingHead.grpTmp`（**不是** c2c）。
 *
 * 「群里发起的临时会话」（本地库 `recent_contact.chatType = 100`，对方往往不是好友）
 * 里回复对方时，服务端只认「来源群号 + 对方 uid」这条路由：退化成普通 c2c 会被当成
 * 非好友消息拒收。来源群号就在该会话行上（列 60001 `tempSourceGroupCode`，会话标题
 * 的「来自 xx 群」也是它）。
 *
 * 给了就必须能解析出对方 uid（`grpTmp.toUid` 是必填的，且只认 uid）；对端 QQ 号在
 * wire 上不需要，只有本地目录查得到时才带上（回显 / 日志用）。
 */
export type GroupTempSource = string | number;

/**
 * 群临时会话的目标解析结果。
 *
 * 与 {@link ResolvedSendTarget} 分开，是因为「必填 uid」这条正好相反：私聊纯文本不强制
 * uid，而临时会话**必须**有 uid（服务端按 uid 认人）；`uin` 只是回显，拿不到就是 0。
 */
export interface ResolvedGroupTempTarget {
  /** 来源群号（wire 上就是 `routingHead.grpTmp.groupUin`）。 */
  groupUin: number;
  /** 对方 uid（必填，wire 上就是 `grpTmp.toUid`）。 */
  toUid: string;
  /** 对方 QQ 号；本地目录查不到时为 0（wire 上不需要）。 */
  uin: number;
  /** 回显用：调用方给的原值。 */
  targetId: string;
}

/** 目标解析结果（`uid` 可能为空：纯文本私聊不强制）。 */
export interface ResolvedSendTarget {
  peerType: SendPeerType;
  scene: SendScene;
  /** 群号 / 私聊对端 QQ 号（数字）。 */
  uin: number;
  /** 私聊对端 uid；本地目录查不到时为 ''。 */
  uid: string;
  /** 回显用：调用方给的原值。 */
  targetId: string;
}

export interface SendTextParams {
  peerType: SendPeerType;
  /** 群号 / QQ 号 / uid（字符串或数字）。 */
  targetId: string | number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  text: string;
  /**
   * 装扮实验参数，常规调用无需提供。服务会显式携带与当前字体匹配的本人历史原值，
   * 不是传入任意字体 ID 就能覆盖；服务器历史回填字体不代表实时推送也有相同效果。
   */
  dress?: SendDress;
  /** @ 谁：QQ 号或 uid；命中不了会如实报错（不会假装 @ 上了）。 */
  at?: (string | number)[];
  /**
   * 引用回复：被引用消息的群内/会话内 seq（`msgSeq`，列 40003）。群聊用这一个就够。
   *
   * 私聊**必须**再给 {@link replyToClientSeq}：QQ 在私聊里按「发送方本地 client
   * sequence」解析引用指针，只有它才能定位到原消息（详见 {@link MessageSendService}
   * 与 `buildTextElements`）。
   */
  replyToMsgSeq?: number;
  /**
   * 引用回复（私聊）：被引用消息的**发送方本地 client sequence**（列 40005，wire
   * `contentHead.sequence` tag 5）。给了就用它当引用指针，群聊不需要（群消息里
   * `contentHead.sequence` 就是群内 seq）。
   */
  replyToClientSeq?: number;
  /** 引用回复的对端 QQ 号（可选，带上更稳）。 */
  replyToSenderUin?: number;
  /** 被引用消息的发送者 uid（可选，写入 pbReserve.6）。 */
  replyToSenderUid?: string;
  /** 被引用消息的 64 位 messageId 或 random（可选，私聊写入 pbReserve.3）。 */
  replyToMsgId?: bigint | string | number;
  /** 被引用消息的时间（Unix 秒，可选）。 */
  replyToMsgTime?: number;
}

/**
 * AI 声聊（TTS）发送参数。
 *
 * ⚠️ `0x929b_0` **本身就是一次发送** —— 服务端按 `text` + `voiceId` 合成语音后直接
 * 落到 `groupId` 那个群里，不需要我们再拼一条 ptt 元素手动发一遍（见
 * `@weqbot/protocol` 的 `SendAiVoice` 与 docs/develop/ai-voice.md）。所以这里只收
 * 「群号 / 声线 / 文字」，没有第二步。
 */
export interface SendAiVoiceParams {
  /** 目标**群号**（AI 声聊只支持群聊；私聊会把 uin 当群号查不到）。 */
  groupId: string | number;
  /** 声线 id（目录里的 `lucy-voice-*`；服务端按 id 查声线，不存在则报错）。 */
  voiceId: string;
  /** 要合成的文字。 */
  text: string;
}

/** AI 声聊发送结果（JSON 安全）。合成即发送，所以回执就是这次发送的结果。 */
export interface SendAiVoiceOutcome {
  ok: boolean;
  groupId: string;
  voiceId: string;
  text: string;
  /** 内层返回码（实测成功恒为 1）。 */
  retCode: number;
  /** 合成音频的文件 md5（32 位 hex）；服务端拒绝时不出现。 */
  fileHash?: string;
  /** 合成音频的文件名（实测形如 `<md5>.amr`）。 */
  fileName?: string;
  /** 合成音频字节数。 */
  fileSize?: number;
  hint?: string;
}

export interface SendMediaParams {
  peerType: SendPeerType;
  targetId: string | number;
  random?: number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  kind: 'image' | 'record' | 'video';
  /** 随这条消息一起带出的装扮；⚠️ 服务端不收，见 SendDress。缺省不带。 */
  dress?: SendDress;
  /** 图片/视频：本地路径或字节；语音：SILK 字节或路径。 */
  source: MediaSource;
  /** 图片：0 普通 / 1 动画表情。 */
  subType?: number;
  /** 图片：收端摘要（缺省 [图片] / [动画表情]）。 */
  summary?: string;
  /** 图片/视频：像素尺寸（缺省按文件探测；视频群聊必须给，否则安卓端显示「文件已过期」）。 */
  width?: number;
  height?: number;
  /** 图片：NTV2 picFormat（缺省按文件头探测）。 */
  picFormat?: number;
  /** 语音：时长（秒）——收端气泡宽度与时长文案靠它，写 0 会显示 00:00。 */
  durationSec?: number;
  /** 语音：波形来源（给原始 WAV 就出真条，不给则由协议层合成一条）。 */
  waveform?: PttWaveformSource;
  /** 语音：变声标记（缺省 false = 原声）。 */
  voiceChanged?: boolean;
  /** TTS 合成原文，作为本机语音回显的转写。 */
  voiceTranscript?: string;
  /** 视频：封面（不给则按 width/height 合成一张纯色 PNG）。 */
  thumb?: MediaSource;
  /** 收端显示的文件名（图片/视频；缺省按 md5 + 扩展名）。 */
  fileName?: string;
  /**
   * QQ 秀 / 互动表情：`35` 的类型 + `36` 的互动包定义。
   *
   * 给了就走 `businessType=10` 并把这些字段写进 `pic.bytesPbReserveC2c`；
   * 缺了收端会把图当普通图片渲染。用 `ShowEmojiCatalog.buildReserve` 生成。
   */
  showEmoji?: { type: number; pack: Uint8Array };
}

export interface SendElementsParams {
  beforeSend?: () => void;
  /** 宿主暂存由调用方持有读取租期，可以直接保留同一个磁盘文件。 */
  isStagedSource?: (path: string) => boolean;
  onUploadProgress?: MediaSendContext['onUploadProgress'];
  onUploaded?: () => void;
  peerType: SendPeerType;
  targetId: string | number;
  /** 调用方可提前登记对账用的客户端 random。 */
  random?: number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  /** 至少一个元素；媒体元素会自动走上传（需 uid）。 */
  elements: SendElement[];
  voiceTranscript?: string;
  /** 随这条消息一起带出的装扮；⚠️ 服务端不收，见 SendDress。缺省不带。 */
  dress?: SendDress;
  /** 群聊的发送快照；null 表示本次按普通字体发送。私聊由服务端解析默认字体。 */
  preparedChatFont?: PreparedChatFont | null;
}

export interface PreparedChatFont {
  fontId: number;
  fontId2Raw: number;
  fontSizeRaw?: 2000;
}

function applyComposerFontSize(
  size: ComposerFontSize | undefined,
  fontId: number | undefined,
  raw: number | undefined,
): PreparedChatFont | null {
  if (size === undefined || size === 'none') {
    if (fontId === undefined || raw === undefined) return null;
    return { fontId, fontId2Raw: size === 'none' && raw >>> 24 === 1 ? raw & 0x00ff_ffff : raw };
  }

  const base = raw ?? encodeSelectedDressFont(0);
  if (size === 'mixed') {
    return { fontId: fontId ?? 0, fontId2Raw: ((base & 0x00ff_ffff) | 0x0100_0000) >>> 0 };
  }
  return {
    fontId: fontId ?? 0,
    fontId2Raw: base >>> 24 === 1 ? base & 0x00ff_ffff : base,
    fontSizeRaw: 2000,
  };
}

// ───────────────────────────── Ark 卡片 ─────────────────────────────
//
// 三条通路，落点不同，返回值也不同，别混用：
//   - {@link MessageSendService.sendArkCard}     任意 ark JSON → lightApp 元素（PbSendMsg）；
//   - {@link MessageSendService.sendContactCard} 推荐好友 / 推荐群 → 先取卡再发元素；
//   - {@link MessageSendService.sendLocationCard} 位置卡片 → trpc LocationArk.SsoSendMessage。

/** 任意 ark 卡片（`{ kind:'ark', arkData }` 元素）的发送参数。 */
export interface SendArkCardParams {
  peerType: SendPeerType;
  /** 群号 / QQ 号（或 uid）。 */
  targetId: string | number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  /** 一段 ark JSON；原样编成 lightApp 元素下发。非空且必须是能 parse 的 JSON。 */
  arkData: string;
}

/** 推荐好友 / 推荐群的发送参数。 */
export interface SendContactCardParams {
  /** 卡片发到哪。 */
  peerType: SendPeerType;
  /** 发送目标：群号 / 对方 QQ 号。 */
  targetId: string | number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  /** 卡片推荐什么：`'qq'` = 好友，`'group'` = 群。 */
  kind: ContactArkKind;
  /** 被推荐的好友 QQ 号 / 群号（**不是**发送目标）。 */
  contactId: number;
  /** 推荐好友时的手机号；缺省由协议层写占位 `'-'`。 */
  phoneNumber?: string;
}

/** 推荐卡片的发送结果（JSON 安全）。 */
export interface SendContactCardOutcome {
  ok: boolean;
  peerType: SendPeerType;
  targetId: string;
  scene: SendScene;
  kind: ContactArkKind;
  /** 被推荐的好友 QQ 号 / 群号（回显）。 */
  contactId: number;
  /** 服务端生成的卡片 JSON —— 发出去的就是这一份。 */
  arkJson: string;
  /** 服务端 result（0 = 接受）。 */
  result: number;
  errMsg: string;
  /**
   * 这条消息的客户端 `random`（发送请求里那个字段，服务端原样回显）。
   *
   * 这是给前端的乐观卡片对账用的**主键**：它发送前就已知、回执里带回、写进本地库
   * 的 40002、并被服务端历史 / 漫游原样保留。别用 msgId（雪花 id，服务端才分配）
   * 或 seq（会话内序号，私聊本地库与服务端漫游还是两套编号）。
   */
  random: number;
  /** 群内 seq（群聊回执）。仅作辅助判据；对账请用 {@link random}。 */
  groupSequence: number;
  /** 会话级 seq（私聊回执）。仅作辅助判据；对账请用 {@link random}。 */
  privateSequence: number;
  /** 服务端时间戳（秒）。 */
  timestamp: number;
  hint?: string;
}

/** 位置卡片的发送参数。 */
export interface SendLocationCardParams {
  peerType: SendPeerType;
  targetId: string | number;
  /** 详细地址（街道）—— 卡片正文里那行小字。 */
  address: string;
  /** 地址第一行（省市区）。 */
  region: string;
  /** 纬度，十进制度字符串（如 `'31.763573'`）。 */
  latitude: string;
  /** 经度，十进制度字符串（如 `'104.736101'`）。 */
  longitude: string;
}

/**
 * 位置卡片的发送结果。
 *
 * ⚠️ 该协议的**响应格式还没抓到样本**（见 `@weqbot/protocol` 的 send-location-ark），
 * 所以这里只能如实报告「请求已发出 + 回包多少字节」，**不能**断言业务成功。
 * `ok` 的含义是「没有传输层异常」，不是「对方收到了卡片」。
 */
export interface SendLocationCardOutcome {
  ok: boolean;
  peerType: SendPeerType;
  targetId: string;
  scene: SendScene;
  address: string;
  region: string;
  latitude: string;
  longitude: string;
  /** 服务端回包字节数（解析不出业务结果，只用于排查）。 */
  responseBytes: number;
  hint: string;
}

/**
 * 合并转发里的一条子消息（节点）。
 *
 * 元素写法与 `send_rich_message` 完全一样（`@weqbot/protocol` 的 `SendElement`），
 * 所以「把收到的消息原样再转发」可以把解码出来的元素直接塞进来。
 */
export interface SendForwardNodeInput {
  /** 发送者 QQ 号；缺省自己。 */
  userUin?: number;
  /** 发送者昵称；缺省 QQ 号。 */
  nickname?: string;
  elements: SendElement[];
  /** 显示时间（Unix 秒）；缺省当前时间。 */
  time?: number;
  /** 原消息的会话序号、私聊发送方序号。 */
  msgSeq?: number;
  clientSeq?: number;
  /**
   * 该节点自己的装扮（气泡 / 字体 / 挂件），可选。
   *
   * 字体两个 wire 槽位都能给：`fontId` 与 `fontId2` 都传**真实 itemId**，
   * 协议层自动换算（tag 56 原样 / tag 15 字节交换）。
   */
  dress?: SendDress;
  /** 该节点本身是一段嵌套转发。 */
  innerForward?: SendForwardNodeInput[];
}

/** 发「合并转发 / 聊天记录」的参数。 */
export interface SendForwardMessageParams {
  beforeSend?: () => void;
  peerType: SendPeerType;
  /** 群号（群聊）或 QQ 号 / uid（私聊）。 */
  targetId: string | number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  /** 外层卡片标题；缺省沿用协议层自动生成的标题。 */
  title?: string;
  /** 转发内容（至少一个节点）。 */
  nodes: SendForwardNodeInput[];
}

/** 发合并转发的回执（两步：先上传内容拿 resId，再发卡片）。 */
export interface SendForwardOutcome {
  ok: boolean;
  peerType: SendPeerType;
  targetId: string;
  uid?: string;
  scene: SendScene;
  /** 服务端签发的长消息 id（卡片里的 `resid`）。 */
  resId: string;
  /** 嵌套层数（1 = 只有最外层）。 */
  levels: number;
  /** 发卡片那一步的回执（`MessageSvc.PbSendMsg`）。 */
  card: SendMessageOutcome;
  hint?: string;
}

/**
 * 文件发送参数（群文件 / 私聊文件）。
 *
 * 与图片/语音/视频不同，文件走的是**另一条管线**（老 OIDB + highway 裸帧）：
 * 群文件申请 0x6D6_0 → highway 71 → 发布 0x6D9_4；私聊文件申请 0xE37_1700 →
 * highway 95 → finalize 0xE37_800 → PbSendMsg（`trans0x211` 路由）。所以它不是
 * `sendMedia` 的一个 kind，而是独立入口，也不需要 `source` 的字节形式（一律按路径流式读）。
 */
export interface SendFileParams {
  peerType: SendPeerType;
  targetId: string | number;
  /** 群临时会话的来源群号（会话行的 `60001`）；给了就走 grpTmp 路由。 */
  tempGroupCode?: GroupTempSource;
  /** 本机文件路径（群/私聊文件都按路径流式上传，进内存的都是分块）。 */
  path: string;
  /** 收端显示的文件名；缺省取路径 basename。 */
  fileName?: string;
  /** 群文件目录；缺省 `/`（私聊忽略）。 */
  folderId?: string;
  /** 是否将桌面源文件路径记入已发文件映射；临时暂存路径应传 false。 */
  rememberLocalPath?: boolean;
  beforeSend?: () => void;
  onProgress?: (confirmed: number, total: number) => void;
  onUploaded?: () => void;
}

/** 文件发送结果（JSON 安全）。 */
export interface SendFileOutcome {
  ok: boolean;
  peerType: SendPeerType;
  targetId: string;
  uid?: string;
  scene: SendScene;
  kind: 'file';
  /** 服务端文件 id（群文件 `fileId` / 私聊 `uuid`）。 */
  fileId: string;
  /** 私聊文件的 `fileAddon`（下载路由要用）。 */
  fileHash?: string;
  fileName: string;
  fileSize: number;
  md5Hex: string;
  /** 服务端已按 md5 持有该文件——**秒传**，一个字节都没传。 */
  fastUpload: boolean;
  /** 是否真的发出去了：群聊看是否发布成气泡，私聊看 PbSendMsg 回执。 */
  sent: boolean;
  /** 私聊：`0xE37_800` finalize 是否成功（失败只是少 field6，不影响下载）。 */
  finalized?: boolean;
  /** 私聊回执：服务端 result（0 = 接受）。 */
  result?: number;
  errMsg?: string;
  /** 客户端 `random`；私聊文件也是同一条 `PbSendMsg` 回执。 */
  random?: number;
  privateSequence?: number;
  timestamp?: number;
  hint?: string;
}
/** 归一化后的发送结果（JSON 安全：全部是 number / string / boolean）。 */
export interface SendMessageOutcome {
  ok: boolean;
  peerType: SendPeerType;
  /** 回显目标（群号 / QQ 号，私聊的 uid 单独给）。 */
  targetId: string;
  uid?: string;
  scene: SendScene;
  result: number;
  errMsg: string;
  /**
   * 这条消息的客户端 `random`（发送请求里的字段，服务端回显、也写进本地库 40002）。
   *
   * 前端用它给乐观消息对账 —— 这是唯一「发送前已知 + 回执带回 + 库里同名 + 服务端
   * 历史原样保留」的标识。msgId 是服务端雪花 id（对不上），seq 私聊本地库与漫游还是
   * 两套编号，都不能当对账键。
   */
  random: number;
  /** 群内 seq（群聊）。仅作辅助判据；对账请用 {@link random}。 */
  groupSequence: number;
  /** 会话级 seq（私聊）。仅作辅助判据；对账请用 {@link random}。 */
  privateSequence: number;
  /** 发送方原生引用序号，与 privateSequence 不同。 */
  clientSequence?: number;
  timestamp: number;
  /**
   * 媒体消息：每个媒体元素的上传结果（非媒体消息不出现）。
   *
   * `fastUpload: true` = 服务端已按 md5 持有该资源，走的是**秒传**（一个字节都没传）。
   * 排查「发出去但收端说已过期」时先看这里：没有秒传却仍过期，就是上传本身的问题。
   */
  uploads?: SendMediaUploadReport[];
  /** 人读提示：失败原因 / 成功备注。 */
  hint?: string;
}

/**
 * 需要上传的元素类型（媒体消息必须带 uid）。
 *
 * 闪照也算：它走老式图片通道（`PicUp.DataUp`），同样要 native 上下文 —
 * 只是路由不需要 uid（老通道只看 uin），带上传上下文是唯一目的。
 */
function elementsNeedUpload(elements: readonly SendElement[]): boolean {
  return elements.some((e) => isSendUploadElement(e));
}

function needsFaceText(element: SendElement): element is SendFaceElement {
  return (
    element.kind === 'face' &&
    Boolean(element.smallFace || element.superSticker) &&
    !suppliedSystemFaceText(element.faceId, element.superSticker?.text ?? element.faceText)
  );
}

const C2C_MESSAGE_ID_HIGH = 0x0100_0000n << 32n;

export class MessageSendService {
  private fontWireCache?: { fontId: number; raw: number | undefined; checkedAt: number };
  private fontWirePending?: { fontId: number; promise: Promise<number | undefined> };
  private readonly c2cClientSeqWatermarks = new Map<string, number>();
  private readonly c2cClientSeqPending = new Map<string, Promise<number>>();
  private assertWritable(): void {
    if (this.session.msgDbPath) assertDatabaseWritable(this.session.msgDbPath);
  }

  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendPacket' | 'sendOidbPacket'>,
    private readonly session: AccountSession,
    private readonly resolvePid: () => number,
    /**
     * 商城表情包密钥解析器（`EmojiService.getMarketPackKey`）。
     *
     * 给了就把 mface 元素里空的 `encryptKey` 补上：真机抓包（2026-09-27）里 QQ 发
     * 商城表情一定带 16 字符密钥（= `md5(str(seed))[:16]`，实例 pack 243630 →
     * `145fb68a7df26c50`），收端靠它解密贴纸图；发空串对方解不出图。
     */
    private readonly marketFaceKey?: (packId: string) => Promise<string | null>,
    private readonly retainSent?: (message: GapFetchedMessage) => Promise<void>,
    /**
     * 当前账号已同步的聊天字体快照。发送时匹配本人历史消息中的原始字体值，
     * 不猜字体类型高位，也不允许用历史中另一款字体覆盖当前选择。
     */
    private readonly currentChatFontId?: () => number | undefined,
    private readonly sendWithQqFont: () => boolean = () => true,
    private readonly currentChatBubbleId?: () => number | undefined,
    private readonly mediaDownload?: Pick<MediaDownloadService, 'download'> &
      Partial<Pick<MediaDownloadService, 'sentMedia'>>,
    private readonly authorizeGroup?: (groupId: number, uploadFile: boolean) => Promise<void>,
    /**
     * 「个性装扮」里选用的聊天字体 itemId（0 / 缺省 = 未选）。
     *
     * 只有群聊启用已添加字体时参与发送。选款缺失时使用默认字体设置。
     */
    private readonly activeDressFontId?: () => number | undefined,
    private readonly sendWithDressFont: () => boolean = () => false,
    private readonly listSystemFaces?: () => Promise<readonly { id: number; desc: string }[]>,
    private readonly recordSent?: (identity?: string) => void,
    private readonly composerFontSize: () => ComposerFontSize = () => 'none',
    private readonly rememberSentFile?: (
      token: string,
      name: string,
      size: number,
      path: string,
    ) => void,
    private readonly retainSentFile?: (entry: SentFileRecord) => Promise<void>,
  ) {}

  private recordConfirmed(
    scene: SendScene,
    destination: string,
    receipt?: Pick<SendMessageReceipt, 'random' | 'groupSequence' | 'privateSequence'>,
  ) {
    const sequence = scene === 'group' ? receipt?.groupSequence : receipt?.privateSequence;
    this.recordSent?.(
      receipt?.random && sequence
        ? JSON.stringify([scene, destination, sequence, receipt.random])
        : undefined,
    );
  }

  /**
   * 为私聊分配单调不撞号的 clientSequence：先按会话索引抽样最近消息里本账号已用过的
   * 40005 最大值（只查最近 50 条，走 (40027, 40003) 索引，不扫整表），再与随机安全底座
   * 取更大值后单调递增，避免重启后退回 1..N 与历史私聊消息重号导致引用歧义。
   */
  private seedC2cClientSeqFromRows(
    key: string,
    rows: readonly { senderUin: bigint; senderUid: string; clientSeq?: bigint }[],
  ): number {
    let maxUsed = 0;
    const selfUin = this.selfUin();
    const selfUid = this.session.selfUid;
    for (const row of rows) {
      const isSelf =
        (selfUid && row.senderUid === selfUid) || (selfUin && String(row.senderUin) === selfUin);
      if (!isSelf) continue;
      const seq = Number(row.clientSeq ?? 0n);
      if (Number.isSafeInteger(seq) && seq > maxUsed && seq < 0x7fff_0000) maxUsed = seq;
    }
    // 取 max(maxUsed, 随机大起点)：若已有真实大号则紧接其后，否则落在大区间避免撞低段历史。
    const randomBase = 10_000 + Math.floor(Math.random() * 0x0fff_0000);
    const seeded = Math.max(this.c2cClientSeqWatermarks.get(key) ?? 0, maxUsed, randomBase);
    this.c2cClientSeqWatermarks.set(key, seeded);
    return seeded;
  }

  private async nextC2cClientSequence(target: ResolvedSendTarget): Promise<number> {
    const key = target.uid || String(target.uin);
    const existing = this.c2cClientSeqWatermarks.get(key);
    if (existing !== undefined) {
      const next = (existing % 0x7fff_ffff) + 1;
      this.c2cClientSeqWatermarks.set(key, next);
      return next;
    }
    let pending = this.c2cClientSeqPending.get(key);
    if (!pending) {
      pending = (async () => {
        let rows: readonly { senderUin: bigint; senderUid: string; clientSeq?: bigint }[] = [];
        try {
          if (target.uid && typeof this.session.c2cMsgs?.listLatest === 'function') {
            const sortNo = this.session.uidMap.sortNoByUid(target.uid);
            rows = await this.session.c2cMsgs.listLatest(
              sortNo === undefined ? { uid: target.uid } : { sortNo },
              50,
            );
          }
        } catch {
          // 读库失败时使用安全底座，不阻断发送。
        }
        return this.seedC2cClientSeqFromRows(key, rows);
      })();
      this.c2cClientSeqPending.set(key, pending);
    }
    let base: number;
    try {
      base = await pending;
    } finally {
      if (this.c2cClientSeqPending.get(key) === pending) this.c2cClientSeqPending.delete(key);
    }
    const current = this.c2cClientSeqWatermarks.get(key) ?? base;
    const next = (current % 0x7fff_ffff) + 1;
    this.c2cClientSeqWatermarks.set(key, next);
    return next;
  }

  /**
   * 私聊引用补齐 pbReserve 元数据（friendSeq / messageId / senderUid / receiverUid），
   * 让 QQ 客户端把 47419 (origMsgIndex) 和 47416 (origMsgId) 正确落库，避免退回仅靠
   * clientSeq 匹配。群聊不写 friendSeq/receiverUid。
   */
  private enrichReplyElements(elements: SendElement[], target: ResolvedSendTarget): SendElement[] {
    if (target.scene === 'group') {
      return elements.map((element) => {
        if (element.kind !== 'reply') return element;
        const senderUid =
          element.origSenderUid ||
          (element.origSenderUin !== undefined
            ? this.resolveReplyUid(element.origSenderUin)
            : undefined);
        const { origMsgIndex: _dropIndex, ...rest } = element;
        return {
          ...rest,
          ...(senderUid ? { origSenderUid: senderUid } : {}),
        };
      });
    }
    const selfUid = this.session.selfUid || undefined;
    const peerUid = target.uid || undefined;
    return elements.map((element) => {
      if (element.kind !== 'reply') return element;
      const raw = element as SendElement & {
        origMsgRandom?: number | string;
      };
      const senderUid =
        element.origSenderUid ||
        (element.origSenderUin !== undefined
          ? this.resolveReplyUid(element.origSenderUin)
          : undefined);
      let receiverUid = element.origReceiverUid;
      if (!receiverUid && senderUid && selfUid && peerUid) {
        receiverUid = senderUid === selfUid ? peerUid : selfUid;
      }
      let origMsgId = element.origMsgId;
      if (origMsgId === undefined && raw.origMsgRandom !== undefined) {
        const random = Number(raw.origMsgRandom);
        if (Number.isSafeInteger(random) && random > 0 && random <= 0xffff_ffff) {
          origMsgId = C2C_MESSAGE_ID_HIGH | BigInt(random >>> 0);
        }
      }
      return {
        ...element,
        ...(senderUid ? { origSenderUid: senderUid } : {}),
        ...(receiverUid ? { origReceiverUid: receiverUid } : {}),
        ...(origMsgId !== undefined ? { origMsgId } : {}),
      };
    });
  }

  private resolveReplyUid(uin: number): string | undefined {
    if (!Number.isSafeInteger(uin) || uin <= 0) return undefined;
    if (String(uin) === this.selfUin()) return this.session.selfUid || undefined;
    return this.session.uidMap.uidByUin(BigInt(uin)) || undefined;
  }

  private async checkGroupTarget(target: ResolvedSendTarget, uploadFile = false): Promise<void> {
    if (target.scene !== 'group' || !this.authorizeGroup) return;
    const pid = this.resolvePid();
    await this.authorizeGroup(target.uin, uploadFile);
    if (this.resolvePid() !== pid) throw new Error('账号或 QQ 运行时已改变，请重新发送');
  }

  private withImageFallback(elements: SendElement[]): SendElement[] {
    return elements.map((element) => {
      if (element.kind !== 'image' || !element.fingerprint) return element;
      const { source, download } = element;
      return {
        ...element,
        resolveSource: async () => {
          if (typeof source !== 'string' || source.trim()) return source;
          const local = download?.fileToken
            ? await this.mediaDownload?.download(download.fileToken, {
                originalUrl: download.originalUrl,
              })
            : null;
          if (!local) throw new Error('图片秒传未命中，且无法取回原图，请重试或重新选择图片。');
          return local;
        },
      };
    });
  }

  private async prepareSentMedia(elements: SendElement[], params: SendElementsParams) {
    const staged = new Map<number, { kind: SentMediaKind; file: StagedSentMedia }>();
    if (!elements.some((element) => isSendUploadElement(element))) return staged;
    const cache = this.mediaDownload?.sentMedia;
    if (!cache) return staged;
    let uploadIndex = -1;
    for (const [index, element] of elements.entries()) {
      if (!isSendUploadElement(element)) continue;
      uploadIndex++;
      if (element.kind === 'flashPhoto' || element.fingerprint) continue;
      const { source } = element;
      try {
        const file = await cache.stage(
          source,
          typeof source === 'string' && params.isStagedSource?.(source),
        );
        if (!file) continue;
        const kind = element.kind === 'image' ? 'pic' : element.kind === 'record' ? 'ptt' : 'video';
        staged.set(uploadIndex, { file, kind });
        elements[index] = { ...element, source: file.path };
      } catch (error) {
        logger.warn('已发媒体暂存失败', { event: 'sent-media-stage', error: String(error) });
      }
    }
    return staged;
  }

  private async retainSentMedia(
    staged: Map<number, { kind: SentMediaKind; file: StagedSentMedia }>,
    uploads: SendMediaUploadReport[],
    elements: GapFetchedMessage['elements'],
  ) {
    for (const [index, { kind, file }] of staged) {
      const report = uploads[index];
      if (!report) continue;
      const tokens = elements.flatMap((element) => {
        if (element.type !== kind || element.type === 'file') return [];
        const digest = element.type === 'pic' ? element.data.md5 : element.data.md5Bytes;
        return digest?.toLowerCase() === report.md5Hex.toLowerCase() && element.data.fileToken
          ? [element.data.fileToken]
          : [];
      });
      try {
        await file.publish(kind, report.md5Hex, tokens);
      } catch (error) {
        logger.warn('已发媒体缓存写入失败', { event: 'sent-media-cache', error: String(error) });
      }
    }
  }

  private withForwardImageFallback(nodes: SendForwardNodeInput[]): SendForwardNodeInput[] {
    return nodes.map((node) => ({
      ...node,
      elements: this.withImageFallback(node.elements),
      ...(node.innerForward
        ? { innerForward: this.withForwardImageFallback(node.innerForward) }
        : {}),
    }));
  }

  /** 回读前按账号配置预览气泡，不把预览 ID 写入发送请求。 */
  async prepareChatDecoration(
    params: Pick<SendElementsParams, 'peerType' | 'targetId' | 'tempGroupCode'> & {
      hasText: boolean;
    },
  ) {
    if (params.peerType === 'c2c' && isDatalineUid(String(params.targetId).trim()))
      return { bubbleId: 0, font: null };
    const pid = this.resolvePid();
    const font = params.hasText ? await this.prepareChatFont(params) : null;
    if (this.resolvePid() !== pid) throw new Error('QQ 会话已变化，请重新发送。');
    return { bubbleId: this.readCurrentBubbleId(), font };
  }

  private readCurrentBubbleId(): number {
    const id = this.currentChatBubbleId?.();
    return id !== undefined && Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff ? id : 0;
  }

  /** 只读准备阶段，供发送中的气泡与实际请求共用同一份字体原值。 */
  async prepareChatFont(
    params: Pick<SendElementsParams, 'peerType' | 'targetId' | 'tempGroupCode'>,
  ) {
    if (params.peerType === 'c2c' && isDatalineUid(String(params.targetId).trim())) return null;
    const pid = this.resolvePid();
    const temp =
      params.tempGroupCode === undefined
        ? null
        : this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
    const target: ResolvedSendTarget = temp
      ? {
          peerType: 'c2c',
          scene: 'group-temp',
          uin: temp.uin,
          uid: temp.toUid,
          targetId: temp.targetId,
        }
      : this.resolveTarget(params.targetId, params.peerType, false);
    const size = target.scene === 'group' ? this.composerFontSize() : undefined;
    const font = this.resolveSendFont(target.scene, size);
    const raw = font?.fontId2Raw ?? (font && (await this.currentFontWire(font.fontId, target)));
    if (this.resolvePid() !== pid) throw new Error('QQ 会话已变化，请重新发送。');
    return applyComposerFontSize(size, raw === undefined ? undefined : font?.fontId, raw);
  }

  /** 群聊选款直接编码，账号字体由调用方匹配历史原值。 */
  private resolveSendFont(
    scene: SendScene,
    size: ComposerFontSize | undefined,
  ): { fontId: number; fontId2Raw?: number } | undefined {
    const selected = this.sendWithDressFontEnabled(scene)
      ? this.readActiveDressFontId()
      : undefined;
    if (selected !== undefined)
      return {
        fontId: selected,
        fontId2Raw: encodeSelectedDressFont(selected, size && size !== 'none' ? 2 : 1),
      };
    const fontId = this.sendWithQqFont() ? this.readCurrentFontId() : undefined;
    return fontId === undefined ? undefined : { fontId };
  }

  private sendWithDressFontEnabled(scene: SendScene): boolean {
    if (scene !== 'group') return false;
    try {
      return this.sendWithDressFont();
    } catch {
      return false;
    }
  }

  private readActiveDressFontId(): number | undefined {
    try {
      const id = this.activeDressFontId?.();
      // 只交换低 16 位：超出范围的 itemId 会被截断成另一款，宁可不发。
      if (id !== undefined && Number.isSafeInteger(id) && id > 0 && id <= 0xffff) return id;
    } catch {
      logger.debug('dress chat font unavailable', { event: 'send-font-dress-unavailable' });
    }
    return undefined;
  }

  private readCurrentFontId(): number | undefined {
    try {
      const id = this.currentChatFontId?.();
      if (id !== undefined && Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff) return id;
    } catch {
      logger.debug('current chat font unavailable', { event: 'send-font-current-unavailable' });
    }
    return undefined;
  }

  /** 原值保留类型／魔法字体高位；只在当前账号内做有界读取，并合并同款的并发查询。 */
  private async currentFontWire(
    fontId: number,
    target: ResolvedSendTarget,
  ): Promise<number | undefined> {
    if (
      this.fontWireCache?.fontId === fontId &&
      Date.now() - this.fontWireCache.checkedAt < 30_000
    ) {
      return this.fontWireCache.raw;
    }
    if (this.fontWirePending?.fontId === fontId) return this.fontWirePending.promise;
    const lookup = async (): Promise<number | undefined> => {
      const selfUin = this.selfUin();
      const selfUid = this.session.selfUid;
      const find = (
        rows: readonly {
          senderUin: bigint;
          senderUid: string;
          decoration?: { fontId2Raw: number };
        }[],
      ) => {
        for (const row of rows) {
          if (String(row.senderUin) !== selfUin || !selfUid || row.senderUid !== selfUid) continue;
          const raw = row.decoration?.fontId2Raw;
          if (raw === undefined || !Number.isSafeInteger(raw) || raw <= 0 || raw > 0xffff_ffff)
            continue;
          const itemId = ((raw & 0xff) << 8) | ((raw >>> 8) & 0xff);
          if (itemId === fontId) return raw;
        }
        return undefined;
      };
      if (target.scene === 'group') {
        const rows = await this.session.groupMsgs.listLatest(String(target.uin), 50);
        const raw = find(rows);
        if (raw !== undefined) return raw;
      } else if (target.uid) {
        const sortNo = this.session.uidMap.sortNoByUid(target.uid);
        const rows = await this.session.c2cMsgs.listLatest(
          sortNo === undefined ? { uid: target.uid } : { sortNo },
          50,
        );
        if (!this.c2cClientSeqWatermarks.has(target.uid)) {
          this.seedC2cClientSeqFromRows(target.uid, rows);
        }
        const raw = find(rows);
        if (raw !== undefined) return raw;
      }
      const raw = find(await this.session.c2cMsgs.listRecent(50));
      if (raw !== undefined) return raw;
      return find(await this.session.groupMsgs.listRecent(50));
    };
    const promise = lookup()
      .catch(() => undefined)
      .then((raw) => {
        this.fontWireCache = { fontId, raw, checkedAt: Date.now() };
        return raw;
      });
    this.fontWirePending = { fontId, promise };
    try {
      return await promise;
    } finally {
      if (this.fontWirePending?.promise === promise) this.fontWirePending = undefined;
    }
  }

  /**
   * 把 mface 元素里缺失的 `encryptKey` 补齐（同一个包只查一次，失败不阻塞发送）。
   * 没有注入解析器 / 元素里已经有密钥时原样返回，请求字节与以前一致。
   */
  private async fillMarketFaceKeys(elements: SendElement[]): Promise<SendElement[]> {
    if (!this.marketFaceKey) return elements;
    if (!elements.some((e) => e.kind === 'mface' && !e.encryptKey)) return elements;
    const resolve = this.marketFaceKey;
    // 缓存的是**在飞的 promise**而不是结果：同一条消息里两个同包表情会被
    // `Promise.all` 同时启动，用「先查缓存再 await」会重复查两次（真正的去重靠
    // 共享同一个 promise）。
    const inFlight = new Map<string, Promise<string | null>>();
    const lookup = (packId: string): Promise<string | null> => {
      const existing = inFlight.get(packId);
      if (existing) return existing;
      const pending = resolve(packId).catch(() => null);
      inFlight.set(packId, pending);
      return pending;
    };
    return Promise.all(
      elements.map(async (element) => {
        if (element.kind !== 'mface' || element.encryptKey) return element;
        const packId = String(element.emojiPackId ?? '').trim();
        if (!packId || packId === '0') return element;
        const key = await lookup(packId);
        return key ? { ...element, encryptKey: key } : element;
      }),
    );
  }

  private async fillSystemFaceText(elements: SendElement[]): Promise<SendElement[]> {
    const catalog = await this.listSystemFaces?.().catch(() => []);
    const descriptions = new Map<number, string>(catalog?.map(({ id, desc }) => [id, desc]));
    return elements.map((element) => {
      if (!needsFaceText(element)) return element;
      const { faceId, superSticker } = element;
      const faceText =
        suppliedSystemFaceText(faceId, element.faceText) ||
        suppliedSystemFaceText(faceId, descriptions.get(faceId)) ||
        bundledSystemFaceText(faceId);
      return {
        ...element,
        faceText,
        ...(superSticker ? { superSticker: { ...superSticker, text: faceText } } : {}),
      };
    });
  }

  /** 自己账号的 uin（highway 帧头与路由都用它）。 */
  private selfUin(): string {
    const uin = this.session.context.uin;
    const text = uin === undefined || uin === null ? '' : String(uin);
    if (text === '' || text === '0') throw new Error('当前会话拿不到自己的 QQ 号，无法发消息。');
    return text;
  }

  /**
   * 解析目标。群聊要纯数字群号；私聊收 QQ 号或 uid（非纯数字按 uid 处理）。
   * `requireUid` 为 true 时（媒体消息）查不到 uid 直接报错。
   */
  resolveTarget(
    input: string | number,
    peerType: SendPeerType,
    requireUid: boolean,
  ): ResolvedSendTarget {
    const text = String(input).trim();
    if (!text) throw new Error('目标不能为空。');

    if (peerType === 'group') {
      if (!/^\d+$/.test(text)) throw new Error(`群聊目标是群号（纯数字），收到「${text}」。`);
      const group = Number(text);
      if (!Number.isSafeInteger(group) || group <= 0) throw new Error(`群号不合法：${text}`);
      return { peerType, scene: 'group', uin: group, uid: '', targetId: text };
    }

    // 私聊：非纯数字 = uid
    if (isDatalineUid(text)) throw new OperationError('设备会话目前仅支持文本消息', 'expected');
    if (!/^\d+$/.test(text)) {
      const uin = this.session.uidMap.uinByUid(text);
      if (!uin) {
        throw new Error(
          `本地 uid 目录里没有 uid「${text}」。可以用 find_contact / search_buddies 拿准确 uid，或直接传 QQ 号。`,
        );
      }
      return { peerType, scene: 'c2c', uin: Number(uin), uid: text, targetId: String(uin) };
    }

    const uin = Number(text);
    if (!Number.isSafeInteger(uin) || uin <= 0) throw new Error(`QQ 号不合法：${text}`);
    const uid = this.session.uidMap.uidByUin(BigInt(uin)) ?? '';
    if (!uid && requireUid) {
      throw new Error(
        `本地 uid 目录里没有 QQ ${text} 的 uid。媒体消息必须带 uid（服务端只认 uid）：` +
          '先和 TA 有过一次会话（uid 会进 nt_uid_mapping_table），或用 find_contact 拿到 uid 后直接传 uid。',
      );
    }
    return { peerType, scene: 'c2c', uin, uid, targetId: text };
  }

  /**
   * 解析群临时会话目标：来源群号（必给、纯数字）+ 对方 uid（必填）。
   *
   * 目标写法与私聊一致：非纯数字按 uid 直接收下，纯数字当 QQ 号、去本地 uid 目录换 uid。
   * 换不到就如实报错 —— 临时会话的 `grpTmp.toUid` **只能是 uid**（服务端按 uid 认人），
   * 不是「发不出去也先发一条」。来源群号从会话行（`recent_contact` 列 60001）来。
   */
  resolveGroupTempTarget(
    input: string | number,
    groupCode: GroupTempSource,
  ): ResolvedGroupTempTarget {
    const groupText = String(groupCode).trim();
    if (!/^\d+$/.test(groupText)) {
      throw new Error(`群临时会话的来源群号必须是纯数字，收到「${groupText}」。`);
    }
    const groupUin = Number(groupText);
    if (!Number.isSafeInteger(groupUin) || groupUin <= 0) {
      throw new Error(`群临时会话的来源群号不合法：${groupText}`);
    }

    const text = String(input).trim();
    if (!text) throw new Error('目标不能为空。');

    if (!/^\d+$/.test(text)) {
      // 已经是 uid：直接用（wire 上就只需要它），QQ 号能反查出来就一并回显。
      const uin = Number(this.session.uidMap.uinByUid(text) ?? 0);
      return { groupUin, toUid: text, uin: Number.isSafeInteger(uin) ? uin : 0, targetId: text };
    }

    const uin = Number(text);
    if (!Number.isSafeInteger(uin) || uin <= 0) throw new Error(`QQ 号不合法：${text}`);
    const toUid = this.session.uidMap.uidByUin(BigInt(uin)) ?? '';
    if (!toUid) {
      throw new Error(
        `本地 uid 目录里没有 QQ ${text} 的 uid，而群临时会话必须带对方 uid（grpTmp 路由只认 uid）：` +
          '先和 TA 有过一次会话（uid 会进 nt_uid_mapping_table），或用 find_contact 拿到 uid 后直接传 uid。',
      );
    }
    return { groupUin, toUid, uin, targetId: text };
  }

  /** 文本消息（可带 @ / 引用回复 / 群临时会话来源群号）。 */
  async sendText(params: SendTextParams): Promise<SendMessageOutcome> {
    return this.sendElements({
      peerType: params.peerType,
      targetId: params.targetId,
      ...(params.tempGroupCode !== undefined ? { tempGroupCode: params.tempGroupCode } : {}),
      elements: buildTextElements(params),
      ...(params.dress ? { dress: params.dress } : {}),
    });
  }

  async aiVoiceCatalog(groupId: number) {
    const pid = this.resolvePid();
    const catalog = await FetchAiVoiceList.invoke(this.nt, pid, { groupId, chatType: 1 });
    if (this.resolvePid() !== pid) throw new Error('QQ 运行时已切换，请重新打开声线面板');
    return catalog;
  }

  /**
   * AI 声聊（TTS）：`0x929b_0` 把「文字 + 声线」交给服务端合成，**合成即发送**到群里，
   * 不需要第二步（见 {@link SendAiVoiceParams}）。只支持群聊。
   *
   * 服务端拒绝（声线不存在 / 文字不合规等）由 OIDB 直接抛错，这里原样上抛；成功时如实
   * 给出合成音频的文件信息，便于日后再排查「发出去了但收端说没声音」。
   */
  async sendAiVoice(params: SendAiVoiceParams): Promise<SendAiVoiceOutcome> {
    this.assertWritable();
    const groupText = String(params.groupId).trim();
    if (!/^\d+$/.test(groupText)) {
      throw new Error(`AI 声聊只支持群聊，目标是群号（纯数字），收到「${groupText}」。`);
    }
    const groupCode = Number(groupText);
    if (!Number.isSafeInteger(groupCode) || groupCode <= 0) {
      throw new Error(`群号不合法：${groupText}`);
    }
    const voiceId = params.voiceId?.trim() ?? '';
    if (!voiceId) throw new Error('AI 声聊的声线 id 不能为空。');
    const text = params.text ?? '';
    if (!text.trim()) throw new Error('AI 声聊的合成文字不能为空。');

    const pid = this.resolvePid();
    const result = await SendAiVoice.invoke(this.nt, pid, { groupCode, voiceId, text });
    const info = result.audio?.node?.fileInfo;
    const ok = SendAiVoice.isOk(result);
    if (ok) this.recordConfirmed('group', groupText);
    logger.info(ok ? `AI 声聊已合成并发送: ${voiceId}` : `AI 声聊返回 retCode=${result.retCode}`, {
      event: 'send-ai-voice',
      groupId: groupText,
      voiceId,
      retCode: result.retCode,
      fileHash: info?.fileHash,
    });
    return {
      ok,
      groupId: groupText,
      voiceId,
      text,
      retCode: result.retCode,
      ...(info
        ? { fileHash: info.fileHash, fileName: info.fileName, fileSize: info.fileSize }
        : {}),
      ...(ok
        ? {}
        : { hint: `服务端返回 retCode=${result.retCode}（成功应为 1），语音可能没有发出去。` }),
    };
  }

  /** 图片 / 语音 / 视频（普通会话上传 NTV2；设备会话的视频 / 图片改走设备文件 FTN）。 */
  async sendMedia(params: SendMediaParams): Promise<SendMessageOutcome> {
    const deviceUid = String(params.targetId).trim();
    const device = params.peerType === 'c2c' ? datalineDevice(deviceUid) : null;
    if (device) {
      if (params.tempGroupCode !== undefined) throw new Error('设备会话不能使用群临时会话路由');
      if (params.kind === 'record')
        throw new OperationError('设备会话不支持发送语音消息，请改发音频文件', 'expected');
      const fallbackName = params.kind === 'video' ? 'video.mp4' : 'image.png';
      const sendViaFile = async () => {
        if (typeof params.source === 'string') {
          return this.sendFile({
            peerType: 'c2c',
            targetId: deviceUid,
            path: params.source,
            ...(params.fileName?.trim() ? { fileName: params.fileName.trim() } : {}),
          });
        }
        if (params.source.byteLength <= 0) throw new Error('设备媒体内容为空，无法发送');
        const safeName = basename(params.fileName?.trim() || '') || fallbackName;
        const tempDir = await mkdtemp(join(tmpdir(), 'weq-dataline-media-'));
        try {
          const tempPath = join(tempDir, safeName);
          await writeFile(tempPath, params.source);
          return await this.sendFile({
            peerType: 'c2c',
            targetId: deviceUid,
            path: tempPath,
            fileName: safeName,
            rememberLocalPath: false,
          });
        } finally {
          await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
      };
      const outcome = await sendViaFile();
      return {
        ok: outcome.ok,
        peerType: 'c2c',
        targetId: deviceUid,
        uid: deviceUid,
        scene: 'c2c',
        result: outcome.result ?? 0,
        errMsg: outcome.errMsg ?? '',
        random: outcome.random ?? 0,
        groupSequence: 0,
        privateSequence: outcome.privateSequence ?? 0,
        timestamp: outcome.timestamp ?? Math.floor(Date.now() / 1000),
        uploads: [
          {
            kind: params.kind,
            fileName: outcome.fileName,
            fileSize: outcome.fileSize,
            md5Hex: outcome.md5Hex,
            fastUpload: outcome.fastUpload,
          },
        ],
        hint: outcome.ok
          ? '设备会话已按设备文件发送。'
          : outcome.errMsg || outcome.hint || '设备文件发送失败。',
      };
    }
    const element = buildMediaElement(params);
    return this.sendElements({
      peerType: params.peerType,
      targetId: params.targetId,
      ...(params.tempGroupCode !== undefined ? { tempGroupCode: params.tempGroupCode } : {}),
      elements: [element],
      random: params.random,
      ...(params.kind === 'record' && params.voiceTranscript
        ? { voiceTranscript: params.voiceTranscript }
        : {}),
      ...(params.dress ? { dress: params.dress } : {}),
    });
  }

  /**
   * 文件（群文件 / 私聊文件）。
   *
   * 私聊文件必须能解析出 uid（路由与 FileExtra 都要），拿不到就如实报错 ——
   * 与媒体消息同一套理由。
   */
  async sendFile(params: SendFileParams): Promise<SendFileOutcome> {
    this.assertWritable();
    const filePath = params.path?.trim();
    if (!filePath) throw new Error('文件路径不能为空。');
    const deviceUid = String(params.targetId).trim();
    const device = params.peerType === 'c2c' ? datalineDevice(deviceUid) : null;
    if (device && params.tempGroupCode !== undefined)
      throw new Error('设备会话不能使用群临时会话路由');
    if (device) {
      const result = await sendDatalineFile(this.nt, this.resolvePid(), {
        target: {
          selfUin: Number(this.selfUin()),
          selfUid: this.session.selfUid ?? '',
          deviceUid,
          terminalType: device === 'pc' ? 1 : device === 'phone' ? 2 : 3,
        },
        filePath,
        ...(params.fileName?.trim() ? { fileName: params.fileName.trim() } : {}),
        beforeSend: params.beforeSend,
        onProgress: params.onProgress,
        onUploaded: params.onUploaded,
        log: (message) => logger.info(message, { event: 'device-file-upload' }),
      });
      logger.info(
        result.fastUpload
          ? `设备文件秒传命中（未上传字节）: ${result.fileName}`
          : `设备文件已上传: ${result.fileName}`,
        {
          event: 'file-upload-summary',
          scene: 'dataline',
          device,
          md5: result.md5Hex,
          fileSize: result.fileSize,
          fastUpload: result.fastUpload,
          sent: result.sent,
          result: result.receipt.result,
        },
      );
      let hint = result.sent ? '文件已上传，设备消息已提交。' : undefined;
      if (result.sent) this.recordConfirmed('c2c', deviceUid, result.receipt);
      if (result.sent && params.rememberLocalPath !== false) {
        try {
          this.rememberSentFile?.(result.fileId, result.fileName, result.fileSize, filePath);
        } catch (error) {
          logger.warn('sent dataline file path remember failed', {
            event: 'sent-file-remember',
            error: String(error),
          });
        }
      }
      if (result.sent && this.retainSent) {
        const timestamp = result.receipt.timestamp || Math.floor(Date.now() / 1000);
        const msgId = String(result.receipt.random > 0 ? result.receipt.random : Date.now());
        try {
          await this.retainSent({
            kind: 'c2c',
            conv: deviceUid,
            msgId,
            msgSeq: '0',
            msgRandom: String(result.receipt.random),
            senderUid: DATALINE_SELF_UID,
            senderUin: String(this.selfUin()),
            sendTime: String(timestamp),
            elements: [
              {
                type: 'file',
                data: {
                  elementId: 0n,
                  isSender: true,
                  subType: 0,
                  fileName: result.fileName,
                  filePath: '',
                  fileSize: result.fileSize,
                  fileToken: result.fileId,
                  md5Bytes2: result.md5Hex,
                  uploadTime: timestamp,
                },
              },
            ],
            sourceFormat: 'protocol',
            localSent: true,
            ntSeqVerified: true,
          });
        } catch (error) {
          // 已发出的设备文件不能因本地留存失败变成可重发的失败状态。
          logger.warn('sent dataline file persistence failed', {
            event: 'sent-message-persistence',
            error: String(error),
          });
          hint = `${hint ? `${hint}；` : ''}消息已发送，但本地保存失败。`;
        }
      }
      return {
        ok: result.sent,
        peerType: 'c2c',
        targetId: deviceUid,
        uid: deviceUid,
        scene: 'c2c',
        kind: 'file',
        fileId: result.fileId,
        fileName: result.fileName,
        fileSize: result.fileSize,
        md5Hex: result.md5Hex,
        fastUpload: result.fastUpload,
        sent: result.sent,
        result: result.receipt.result,
        errMsg: result.receipt.errMsg,
        random: result.receipt.random,
        privateSequence: result.receipt.privateSequence,
        timestamp: result.receipt.timestamp,
        ...(hint ? { hint } : {}),
      };
    }
    const groupTemp =
      params.tempGroupCode === undefined
        ? null
        : this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
    const target: ResolvedSendTarget = groupTemp
      ? {
          peerType: params.peerType,
          scene: 'group-temp',
          uin: groupTemp.uin,
          uid: groupTemp.toUid,
          targetId: groupTemp.targetId,
        }
      : this.resolveTarget(params.targetId, params.peerType, params.peerType === 'c2c');
    await this.checkGroupTarget(target, true);
    const pid = this.resolvePid();
    const selfUin = this.selfUin();
    const log = (message: string): void => logger.info(message, { event: 'file-upload' });
    const fileName = params.fileName?.trim();

    if (target.scene === 'group') {
      const result = await sendGroupFile(this.nt, pid, {
        groupId: target.uin,
        filePath,
        selfUin,
        ...(fileName ? { fileName } : {}),
        ...(params.folderId?.trim() ? { folderId: params.folderId } : {}),
        log,
        beforeSend: params.beforeSend,
        onProgress: params.onProgress,
        onUploaded: params.onUploaded,
      });
      if (result.published) {
        this.recordConfirmed('group', String(target.uin));
        if (this.retainSentFile && result.fileId) {
          try {
            await this.retainSentFile({
              kind: 'group',
              conv: String(target.uin),
              fileToken: result.fileId,
              senderUid: this.session.selfUid ?? '',
            });
          } catch (error) {
            logger.warn('sent group file origin persistence failed', {
              event: 'sent-message-persistence',
              error: String(error),
            });
          }
        }
      }
      logger.info(
        result.fastUpload
          ? `群文件秒传命中（服务端已有同 md5 资源，未上传字节）: ${result.fileName}`
          : `群文件已上传并发布: ${result.fileName}`,
        {
          event: 'file-upload-summary',
          scene: 'group',
          md5: result.md5Hex,
          fileSize: result.fileSize,
          fastUpload: result.fastUpload,
        },
      );
      return {
        ok: result.published,
        peerType: target.peerType,
        targetId: target.targetId,
        scene: 'group',
        kind: 'file',
        fileId: result.fileId,
        fileName: result.fileName,
        fileSize: result.fileSize,
        md5Hex: result.md5Hex,
        fastUpload: result.fastUpload,
        sent: result.published,
        hint: result.published
          ? `已上传到群文件并发布（fileId=${result.fileId}）`
          : `已上传到群文件但未发布（fileId=${result.fileId}）`,
      };
    }

    if (!target.uid) {
      throw new Error(
        `本地 uid 目录里没有 QQ ${target.targetId} 的 uid。私聊文件必须带 uid` +
          '（路由与 FileExtra 都按 uid 认人）：先和 TA 有过一次会话，或用 find_contact 拿 uid 后直接传 uid。',
      );
    }
    const selfUid = this.session.selfUid;
    if (!selfUid) {
      throw new Error(
        `读不到自己账号的 uid（profile_info_v6 里没有 QQ ${selfUin} 的映射），无法发私聊文件。`,
      );
    }

    const result = await sendPrivateFile(this.nt, pid, {
      userUid: target.uid,
      selfUid,
      filePath,
      selfUin,
      ...(groupTemp
        ? {
            tempGroupId: groupTemp.groupUin,
            ...(groupTemp.uin > 0 ? { peerUin: groupTemp.uin } : {}),
          }
        : {}),
      ...(fileName ? { fileName } : {}),
      log,
      beforeSend: params.beforeSend,
      onProgress: params.onProgress,
      onUploaded: params.onUploaded,
    });
    logger.info(
      result.fastUpload
        ? `私聊文件秒传命中（未上传字节）: ${result.fileName}`
        : `私聊文件已上传: ${result.fileName}`,
      {
        event: 'file-upload-summary',
        scene: target.scene,
        md5: result.md5Hex,
        fileSize: result.fileSize,
        fastUpload: result.fastUpload,
        finalized: result.finalized,
      },
    );

    const receipt = result.receipt;
    let hint = result.finalized
      ? undefined
      : 'finalize（0xE37_800）失败，已按不带 field6 的版本发出；文件本身仍可下载。';
    if (result.sent) {
      this.recordConfirmed(target.scene, target.uid, receipt);
      if (this.retainSentFile && result.fileId) {
        try {
          await this.retainSentFile({
            kind: 'c2c',
            conv: target.uid,
            fileToken: result.fileId,
            senderUid: selfUid,
          });
        } catch (error) {
          logger.warn('sent private file origin persistence failed', {
            event: 'sent-message-persistence',
            error: String(error),
          });
        }
      }
      if (this.retainSent && receipt && receipt.privateSequence > 0) {
        const timestamp = receipt.timestamp || Math.floor(Date.now() / 1000);
        const msgId = String(receipt.random > 0 ? receipt.random : Date.now());
        try {
          await this.retainSent({
            kind: 'c2c',
            conv: target.uid,
            msgId,
            msgSeq: String(receipt.privateSequence),
            msgRandom: String(receipt.random),
            senderUid: selfUid,
            senderUin: String(selfUin),
            sendTime: String(timestamp),
            elements: [
              {
                type: 'file',
                data: {
                  elementId: 0n,
                  isSender: true,
                  subType: 0,
                  fileName: result.fileName,
                  filePath: '',
                  fileSize: result.fileSize,
                  fileToken: result.fileId,
                  ...(result.fileHash ? { fileHash: result.fileHash } : {}),
                  ...(result.md5Hex ? { md5Bytes2: result.md5Hex } : {}),
                  uploadTime: timestamp,
                },
              },
            ],
            sourceFormat: 'protocol',
            localSent: true,
            ntSeqVerified: true,
          });
        } catch (error) {
          // 已发出的私聊文件不能因本地留存失败变成可重发的失败状态。
          logger.warn('sent private file persistence failed', {
            event: 'sent-message-persistence',
            error: String(error),
          });
          hint = `${hint ? `${hint}；` : ''}消息已发送，但本地保存失败。`;
        }
      }
    }
    return {
      ok: result.sent,
      peerType: target.peerType,
      targetId: target.targetId,
      uid: target.uid,
      scene: target.scene,
      kind: 'file',
      fileId: result.fileId,
      fileHash: result.fileHash,
      fileName: result.fileName,
      fileSize: result.fileSize,
      md5Hex: result.md5Hex,
      fastUpload: result.fastUpload,
      sent: result.sent,
      finalized: result.finalized,
      ...(receipt
        ? {
            result: receipt.result,
            errMsg: receipt.errMsg,
            random: receipt.random,
            privateSequence: receipt.privateSequence,
            timestamp: receipt.timestamp,
          }
        : {}),
      ...(hint ? { hint } : {}),
    };
  }

  async prepareFileForward(params: {
    peerType: SendPeerType;
    targetId: string;
    tempGroupCode?: GroupTempSource;
    source: ForwardFileSource;
    beforeSend: () => void;
  }): Promise<ForwardedFile> {
    this.assertWritable();
    const groupTemp =
      params.tempGroupCode === undefined
        ? null
        : this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
    const target: ResolvedSendTarget = groupTemp
      ? {
          peerType: params.peerType,
          scene: 'group-temp',
          uin: groupTemp.uin,
          uid: groupTemp.toUid,
          targetId: groupTemp.targetId,
        }
      : this.resolveTarget(params.targetId, params.peerType, true);
    await this.checkGroupTarget(target, true);
    const selfUid = this.session.selfUid;
    if (!params.source.groupId && !selfUid) throw new Error('暂时无法读取本账号的 UID');
    return copyForwardFile(
      guardedNative(this.nt, params.beforeSend),
      this.resolvePid(),
      params.source,
      selfUid,
      target.scene === 'group'
        ? { groupId: target.uin }
        : {
            userUid: target.uid,
            ...(groupTemp ? { tempGroupId: groupTemp.groupUin } : {}),
          },
    );
  }

  async sendPreparedFileForward(params: {
    peerType: SendPeerType;
    targetId: string;
    tempGroupCode?: GroupTempSource;
    file: ForwardedFile;
    beforeSend: () => void;
  }) {
    this.assertWritable();
    const groupTemp =
      params.tempGroupCode === undefined
        ? null
        : this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
    const target: ResolvedSendTarget = groupTemp
      ? {
          peerType: params.peerType,
          scene: 'group-temp',
          uin: groupTemp.uin,
          uid: groupTemp.toUid,
          targetId: groupTemp.targetId,
        }
      : this.resolveTarget(params.targetId, params.peerType, true);
    await this.checkGroupTarget(target, true);
    const result = await publishForwardedFile(
      guardedNative(this.nt, params.beforeSend),
      this.resolvePid(),
      target.scene === 'group'
        ? { groupId: target.uin }
        : {
            userUid: target.uid,
            ...(groupTemp ? { tempGroupId: groupTemp.groupUin } : {}),
          },
      params.file,
    );
    if (result.ok) {
      if (target.scene === 'group') {
        this.recordConfirmed('group', String(target.uin));
        if (this.retainSentFile && result.fileId) {
          try {
            await this.retainSentFile({
              kind: 'group',
              conv: String(target.uin),
              fileToken: result.fileId,
              senderUid: this.session.selfUid ?? '',
            });
          } catch (error) {
            logger.warn('sent forwarded group file origin persistence failed', {
              event: 'sent-message-persistence',
              error: String(error),
            });
          }
        }
      } else {
        if ('random' in result) {
          this.recordConfirmed(target.scene, target.uid, {
            random: result.random ?? 0,
            privateSequence: result.privateSequence ?? 0,
            groupSequence: 0,
          });
        }
        if (this.retainSentFile && result.fileId) {
          try {
            await this.retainSentFile({
              kind: 'c2c',
              conv: target.uid,
              fileToken: result.fileId,
              senderUid: this.session.selfUid ?? '',
            });
          } catch (error) {
            logger.warn('sent forwarded private file origin persistence failed', {
              event: 'sent-message-persistence',
              error: String(error),
            });
          }
        }
        if (
          this.retainSent &&
          this.session.selfUid &&
          'privateSequence' in result &&
          result.privateSequence &&
          result.privateSequence > 0
        ) {
          const timestamp = Math.floor(Date.now() / 1000);
          const random = result.random ?? 0;
          const msgId = String(random > 0 ? random : Date.now());
          try {
            await this.retainSent({
              kind: 'c2c',
              conv: target.uid,
              msgId,
              msgSeq: String(result.privateSequence),
              msgRandom: String(random),
              senderUid: this.session.selfUid,
              senderUin: String(this.selfUin()),
              sendTime: String(timestamp),
              elements: [
                {
                  type: 'file',
                  data: {
                    elementId: 0n,
                    isSender: true,
                    subType: 0,
                    fileName: params.file.fileName,
                    filePath: '',
                    fileSize: params.file.fileSize,
                    fileToken: result.fileId,
                    ...(params.file.fileHash ? { fileHash: params.file.fileHash } : {}),
                    ...(params.file.md5Hex ? { md5Bytes2: params.file.md5Hex } : {}),
                    uploadTime: timestamp,
                  },
                },
              ],
              sourceFormat: 'protocol',
              localSent: true,
              ntSeqVerified: true,
            });
          } catch (error) {
            logger.warn('sent forwarded private file persistence failed', {
              event: 'sent-message-persistence',
              error: String(error),
            });
          }
        }
      }
    }
    return result;
  }

  /**
   * 元素数组直发（逃生舱）。
   *
   * 含媒体元素时要求能解析出 uid（`resolveTarget(..., true)`），上传上下文由本服务
   * 组装（nt / pid / 自己 uin），调用方不用管。
   */
  async sendElements(params: SendElementsParams): Promise<SendMessageOutcome> {
    this.assertWritable();
    if (!Array.isArray(params.elements) || params.elements.length === 0) {
      throw new Error('消息至少需要一个元素。');
    }
    const deviceUid = String(params.targetId).trim();
    const device = params.peerType === 'c2c' ? datalineDevice(deviceUid) : null;
    if (device && params.tempGroupCode !== undefined)
      throw new Error('设备会话不能使用群临时会话路由');
    const needUpload = elementsNeedUpload(params.elements);
    // 群临时会话（给了来源群号）走 grpTmp 路由：目标不走 resolveTarget —— 它只认群/私聊
    // 两套写法，而临时会话的 toUid 是必填的（私聊纯文本允许没 uid，刚好相反）。
    const groupTemp =
      params.tempGroupCode === undefined
        ? null
        : this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
    const target: ResolvedSendTarget = device
      ? {
          peerType: 'c2c',
          scene: 'c2c',
          uin: Number(this.selfUin()),
          uid: deviceUid,
          targetId: deviceUid,
        }
      : groupTemp
        ? {
            peerType: params.peerType,
            scene: 'group-temp',
            uin: groupTemp.uin,
            uid: groupTemp.toUid,
            targetId: groupTemp.targetId,
          }
        : this.resolveTarget(params.targetId, params.peerType, needUpload);
    await this.checkGroupTarget(target);
    const pid = this.resolvePid();
    const previewBubbleId = device ? 0 : this.readCurrentBubbleId();
    // 商城表情：把空 encryptKey 用包密钥补上（同包只查一次）。
    // 引用本身不算消息正文；只引用时补一个普通空格，其余内容原样保留。
    const content: SendElement[] = params.elements.every((element) => element.kind === 'reply')
      ? [...params.elements, { kind: 'text', textContent: ' ' }]
      : params.elements;
    let elements = device ? content : await this.fillMarketFaceKeys(content);
    if (!device && elements.some(needsFaceText)) {
      elements = await this.fillSystemFaceText(elements);
      if (this.resolvePid() !== pid) throw new Error('账号或 QQ 运行时已改变，请重新发送');
    }

    const groupFont = target.scene === 'group';
    const prepared = groupFont ? params.preparedChatFont : undefined;
    const dressFontControlsFont = this.sendWithDressFontEnabled(target.scene);
    const useFont =
      !device &&
      (prepared !== undefined ? prepared !== null : this.sendWithQqFont() || dressFontControlsFont);
    const hasText = elements.some((element) => element.kind === 'text' || element.kind === 'at');
    const size =
      groupFont && prepared === undefined && hasText ? this.composerFontSize() : undefined;
    const font =
      useFont && hasText ? (prepared ?? this.resolveSendFont(target.scene, size)) : undefined;
    const currentFontId = font?.fontId;
    const fontRaw = font?.fontId2Raw ?? (font && (await this.currentFontWire(font.fontId, target)));
    if (currentFontId !== undefined && this.resolvePid() !== pid)
      throw new Error('QQ 会话已变化，请重新发送。');
    const outgoingFont = hasText
      ? prepared === undefined
        ? applyComposerFontSize(size, fontRaw === undefined ? undefined : currentFontId, fontRaw)
        : prepared
      : null;
    const dress =
      groupFont &&
      useFont &&
      prepared === undefined &&
      currentFontId === undefined &&
      !dressFontControlsFont &&
      !outgoingFont
        ? params.dress
        : {
            ...(params.dress?.bubbleId !== undefined ? { bubbleId: params.dress.bubbleId } : {}),
            ...(params.dress?.widgetId !== undefined ? { widgetId: params.dress.widgetId } : {}),
            ...(outgoingFont && { fontId2Raw: outgoingFont.fontId2Raw }),
            ...(outgoingFont?.fontSizeRaw !== undefined && {
              fontSizeRaw: outgoingFont.fontSizeRaw,
            }),
          };

    params.beforeSend?.();
    const outgoing = this.enrichReplyElements(this.withImageFallback(elements), target);
    const clientSequence =
      !device && target.scene !== 'group' ? await this.nextC2cClientSequence(target) : undefined;
    const staged = await this.prepareSentMedia(outgoing, params);
    const discardStaging = () =>
      Promise.all([...staged.values()].map(({ file }) => file.discard()));
    const receipt = await sendMessage(guardedNative(this.nt, params.beforeSend), pid, {
      ...(clientSequence !== undefined ? { clientSequence } : {}),
      ...(device
        ? {
            dataline: {
              selfUin: target.uin,
              selfUid: this.session.selfUid ?? '',
              deviceUid,
              terminalType: device === 'pc' ? 1 : device === 'phone' ? 2 : 3,
            },
          }
        : groupTemp
          ? { groupTemp: { groupUin: groupTemp.groupUin, toUid: groupTemp.toUid } }
          : target.scene === 'group'
            ? { groupId: target.uin }
            : { userUin: target.uin }),
      // 纯文本私聊允许没有 uid（陌生人第一句）；有就带上（新版客户端以 uid 为准）。
      // 临时会话不算这条路（toUid 已经由 groupTemp 带走），所以显式排掉。
      ...(!device && !groupTemp && target.scene === 'c2c' && target.uid
        ? { userUid: target.uid }
        : {}),
      elements: outgoing,
      random: params.random,
      // 显式携带当前字体原值；服务器历史回填字体不代表实时推送也带字体。
      ...(dress ? { dress } : {}),
      ...(needUpload
        ? {
            media: {
              nt: this.nt,
              pid,
              uin: this.selfUin(),
              // 闪照的老式上传（`LongConn.OffPicUp`）要带自己的 uid，其它媒体用不到。
              ...(this.session.selfUid ? { selfUid: this.session.selfUid } : {}),
              // 上传链路（会话节点 / 每块 highway 回帧）写进账号日志：真机排查
              // 「上传成功但收端说过期」时，这是唯一能看到服务端态度的地方。
              log: (message: string) => logger.info(message, { event: 'media-upload' }),
              onUploadProgress: params.onUploadProgress,
              onUploaded: params.onUploaded,
            },
          }
        : {}),
    }).catch(async (error: unknown) => {
      await discardStaging();
      throw error;
    });

    if (receipt.ok) this.recordConfirmed(receipt.scene, target.uid || String(target.uin), receipt);
    const uploads = receipt.uploads;
    for (const report of uploads) {
      logger.info(
        report.fastUpload
          ? `媒体秒传命中（服务端已有同 md5 资源，未上传字节）: ${report.fileName}`
          : `媒体已上传: ${report.fileName}`,
        {
          event: 'media-upload-summary',
          kind: report.kind,
          md5: report.md5Hex,
          fileSize: report.fileSize,
          fastUpload: report.fastUpload,
        },
      );
    }
    const outcome = toOutcome(receipt, target, uploads);
    if (outcome.ok && currentFontId !== undefined && fontRaw === undefined) {
      outcome.hint = '消息已发送；尚未同步到当前字体的可靠原值，本次按普通字体发送。';
    }
    const sequence = target.peerType === 'group' ? receipt.groupSequence : receipt.privateSequence;
    // 设备由 dataline 表同步接管，不写入普通私聊的漫游缓存。
    const retainMessage = !device && outcome.ok && sequence > 0 ? this.retainSent : undefined;
    if (outcome.ok && (retainMessage || staged.size)) {
      try {
        const request = decode(SEND_MESSAGE_REQUEST, receipt.requestBytes) as Record<
          string,
          unknown
        >;
        // 用实际发送（含上传结果）的正文复用收侧解码，不保存本地路径或临时草稿。
        const raw = encode(PUSH_MSG_BODY, {
          responseHead: {
            fromUin: Number(this.selfUin()),
            fromUid: this.session.selfUid,
            toUin: target.uin,
            toUid: target.uid,
            ...(target.peerType === 'group' ? { grp: { groupUin: target.uin } } : {}),
          },
          contentHead: {
            msgId: receipt.random,
            sequence: target.peerType === 'group' ? sequence : receipt.clientSequence,
            ...(target.peerType === 'c2c' ? { ntMsgSeq: sequence } : {}),
            timestamp: receipt.timestamp,
          },
          body: request.messageBody,
        });
        const message = toGapMessage(
          target.peerType,
          target.peerType === 'group' ? String(target.uin) : target.uid || target.targetId,
          decodeMessage(raw),
        );
        await this.retainSentMedia(staged, uploads, message.elements);
        if (!retainMessage) return outcome;
        // 特殊互动元素尚未被收侧解码器支持时，保留原来的乐观预览等待 QQ 同步。
        if (message.elements.length < elements.length) return outcome;
        const voice = params.voiceTranscript && message.elements.find((el) => el.type === 'ptt');
        if (voice && voice.type === 'ptt') voice.data.pttTranscript = params.voiceTranscript;
        await retainMessage({
          ...message,
          ...(previewBubbleId || (currentFontId !== undefined && fontRaw !== undefined)
            ? {
                decoration: {
                  ...message.decoration,
                  bubbleId: previewBubbleId || (message.decoration?.bubbleId ?? 0),
                  widgetId: message.decoration?.widgetId ?? 0,
                  fontId:
                    currentFontId !== undefined && fontRaw !== undefined
                      ? currentFontId
                      : (message.decoration?.fontId ?? 0),
                },
              }
            : {}),
          sourceFormat: 'protocol',
          localSent: true,
          msgRandom: String(receipt.random),
        });
      } catch (error) {
        // 已发出的消息不能因本地写失败变成可重发的失败状态。
        logger.warn('sent message persistence failed', {
          event: 'sent-message-persistence',
          error: String(error),
        });
        outcome.hint = `${outcome.hint ? `${outcome.hint}；` : ''}消息已发送，但本地保存失败。`;
      } finally {
        await discardStaging();
      }
    } else await discardStaging();
    if (!outcome.ok) {
      logger.warn('send message rejected', {
        event: 'send-message-rejected',
        peerType: target.peerType,
        targetId: target.targetId,
        result: outcome.result,
        errMsg: outcome.errMsg,
        scene: outcome.scene,
      });
    }
    return outcome;
  }

  /**
   * 发一张**任意 ark 卡片**：把一段 ark JSON 编成 `lightApp` 元素（`{kind:'ark'}`）
   * 走常规 `MessageSvc.PbSendMsg`。
   *
   * 与 {@link sendLocationCard} / 图文卡片（0xdc2_34）不同，这条路不依赖任何
   * 平台规则（没有 appId 白名单），所以 PC / Linux 端也能正常下发 —— 「推荐好友」
   * 这类服务端生成的卡与自定义卡片都用它。
   */
  async sendArkCard(params: SendArkCardParams): Promise<SendMessageOutcome> {
    return this.sendElements({
      peerType: params.peerType,
      targetId: params.targetId,
      ...(params.tempGroupCode !== undefined ? { tempGroupCode: params.tempGroupCode } : {}),
      elements: [{ kind: 'ark', arkData: requireArkJson(params.arkData) }],
    });
  }

  /**
   * 发「推荐好友 / 推荐群」卡片（两步：0x12b6_0 / 0x8b7_5 取卡 → 发元素）。
   *
   * `targetId` 是**发到哪**（当前会话），`contactId` 是**推荐谁**，别填反。
   * 取到空卡会抛错（服务端没给出卡片时不发一张空白卡）；发送被服务端拒绝不抛，
   * 如实放进 `result` / `errMsg`，调用方必须检查 `ok`。
   */
  async sendContactCard(params: SendContactCardParams): Promise<SendContactCardOutcome> {
    this.assertWritable();
    const phoneNumber = params.phoneNumber?.trim();
    if (params.tempGroupCode !== undefined) {
      if (params.peerType === 'c2c' && datalineDevice(String(params.targetId).trim()))
        throw new Error('设备会话不能使用群临时会话路由');
      this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
      const pid = this.resolvePid();
      const arkJson = await getContactArk(this.nt, pid, {
        kind: params.kind,
        contactId: params.contactId,
        ...(phoneNumber ? { phoneNumber } : {}),
      });
      if (!arkJson.trim()) {
        throw new Error(
          `服务端没有生成推荐卡片（kind=${params.kind} contactId=${params.contactId}）：` +
            'ark JSON 为空，不发空白卡。请确认该好友 / 群存在且当前账号可见。',
        );
      }
      const outcome = await this.sendElements({
        peerType: params.peerType,
        targetId: params.targetId,
        tempGroupCode: params.tempGroupCode,
        elements: [{ kind: 'ark', arkData: arkJson }],
      });
      return {
        ok: outcome.ok,
        peerType: outcome.peerType,
        targetId: outcome.targetId,
        scene: outcome.scene,
        kind: params.kind,
        contactId: params.contactId,
        arkJson,
        result: outcome.result,
        errMsg: outcome.errMsg,
        random: outcome.random,
        groupSequence: outcome.groupSequence,
        privateSequence: outcome.privateSequence,
        timestamp: outcome.timestamp,
        ...(outcome.ok
          ? {}
          : {
              hint:
                `服务端拒绝了下发（result=${outcome.result}）${outcome.errMsg ? `：${outcome.errMsg}` : '。'}` +
                '推荐卡片是 lightApp 元素，正常不该被拒；先确认被推荐的好友 / 群对当前账号可见。',
            }),
      };
    }
    const target = this.resolveTarget(params.targetId, params.peerType, false);
    await this.checkGroupTarget(target);
    const pid = this.resolvePid();
    const result = await sendContactArk(this.nt, pid, {
      peerType: target.peerType,
      targetId: target.uin,
      kind: params.kind,
      contactId: params.contactId,
      ...(phoneNumber ? { phoneNumber } : {}),
      ...(target.scene === 'c2c' && target.uid ? { userUid: target.uid } : {}),
    });
    const receipt = result.receipt;
    if (receipt.ok) this.recordConfirmed(receipt.scene, target.uid || String(target.uin), receipt);
    return {
      ok: receipt.ok,
      peerType: target.peerType,
      targetId: target.targetId,
      scene: target.scene,
      kind: result.kind,
      contactId: result.contactId,
      arkJson: result.arkJson,
      result: receipt.result,
      errMsg: receipt.errMsg,
      random: receipt.random,
      groupSequence: receipt.groupSequence,
      privateSequence: receipt.privateSequence,
      timestamp: receipt.timestamp,
      ...(receipt.ok
        ? {}
        : {
            hint:
              `服务端拒绝了下发（result=${receipt.result}）${receipt.errMsg ? `：${receipt.errMsg}` : '。'}` +
              '推荐卡片是 lightApp 元素，正常不该被拒；先确认被推荐的好友 / 群对当前账号可见。',
          }),
    };
  }

  /**
   * 发一张**位置卡片**（trpc `qq_lbs_ark.LocationArk.SsoSendMessage`）。
   *
   * 私聊 / 群聊同一条命令字，靠 `peerType` 区分（0 = 私聊，1 = 群聊）。经纬度是
   * **十进制度字符串**，与卡片上给用户看的地址是两套东西：地址 / 省市区由调用方
   * 提供（前端可让用户自己写了改），这里只做非空与范围校验。
   */
  async sendLocationCard(params: SendLocationCardParams): Promise<SendLocationCardOutcome> {
    this.assertWritable();
    const address = params.address?.trim() ?? '';
    const region = params.region?.trim() ?? '';
    if (!address) throw new Error('位置卡片的详细地址不能为空。');
    if (!region) throw new Error('位置卡片的省市区不能为空。');
    const latitude = decimalCoordinate(params.latitude, 'latitude', 90);
    const longitude = decimalCoordinate(params.longitude, 'longitude', 180);

    const target = this.resolveTarget(params.targetId, params.peerType, false);
    await this.checkGroupTarget(target);
    const pid = this.resolvePid();
    const reply = await SendLocationArk.invoke(this.nt, pid, {
      targetUin: target.uin,
      peerType: target.scene === 'group' ? 1 : 0,
      address,
      region,
      latitude,
      longitude,
    });
    logger.info('location ark request sent', {
      event: 'send-location-ark',
      scene: target.scene,
      targetId: target.targetId,
      responseBytes: reply.byteLength,
    });
    return {
      ok: true,
      peerType: target.peerType,
      targetId: target.targetId,
      scene: target.scene,
      address,
      region,
      latitude,
      longitude,
      responseBytes: reply.byteLength,
      hint:
        '位置卡片请求已发出。该协议的响应格式还没抓到样本，无法从回包确认业务结果 —— ' +
        '请以对方会话里是否出现位置卡片为准。',
    };
  }

  /**
   * 发「合并转发 / 聊天记录」—— 两步：
   *
   *   1. `SsoSendLongMsg` 上传内容拿到 `resId`（节点含媒体时顺带做 NTV2 上传）；
   *   2. 发一张 `{ kind: 'forward', resId }` 卡片（走常规 PbSendMsg）。
   *
   * 目标是私聊时，`resId` 的 uid 槽位用**自己**的 uid；节点里含图片 / 语音 / 视频
   * 还需要对方的 uid（上传场景），本地目录查不到就如实报错。
   */
  async sendForward(params: SendForwardMessageParams): Promise<SendForwardOutcome> {
    this.assertWritable();
    if (!Array.isArray(params.nodes) || params.nodes.length === 0) {
      throw new Error('合并转发至少需要一个节点（nodes 不能为空）。');
    }
    const deviceUid = String(params.targetId).trim();
    const device = params.peerType === 'c2c' ? datalineDevice(deviceUid) : null;
    if (device && params.tempGroupCode !== undefined)
      throw new Error('设备会话不能使用群临时会话路由');
    const needUpload = nodesNeedUpload(params.nodes);
    const groupTemp =
      params.tempGroupCode === undefined
        ? null
        : this.resolveGroupTempTarget(params.targetId, params.tempGroupCode);
    const target: ResolvedSendTarget = groupTemp
      ? {
          peerType: params.peerType,
          scene: 'group-temp',
          uin: groupTemp.uin,
          uid: groupTemp.toUid,
          targetId: groupTemp.targetId,
        }
      : this.resolveTarget(params.targetId, params.peerType, needUpload);
    await this.checkGroupTarget(target);
    const pid = this.resolvePid();
    const selfUin = this.selfUin();
    // 只有私聊转发需要把自己的 uid 填进上传请求；群聊那两处用的是群号，
    // 所以拿不到自己 uid 不该挡住发群。
    const selfUid = this.session.selfUid;
    if (!selfUid && target.scene !== 'group') {
      throw new Error(
        `读不到自己账号的 uid（profile_info_v6 里没有 QQ ${selfUin} 的映射），无法发合并转发。`,
      );
    }

    params.beforeSend?.();
    const forwardParams: ProtocolSendForwardParams = {
      ...(groupTemp
        ? {
            groupTemp: { groupUin: groupTemp.groupUin, toUid: groupTemp.toUid },
            ...(groupTemp.uin ? { peerUin: groupTemp.uin } : {}),
          }
        : target.scene === 'group'
          ? { groupId: target.uin }
          : { userUin: target.uin }),
      ...(!groupTemp && target.scene !== 'group' && target.uid ? { userUid: target.uid } : {}),
      selfUin,
      selfUid: selfUid ?? '',
      nodes: this.withForwardImageFallback(params.nodes) as ProtocolSendForwardParams['nodes'],
      log: (message: string) => logger.info(message, { event: 'forward-upload' }),
    };
    const upload = await protocolSendForward(
      guardedNative(this.nt, params.beforeSend),
      pid,
      forwardParams,
    );
    logger.info(`合并转发内容已上传: resId=${upload.resId} levels=${upload.levels.length}`, {
      event: 'forward-upload-summary',
      scene: groupTemp ? 'group-temp' : upload.scene,
      targetId: target.targetId,
      levels: upload.levels.length,
    });

    // 第二步：发卡片。收端点开它才会按 resId 拉回上面那段内容。
    // 卡片要带上 source / summary / news（前 4 行的「昵称: 内容摘要」）——缺了
    // 这些收端就只剩一个标题，没有预览行（协议层由 sendForward 算好，见 upload.card）。
    const card = await this.sendElements({
      beforeSend: params.beforeSend,
      peerType: params.peerType,
      targetId: params.targetId,
      ...(params.tempGroupCode !== undefined ? { tempGroupCode: params.tempGroupCode } : {}),
      elements: [
        {
          kind: 'forward',
          resId: upload.resId,
          ...upload.card,
          ...(params.title?.trim() ? { forwardSource: params.title.trim() } : {}),
        },
      ],
    });
    return {
      ok: card.ok,
      peerType: target.peerType,
      targetId: target.targetId,
      ...(target.uid ? { uid: target.uid } : {}),
      scene: groupTemp ? 'group-temp' : upload.scene,
      resId: upload.resId,
      levels: upload.levels.length,
      card,
      hint: card.ok
        ? `聊天记录已发送（resId=${upload.resId}，共 ${upload.levels.length} 层）。`
        : '聊天记录内容已上传成功，但承载它的卡片没发出去 —— 内容在服务端，收端看不到，重发即可。',
    };
  }

  // ───────────────────────── 标记已读 ─────────────────────────

  /** 把一批群会话全部标为已读。 */
  async markGroupsRead(groupIds: readonly number[]): Promise<void> {
    if (groupIds.length === 0) return;
    await this.reportRead({
      groups: groupIds.map((groupId) => ({ groupId })),
    });
  }

  /**
   * 把一批私聊标为已读。
   *
   * `targets` 传 QQ 号或 uid；QQ 号会经本地 uid 目录解析成 uid（协议要求 uid）。
   */
  async markPrivateRead(targets: readonly string[]): Promise<void> {
    if (targets.length === 0) return;
    const c2c: C2cReadTarget[] = [];
    for (const target of targets) {
      const text = String(target ?? '').trim();
      if (!text) continue;
      const uid = /^\d+$/.test(text) ? this.session.uidMap.uidByUin(BigInt(text)) : text;
      if (!uid) {
        throw new Error(`本地 uid 目录里没有「${text}」，无法标记私聊已读。`);
      }
      c2c.push({ uid });
    }
    if (c2c.length === 0) return;
    await this.reportRead({ c2c });
  }

  /**
   * 两段式上报（与官方客户端一致）：
   *   1. 先只报 0 水位，读回服务端当前的 readSeq/latestSeq；
   *   2. 再只推进落后于 latestSeq 的会话。
   *
   * 单包最多 100 个群 + 100 个私聊，等回包再发下一页。
   */
  private async reportRead(targets: {
    groups?: GroupReadTarget[];
    c2c?: C2cReadTarget[];
  }): Promise<void> {
    const groups = targets.groups ?? [];
    const c2c = targets.c2c ?? [];
    const batches = Math.max(
      Math.ceil(groups.length / READ_REPORT_BATCH_SIZE),
      Math.ceil(c2c.length / READ_REPORT_BATCH_SIZE),
    );
    for (let index = 0; index < batches; index += 1) {
      const start = index * READ_REPORT_BATCH_SIZE;
      const groupSlice = groups
        .slice(start, start + READ_REPORT_BATCH_SIZE)
        .map((g) => ({ ...g, lastReadSeq: 0 }));
      const c2cSlice = c2c
        .slice(start, start + READ_REPORT_BATCH_SIZE)
        .map((c) => ({ ...c, lastReadTime: 0, lastReadSeq: 0 }));

      const probe = await this.invokeReadReport({
        ...(groupSlice.length > 0 ? { groups: groupSlice } : {}),
        ...(c2cSlice.length > 0 ? { c2c: c2cSlice } : {}),
      });

      // 第二条只推进「落后」的会话；已经追上就不必重发。
      const nextGroups: GroupReadTarget[] = [];
      for (const item of probe.groups) {
        if (item.resultCode !== 0) continue;
        if (item.readSeq < item.latestSeq) {
          nextGroups.push({ groupId: item.groupId, lastReadSeq: item.latestSeq });
        }
      }
      const nextC2c: C2cReadTarget[] = [];
      for (const item of probe.c2c) {
        if (item.resultCode !== 0) continue;
        if (item.readSeq < item.latestSeq && item.uid) {
          nextC2c.push({
            uid: item.uid,
            lastReadTime: item.lastMsgTime,
            lastReadSeq: item.latestSeq,
          });
        }
      }
      if (nextGroups.length === 0 && nextC2c.length === 0) continue;

      await this.invokeReadReport({
        ...(nextGroups.length > 0 ? { groups: nextGroups } : {}),
        ...(nextC2c.length > 0 ? { c2c: nextC2c } : {}),
      });
    }
  }

  private invokeReadReport(params: {
    groups?: GroupReadTarget[];
    c2c?: C2cReadTarget[];
  }): Promise<ReadReportResult> {
    return ReadedReport.invoke(this.nt, this.resolvePid(), params);
  }
}

/**
 * 节点（含嵌套层）里是否有需要上传的元素。
 *
 * 图片 / 语音 / 视频走 NTV2（所以要能解析出对方 uid）；文件走独立的文件管线，
 * 私聊时同样需要 uid（上传与路由都按 uid 认人），所以一并计入。
 */
function nodesNeedUpload(nodes: readonly SendForwardNodeInput[]): boolean {
  for (const node of nodes) {
    if (
      node.elements.some(
        (element) =>
          element.kind === 'image' ||
          element.kind === 'record' ||
          element.kind === 'video' ||
          element.kind === 'file',
      )
    ) {
      return true;
    }
    if (node.innerForward && nodesNeedUpload(node.innerForward)) return true;
  }
  return false;
}

// ───────────────────────────── 参数校验（纯函数，便于单测） ─────────────────────────────

/**
 * ark 卡片载荷校验：非空 + 必须是能 parse 的 JSON。
 *
 * 收端按 JSON 解析 `lightApp.data`，塞一段非法 JSON 只会在对面显示一张空卡 ——
 * 与其发出去，不如在这里报错。
 */
export function requireArkJson(value: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error('ark 卡片内容不能为空。');
  try {
    JSON.parse(text);
  } catch {
    throw new Error('ark 卡片内容必须是一段合法的 JSON 文本。');
  }
  return text;
}

/** 十进制度字符串校验（返回原字符串的 trim 结果，保留调用方的精度写法）。 */
export function decimalCoordinate(value: string, what: string, limit: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const num = Number(text);
  if (!text || !Number.isFinite(num)) {
    throw new Error(`位置卡片的 ${what} 必须是十进制度数字符串，收到「${String(value)}」。`);
  }
  if (Math.abs(num) > limit) {
    throw new Error(`位置卡片的 ${what} 超出范围（±${limit}），收到 ${text}。`);
  }
  return text;
}

// ───────────────────────── 元素组装（纯函数，便于单测） ─────────────────────────

/**
 * 文本 + @ + 引用 → 元素数组。
 *
 * @ 是「文本 elem + pbReserve 带目标」的组合：所以每个 @ 生成一个独立 at 元素，
 * 后面接正文；@ 与正文之间补一个空格，避免连在一起被客户端当成一个词。
 *
 * **引用指针（`origMsgSeq`）填哪个号，群聊和私聊不是一回事**（2026-10-17 真机对账）：
 *   - 群聊：群内 seq（列 40003）—— 群消息的 `contentHead.sequence` 就是群内 seq；
 *   - 私聊：被引用消息的**发送方本地 client sequence**（列 40005，wire
 *     `contentHead.sequence` tag 5）。会话级 seq（40003 / `ntMsgSeq`）是历史分页
 *     用的另一套编号，拿它当引用指针，收端只会显示一个定位不到原消息的引用框。
 * 所以这里优先 `replyToClientSeq`，没有（群聊 / 老调用方）才退回 `replyToMsgSeq`。
 */
export function buildTextElements(params: SendTextParams): SendElement[] {
  const elements: SendElement[] = [];
  const replyPointer =
    params.replyToClientSeq !== undefined && params.replyToClientSeq > 0
      ? params.replyToClientSeq
      : params.replyToMsgSeq;
  if (replyPointer !== undefined) {
    const origMsgIndex =
      params.peerType === 'c2c' && params.replyToMsgSeq !== undefined && params.replyToMsgSeq > 0
        ? params.replyToMsgSeq
        : undefined;
    elements.push({
      kind: 'reply',
      origMsgSeq: replyPointer,
      ...(origMsgIndex !== undefined ? { origMsgIndex } : {}),
      ...(params.replyToMsgId !== undefined ? { origMsgId: params.replyToMsgId } : {}),
      ...(params.replyToSenderUin !== undefined ? { origSenderUin: params.replyToSenderUin } : {}),
      ...(params.replyToSenderUid ? { origSenderUid: params.replyToSenderUid } : {}),
      ...(params.replyToMsgTime !== undefined ? { origMsgTime: params.replyToMsgTime } : {}),
    });
  }
  let mentioned = 0;
  for (const target of params.at ?? []) {
    const text = String(target).trim();
    if (!text) continue;
    // 纯数字当 QQ 号（显示 `@uin`），其余当 uid（`all` 也是 uid 槽位 = @全体成员）。
    elements.push(
      /^\d+$/.test(text)
        ? { kind: 'at', atTargetUin: Number(text) }
        : { kind: 'at', atTargetUid: text },
    );
    mentioned += 1;
  }
  // @ 与正文分隔；仅引用的空正文由 sendElements 统一补齐。
  if (mentioned > 0) elements.push({ kind: 'text', textContent: ' ' });
  const text = params.text ?? '';
  if (text.length > 0) elements.push({ kind: 'text', textContent: text });
  if (elements.length === 0) throw new Error('消息文本不能为空。');
  return elements;
}

/** 媒体参数 → 元素（字段名与协议层 `SendElement` 对齐）。 */
export function buildMediaElement(params: SendMediaParams): SendElement {
  switch (params.kind) {
    case 'image':
      return {
        kind: 'image',
        source: params.source,
        ...(params.fileName !== undefined ? { fileName: params.fileName } : {}),
        ...(params.subType !== undefined ? { subType: params.subType } : {}),
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        ...(params.width !== undefined ? { width: params.width } : {}),
        ...(params.height !== undefined ? { height: params.height } : {}),
        ...(params.picFormat !== undefined ? { picFormat: params.picFormat } : {}),
        ...(params.showEmoji !== undefined ? { showEmoji: params.showEmoji } : {}),
      };
    case 'record':
      return {
        kind: 'record',
        source: params.source,
        ...(params.durationSec !== undefined ? { duration: params.durationSec } : {}),
        ...(params.waveform ? { waveform: params.waveform } : {}),
        ...(params.voiceChanged ? { voiceChanged: params.voiceChanged } : {}),
        ...(params.fileName !== undefined ? { fileName: params.fileName } : {}),
      };
    case 'video':
      return {
        kind: 'video',
        source: params.source,
        ...(params.thumb !== undefined ? { thumb: params.thumb } : {}),
        ...(params.width !== undefined ? { width: params.width } : {}),
        ...(params.height !== undefined ? { height: params.height } : {}),
        ...(params.durationSec !== undefined ? { duration: params.durationSec } : {}),
        ...(params.fileName !== undefined ? { fileName: params.fileName } : {}),
      };
    default: {
      const unknown = params as { kind?: unknown };
      throw new Error(`不支持的媒体类型：${String(unknown.kind)}（支持 image / record / video）`);
    }
  }
}

/** 多步发送在每次原生发包前复核调用方绑定的账号。 */
function guardedNative(
  nt: Pick<NtHelperBinding, 'sendPacket' | 'sendOidbPacket'>,
  beforeSend?: () => void,
): Pick<NtHelperBinding, 'sendPacket' | 'sendOidbPacket'> {
  if (!beforeSend) return nt;
  return {
    sendPacket: (...args) => {
      beforeSend();
      return nt.sendPacket(...args);
    },
    sendOidbPacket: (...args) => {
      beforeSend();
      return nt.sendOidbPacket(...args);
    },
  };
}

/** 协议回执 → 服务层归一化结果（bigint / bytes 一律不外泄）。 */
export function toOutcome(
  receipt: SendMessageReceipt,
  target: ResolvedSendTarget,
  uploads: SendMediaUploadReport[] = [],
): SendMessageOutcome {
  return {
    ok: receipt.ok,
    peerType: target.peerType,
    targetId: target.targetId,
    ...(target.uid ? { uid: target.uid } : {}),
    scene: receipt.scene,
    result: receipt.result,
    errMsg: receipt.errMsg,
    random: receipt.random,
    groupSequence: receipt.groupSequence,
    privateSequence: receipt.privateSequence,
    clientSequence: receipt.clientSequence,
    timestamp: receipt.timestamp,
    ...(uploads.length > 0 ? { uploads } : {}),
    ...(receipt.ok
      ? {}
      : {
          hint:
            `服务端拒绝了下发（result=${receipt.result}）${receipt.errMsg ? `：${receipt.errMsg}` : '。'}` +
            '常见 result：79 = 场景/参数不符（如目标或会话类型不符），0 = 正常。',
        }),
  };
}
