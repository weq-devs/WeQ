/**
 * Helpers to stringify `bigint` (and bytes) at the IPC boundary.
 *
 * tRPC v11 + electron-trpc 0.7 don't agree on transformer wiring yet, so we
 * ship `bigint` as `string`. Conversion is done here once per router shape —
 * keeps the IPC contract explicit.
 *
 * Renderer-side: every uin / msgId / sendTime arrives as `string`; the
 * renderer can `BigInt(s)` back if it needs arithmetic. Display code is no-op.
 */

import type {
  BotProfile,
  Buddy,
  BuddyRequest,
  Category,
  CollectionItem,
  GroupBulletin,
  GroupDetail,
  GroupEssence,
  GroupExt,
  GroupMember,
  GroupMemberLevelInfo,
  GroupNotify,
  RecentContact,
  RecentContactTop,
  UserProfile,
} from '@weq/db';
import {
  decodeElement,
  decodeMsgDressWire,
  withFlashPhotoFlag,
  type MsgCacheRecord,
  type SetEmojiItem,
} from '@weq/codec';
import {
  toRenderElements,
  type FormattedOnlineStatus,
  type RenderC2cMsg,
  type RenderGroupMsg,
  type RecallInfo,
  type GuildDirectSessionView,
  type RenderGuildDirectMsg,
} from '@weq/service';
import type { GroupNotice, GroupTodoView, HiddenSessionSummary } from '@weq/service';
import { forwardCacheIdentity } from '@weq/service';

export interface UserProfileWire {
  uid: string;
  qid: string;
  uin: string;
  nick: string;
  avatarUrl: string;
  birthYear: number;
  birthMonth: number;
  birthDay: number;
  gender: number;
  age: number;
  signature: string;
  remark: string;
  intimacy: number;
  sigUpdateTime: number;
  isFriend: boolean;
  friendshipKnown?: boolean;
  /** 是否 QQ 机器人（21000 里的 22007.29100 标志）。 */
  isBot: boolean;
  customStatus?: {
    id?: number;
    desc?: string;
  };
  extRelation?: {
    preselectedIds: number[];
    displayId?: number;
  };
  /** 21000 列 —— VIP/特权、互动标识、教育、所在地、兴趣、相册(全透传)。 */
  extInfo?: {
    interactMarks: Array<{ type?: string; markId?: number; iconUrl?: string }>;
    privileges: Array<{
      bizId?: number;
      level?: number;
      opened: boolean;
      iconUrl?: string;
      jumpUrl?: string;
    }>;
    school?: string;
    degree?: string;
    country?: string;
    province?: string;
    city?: string;
    constellation?: number;
    occupation?: number;
    bloodType?: number;
    zodiac?: number;
    interests: string[];
    album: Array<{
      photoId?: string;
      time?: number;
      urls: Array<{ size?: number; url?: string }>;
    }>;
  };
}

export interface GroupDetailWire {
  groupCode: string;
  groupName: string;
  pinnedAnnounce: string;
  description: string;
  remark: string;
  ownerUid: string;
  createTime: number;
  maxMemberCount: number;
  memberCount: number;
  labels: string;
  entranceQ: string;
  leaveFlag: number;
  customLabels: Array<{
    groupCode?: string;
    setterUid?: string;
    labelId?: string;
    setTimestamp?: string;
    content?: string;
  }>;
  address?: {
    setterUid?: string;
    setTimestamp?: string;
    locationId?: number;
    longitude?: number;
    latitude?: number;
    locationName?: string;
  };
}

export interface GroupMemberWire {
  groupCode: string;
  uid: string;
  uin: string;
  card: string;
  nick: string;
  joinTime: number;
  lastSpeakTime: number;
  muteUntil: number;
  adminFlag: number;
  memberFlag: number;
  /** `group_member3.64022`：头衔展示配置，见 `groupTitleDisplay.ts`。 */
  titleDisplay: number | null;
  customTitle: string;
  memberLevel: number;
}

export interface BuddyWire {
  uid: string;
  qid: string;
  uin: string;
  categoryId: number;
}

export interface CategoryWire {
  id: number;
  name: string;
  buddyCount: number;
  sortOrder?: number;
}

export interface BuddyRequestWire {
  timestamp: number;
  peerUid: string;
  nick: string;
  isAccepted: number;
  verifyMsg: string;
  source: string;
  status: number;
  sourceGroupCode: string;
  initiator: number;
}

export interface GroupNotifyWire {
  msgTime: number;
  sequence?: string;
  status: number;
  verifyStatus: number;
  groupUin: string;
  groupName: string;
  operatedUid: string;
  operatedUin: string;
  operatedNick: string;
  operatorUid: string;
  operatorUin: string;
  operatorNick: string;
  opTime: number;
  remark: string;
  systemRemark: string;
  sourceTable: string;
}

/**
 * 一条群待办。`text` 是横幅摘要（`[图片]` / `[文件]名字` / 正文前若干字），
 * `elements` 是原消息的渲染元素 —— 本地消息库缺这条消息时 `messageFound = false`
 * 且 `elements` 为空，前端应退回只画摘要。
 */
export interface GroupTodoWire {
  groupCode: string;
  msgSeq: string;
  msgRandom: string;
  text: string;
  preText: string;
  iconUrl: string;
  jumpType: number;
  jumpParam: string;
  createTime: number;
  updateTime: number;
  expireTime: number;
  bannerType: number;
  senderUid: string;
  sendTime: number;
  messageFound: boolean;
  elements: unknown[];
}

export interface GroupBulletinWire {
  groupCode: string;
  publisherUid: string;
  fid: string;
  msgTime: string;
  ctime: string;
  textContent: string;
  readNum?: number;
  images?: Array<{
    id: string;
    width: number;
    height: number;
  }>;
}

export interface GroupEssenceWire {
  groupCode: string;
  msgSeq: number;
  msgRandom: number;
  senderUin: string;
  senderNick: string;
  setStatus: number;
  operatorUin: string;
  operatorNick: string;
  timestamp: number;
  /** 从 Web API 补充的消息内容（可选，数据库没有）。 */
  content?: Array<{
    type: number;
    text?: string;
    imageUrl?: string;
    faceIndex?: number;
    fileName?: string;
    fileBusId?: number | string;
    fileId?: string;
    fileThumbnailUrl?: string;
    fileSize?: number | string;
  }>;
  /** 发送时间（来自 Web API）。 */
  senderTime?: number;
  /** 是否可以取消精华（来自 Web API）。 */
  canRemove?: boolean;
}

export interface GroupLevelConfigItemWire {
  level: number;
  levelName: string;
}

export interface GroupMemberLevelInfoWire {
  groupCode: string;
  memberLevel: number;
  levelConfigs: GroupLevelConfigItemWire[];
}

export interface OnlineStatusWire extends FormattedOnlineStatus {}

/**
 * Unified chat-message wire shape for both c2c and group. `conv` is the
 * conversation key the renderer uses (peer uid for c2c, group code for group),
 * and `msgSeq` (column 40003) drives the renderer's seq-window model.
 */
export interface ChatMsgWire {
  cachedBubbles?: import('@weq/service').MessageBubbleSkin[];
  localSent?: boolean;
  sentFromWeq?: true;
  livePush?: true;
  sourceFormat?: 'native' | 'protocol';
  source?: 'roaming';
  ntSeqVerified?: boolean;
  kind: 'c2c' | 'group';
  msgId: string;
  msgSeq: string;
  /**
   * Column 40002 — the client-generated `random` echoed into the send request.
   * Stable across the send receipt, this row, and server-fetched history, so the
   * renderer reconciles optimistic messages against it (never against msgId /
   * msgSeq, which are server-assigned and differ per conversation kind).
   */
  msgRandom: string;
  /**
   * Column 40005 — the sender-local client sequence (`contentHead.sequence`,
   * tag 5). c2c-only (group rows leave it 0 → omitted here). This is the value
   * a private-chat reply must quote: QQ resolves a c2c reply pointer in this
   * space, NOT in the conversation-wide `msgSeq` (40003) space — quoting 40003
   * there leaves the quote 定位不到原消息. Groups quote `msgSeq` as before.
   */
  clientSeq?: string;
  /** Conversation key: peer uid (c2c) or group code (group). */
  conv: string;
  senderUid: string;
  senderUin: string;
  sendTime: string;
  elements: unknown[];
  /** Sticker reactions (贴表情, column 40062); group-only, omitted when none. */
  setEmojiList?: SetEmojiItem[];
  /**
   * Deleted state: `'weq'` = WeQ deleted (restorable), `'qq'` = QQ-native
   * recall / delete from another client (NOT restorable). Omitted for a live
   * message. Drives the in-chat veil + whether a restore button shows.
   */
  deletedKind?: 'weq' | 'qq';
  /** Drives the in-chat 撤回 tag and the 撤回列表 panel. */
  recall?: RecallInfo;
  /**
   * Per-message decoration from column 40801: bubbleId / fontId / widgetId.
   * All three are itemIds (0 = not set). Omitted entirely when the column is
   * absent or all three are 0.
   *
   * `fontId1Raw` / `fontId2Raw` are the raw wire values of tags 41525 / 41531,
   * carried verbatim for re-forwarding (the element side is an identity map:
   * 41525→tag 56, 41531→tag 15). Never rebuild font2 from `fontId` — that drops
   * the bit-16 flag on 41531.
   */
  decoration?: {
    bubbleId: number;
    fontId: number;
    widgetId: number;
    fontId1Raw?: number;
    fontId2Raw?: number;
    fontSizeRaw?: number;
  };
}

export interface RecentContactWire {
  /** Mapped ChatType name (or raw number). */
  chatType: string | number;
  /** Latest message seq (string). */
  msgSeq: string;
  senderUid: string;
  targetUid: string;
  /** Peer QQ uin for c2c (string); "0" when absent (e.g. groups/guilds). */
  targetUin: string;
  sendTime: string;
  topTime: string;
  pinned: boolean;
  /** Sanitized preview element (carries `displayText`), or null. */
  preview: unknown | null;
  previewDeferred?: true;
  senderDisplayName: string;
  senderNick: string;
  targetDisplayName: string;
  senderRemark: string;
  /** Local absolute path to the avatar file (unused by the renderer for now). */
  targetAvatar: string;
  targetRemark: string;
  /** 41148 — peer's group card; only set on temp c2c-from-group conversations. */
  targetGroupNick: string;
  /** 41220 — message-notify level. 1 = notify normally; else (observed 4) 免打扰/muted. */
  notifyLevel: number;
  /** 60001 — group code a temp c2c conversation started from; "0" when absent. */
  tempSourceGroupCode: string;
}

export interface RecentContactTopWire {
  /** Mapped ChatType name (or raw number). */
  chatType: string | number;
  /** 41103 — pin timestamp, unix seconds (string). */
  topTime: string;
  /** Conversation key: peer uid for c2c, group code for groups. */
  targetId: string;
}

export interface HiddenSessionWire {
  storageKey: string;
  chatType: string | number;
  targetUid: string;
  targetUin: string;
  resolvable: boolean;
  /** Real last-message time resolved from the msg table (unix seconds, string). "0" if none found. */
  sendTime: string;
  senderUid: string;
  /** Latest message's first element (sanitized), or null. */
  preview: unknown | null;
}

export interface DeletedSessionWire {
  sessionKey: string;
  chatType: number;
  targetUid: string;
  resolvable: boolean;
  /** Real last-message time resolved from the msg table (unix seconds, string). "0" if none found. */
  sendTime: string;
  senderUid: string;
  /** Latest message's first element (sanitized), or null. */
  preview: unknown | null;
  /** Deletion timestamp (unix milliseconds, string). */
  deleteTime: string;
}

export interface OfficialAccountSummaryWire {
  peerUid: string;
  displayName: string;
  avatarUrl: string | null;
  targetUin: string;
  sendTime: string;
  /** ARK element's prompt field (sanitized). */
  prompt: string | null;
}

export interface ServiceAccountSummaryWire {
  appId: string;
  displayName: string;
  avatarUrl: string | null;
  sendTime: string;
  /** ARK element's prompt field (sanitized). */
  prompt: string | null;
}

export function c2cMsgToWire(m: RenderC2cMsg): ChatMsgWire {
  return {
    kind: 'c2c',
    msgId: m.msgId.toString(),
    msgSeq: m.msgSeq.toString(),
    msgRandom: (m.msgRandom ?? 0n).toString(),
    ...(m.clientSeq !== undefined && m.clientSeq > 0n ? { clientSeq: m.clientSeq.toString() } : {}),
    conv: m.targetUid,
    senderUid: m.senderUid,
    senderUin: m.senderUin.toString(),
    sendTime: m.sendTime.toString(),
    elements: sanitize(m.elements),
    deletedKind: m.deletedKind,
    recall: m.recall,
    decoration: m.decoration,
  };
}

export function groupMsgToWire(m: RenderGroupMsg): ChatMsgWire {
  return {
    kind: 'group',
    msgId: m.msgId.toString(),
    msgSeq: m.msgSeq.toString(),
    msgRandom: (m.msgRandom ?? 0n).toString(),
    conv: m.targetGroupCode,
    senderUid: m.senderUid,
    senderUin: m.senderUin.toString(),
    sendTime: m.sendTime.toString(),
    elements: sanitize(m.elements),
    setEmojiList: m.setEmojiList,
    deletedKind: m.deletedKind,
    recall: m.recall,
    decoration: m.decoration,
  };
}

// ---------------------------------------------------------------------------
// QQ 频道私聊 (guild_msg.db / guild1.db) — IPC wire shapes.
// ---------------------------------------------------------------------------

/** 频道私聊会话行（direct_node_list_table）。nodeId 是消息分页键。 */
export interface GuildDirectSessionWire {
  /** 40027 会话 node id。 */
  nodeId: string;
  /** 40022 direct route gid。 */
  directGid: string;
  /** 40050 最新消息时间（unix 秒）。 */
  lastTime: string;
  /** 40003 最新消息 seq。 */
  lastSeq: string;
  /** 42051 对方 guild tiny id。 */
  peerTinyId: string;
  /** 42052 所在 guild id。 */
  guildId: string;
  /** 42053 所在 guild 展示名。 */
  guildName: string;
  /** 42055 对方在该频道内的昵称（可能为空）。 */
  nickChannel: string;
  /** 42054 对方全局昵称（可能为空）。 */
  nickGlobal: string;
  /** 列表展示昵称（频道昵称 → 全局昵称 → profile → id）。 */
  peerNick: string;
  /** avatar_meta_ 派生头像 URL；无法解析时为 null。 */
  peerAvatarUrl: string | null;
  /** 40051 最新消息预览元素（sanitized；频道元素常无可见文本）。 */
  preview: unknown | null;
  /** 本地消息总数（导出任务进度分母；频道私聊没有漫游缓存可并计）。 */
  messageCount: number;
}

/** 频道私聊消息行（guild_msg_table）。 */
export interface GuildDirectMsgWire {
  /** 40001 message id。 */
  msgId: string;
  /** 40003 per-conversation seq（消息分页游标）。 */
  msgSeq: string;
  /** 40027 会话 node id。 */
  nodeId: string;
  /** 40026/40025 发送者 guild tiny id。 */
  senderTinyId: string;
  /** 40013 发送来源：'0' = 对方；其它（2）= 本账号设备。 */
  sendType: string;
  /** 40050 发送时间（unix 秒）。 */
  sendTime: string;
  /** 40800 渲染元素（sanitized）。 */
  elements: unknown[];
  /**
   * 40801 逐条消息装扮（气泡/字体/挂件）。
   * `fontId1Raw` / `fontId2Raw` 是 41525 / 41531 的原始 wire 值，透传用，不换算。
   */
  decoration?: {
    bubbleId: number;
    fontId: number;
    widgetId: number;
    fontId1Raw?: number;
    fontId2Raw?: number;
    fontSizeRaw?: number;
  };
}

export function guildDirectSessionToWire(v: GuildDirectSessionView): GuildDirectSessionWire {
  return {
    nodeId: v.nodeId,
    directGid: v.directGid,
    lastTime: v.lastTime,
    lastSeq: v.lastSeq,
    peerTinyId: v.peerTinyId,
    guildId: v.guildId,
    guildName: v.guildName,
    nickChannel: v.raw.nickChannel,
    nickGlobal: v.raw.nickGlobal,
    peerNick: v.peerNick,
    peerAvatarUrl: v.peerAvatarUrl,
    preview: v.preview ? sanitize(v.preview) : null,
    messageCount: v.messageCount,
  };
}

export function guildDirectMsgToWire(m: RenderGuildDirectMsg): GuildDirectMsgWire {
  return {
    msgId: m.msgId.toString(),
    msgSeq: m.msgSeq.toString(),
    nodeId: m.nodeId.toString(),
    senderTinyId: m.senderTinyId.toString(),
    sendType: m.sendType.toString(),
    sendTime: m.sendTime.toString(),
    elements: sanitize(m.elements),
    decoration: m.decoration,
  };
}

export function recentContactToWire(c: RecentContact): RecentContactWire {
  return {
    chatType: c.chatType,
    msgSeq: c.msgSeq.toString(),
    senderUid: c.senderUid,
    targetUid: c.targetUid,
    targetUin: c.targetUin.toString(),
    sendTime: c.sendTime.toString(),
    topTime: c.topTime.toString(),
    pinned: c.pinned,
    preview: c.preview ? sanitize(c.preview) : null,
    senderDisplayName: c.senderDisplayName,
    senderNick: c.senderNick,
    targetDisplayName: c.targetDisplayName,
    senderRemark: c.senderRemark,
    targetAvatar: c.targetAvatar,
    targetRemark: c.targetRemark,
    targetGroupNick: c.targetGroupNick,
    notifyLevel: c.notifyLevel,
    tempSourceGroupCode: c.tempSourceGroupCode.toString(),
  };
}

export function recentContactTopToWire(t: RecentContactTop): RecentContactTopWire {
  return {
    chatType: t.chatType,
    topTime: t.topTime.toString(),
    targetId: t.targetId,
  };
}

export function hiddenSessionToWire(h: HiddenSessionSummary): HiddenSessionWire {
  return {
    storageKey: h.storageKey,
    chatType: h.chatType,
    targetUid: h.targetUid,
    targetUin: h.targetUin,
    resolvable: h.resolvable,
    sendTime: h.sendTime.toString(),
    senderUid: h.senderUid,
    preview: h.preview ? sanitize(h.preview) : null,
  };
}

export function deletedSessionToWire(
  d: import('@weq/service').DeletedSessionSummary,
): DeletedSessionWire {
  return {
    sessionKey: d.sessionKey,
    chatType: d.chatType,
    targetUid: d.targetUid,
    resolvable: d.resolvable,
    sendTime: d.sendTime.toString(),
    senderUid: d.senderUid,
    preview: d.preview ? sanitize(d.preview) : null,
    deleteTime: d.deleteTime.toString(),
  };
}

export function officialAccountSummaryToWire(
  s: import('@weq/service').OfficialAccountSummary,
): OfficialAccountSummaryWire {
  return {
    peerUid: s.peerUid,
    displayName: s.displayName,
    avatarUrl: s.avatarUrl,
    targetUin: s.targetUin,
    sendTime: s.sendTime.toString(),
    prompt: s.prompt,
  };
}

export function serviceAccountSummaryToWire(
  s: import('@weq/service').ServiceAccountSummary,
): ServiceAccountSummaryWire {
  return {
    appId: s.appId,
    displayName: s.displayName,
    avatarUrl: s.avatarUrl,
    sendTime: s.sendTime.toString(),
    prompt: s.prompt,
  };
}

// ---------------------------------------------------------------------------
// AI 助手（小Q，chatType 45）
// ---------------------------------------------------------------------------

import type {
  AiAssistantSessionWire,
  AiAssistantMessageWire,
  AiSegmentWire,
} from '../../shared/aiAssistantTypes';
export type { AiAssistantSessionWire, AiAssistantMessageWire, AiSegmentWire };

export function aiAssistantSessionToWire(
  s: import('@weq/service').AiAssistantSessionSummary,
): AiAssistantSessionWire {
  return {
    sessionId: s.sessionId,
    isMain: s.isMain,
    title: s.title,
    messageCount: s.messageCount,
    sendTime: s.sendTime.toString(),
    preview: s.preview,
  };
}

export function aiAssistantMessageToWire(
  m: import('@weq/service').AiAssistantMessage,
): AiAssistantMessageWire {
  return {
    msgId: m.msgId,
    msgSeq: m.msgSeq,
    sendTime: m.sendTime,
    mine: m.mine,
    senderUid: m.senderUid,
    segments: sanitize(m.segments) as AiSegmentWire[],
    elements: sanitize(m.elements) as AiAssistantMessageWire['elements'],
    needsAuth: m.needsAuth,
  };
}

export function userProfileToWire(p: UserProfile): UserProfileWire {
  return {
    uid: p.uid,
    qid: p.qid,
    uin: p.uin.toString(),
    nick: p.nick,
    // Only surface a real remote avatar URL. The profile DB's stored value
    // (field 20004) is often a chat-CDN token that only a live QQ can
    // complete — useless to the renderer and a guaranteed 404 for static
    // (offline) accounts. The UI derives a stable avatar from the uin instead.
    avatarUrl: /^https?:\/\//i.test(p.avatarUrl) ? p.avatarUrl : '',
    birthYear: p.birthYear,
    birthMonth: p.birthMonth,
    birthDay: p.birthDay,
    gender: p.gender,
    age: p.age,
    signature: p.signature,
    remark: p.remark,
    intimacy: p.intimacy,
    sigUpdateTime: p.sigUpdateTime,
    isFriend: p.isFriend,
    friendshipKnown: p.friendshipKnown,
    isBot: p.isBot,
    customStatus: p.customStatus,
    extRelation: p.extRelation,
    extInfo: p.extInfo,
  };
}

/** 机器人档案（profile_info_adelie）。uin 转字符串，其余结构原样透传。 */
export interface BotProfileWire extends Omit<BotProfile, 'uin'> {
  uin: string;
}

export function botProfileToWire(p: BotProfile): BotProfileWire {
  return { ...p, uin: p.uin.toString() };
}

export function groupDetailToWire(d: GroupDetail): GroupDetailWire {
  return {
    groupCode: d.groupCode.toString(),
    groupName: d.groupName,
    pinnedAnnounce: d.pinnedAnnounce,
    description: d.description,
    remark: d.remark,
    ownerUid: d.ownerUid,
    createTime: d.createTime,
    maxMemberCount: d.maxMemberCount,
    memberCount: d.memberCount,
    labels: d.labels,
    entranceQ: d.entranceQ,
    leaveFlag: d.leaveFlag,
    customLabels: d.customLabels.map((label) => ({
      groupCode: label.groupCode?.toString(),
      setterUid: label.setterUid,
      labelId: label.labelId,
      setTimestamp: label.setTimestamp?.toString(),
      content: label.content,
    })),
    address: d.address
      ? {
          setterUid: d.address.setterUid,
          setTimestamp: d.address.setTimestamp?.toString(),
          locationId: d.address.locationId,
          longitude: d.address.longitude,
          latitude: d.address.latitude,
          locationName: d.address.locationName,
        }
      : undefined,
  };
}

export interface GroupExtWire {
  groupCode: string;
  activityScore: number;
  luckyCharId: number;
  luckyCharLitCount: number;
  luckyCharContent: string;
  periodMsgCount: number;
  hasActivity: boolean;
  activityRecordId: string;
  ownerInfo?: { ownerUid: string; ownerUin: string };
  hasSpecialMark: boolean;
}

export function groupExtToWire(e: GroupExt): GroupExtWire {
  return {
    groupCode: e.groupCode.toString(),
    activityScore: e.activityScore,
    luckyCharId: e.luckyCharId,
    luckyCharLitCount: e.luckyCharLitCount,
    luckyCharContent: e.luckyCharContent,
    periodMsgCount: e.periodMsgCount,
    hasActivity: e.hasActivity,
    activityRecordId: e.activityRecordId.toString(),
    ownerInfo: e.ownerInfo,
    hasSpecialMark: e.hasSpecialMark,
  };
}

export function groupMemberToWire(m: GroupMember): GroupMemberWire {
  return {
    groupCode: m.groupCode.toString(),
    uid: m.uid,
    uin: m.uin.toString(),
    card: m.card,
    nick: m.nick,
    joinTime: m.joinTime,
    lastSpeakTime: m.lastSpeakTime,
    muteUntil: m.muteUntil,
    adminFlag: m.adminFlag,
    memberFlag: m.memberFlag,
    titleDisplay: m.titleDisplay,
    customTitle: m.customTitle,
    memberLevel: m.memberLevel,
  };
}

export function buddyToWire(b: Buddy): BuddyWire {
  return {
    uid: b.uid,
    qid: b.qid,
    uin: b.uin.toString(),
    categoryId: b.categoryId,
  };
}

export function categoryToWire(c: Category): CategoryWire {
  return {
    id: c.id,
    name: c.name,
    buddyCount: c.buddyCount,
    sortOrder: c.sortOrder,
  };
}

export function buddyRequestToWire(r: BuddyRequest): BuddyRequestWire {
  return {
    timestamp: r.timestamp,
    peerUid: r.peerUid,
    nick: r.nick,
    isAccepted: r.isAccepted,
    verifyMsg: r.verifyMsg,
    source: r.source,
    status: r.status,
    sourceGroupCode: r.sourceGroupCode.toString(),
    initiator: r.initiator,
  };
}

export function groupNotifyToWire(n: GroupNotify): GroupNotifyWire {
  return {
    msgTime: n.msgTime,
    sequence: n.sequence?.toString(),
    status: n.status,
    verifyStatus: n.verifyStatus,
    groupUin: n.groupInfo?.groupUin.toString() ?? '0',
    groupName: n.groupInfo?.groupName ?? '',
    operatedUid: n.operatedUser?.uid ?? '',
    operatedUin: n.operatedUser?.uin ?? '',
    operatedNick: n.operatedUser?.nick ?? '',
    operatorUid: n.operatorUser?.uid ?? '',
    operatorUin: n.operatorUser?.uin ?? '',
    operatorNick: n.operatorUser?.nick ?? '',
    opTime: n.opTime,
    remark: n.remark,
    systemRemark: n.systemRemark,
    sourceTable: n.sourceTable,
  };
}

/**
 * 一条群待办 → IPC wire。`elements` 走和聊天消息完全一样的 `sanitize`，所以前端
 * 拿到的就是 `RenderElement[]`（text / pic / file / ark …），可以直接复用消息渲染。
 */
export function groupTodoToWire(t: GroupTodoView): GroupTodoWire {
  return {
    groupCode: t.groupCode,
    msgSeq: t.msgSeq.toString(),
    msgRandom: t.msgRandom.toString(),
    text: t.text,
    preText: t.preText,
    iconUrl: t.iconUrl,
    jumpType: t.jumpType,
    jumpParam: t.jumpParam,
    createTime: t.createTime,
    updateTime: t.updateTime,
    expireTime: t.expireTime,
    bannerType: t.bannerType,
    senderUid: t.senderUid,
    sendTime: t.sendTime,
    messageFound: t.messageFound,
    elements: sanitize(t.elements),
  };
}

export function groupBulletinToWire(b: GroupBulletin): GroupBulletinWire {
  return {
    groupCode: b.groupCode.toString(),
    publisherUid: b.publisherUid,
    fid: b.fid,
    msgTime: b.msgTime.toString(),
    ctime: b.ctime.toString(),
    textContent: b.textContent,
  };
}

export function groupNoticeToBulletinWire(
  notice: GroupNotice,
  groupCode: string,
): GroupBulletinWire {
  return {
    groupCode,
    publisherUid: notice.senderId.toString(),
    fid: notice.noticeId,
    msgTime: notice.publishTime.toString(),
    ctime: notice.publishTime.toString(),
    textContent: notice.text,
    readNum: notice.readNum,
    images: notice.images.map((img) => ({
      id: img.id,
      width: img.width,
      height: img.height,
    })),
  };
}

export function groupEssenceToWire(e: GroupEssence): GroupEssenceWire {
  return {
    groupCode: e.groupCode.toString(),
    msgSeq: e.msgSeq,
    msgRandom: e.msgRandom,
    senderUin: e.senderUin.toString(),
    senderNick: e.senderNick,
    setStatus: e.setStatus,
    operatorUin: e.operatorUin.toString(),
    operatorNick: e.operatorNick,
    timestamp: e.timestamp,
  };
}

export function groupMemberLevelInfoToWire(info: GroupMemberLevelInfo): GroupMemberLevelInfoWire {
  return {
    groupCode: info.groupCode.toString(),
    memberLevel: info.memberLevel,
    levelConfigs: info.levelConfigs.map((item) => ({
      level: item.level,
      levelName: item.levelName,
    })),
  };
}

export function onlineStatusToWire(status: FormattedOnlineStatus): OnlineStatusWire {
  return status;
}

/**
 * Convert one 40900 cache record to a renderer-friendly wire shape.
 *
 * The renderer reuses {@link QqMessageContent} to draw each cached sub-message,
 * which expects the render-view element form (`{ type, data }`) — same shape
 * `c2cMsgToWire` / `groupMsgToWire` produce for the main timeline. The raw
 * 40900 record carries the FLAT proto `ElementWire` shape instead, so we lift
 * it: `ElementWire[]` → `decodeElement` → `Element[]` → `toRenderElements` →
 * `RenderElement[]`. `subMsgs` is recursive (nested forwards arbitrarily deep);
 * everything else (msgId, senderUin, sendTime, sendNick, senderInfo, …) is
 * passed through {@link sanitize} so bigints / bytes survive IPC.
 */
export function forwardRecordToWire(record: MsgCacheRecord): unknown {
  const elements = Array.isArray(record.elements)
    ? toRenderElements(
        withFlashPhotoFlag(record.elements, record.msgType, record.msgSubType).map(decodeElement),
      )
    : [];
  const subMsgs = Array.isArray((record as { subMsgs?: unknown }).subMsgs)
    ? (record as { subMsgs: MsgCacheRecord[] }).subMsgs.map(forwardRecordToWire)
    : [];

  // Sanitize the carrier fields (msgId/senderUin/sendTime + sender avatar block
  // etc.) but drop the proto `elements` / `subMsgs` from the spread — we replace
  // them with the lifted versions above. proto40801 is the per-sub-message
  // decoration (bubble/font/widget), lifted into the same `decoration` shape the
  // main timeline carries so the forward window can render it with the shared
  // useMsgDecoration pipeline.
  const {
    elements: _e,
    subMsgs: _s,
    proto40801,
    ...rest
  } = record as unknown as Record<string, unknown>;
  const carrier = sanitize(rest) as Record<string, unknown>;
  if (record.senderUin !== undefined) carrier.senderUin = String(record.senderUin);
  if (record.flag40005) carrier.clientSeq = String(record.flag40005);
  const decoration = proto40801 instanceof Uint8Array ? decodeMsgDressWire(proto40801) : null;
  return {
    ...carrier,
    recordIdentity: forwardCacheIdentity(record),
    elements,
    subMsgs,
    ...(decoration ? { decoration } : {}),
  };
}

/**
 * Editable-elements wire form for the message editor.
 *
 * The display path ({@link sanitize}) turns bytes into a hex string, which is
 * lossy-to-edit and one-way. The editor instead needs a round-trippable byte
 * shape, so we use Node's Buffer JSON form `{ type: 'Buffer', data: number[] }`
 * — which the editor's `ValueEditor` already renders — and reverse it on save.
 *
 * This also sidesteps the superjson failure that motivated this code: superjson
 * serializes a `Buffer` as `['typed-array', 'Buffer']`, but its deserialize
 * registry only knows the standard typed arrays, so a raw `Buffer` over IPC
 * throws "Trying to deserialize unknown typed array". Plain objects don't.
 */
export function elementsToEditable<T>(v: T): T {
  if (v === null || v === undefined) return v;
  if (typeof v === 'bigint') return v.toString() as T;
  if (v instanceof Uint8Array) {
    return { type: 'Buffer', data: Array.from(v) } as T;
  }
  if (Array.isArray(v)) return v.map((item) => elementsToEditable(item)) as T;
  if (typeof v === 'object') {
    const record = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(record)) out[k] = elementsToEditable(record[k]);
    return out as T;
  }
  return v;
}

/**
 * Reverse {@link elementsToEditable}: `{ type:'Buffer', data }` → Uint8Array.
 *
 * 已经是 `Uint8Array` 的值必须原样返回。超级二进制（图片 / 语音字节）从渲染层
 * 直接以 `Uint8Array` 发出，superjson 的 typed-array 规则会原样带过来；如果这里
 * 把它当普通对象逐键拷贝，结果会变成 `{0:..,1:..}` —— 调用方拿不到 `byteLength`，
 * 只会报「图片为空」。（`Buffer` 是 `Uint8Array` 子类，同样落进这一支。）
 */
export function elementsFromEditable<T>(v: T): T {
  if (v === null || v === undefined) return v;
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return v.map((item) => elementsFromEditable(item)) as T;
  if (typeof v === 'object') {
    const record = v as Record<string, unknown>;
    if (record.type === 'Buffer' && Array.isArray(record.data)) {
      return Uint8Array.from(record.data as number[]) as T;
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(record)) out[k] = elementsFromEditable(record[k]);
    return out as T;
  }
  return v;
}

export function messageElementsToWire(elements: ReturnType<typeof toRenderElements>) {
  return elements.map(({ type, data }) => ({ type, data: sanitize({ ...data }) }));
}

export function replyMediaToWire<T extends { msgId: string; elements: unknown[] }>(patch: T) {
  return { ...patch, elements: sanitize(patch.elements) };
}

/**
 * Deep-sanitize any object to be IPC-safe.
 * - Uint8Array -> hex string
 * - bigint -> string
 *
 * 性能约定（B7+F4 审计后的保底优化）：superjson transformer 是全局的（electron-trpc
 * 主进程按 router 配置反序列化全部输入、序列化全部输出；@trpc/client v10 的
 * transformer 也是 client 级而非 link 级），无法对纯 JSON 热路由摘掉了了之，因此
 * 这里避免「手工 serde 深拷贝 + superjson 再遍历」的双重代价——子树不含任何
 * bigint/Uint8Array 时**按引用原样返回**（等值对象不重复分配，见 AGENTS.md 性能
 * 原则），只在确有转换时重建该层。wire 值本就只在序列化前短暂存活，调用方不应
 * 再原地改写它（与旧行为唯一的差别是干净了不再拷一份）。
 *
 * 非 plain object（Date/Map/类实例…）不享受按引用透传：维持旧行为，仍按可枚举键
 * 重建成 plain object（例如 Date 旧行为就是落成 {}，不能因透传给 superjson 而变）。
 */
function sanitize<T>(v: T): T {
  if (v === null || v === undefined) return v;
  if (typeof v === 'bigint') return v.toString() as T;
  if (v instanceof Uint8Array) {
    return Buffer.from(v).toString('hex') as T;
  }
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const item = sanitize(v[i]);
      if (out) out[i] = item;
      else if (item !== v[i]) {
        out = v.slice();
        out[i] = item;
      }
    }
    return (out ?? v) as T;
  }
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      const record = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(record)) {
        out[k] = sanitize(record[k]);
      }
      return out as T;
    }
    const record = v as Record<string, unknown>;
    let out: Record<string, unknown> | null = null;
    for (const k of Object.keys(record)) {
      const item = sanitize(record[k]);
      if (out) out[k] = item;
      else if (item !== record[k]) {
        // 懒拷贝：首个需要转换的键出现时，按 Object.keys（仅字符串键）复制原值，
        // 与旧实现的逐键重建逐字段等价。
        out = {};
        for (const k2 of Object.keys(record)) out[k2] = record[k2];
        out[k] = item;
      }
    }
    return (out ?? v) as T;
  }
  return v;
}

// ---------------------------------------------------------------------------
// 收藏 (QQ favorites / collection.db) — IPC wire shape.
//
// The decoded `CollectionItem` carries bigint ids and raw md5/sha1 byte blobs
// that the renderer never uses. Rather than deep-`sanitize` the whole object
// (which would leak those bytes as hex), we project a compact, per-kind shape:
// bigint → string, byte blobs dropped, only render-relevant fields kept.
// ---------------------------------------------------------------------------

/** A collection image: the collector-CDN uri plus intrinsic dimensions. */
export interface CollectionPicWire {
  uri: string;
  width: number;
  height: number;
}

/** One 收藏 item, flattened for the renderer. At most one content field is set. */
export interface CollectionItemWire {
  /** List summaries must never be presented as verified full content. */
  contentStatus: 'summary' | 'truncated' | 'cached';
  /** UTF-8 detail bytes cached by official QQ; empty for binary/unknown content. */
  fullContent: string;
  fullContentFormat: 'text' | 'html' | 'binary' | null;
  textTruncated?: boolean;
  modifyTime: number;
  sequence?: string;
  nativeModifyTime?: string;
  cid: string;
  /** 'text' | 'link' | 'gallery' | 'audio' | 'video' | 'file' | 'location' | 'richMedia' | 'unknown' */
  kind: string;
  type: number;
  createTime: number;
  collectTime: number;
  /** Collector display name (strId), or '' if unknown. */
  authorName: string;
  /** Collector uin as string, or '' if absent. */
  authorUin: string;
  /** Source group name if the item came from a group, else ''. */
  groupName: string;
  text: string;
  link: {
    url: string;
    title: string;
    publisher: string;
    brief: string;
    pics: CollectionPicWire[];
  } | null;
  gallery: { pics: CollectionPicWire[] } | null;
  audio: { duration: number; stt: string } | null;
  video: {
    title: string;
    duration: number;
    cover: CollectionPicWire | null;
    fileName: string;
    fileSize: string;
  } | null;
  file: { name: string; size: string; ext: string } | null;
  location: { name: string; address: string; latitude: number; longitude: number } | null;
  richMedia: {
    title: string;
    subTitle: string;
    brief: string;
    originalUri: string;
    pics: CollectionPicWire[];
  } | null;
}

export interface CollectionDetailWire {
  cid: string;
  contentStatus: 'cached';
  fullContent: string;
  fullContentFormat: 'text' | 'html' | 'binary' | null;
}

function collectionPicsToWire(
  pics: readonly { uri?: string; width?: number; height?: number }[] | undefined,
): CollectionPicWire[] {
  return (pics ?? [])
    .filter((p): p is { uri: string; width?: number; height?: number } => Boolean(p?.uri))
    .map((p) => ({ uri: p.uri, width: p.width ?? 0, height: p.height ?? 0 }));
}

function fileExt(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

const COLLECTION_CACHE_SLOTS = [
  'text',
  'link',
  'gallery',
  'audio',
  'video',
  'file',
  'location',
  'richMedia',
] as const;

function cachedContentProjection(
  cached: CollectionItem['cachedContent'],
  kind?: string,
): {
  text: string;
  format: 'text' | 'html' | 'binary' | null;
} | null {
  if (!cached) return null;
  if ((!kind || kind === 'text') && cached.textContent?.data !== undefined) {
    return { text: cached.textContent.data, format: 'text' };
  }
  if ((!kind || kind === 'audio') && cached.audioContent?.data !== undefined) {
    return { text: cached.audioContent.data, format: 'text' };
  }
  if ((!kind || kind === 'richMedia') && cached.richMediaContent?.rawData !== undefined) {
    return { text: cached.richMediaContent.rawData, format: 'html' };
  }
  if ((!kind || kind === 'richMedia') && cached.richMediaContent) {
    return { text: '', format: 'binary' };
  }
  const preferred = COLLECTION_CACHE_SLOTS.includes(kind as (typeof COLLECTION_CACHE_SLOTS)[number])
    ? (kind as (typeof COLLECTION_CACHE_SLOTS)[number])
    : null;
  const slot = preferred
    ? cached[preferred]
      ? preferred
      : null
    : (COLLECTION_CACHE_SLOTS.find((name) => cached[name] !== undefined) ?? null);
  if (!slot) return cached.fetched ? { text: '', format: null } : null;
  return { text: '', format: 'binary' };
}

function cachedCollectionContent(it: CollectionItem) {
  return cachedContentProjection(it.cachedContent, it.kind);
}

export function collectionDetailToWire(
  cid: string,
  content: NonNullable<CollectionItem['cachedContent']>,
): CollectionDetailWire {
  const cached = cachedContentProjection(content);
  return {
    cid,
    contentStatus: 'cached',
    fullContent: cached?.text ?? '',
    fullContentFormat: cached?.format ?? null,
  };
}

export function collectionItemToWire(it: CollectionItem): CollectionItemWire {
  const s = it.summary;
  const author = it.author;
  const numId = author?.numId ?? 0n;
  const cached = cachedCollectionContent(it);

  const link = s.linkSummary
    ? {
        url: s.linkSummary.url ?? '',
        title: s.linkSummary.title ?? '',
        publisher: s.linkSummary.publisher ?? '',
        brief: s.linkSummary.brief ?? '',
        pics: collectionPicsToWire(s.linkSummary.picList),
      }
    : null;

  const gallery = s.gallerySummary
    ? { pics: collectionPicsToWire(s.gallerySummary.picList) }
    : null;

  const audio = s.audioSummary
    ? { duration: s.audioSummary.duration ?? 0, stt: s.audioSummary.stt ?? '' }
    : null;

  const video = s.videoSummary
    ? {
        title: s.videoSummary.title ?? '',
        duration: s.videoSummary.duration ?? 0,
        cover: s.videoSummary.previewPicInfo?.uri
          ? {
              uri: s.videoSummary.previewPicInfo.uri,
              width: s.videoSummary.previewPicInfo.width ?? 0,
              height: s.videoSummary.previewPicInfo.height ?? 0,
            }
          : null,
        fileName: s.videoSummary.storeFileInfo?.name ?? '',
        fileSize: (s.videoSummary.storeFileInfo?.size ?? 0n).toString(),
      }
    : null;

  const fileInfo = s.fileSummary?.fileInfo ?? s.fileSummary?.srcFileInfo;
  const file = s.fileSummary
    ? {
        name: fileInfo?.name ?? '',
        size: (fileInfo?.size ?? 0n).toString(),
        ext: fileExt(fileInfo?.name ?? ''),
      }
    : null;

  const location = s.locationSummary
    ? {
        name: s.locationSummary.name ?? '',
        address: s.locationSummary.address ?? '',
        latitude: s.locationSummary.latitude ?? 0,
        longitude: s.locationSummary.longitude ?? 0,
      }
    : null;

  const richMedia = s.richMediaSummary
    ? {
        title: s.richMediaSummary.title ?? '',
        subTitle: s.richMediaSummary.subTitle ?? '',
        brief: s.richMediaSummary.brief ?? '',
        originalUri: s.richMediaSummary.originalUri ?? '',
        pics: collectionPicsToWire(s.richMediaSummary.picList),
      }
    : null;

  return {
    contentStatus: cached ? 'cached' : s.textSummary?.truncated ? 'truncated' : 'summary',
    fullContent: cached?.text ?? '',
    fullContentFormat: cached?.format ?? null,
    textTruncated: s.textSummary?.truncated,
    modifyTime: it.modifyTime,
    sequence: it.sequence,
    nativeModifyTime: it.nativeModifyTime,
    cid: it.cid,
    kind: it.kind,
    type: it.type,
    createTime: it.createTime,
    collectTime: it.collectTime,
    authorName: author?.strId ?? '',
    authorUin: numId > 0n ? numId.toString() : '',
    groupName: author?.groupName ?? '',
    text: s.textSummary?.text ?? '',
    link,
    gallery,
    audio,
    video,
    file,
    location,
    richMedia,
  };
}
