import type { PreviewNode } from '../../lib/conversationPreview';
import type { SetEmojiItem } from '@weq/codec';
import type { ForwardCacheKind } from '@weq/db';
import type { RecallInfo } from '@weq/service';
import type { LocalMediaRef } from './composerSend';
import type { RepeatElement } from '../../lib/messageRepeat';
import type { GeneratedContentIdentity } from '../../../../shared/content_selection';

export type User = {
  id: string;
  /**
   * QQ uid（`u_…`），只有登录账号（MainView 的 `currentUser`）才有。
   *
   * 灰条里的 `<qq uin=u_…>` 装的其实是 **uid**（真机样本见
   * `GrayTipPokeMessage.isSelfPerson`），光靠下面那个 uin 比不出来「我」。
   */
  uid?: string;
  identityLabel: string;
  identityValue: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  signature?: string | null;
  kind?: 'human' | 'bot';
  /** 群成员头衔展示配置（`group_member3.64022`），只对群内成员有意义。 */
  titleDisplay?: number | null;
  /** 本地克隆身份，只影响展示，不代表 QQ 机器人。 */
  clone?: boolean;
  isFriend?: boolean;
  friendshipKnown?: boolean;
  profileContext?: { groupCode: string; groupName: string; member?: Partial<GroupMember> };
};

/** profile_info_v6 21000 列解出的资料扩展信息（特权/互动标识/教育/所在地/兴趣/空间相册）。 */
export type ProfileExtInfo = {
  isEnterprise?: boolean;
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
  /** 本地缓存星座，1..12；与表示生肖的 zodiac 不同。 */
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

/**
 * 在线状态（service 的 FormattedOnlineStatus 在模板层的结构副本）。模板层不依赖
 * service，所以这里按结构声明而非直接 import。
 */
export type OnlineStatusInfo = {
  uid: string;
  uin: string;
  type: number;
  typeName: string;
  subType: number;
  subTypeName: string;
  displayStatus: string;
  customStatus?: { faceId: number; text: string; faceType: number };
};

export type Contact = User & {
  sigUpdateTime?: number;
  createdAt: string;
  categoryId?: number;
  categoryName?: string | null;
  qid?: string | null;
  nick?: string | null;
  remark?: string | null;
  age?: number;
  gender?: number;
  birthYear?: number;
  birthMonth?: number;
  birthDay?: number;
  signature?: string | null;
  intimacy?: number;
  customStatus?: string | null;
  onlineStatus?: string | null;
  onlineStatusObj?: OnlineStatusInfo;
  /** 扩展（密友）关系：displayId 为当前展示的关系，preselectedIds 为预设标签。 */
  extRelation?: { preselectedIds: number[]; displayId?: number } | null;
  /** 21000 列：特权 logo、所在城市、教育经历、兴趣标签、QQ空间相册。 */
  extInfo?: ProfileExtInfo | null;
};

export type GroupMemberRole = 'owner' | 'admin' | 'member';

export type ContactSection = {
  id: string;
  name: string;
  items: Contact[];
  count?: number | null;
  description?: string;
  onRetry?: () => void;
};

export type GroupMember = User & {
  memberFlag?: number;
  card?: string;
  remark?: string;
  nick?: string;
  role: GroupMemberRole;
  joinedAt: string;
  lastSpeakAt?: string | null;
  muteUntil?: string | null;
  /** `group_member3.64022` 原始值，渲染时由 `groupTitleDisplay` 解释。 */
  titleDisplay?: number | null;
  customTitle?: string | null;
  memberLevel?: number;
  levelName?: string | null;
  /**
   * 成员 QQ 号（group_member3 1002）。空串 / `'0'` = 表里没有可用 uin 的占位行，
   * 群成员列表据此把它和空 uid 的行一起剔除。
   */
  uin?: string;
};

export type ConversationHighlightKind =
  | 'atMe'
  | 'atAll'
  | 'replyMe'
  | 'specialCare'
  | 'newFile'
  | 'redPacket'
  | 'groupAnnouncement'
  | 'groupKeyword'
  | 'unknown';

export type ConversationHighlight = {
  kind: ConversationHighlightKind;
  rawKind: number;
  senderUid: string;
  msgSeq: string;
  sendTime?: string;
  /** 命中关键词（群提醒词）或预览文本；可能为空。 */
  text?: string;
};

/** 未读跳转坞的一个跳转点（一条高亮，或最后的「未读消息」兜底）。 */
export type UnreadDockStop = {
  /** 高亮的类别；兜底的未读消息用 'unread'。 */
  kind: ConversationHighlightKind | 'unread';
  /** 要跳转到的会话内 seq。 */
  seq: string;
  identity?: import('../../lib/unreadNavigation').UnreadMessageIdentity;
  /** 高亮附带的文本（群提醒词为命中的关键词）；兜底未读没有。 */
  text?: string;
};

/**
 * 打开会话时从 msg_unread_info_table 读进内存的未读快照 —— 数据库随即被标记
 * 为已读、高亮组清空，之后跳转坞完全靠这份内存副本驱动。
 * `stops` 是候选队列；进入聊天视口的目标不再提醒。
 */
export type UnreadDock = {
  stops: UnreadDockStop[];
  /** 进入会话时的未读起点，高亮占用同一序号时也保留。 */
  firstUnreadSeq?: string;
};

type ConversationBase = {
  id: string;
  /** 本地生成会话的实际存储身份；QQ 专属能力不得使用此身份发包。 */
  generated?: GeneratedContentIdentity;
  /** 生成会话的已保存草稿摘要；正文仍单独读取。 */
  draftPreview?: string;
  /** 目录来源与 QQ 归档状态用于视图和能力判定，不改变实际消息身份。 */
  directoryKind?:
    | 'qq'
    | 'official'
    | 'service'
    | 'guild'
    | 'persona'
    | 'cloneGroup'
    | 'assistant'
    /** QQ AI 助手「小Q」（chatType 45），只读。 */
    | 'aiAssistant';
  directoryRead?: { key: string; position: string };
  deleted?: boolean;
  updatedAt: string;
  /** 仅用于会话列表排序：已落库草稿等活动的毫秒时间，不改写消息时间。 */
  activityTime?: number;
  preference?: ConversationPreference;
  /** QQ 执行置顶的时间（unix 秒），不是置顶组内的活动排序键。 */
  pinnedAt?: number;
  /** QQ 置顶表已经读回，不能被旧的本地 preference 覆盖。 */
  pinStateKnown?: boolean;
  unreadCount?: number;
  /**
   * 该会话来自 hidden_session_storage_table_v1（用户手动隐藏过的聊天），并入
   * 普通会话列表渲染时置位，供列表行显示一个小标记。
   */
  hidden?: boolean;
  /**
   * 提醒高亮标记（特别关心 / @我 / …）：该会话存在对应类别的未读时置位，
   * 来自 msg_unread_info_table 的 48902 高亮扩展。msgSeq / seqs 保留给打开
   * 会话时的跳转坞消费（会话列表本身只用 kind）。
   */
  highlights?: ConversationHighlight[] | null;
  lastMessage: {
    id: string;
    /** 已确认发送的有效消息秒值；目录不从草稿或未确认预览推断联系时间。 */
    directoryTime?: number;
    senderId: string | null;
    senderDisplayName?: string | null;
    body: string | null;
    /**
     * 预览元素的 kind（text / face / grayTip* / markdown / …），来自 40051 解出的元素。
     * 列表用它判断是否系统灰条 —— 灰条只显示内容、不加昵称前缀。
     */
    kind?: string | null;
    /**
     * 预览的富节点形式（文本 + 表情），由 lib/conversationPreview 从 40051
     * 解析而来。会话列表优先渲染它，这样「看出来了 /斜眼笑」能把表情画出来。
     * `body` 是同一份内容的纯文本，搜索 / @我 检测仍走它。
     */
    previewNodes?: PreviewNode[] | null;
    createdAt: string | undefined;
  } | null;
};

export type DirectConversation = ConversationBase & {
  type: 'direct';
  otherUser: User;
  group: null;
  members: [];
  chatType?: string | number;
  /** 小Q 当前打开的 QQ 子会话 ID。 */
  aiAssistantSessionId?: string;
  /**
   * 群聊发起的临时会话的来源群名（60001 → 群列表解析）。群不在我的群列表里时
   * 退化为群号；非临时会话为空。
   */
  tempSourceGroupName?: string | null;
  /**
   * 群聊发起的临时会话的**来源群号**（60001 原值）。发消息要用它：临时会话回复对方
   * 必须走 `routingHead.grpTmp`（来源群号 + 对方 uid），退化成普通 c2c 会被服务端
   * 当成非好友消息拒收。非临时会话为空。
   */
  tempSourceGroupCode?: string | null;
};

export type GroupConversation = ConversationBase & {
  type: 'group';
  /** Official recent-contact 41220; absent if no settings row has been read. */
  notifyLevel?: number;
  otherUser: null;
  group: {
    id: string;
    name: string;
    identityLabel: string;
    identityValue: string;
    avatarUrl: string | null;
    announcement: string | null;
    description?: string | null;
    remark?: string | null;
    memberCount: number;
    listed?: boolean;
    membershipKnown?: boolean;
    roleKnown?: boolean;
    unnamed?: boolean;
    maxMemberCount?: number;
    role: GroupMemberRole;
    createTime?: string | null;
    labels?: string | null;
    entranceQ?: string | null;
    customLabels?: string[];
    customLabelRecords?: Array<{
      groupCode?: string;
      setterUid?: string;
      labelId?: string;
      setTimestamp?: string;
      content?: string;
    }>;
    addressName?: string | null;
    /** 幸运字符（来自 group_ext_list.66721/66722）。null = 未设置。 */
    luckyChar?: { id: number; litCount: number } | null;
    bulletins?: Array<{
      id: string;
      text: string;
      createdAt: string;
      publisherUid: string;
    }>;
    essenceMessages?: Array<{
      id: string;
      msgSeq: number;
      senderName: string;
      operatorName: string;
      createdAt: string;
      active: boolean;
      /** 从 Web API 补充的消息内容 */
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
      /** 消息发送时间（来自 Web API） */
      senderTime?: number;
      /** 是否可以取消精华（来自 Web API） */
      canRemove?: boolean;
    }>;
    /**
     * 该群全部当前为精华的消息 msgSeq（仅查本地 group_essence 表，不联网）。
     * 供聊天窗口给对应消息打「精华」角标。
     */
    essenceSeqs?: string[];
    levelConfigs?: Array<{
      level: number;
      name: string;
    }>;
  };
  members: GroupMember[];
};

export type Conversation = DirectConversation | GroupConversation | MergedConversation;

export type MergedKind =
  | 'service'
  | 'official'
  | 'hidden'
  | 'deleted'
  | 'groupAssistant'
  | 'clone'
  | 'assistant'
  /** QQ 频道私聊聚合入口：点开展开频道会话列表。 */
  | 'guildDirect';

export type MergedConversation = ConversationBase & {
  type: 'merged';
  /** "service" = 服务号 (chatType 118); "official" = 公众号 (chatType 103); "hidden" = 隐藏会话聚合; "deleted" = 删除会话聚合. */
  mergedKind: MergedKind;
  /** Human-readable title ("服务号" / "公众号" / "隐藏会话"). */
  title: string;
  /** Representative avatar URL (first sub-conversation's avatar). */
  avatarUrl: string | null;
  otherUser: null;
  group: null;
  members: [];
};

/** 合并会话面板的状态（当前打开哪个合并会话的二级列表）。 */
export type MergedPanelState = {
  kind: MergedKind;
  threadId: string | null;
} | null;

export type MessageAction = {
  id: string;
  label: string;
  value?: string;
  style?: 'default' | 'primary' | 'danger';
};

export type Message = {
  id: string;
  /** 正式记录接管本地回显时沿用的渲染标识，消息操作仍使用 id。 */
  outgoingId?: string;
  /** 代理实时行与已落库记录共用同一个时间线渲染标识。 */
  timelineKey?: string;
  deletedKind?: 'weq' | 'qq';
  recall?: RecallInfo;
  recallRevokerName?: string;
  /** 尚未取得持久身份的生成片段，只显示，不进入导出或多选。 */
  generatedPending?: boolean;
  /** 原始消息 ID；展示 ID 可能带漫游来源前缀，用于可靠身份对账。 */
  msgId?: string;
  /** 转发内部的展示快照，不是可用 getRawElements 回读的会话消息。 */
  forwardSnapshot?: {
    carrierId: string;
    kind: ForwardCacheKind;
    conv: string;
    resId?: string;
    replyTargetId?: string;
  };
  conversationId: string;
  senderId: string;
  senderUid?: string;
  historicalSenderName?: string;
  historicalSenderNamePending?: true;
  sendTime?: string;
  body: string;
  /** QQ 渲染视图元素，逐条重发与只读预览共用，不能用 body 标签替代。 */
  qqElements?: RepeatElement[];
  /**
   * Per-conversation sequence (column 40003 for synced rows). Used by chatPane to
   * spot seq gaps and to place optimistic rows among real ones. Empty string for
   * messages with no trustworthy seq (optimistic rows still sending, or silent
   * rejects); those fall to the end of the timeline.
   */
  msgSeq?: string;
  /**
   * Sender-local client sequence (column 40005, wire `contentHead.sequence`
   * tag 5); c2c-only — group rows carry no such value. **A private-chat reply
   * must quote this number instead of `msgSeq`** (QQ resolves a c2c reply
   * pointer in the sender-local space); see `composerQuote.composerQuoteElement`.
   */
  clientSeq?: string;
  source?: 'roaming';
  sourceFormat?: 'native' | 'protocol';
  localSent?: boolean;
  sentFromWeq?: true;
  livePush?: true;
  decoration?: {
    bubbleId: number;
    fontId: number;
    widgetId: number;
    fontId1Raw?: number;
    fontId2Raw?: number;
    fontSizeRaw?: number;
    cachedBubble?: import('@weq/service').MessageBubbleSkin;
  };
  optimistic?: 'queued' | 'sending' | 'sent' | 'failed';
  /** 发送请求尚未收到宿主回执；仅远程端显示对应阶段。 */
  outgoingToHost?: boolean;
  transferId?: string;
  optimisticError?: string;
  optimisticRejected?: boolean;
  /** 发起前的已知序号水位，仅用于失败占位定位，不是本条序号或发送确认。 */
  optimisticAfterSeq?: string;
  /** 仅当前界面的发送草稿，供失败消息重新编辑，不写入 QQ 原库。 */
  composerDraft?: { body: string; locals?: LocalMediaRef[] };
  msgRandom?: string;
  setEmojiList?: SetEmojiItem[];
  ntSeqVerified?: boolean;
  /**
   * 这条消息的正文只是闪照的兜底文案（`[闪照]请使用新版手机QQ查看闪照。`）。
   *
   * 本地记录只有兜底文案时，聊天窗按需走 QQ 在线协议补回闪照元素。拉不到就继续显示文案。
   */
  flashPhotoPlaceholder?: boolean;
  actions?: MessageAction[];
  streamStatus?: 'complete' | 'streaming' | 'failed';
  createdAt: string;
  sender?: User;
};

export type InvitePreview = {
  id: string;
  inviter: User;
  expiresAt: string;
  used: boolean;
  expired: boolean;
};

export type ContactSearchResult = {
  user: User;
  relation: 'self' | 'contact' | 'none' | 'outgoing' | 'incoming';
  conversationId: string | null;
  requestId: string | null;
};

export type GroupSearchResult = {
  group: {
    id: string;
    conversationId: string;
    identityLabel: string;
    identityValue: string;
    name: string;
    avatarUrl: string | null;
    announcement: string | null;
    memberCount: number;
  };
  relation: 'member' | 'none' | 'outgoing';
  requestId: string | null;
};

export type ContactRequest = {
  id: string;
  direction: 'incoming' | 'outgoing';
  status: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'unknown';
  message: string | null;
  createdAt: string;
  respondedAt: string | null;
  user: User;
};

/** 群通知的处理状态（QQ 61003 列）。 */
export type GroupNoticeHandleState = 'none' | 'pending' | 'agreed' | 'refused';

export type GroupJoinRequest = {
  id: string;
  sequence?: string;
  /** 61003：无需处理 / 待处理 / 已同意 / 已拒绝。 */
  handleState: GroupNoticeHandleState;
  /** 这条通知在说什么（申请加入 / 退出群聊 / 被移出…）。 */
  action: string;
  /** 入群问答（"问题：… 答案：…"）等附言，无则 null。 */
  message: string | null;
  /** 风险提示等系统备注，无则 null。 */
  systemRemark: string | null;
  createdAt: string;
  respondedAt: string | null;
  group: {
    id: string;
    conversationId: string;
    identityLabel: string;
    identityValue: string;
    name: string;
    avatarUrl: string | null;
    announcement: string | null;
    memberCount: number;
  };
  user: User;
  /** 61007：处理这条通知的管理员，未处理时为 null。 */
  operator: User | null;
  isDoubt?: boolean;
};

export type MainView =
  | 'home'
  | 'messages'
  | 'contacts'
  | 'more'
  | 'collections'
  | 'guild-direct'
  | 'export'
  | 'agentlab'
  | 'cache'
  | 'tools'
  | 'qzone'
  | 'mail'
  | 'channel'
  | 'annual';
export type ContactTab = 'friends' | 'groups';
export type ContactNoticeView = 'friend' | 'group';
export type SettingsTab = 'general' | 'notifications' | 'account';

export type ConversationPreference = {
  pinned: boolean;
  muted: boolean;
  blocked: boolean;
};

export type ConversationPreferences = Record<string, ConversationPreference>;
export type ConversationDrafts = Record<string, string>;
