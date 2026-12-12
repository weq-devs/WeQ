import { Languages } from 'lucide-react';
import { useChatTimelineNavigation } from './useChatTimelineNavigation';
import { ChatTimeline } from './chatTimeline';
import {
  messageGroups,
  messageTimelineSpacing,
  selectedMessageLayout,
  unreadTimelineBoundary,
  unreadTimelineStart,
  type MessageGroupPosition,
} from './chatTimelineModel';
import type { ConversationInteraction } from '../../../../shared/conversation_interaction';
import { PICKED_BROWSER_FILE_MAX_BYTES } from '../../../../shared/browser_file_upload';
import { accountBinding, preferenceValue, usePreferenceValues } from '../../lib/clientPreferences';
import {
  searchSlashEmojis,
  type SlashEmojiFace,
  type SlashEmojiTrigger,
} from '../../lib/slashEmoji';
import { SlashEmojiMenu } from '../../components/SlashEmojiMenu';
import {
  ComposerSendButton,
  ComposerSendNotice,
  type ComposerSpeechRestriction,
} from './composerSendButton';
import {
  useContentMultiSelect,
  useRequestContentExport,
  useRequestContentAnalysis,
} from '../../state/contentSelection.shared';
import {
  conversationExportSelection,
  conversationAnalysisTarget,
  conversationSourceLabel,
} from '../../lib/conversationActions';
import { messageDetailsTarget } from '../../lib/messageDetailsTarget';
import { ConversationActionsMenu } from '../../components/ConversationActionsMenu';
import {
  GiftMallPanel,
  GroupGiftPanel,
  ArkPanel,
  RedPacketPanel,
  LocationCardPanel,
  LocationSharePanel,
} from './lazyComposerPanels';
import { ChatHeader } from '../../components/ChatHeader';
import { ConversationRenderBoundary } from '../../components/ConversationRenderBoundary';
import { OverlayScrollbar } from '../../components/OverlayScrollbar';
import { WindowedList } from '../../components/WindowedList';
import { observeConversationPaging } from '../../lib/conversationPaging';
import { isDataline } from '../../lib/deviceAvatar';
import { isDatalineUid } from '@weq/codec';
import { MessageImageProgress, MessageSelectionBar } from '../../components/MessageSelectionBar';
import { MessageHistoryClosingContext } from '../../components/MessageHistorySurface.shared';
import { useMediaSave } from '../../components/MediaSaveControls.shared';
import { useMessageMarquee } from '../../hooks/useMessageMarquee';
import { useStableCallback } from '../../hooks/useStableCallback';
import { ProfileChatShortcutContext } from '../../lib/chatNavigation';
import { messageNotificationSource } from '../../lib/notificationNavigation.shared';
import { sendTargetOf } from '../../lib/conversationIdentity';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { useMobileBack } from '../../hooks/useMobileNavigation';
import {
  isMobileClient,
  isSingleColumnLayout,
  isTouchClient,
  subscribeResponsiveLayout,
} from '../../lib/responsiveLayout';
import { revealTimelineMessage, timelineViewport } from '../../lib/timelineViewport';
import { adjacentMessageId } from '../../lib/messageKeyboardNav';
import { setInputModality } from '../../lib/inputModality';
import { IS_WEB } from '../../lib/target.shared';
import '../../styles/message-selection-toolbar.css';
import '../../styles/conversation-title.css';
import '../../styles/unified-conversation.css';
import {
  GroupProfileDialog,
  CloneMemberProfileCard,
  MessageDetails,
} from '../../components/lazyMainPanels';
import { activateProfile } from '../../lib/profileClick';
import { ConversationMessageActions } from '../../components/ConversationMessageActions';
import { QQMessageEssenceAction } from '../../components/QQMessageEssenceAction';
import { MessageTodoAction, TypingStatus } from '../../components/qq-actions/ChatActions';
import { MessageFavoriteEmojiAction } from '../../components/qq-actions/MessageFavoriteEmojiAction';
import { MessageMediaRevealAction } from '../../components/MessageMediaRevealAction';
import { messageMediaTarget, messageMediaSaveSource } from '../../lib/messageMediaTarget';
import { quickReactions, reactionItems } from '../../lib/reactionItems';
import { messageFavoriteEmojiUrl } from '../../lib/messageFavoriteEmoji';
import { ConversationDirectoryContext } from '../../lib/conversationDirectory';
import { useMultiSelection } from '../../hooks/useMultiSelection';
import { useMessageSelectionFlow } from '../../hooks/useMessageSelectionFlow';
import { useMessageBatchReview } from '../../hooks/useMessageBatchReview';
import { messageImageAvailable, useMessageImage } from '../../hooks/useMessageImage';
import { selectionGapId, parseSelectionGap, type SelectionGap } from '../../lib/messageSelection';
import { createSelectionGapIndex } from '../../lib/selectionGapIndex';
import { hasActiveModal } from '../../lib/overlayStack';
import { topSurface } from '../../lib/surfaceEscape';
import { OverlayLayer } from '../../components/OverlayLayer';
import { useWorkspaceSidecarOpen } from '../../components/WorkspacePages.shared';
import { useAtAllMention } from '../../hooks/useAtAllMention';
import { nextMentionIndex, type AtAllMentionState } from '../../lib/atAllMention';
import '../../styles/at-all-mention.css';
import {
  BarChart3,
  BrainCircuit,
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CirclePlus,
  Download,
  Eye,
  Trash2,
  RotateCcw,
  ListPlus,
  ListFilter,
  FileText,
  FolderOpen,
  UsersRound,
  Image as ImageIcon,
  Link2,
  MapPin,
  ClipboardCopy,
  MessageSquare,
  MessageSquareText,
  Mic,
  PhoneCall,
  Radio,
  Video,
  Gift,
  Zap,
  Flame,
  Share2,
  Forward,
  Copy,
  Loader2,
  Smile,
  Type,
  Sparkles,
  X,
} from 'lucide-react';
import { AiOutlineRedEnvelope } from '../../lib/reactIcons';
import { dressUrl, resourceUrl } from '../../lib/resourceUrl';
import { isSelfIdentity, selfIdentityValues } from '../../lib/selfIdentity';
import { groupMemberEditing } from '../../lib/groupMemberEditing';
import { groupPermission, recallPermission } from '@weq/service/qq-permissions';
import { canDiscardFailedMessage, isUnpositionedFailure } from '../../lib/localOutgoing';
import {
  messageBatchBlockReason,
  messageBatchLabels,
  type MessageBatchAction,
} from '../../lib/messageBatchAction';
import { MessageBatchActionDialog } from '../../components/MessageBatchActionDialog';
import { confirmMessageDeletion } from '../../components/confirmMessageDeletion';
import { deletionIdentity, hiddenDeletionLookup } from '../../lib/messageDeletion';
import { useThemeStore } from '../../state/theme';
import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { ReplyJumpContext } from '../../state/messageContext';
import { ImportantMessagesPanel } from '../../components/ImportantMessages';
import { ChatMediaGallery } from '../../components/ChatMediaGallery';
import { openMediaPreview } from '../../components/mediaPreviewStore.shared';
import { releaseObjectUrl } from '../../lib/objectUrl';
import '../../styles/composer-image-preview.css';
import '../../styles/composer-grouped-actions.css';
import { ChatBackdrop } from '../../components/ChatBackdrop';
import { useChatBackdrop } from '../../hooks/useDressSkin';
import type { GroupMemberWire } from '../../../../main/ipc/serde';
import type { GroupMemberSearchView } from '../../hooks/useGroupMemberSearch';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  CSSProperties,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  RefObject,
} from 'react';
import { loadLayoutNumber, saveLayoutNumber } from './layoutStorage';
import {
  composerClipboardFragment,
  readComposerClipboard,
  writeComposerClipboard,
} from './composerClipboard';
import {
  attachmentToken,
  clipboardFiles,
  createAttachment,
  createAttachments,
  createMediaId,
  dataTransferHasFiles,
  formatFileSize,
  isImageFile,
  isUnsupportedImageFile,
  MAX_COMPOSER_ATTACHMENTS,
  releaseAttachment,
  resolveComposerFileSendMode,
  voiceClipToken,
  type ComposerAttachment,
  type ComposerFileSendMode,
  type VoiceClip,
} from './composerMedia';
import {
  ComposerDropVeil,
  ComposerMediaStage,
  ComposerSuperEmojiStage,
} from './composerMediaStage';
import { collectFiles } from './composerMediaStage.shared';
import { VoicePanel, VoiceWorkspace, type TtsSpeechResult } from './voicePanel';
import { useVoiceMode } from './voicePanel.shared';
import { FlashComposer, type FlashSendPayload } from './flashComposer';

/**
 * 闪照载荷：一张图的本地句柄（路径优先、字节兜底）。
 *
 * 闪照不进草稿、不内联成图片 —— 它在协议上是独立的一条消息（老式图片上传 +
 * `commonElem{serviceType:3}`），所以单独交给应用层发送。
 */
export type FlashPhotoSendPayload = {
  file?: File;
  path?: string;
  bytes?: Uint8Array;
  name: string;
};

/**
 * 泡泡消息载荷：一段短视频的本地句柄及元信息。
 *
 * 泡泡在协议上是「视频 + businessType=14 + 模板名」，与闪照一样不进草稿 ——
 * 它是独立的一条消息，走「菜单 → 应用层 → IPC」这条通路。
 */
export type BubbleVideoSendPayload = {
  file?: File;
  path?: string;
  bytes?: Uint8Array;
  name: string;
  /** 视频时长（秒），收端显示时长就看它。 */
  duration?: number;
  /** 视频像素尺寸；群聊会上 wire，私聊固定发 0。 */
  width?: number;
  height?: number;
  /** 泡泡模板名；缺省用协议层的 `video_penguin_dance`。 */
  templateName?: string;
};
import { ComposerQuoteBar, type ComposerQuote } from './composerQuote';
import { useClosingContent } from '../../hooks/useClosingContent';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import {
  animateComposerQuote,
  composerQuoteToken,
  quoteBlockReason,
  quoteFromMessage,
} from './composerQuote.shared';
import type { LocationCardPayload } from './locationCardPanel';
import type { ArkContactSource, ArkLocationProvider, ArkPayload } from './arkCards';
import { GroupAdminPermissionsPopover } from '../../components/qq-actions/GroupAdminPermissionsPopover';
import { aiVoiceToken, type AiVoiceDraft } from './aiVoicePanel.shared';
import { bounceEmojiToken } from './bounceEmojiPanel.shared';
import type { BounceEmojiDraft } from './bounceEmojiPanel';
import type { RedPacketDraft } from './redPacketPanel';
import { pokeEmojiToken, randomFaceToken } from './pokeEmojiPanel.shared';
import type { PokeEmojiDraft, RandomFaceDraft } from './pokeEmojiPanel';
import { copyTextToClipboard } from './clipboard';
import {
  isLocalOutgoingMessage,
  messageLogicalKey,
  outgoingActionBlockReason,
  resolveLiveMessage,
  selectedMessagesText,
} from '../../lib/messageSelection';
import { cn } from './classNames';
import { PROJECT_GROUP_IDS } from '../../../../shared/project_groups';
import { chatHeaderTitle, isBotConversation, resolveMessageSender } from './conversationDisplay';
import { createEmojiToken, parseMessageParts, systemFaceItem } from './emojiPacks';
import type { EmojiItem } from './emojiPacks';
import {
  elementToToken,
  elementsToComposerText,
  tokenToElement,
  composerTextToElements,
} from './draftElements';
import {
  composerAssetIds,
  preserveComposerImages,
  preserveReeditImages,
  restoreComposerImages,
  removeComposerImages,
  removeUnusedComposerImages,
} from '../../lib/composerDraftMedia';
import { localKeyOf, planNeedsLocalMedia, type LocalMediaRef } from './composerSend';
import {
  canSendSingleMediaInBubble,
  composerSubmission,
  type ComposerSubmitOptions,
} from './composerSubmission';
import { prepareReeditDraft } from './composerReedit';
import { ComposerResizeHandle } from './composer';
import {
  createComposerLineBreak,
  focusComposerEnd,
  getActiveComposerMentionTrigger,
  getActiveComposerSlashTrigger,
  getActiveComposerTriggers,
  insertComposerNode,
  isComposerCaretAtStart,
  isNodeInside,
  refreshComposerImagePreviews,
  replaceComposerTextRange,
  restoreComposer,
  serializeComposer,
  composerSpeechText,
  updateComposerSpeechText,
} from './composer.shared';
import {
  isComposerActionDisabled,
  resolveComposerActionRegistry,
  type ComposerActionContext,
  type ComposerActionRegistry,
  type ComposerButtonAction,
} from './composerActions';
import { GroupInfoPanel, type GroupInfoDetail, type GroupSidebarFeature } from './groupInfoPanel';
import { GroupRosterPanel } from '../../components/groupProfile/GroupRosterPanel';
import { EmojiPanel } from './emojiPanel';
import { ComposerFontPanel } from './composerFontPanel';
import { useComposerFont } from './composerFontPanel.shared';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { loadHiddenMessageIds, saveHiddenMessageIds } from './hiddenMessages';
import { MessageRow } from './messageRow';
import { grayTipOf, messageElements } from './messageRow.shared';
import { IntentSenseProvider } from '../../components/intentSense/context';
import { useIntentSenseStatus } from '../../components/intentSense/context.shared';
import { intentTimelineTargets, messageHasIntentText } from '../../lib/intentTimeline';
import { AffinityPill } from '../../components/intentSense/AffinityPill';
import { IntentSuggestionBar } from '../../components/intentSense/IntentSuggestionBar';
import { MemeSuggestBar } from '../../components/memeSuggest/MemeSuggestBar';
import type { MemeSendItem } from '../../components/memeSuggest/types';
import { useDialog } from '../../components/Dialog.shared';
import { MessageContextMenu } from './messageContextMenu';
import { AvatarContextMenu, type AvatarContextMenuState } from './avatarContextMenu';
import { useGroupMemberUnmute } from '../../hooks/useGroupMemberUnmute';
import { useReactionFeedback } from '../../hooks/useReactionFeedback';
import { animateReactionConfirmation } from '../../components/SetEmojiReactions.shared';
import type { MessageContextMenuState, MessageDetailsSelection } from './messageContextMenu';
import { messageCardElements } from './messageContextMenu.shared';
import { isForceClick, runForceClick } from '../../lib/forceClick';
import type { MessageRecordEdited } from '../../components/MessageDetails';
import type { MessageRenderer } from './messageRenderers';
import { filterMentionMembers, mentionText } from './mentions';
import { canRepeatMessage, repeatTarget } from '../../lib/messageRepeat';
import { messageForwardTarget } from '../../lib/messageForwardTarget';
import { messageTranslationText } from '../../lib/messageTranslation';
import { MessageMenuButton } from '../../components/MessageMenuButton';
import { MessageTextResult } from '../../components/MessageTextResult';
import { mediaUrl } from '../../lib/resourceUrl';
import { exportMedia } from '../../lib/mediaExport';
import {
  messageContentClipboard,
  messageContentText,
  messageNodeClipboard,
  messageRichClipboard,
  selectedMessageClipboard,
} from '../../lib/messageClipboard';
import type { RepeatElement } from '../../lib/messageRepeat';
import { readMentionClipboard, writeMentionClipboard } from '../../lib/mentionClipboard';
import {
  originalMessageClipboard,
  readOriginalMessageClipboard,
  prepareOriginalMessageClipboard,
} from '../../lib/originalMessageClipboard';
import '../../styles/message-repeat.css';
import '../../styles/new-message-preview.css';
import '../../styles/conversation-loading.css';
import type { ConversationReadingPosition } from '../../lib/conversationReadingPosition';
import { MessageTimeDivider } from './messageTime';
import { shouldShowMessageTime } from './messageTime.shared';
import { MessageGapDivider, MessageLoadFailure } from './messageGap';
import { isSeqBetween, messageGapCount } from './messageGap.shared';
import { defaultConversationPreference } from './preferences';
import { Avatar, EmptyState } from './primitives';
import { GroupJoinEffect } from './groupJoinEffect';
import { ConversationEntryTransition } from './conversationEntryTransition';
import type {
  Conversation,
  ConversationPreference,
  GroupMember,
  Message,
  MessageAction,
  UnreadDock,
  User,
} from './types';
import { dockStopTone, unreadDockKind, type UnreadDockKind } from './unreadDock';
import { UnreadDockJumpButton, type ChatJumpStop } from './unreadDockButton';
import { displayGroupName, displayUserName } from './user';
import { OnlineStatus } from '../../components/OnlineStatus';
import { client, trpc } from '../../trpc/client';
import { useToast } from '../../components/Toast.shared';

import {
  composerHeightStorageKey,
  composerHeightDefault,
  composerHeightMin,
  composerHeightMax,
  composerPanelHeightMin,
} from './composerLayout';
const groupInfoCollapsedStorageKey = 'chat-template.layout.groupInfoCollapsed';
const composerCollapsedStorageKey = 'chat-template.layout.composerCollapsed';

/**
 * 移动布局下输入框最多长到几行 —— 超过就内部滚动，并露出「展开」按钮（见
 * `scheduleMobileComposerMeasure` / responsive.css 的 `.mobile-composer-long`）。
 * 桌面端走的是上面那套可拖拽的 `composerHeight`，与这里无关；但测量函数两种布局都会
 * 跑到，常量必须在。
 */
const mobileComposerMaxLines = 4;

type MentionMenuState = {
  query: string;
  activeIndex: number;
  members: GroupMember[];
  keyboardScroll?: { id: string; revision: number };
};

function loadGroupInfoCollapsed() {
  return localStorage.getItem(groupInfoCollapsedStorageKey) === '1';
}

function saveGroupInfoCollapsed(value: boolean) {
  localStorage.setItem(groupInfoCollapsedStorageKey, value ? '1' : '0');
}

function loadComposerCollapsed() {
  if (isMobileWebComposer()) return false;
  return localStorage.getItem(composerCollapsedStorageKey) === '1';
}

function isMobileWebComposer() {
  return isMobileComposerViewport();
}

function isGroupInfoOverlayLayout() {
  return (
    isSingleColumnLayout() || (isMobileClient() && window.matchMedia('(max-width: 1100px)').matches)
  );
}

function saveComposerCollapsed(value: boolean) {
  localStorage.setItem(composerCollapsedStorageKey, value ? '1' : '0');
}

function _hasGroupAnnouncements(conversation: Conversation) {
  return (
    conversation.type === 'group' &&
    (Boolean(conversation.group.announcement?.trim()) ||
      Boolean(conversation.group.bulletins?.length))
  );
}

function getMessageDownloadUrl(message: Message) {
  const picture = message.qqElements?.find((element) => element.type === 'pic');
  if (picture) {
    const data = picture.data ?? {};
    return mediaUrl('pic', {
      t: Date.parse(message.createdAt),
      name: String(data.fileName ?? ''),
      token: String(data.fileToken ?? ''),
      orig: String(data.originalUrl ?? ''),
      md5: String(data.md5 ?? ''),
      recv: data.subType === 1 ? 1 : 0,
    });
  }
  const markdownImage = message.body.match(/!\[[^\]\n]*\]\((https?:\/\/[^\s)]+)\)/i)?.[1];
  if (markdownImage) {
    return markdownImage;
  }

  for (const part of parseMessageParts(message.body)) {
    if (part.type === 'emoji' && part.item.large && part.item.src) {
      return part.item.src;
    }
  }

  return undefined;
}

function imageFilenameFromUrl(url: string) {
  try {
    const { pathname } = new URL(url);
    const filename = pathname.split('/').filter(Boolean).pop();
    return filename || 'chat-image';
  } catch {
    return 'chat-image';
  }
}

function pureImageUrl(message: Message) {
  const elements = (message.qqElements ?? []).filter(
    (element) => !(element.type === 'text' && !String(element.data?.textContent ?? '').trim()),
  );
  return elements.length === 1 && elements[0]?.type === 'pic'
    ? getMessageDownloadUrl(message)
    : undefined;
}

function formatUnreadJumpCount(value: number) {
  return value > 99 ? '99+' : String(value);
}

function isMobileComposerViewport() {
  return isSingleColumnLayout();
}

/**
 * 键盘抬起后还需要重扫一次 @ 触发词的按键。
 *
 * 会改内容的按键（字母 / 数字 / 退格 / 回车……）已经由 `onInput` 里的
 * `syncComposerBody` 扫过了，再扫一遍等于每个字符做两轮「光标前内容序列化 +
 * 全群成员匹配 + 可能的远端搜索」。只有**不动内容、只挪光标**的按键需要在这里补：
 * 否则光标从 `@abc` 后面移开时，mention 菜单会停在原位。
 */
const MENTION_RESCAN_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/** 禁言时长（秒）→ 中文档位名，用于 toast 回显。 */
const MUTE_DURATION_LABELS: Record<number, string> = {
  [10 * 60]: '10 分钟',
  [60 * 60]: '1 小时',
  [12 * 60 * 60]: '12 小时',
  [24 * 60 * 60]: '1 天',
};

function formatMuteDuration(seconds: number): string {
  return MUTE_DURATION_LABELS[seconds] ?? `${Math.round(seconds / 60)} 分钟`;
}

export type ChatPaneProps = {
  composerVisible?: boolean;
  composerTools?: React.ReactNode;
  composerParameters?: React.ReactNode;
  composerToolbar?: React.ReactNode;
  composerAttachments?: React.ReactNode;
  hasExternalAttachments?: boolean;
  timelineNotice?: React.ReactNode;
  emptyTimeline?: React.ReactNode;
  onLoadOlder?: (element: HTMLElement) => void | Promise<void>;
  onLoadNewer?: (element: HTMLElement) => void | Promise<void>;
  onTimelineElement?: (element: HTMLDivElement | null) => void;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onOpenSourceProfile?: () => void;
  loadError?: string;
  pagingLoadError?: 'older' | 'newer';
  /** 数据源适配扩展入口，不替换聊天页面、输入区或消息列表。 */
  headerActions?: React.ReactNode;
  peerTyping?: string;
  settingsLabel?: string;
  jumpRequest?: { messageId: string; revision: number };
  sendBlockedReason?: string;
  readOnly?: boolean;
  user: User;
  conversation: Conversation | undefined;
  messages: Message[];
  groupConsecutiveMessages?: boolean;
  composerActions?: Partial<ComposerActionRegistry>;
  messageRenderers?: MessageRenderer[];
  loading: boolean;
  loadingNewer?: boolean;
  locatingMessage?: boolean;
  initialReadingPosition?: ConversationReadingPosition;
  /** 是否为最新窗口；历史分页不触发新消息提示，分离窗口改由实时会话水位驱动。 */
  atLatest?: boolean;
  latestMessageSeq?: string;
  onPreviewLatest?: (conversation: Conversation) => void;
  onJumpToLatest?: () => Promise<boolean>;
  onJumpToReadingPosition?: () => Promise<boolean>;
  onDismissReadingJump?: () => void;
  chatJumpLayout?: 'separate' | 'combined';
  readThroughViewport?: boolean;
  confirmedReadSeq?: string;
  onReadCurrentConversation?: (
    conversation: Conversation,
    visibleSeqs?: string[],
    throughSeq?: string,
  ) => void;
  onSeeReplies?: (group: string, sequences: string[]) => Promise<boolean>;
  pendingInteractions?: readonly ConversationInteraction[];
  onSeeInteractions?: (ids: string[], bannerOnly?: boolean) => void;
  preference: ConversationPreference | undefined;
  onLoadMoreGroupMembers?: () => void;
  onGroupMemberDemand?: (group: string, active: boolean) => void;
  onAddGroupMember?: () => void;
  groupMembersLoading?: boolean;
  groupMembersError?: string | null;
  groupMemberSearch?: GroupMemberSearchView | null;
  onGroupMemberSearchChange?: (keyword: string) => void;
  mapGroupRosterMember?: (row: GroupMemberWire) => GroupMember;
  /** 群详情（群资料）拉取中，群资料区显示 skeleton。 */
  profileLoading?: boolean;
  /** 当前账号是否有可用于发消息的、在线且允许注入的 QQ 实例。 */
  sendAvailable?: boolean;
  /**
   * 发一条消息。`body` 是输入框序列化正文（含各类 token）；`locals` 是正文里那些
   * 图片 / 视频 / 语音 / 文件的**本地句柄**（路径优先 / 字节兜底），应用层据此补上
   * 媒体本体再走 IPC。
   */
  onSend: (body: string, locals?: LocalMediaRef[], onAccepted?: () => void) => Promise<void>;
  /**
   * 输入联想梗图：点击一张直接发送（不经过输入框）。
   *
   * 与 `onSend` 分开是因为它不走 composer 的 `LocalMediaRef` 管线 —— 梗图只有
   * CDN 直链和宽高，由主进程按 URL 直接发一条动画表情。
   */
  onSendMeme?: (conversation: Conversation, item: MemeSendItem) => Promise<void>;
  onRepeatMessage?: (message: Message, conversation: Conversation) => Promise<void>;
  onResolveMentions?: (
    elements: RepeatElement[],
    conversation: Conversation,
  ) => Promise<RepeatElement[]>;
  onSearchMentionMembers?: (query: string, conversation: Conversation) => Promise<GroupMember[]>;
  /**
   * 应用层根据会话打开通话窗或群成员邀请界面。
   */
  onStartCall?: (
    conversation: Extract<Conversation, { type: 'direct' | 'group' }>,
    media: 'audio' | 'video',
  ) => Promise<void>;
  /**
   * Ark 卡片面板「发送」—— 面板只收输入、不知道发到哪，所以把**当前会话**一起交回
   * 应用层，由它补 peerType / targetId 再走 IPC。
   * 抛出即失败：面板会显示原因并保留已填内容。
   */
  onSendArk?: (conversation: Conversation, payload: ArkPayload) => Promise<unknown>;
  /**
   * 闪传文件框「发送」—— 面板收齐文件 + 封面后交回应用层，由它补 peerType / targetId
   * 再走 IPC（与 onSendArk 同）。抛出即失败：面板保留已选文件并显示原因。
   */
  onSendFlash?: (conversation: Conversation, payload: FlashSendPayload) => Promise<void>;
  /**
   * 闪照「选图即发」—— 与 onSendFlash 同形，只是载荷是一张图的原始字节 + 文件名。
   * 抛出即失败：错误由调用方 toast 出来。
   */
  onSendFlashPhoto?: (conversation: Conversation, payload: FlashPhotoSendPayload) => Promise<void>;
  /**
   * 泡泡消息「选视频即发」—— 与 onSendFlashPhoto 同形，载荷换成一段短视频。
   * 抛出即失败：错误由调用方 toast 出来。
   */
  onSendBubbleVideo?: (
    conversation: Conversation,
    payload: BubbleVideoSendPayload,
  ) => Promise<void>;
  /**
   * 红包面板「发红包」—— 面板只收「类型 / 金额 / 个数 / 祝福语（口令）」，发送目标
   * （私聊对方 / 群号）由应用层补，所以把**当前会话**一起交回（与 onSendArk 同）。
   * 抛出即失败：面板会显示原因并保留已填内容。
   */
  onSendRedPacket?: (conversation: Conversation, draft: RedPacketDraft) => Promise<void>;
  /** 位置卡片（位置菜单 →「发送位置」）要用的地点搜索 / 逆地址解析；不传则只有地图 + 手填。 */
  arkLocation?: ArkLocationProvider;
  /** 推荐好友 / 群 的候选列表（应用层注入；不传就只能手填号码）。 */
  arkContacts?: ArkContactSource;
  /** 「报名」那栏的默认目标群号（在群聊里打开时预填当前群号）。 */
  defaultSignupGroupCode?: string;
  onMessageAction?: (message: Message, action: MessageAction) => Promise<void>;
  draft: string;
  draftScope?: string;
  onDraftChange: (conversationId: string, value: string) => void;
  onDraftClear: (conversationId: string) => void;
  onSentSpeechDraft?: (conversationId: string, text: string) => void;
  onBack: () => void;
  onMessageRecordEdited?: MessageRecordEdited;
  onDeleteMessage?: (
    message: Message,
    conversation: Conversation,
    hidden?: boolean,
  ) => void | Promise<void>;
  /**
   * 「可能未送达」（回执 seq=0）占位的移除。这类占位没有可信序号、只能挂在时间线
   * 末尾，气泡状态条旁给一枚一次点击的「移除」按钮（不影响对方是否收到）。
   */
  onDismissUnsentMessage?: (message: Message) => void;
  onStartOutgoingMessage?: (message: Message) => void;
  onOpenGroupAlbums?: (conversation: Extract<Conversation, { type: 'group' }>) => void;
  onOpenGroupFiles?: (conversation: Extract<Conversation, { type: 'group' }>) => void;
  onOpenGroupAnnouncements?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    anchor: HTMLElement,
  ) => void;
  groupTodos?: React.ReactNode;
  groupSidebarFeature?: GroupSidebarFeature;
  onOpenGroupSign?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    anchor: HTMLElement,
  ) => void;
  onOpenGroupEssence?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    anchor: HTMLElement,
  ) => void;
  /** 群资料面板「群资料」入口：卡片本体在应用层（components/groupProfile/GroupProfileSurface）。 */
  onOpenGroupInfoDetail?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    detail: GroupInfoDetail,
  ) => void;
  /** 群管理「修改群昵称」：应用层开弹窗（与群公告 / 群精华同层）。 */
  onRenameGroupMember?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    sender: User,
    targetUid: string,
  ) => void;
  /** 群主编辑成员头衔，应用层复用现有编辑器。 */
  onChangeGroupMemberTitle?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    sender: User,
    targetUid: string,
  ) => void;
  /** 群管理「踢出群聊」：应用层开二次确认。 */
  onKickGroupMember?: (
    conversation: Extract<Conversation, { type: 'group' }>,
    sender: User,
    targetUid: string,
  ) => void;
  /** 顶栏设置按钮：群聊 / 私聊各自的会话设置（防撤回 + 群提醒词）。 */
  onOpenConversationSettings?: (
    conversation: Extract<Conversation, { type: 'group' | 'direct' }>,
    anchor?: HTMLElement,
  ) => void;
  onOpenGroupBug?: (conversation: Extract<Conversation, { type: 'group' }>) => void;
  /**
   * 群资料面板「已退群」入口：把信号交给应用层，由它拉本地 group_member3 并弹出灯箱
   * （与群公告 / 群精华同层，见 components/GroupLeftMembersDialog）。不传则入口不渲染。
   */
  onOpenGroupLeftMembers?: (conversation: Extract<Conversation, { type: 'group' }>) => void;
  /** QQ 在线状态 —— 决定「反馈 bug」图标亮/灰。 */
  groupBugOnline?: boolean;
  onOpenGroupMember?: (member: User, anchor: { x: number; y: number }) => void;
  onAddMessage?: (conversation: Conversation) => void;
  onViewDeleted?: (conversation: Conversation) => void;
  onViewRecalled?: (conversation: Conversation) => void;
  messageRecords?: React.ReactNode;
  onCloseMessageRecords?: () => void;
  /** 顶栏「搜索聊天记录」按钮：在当前会话内搜索并跳转。 */
  onSearchChatRecords?: (conversation: Conversation, quote?: (message: Message) => void) => void;
  searchQuote?: Message;
  onSearchQuoteHandled?: (message: Message) => void;
  onOpenRoamingBackfill?: (conversation: Conversation) => void;
  /** 缺失消息占位条点击：携带占位条两侧消息的 seq（开区间即缺失窗口）。 */
  onOpenGapMessages?: (
    gap: {
      conversation: Conversation;
      previousSeq: string;
      currentSeq: string;
      count: number;
    },
    automatic?: boolean,
  ) => void | Promise<void>;
  onLoadSelectionMessages?: import('../../lib/messageSelection').LoadSelectionMessages;
  /** msgIds WeQ deleted in this conversation — rendered in place under a translucent overlay. */
  deletedIds?: Set<string>;
  hiddenDeletedIds?: Set<string>;
  /** Restore one WeQ-deleted message (the overlay's hover button). */
  onRestoreMessage?: (msgId: string) => Promise<void>;
  /** 多选「合并转发」：把选中的消息交给应用层开合并转发灯箱。 */
  onMergeForward?: (messages: Message[], conversation: Conversation) => Promise<boolean>;
  onAddToComposition?: (messages: Message[], conversation?: Conversation) => void;
  onForwardMessages?: (messages: Message[], conversation: Conversation) => void;
  /**
   * 打开会话时从 msg_unread_info_table 读进内存的未读/高亮快照。上层在「读一次
   * 未读 → 标记已读」之后交下来，本组件据此在右上角逐个引导跳转。
   */
  unreadDock?: UnreadDock | null;
  /** 进入会话时已有的未读序号范围。 */
  unreadDividerRange?: { firstSeq: string; lastSeq: string };
  unreadDockEntryPending?: boolean;
  unreadDockViewportActive?: boolean;
  onConsumeUnreadDock?: (seqs: string[], kind?: UnreadDockKind) => void;
  /**
   * 最近一次跳转落空的目标 seq（被撤回 / 删除 / 未同步）。非 null 时，若它恰好
   * 落在相邻两行之间的「单条缺口」上（seq 差为 1，默认缺口条不渲染），就在那里
   * 补一条可点击拉取的缺口条。
   */
  missingJumpSeq?: string | null;
  /**
   * 本次已经确认「服务端那段 seq 本来就没有可渲染消息」的缺口 id（`gap:前:后`）。
   *
   * 缺口条是按相邻 seq 差算的，服务端返回空槽位时它会一直挂着。宿主把这些缺口
   * 记下来传进来，这里就不再渲染对应提示条；刷新 / 重开会话后重新判断。
   */
  resolvedGapIds?: ReadonlySet<string>;
};

export function ChatPane(props: ChatPaneProps) {
  const voice = useVoiceMode();
  const content = <ChatPaneContent {...props} />;
  return (
    <ConversationRenderBoundary
      resetKey={JSON.stringify([props.user.id, props.conversation?.type, props.conversation?.id])}
      onBack={props.onBack}
    >
      {voice ? content : <VoiceWorkspace>{content}</VoiceWorkspace>}
    </ConversationRenderBoundary>
  );
}

function ChatPaneContent({
  user,
  conversation,
  messages,
  groupConsecutiveMessages = false,
  composerActions,
  messageRenderers,
  loading,
  loadingNewer = false,
  locatingMessage,
  initialReadingPosition,
  atLatest = true,
  latestMessageSeq,
  onPreviewLatest,
  onJumpToLatest,
  onJumpToReadingPosition,
  onDismissReadingJump,
  chatJumpLayout,
  readThroughViewport,
  confirmedReadSeq,
  onReadCurrentConversation,
  onSeeReplies,
  pendingInteractions,
  onSeeInteractions,
  preference,
  onLoadMoreGroupMembers,
  onGroupMemberDemand,
  onAddGroupMember,
  groupMembersLoading,
  groupMembersError,
  groupMemberSearch,
  onGroupMemberSearchChange,
  mapGroupRosterMember,
  profileLoading,
  sendAvailable = true,
  onSend,
  onSendMeme,
  onRepeatMessage,
  onResolveMentions,
  onSearchMentionMembers,
  onStartCall,
  onSendArk,
  onSendFlash,
  onSendFlashPhoto,
  onSendBubbleVideo,
  onSendRedPacket,
  arkLocation,
  arkContacts,
  defaultSignupGroupCode,
  onMessageAction,
  draft,
  draftScope,
  onDraftChange,
  onDraftClear,
  onSentSpeechDraft,
  onBack,
  onMessageRecordEdited,
  onDeleteMessage,
  onDismissUnsentMessage,
  onStartOutgoingMessage,
  onOpenGroupAlbums,
  onOpenGroupFiles,
  onOpenGroupAnnouncements,
  groupTodos,
  groupSidebarFeature,
  onOpenGroupSign,
  onOpenGroupEssence,
  onOpenGroupInfoDetail,
  onRenameGroupMember,
  onChangeGroupMemberTitle,
  onKickGroupMember,
  onOpenConversationSettings,
  onOpenGroupBug,
  onOpenGroupLeftMembers,
  groupBugOnline,
  onOpenGroupMember,
  onAddMessage,
  onViewDeleted,
  onViewRecalled,
  messageRecords,
  onCloseMessageRecords,
  onOpenGapMessages,
  onLoadSelectionMessages,
  onSearchChatRecords,
  searchQuote,
  onSearchQuoteHandled,
  onOpenRoamingBackfill,
  deletedIds,
  hiddenDeletedIds,
  onRestoreMessage,
  onMergeForward,
  onAddToComposition,
  onForwardMessages,
  unreadDock,
  unreadDividerRange,
  unreadDockEntryPending,
  unreadDockViewportActive,
  onConsumeUnreadDock,
  missingJumpSeq,
  resolvedGapIds,
  headerActions,
  peerTyping,
  settingsLabel = '会话设置',
  jumpRequest,
  sendBlockedReason,
  readOnly = false,
  loadError,
  pagingLoadError,
  composerVisible = true,
  composerTools,
  composerParameters,
  composerToolbar,
  composerAttachments,
  hasExternalAttachments = false,
  timelineNotice,
  emptyTimeline,
  onLoadOlder,
  onLoadNewer,
  onTimelineElement,
  hasOlder = false,
  loadingOlder = false,
  onOpenSourceProfile,
}: ChatPaneProps) {
  const sourceLabel = conversationSourceLabel(conversation);
  const restrictedSource = Boolean(sourceLabel);
  const dataLine = Boolean(
    conversation?.type === 'direct' &&
      ((conversation.chatType !== undefined && isDataline(conversation.chatType)) ||
        isDatalineUid(conversation.id)),
  );
  const exportSelection = conversationExportSelection(conversation);
  const qqUnavailable = restrictedSource ? `${sourceLabel}暂不支持此 QQ 功能` : undefined;
  const selectionUnavailable = restrictedSource ? `${sourceLabel}暂不支持此功能` : undefined;
  // 空态占位图按深浅色切换(im_1.png / im_2.jpg),订阅主题以即时跟随。
  const theme = useThemeStore((s) => s.resolved);
  const mediaSave = useMediaSave();
  // 复用 replyJump 的跳转能力（含翻页/重建窗口），供群精华消息跳转使用。
  const parentJumpToSeq = useContext(ReplyJumpContext);
  const backdrop = useChatBackdrop(
    conversation && !restrictedSource && !dataLine
      ? conversation.type === 'group'
        ? { kind: 'group', conv: conversation.group.identityValue }
        : conversation.type === 'direct'
          ? { kind: 'c2c', conv: conversation.otherUser.id }
          : undefined
      : undefined,
  );
  const tabActive = useTabActive();
  // 按 key 细粒度订阅偏好：其它偏好写入或账号状态同步不再重渲染整个聊天面板。
  const {
    autoFetchMissingMessages: autoFetchMissing,
    showUnreadDivider,
    swipeToQuote,
    slashEmojiEnabled,
    memeSuggestEnabled,
  } = usePreferenceValues([
    'autoFetchMissingMessages',
    'showUnreadDivider',
    'swipeToQuote',
    'slashEmojiEnabled',
    'memeSuggestEnabled',
  ]);
  const autoFetchGaps = tabActive && autoFetchMissing;
  const [readingJump, setReadingJump] = useState<{
    run: NonNullable<ChatPaneProps['onJumpToReadingPosition']>;
    done: boolean;
  }>();
  const directory = useContext(ConversationDirectoryContext);
  // 编辑器维护可见正文。只有发送可用性、草稿素材和打开的语音面板需要 React 状态。
  const bodyRef = useRef('');
  // 正文订阅（联想表情条用）：逐键只推给订阅者，不在 chatPane 里 setState。
  const composerTextListeners = useRef(new Set<(text: string) => void>());
  const subscribeComposerText = useCallback((listener: (text: string) => void) => {
    composerTextListeners.current.add(listener);
    listener(bodyRef.current);
    return () => {
      composerTextListeners.current.delete(listener);
    };
  }, []);
  const [hasComposerBody, setHasComposerBody] = useState(false);
  const [draftMediaFingerprint, setDraftMediaFingerprint] = useState('[]');
  const [restoringDraftMedia, setRestoringDraftMedia] = useState(false);
  const draftMediaRestore = useRef(0);
  const composerEdited = useRef(false);
  const draftIdentity = useRef('');
  const composerExtensionsRef = useRef<HTMLDivElement | null>(null);
  const [composerExtensionsHeight, setComposerExtensionsHeight] = useState(0);
  const [composerPaneHeight, setComposerPaneHeight] = useState(0);
  const [sending, setSending] = useState(false);
  const composerSendRef = useRef<{ conversationId: string } | null>(null);
  const composerTabActive = useRef(tabActive);
  composerTabActive.current = tabActive;
  const [repeating, setRepeating] = useState(false);
  const repeatBusy = useRef(false);
  const mentionConversation = useRef(conversation?.id);
  mentionConversation.current = conversation?.id;
  const mentionRequest = useRef(0);
  useEffect(() => {
    setMentionMenu((current) =>
      current && !current.query
        ? { ...current, members: filterMentionMembers(conversation, '', user.id) }
        : current,
    );
  }, [conversation, user.id]);
  const [composerHeight, setComposerHeight] = useState(() =>
    loadLayoutNumber(
      composerHeightStorageKey,
      composerHeightDefault,
      composerHeightMin,
      composerHeightMax,
    ),
  );
  const [groupInfoCollapsed, setGroupInfoCollapsed] = useState(loadGroupInfoCollapsed);
  const [groupInfoMotionId, setGroupInfoMotionId] = useState<string>();
  const [mobileGroupInfoOpen, setMobileGroupInfoOpen] = useState(false);
  const groupInfoOverlay = useSyncExternalStore(
    subscribeResponsiveLayout,
    isGroupInfoOverlayLayout,
    () => false,
  );
  const mobileGroupInfoVisible = groupInfoOverlay && mobileGroupInfoOpen;
  const groupInfoVisible = groupInfoOverlay ? mobileGroupInfoVisible : !groupInfoCollapsed;
  const groupInfoPresent = useClosingContent(
    groupInfoVisible ? true : null,
    `${conversation?.id}:${groupInfoOverlay}`,
  );
  const [importantMessagesOpen, setImportantMessagesOpen] = useState(false);
  const importantDockRef = useRef<HTMLDivElement>(null);
  const [importantMessagesVisited, setImportantMessagesVisited] = useState<string | null>(null);
  const importantMessagesActive =
    tabActive && importantMessagesOpen && importantMessagesVisited === conversation?.id;
  const messageHistoryActive = tabActive && (importantMessagesActive || Boolean(messageRecords));
  useEffect(() => {
    setImportantMessagesOpen(false);
    setImportantMessagesVisited(null);
  }, [conversation?.id]);
  useEffect(() => {
    if (!tabActive) {
      setImportantMessagesOpen(false);
      onCloseMessageRecords?.();
    }
  }, [tabActive, onCloseMessageRecords]);
  const groupInfoTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setMobileGroupInfoOpen(false), [conversation?.id, tabActive, groupInfoOverlay]);
  /**
   * 关闭浮层并把焦点还给打开它的按钮。布局切换导致的自动关闭不走这里 ——
   * 那时用户并没有在操作这个浮层，抢焦点只会打断别的输入。
   */
  const closeMobileGroupInfo = useCallback(() => {
    setMobileGroupInfoOpen(false);
    window.requestAnimationFrame(() => groupInfoTriggerRef.current?.focus());
  }, []);
  // 空间不足时群资料是浮在聊天区上的最上层，系统返回必须先关掉它，
  // 否则 Android 的返回会穿过聊天页直接结束应用。
  useMobileBack(
    mobileGroupInfoVisible,
    closeMobileGroupInfo,
    20,
    () =>
      groupInfoTriggerRef.current
        ?.closest('.chat-pane')
        ?.querySelector<HTMLElement>('.group-info-panel') ?? null,
  );
  const sidecarOpen = useWorkspaceSidecarOpen();
  // 桌面沿用收纳偏好；手机输入区常驻，但进入会话不自动聚焦。
  const [composerCollapsed, setComposerCollapsed] = useState(loadComposerCollapsed);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [fontOpen, setFontOpen] = useState(false);
  const composerFontAvailable = Boolean(
    conversation?.type === 'group' && composerVisible && !restrictedSource,
  );
  const composerFont = useComposerFont(composerFontAvailable && tabActive, fontOpen);
  const canInsertCustomEmoji = conversation?.type === 'group' || conversation?.type === 'direct';
  const [composerMenu, setComposerMenu] = useState<{
    kind: 'file';
    x: number;
    y: number;
  } | null>(null);
  const [sendButtonMenu, setSendButtonMenu] = useState<{ x: number; y: number } | null>(null);
  const [singleMediaBubbleable, setSingleMediaBubbleable] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const { returnId, setReturnId, takeTranscriptDraft } = useVoiceMode()!;
  const conversationId = conversation?.id ?? null;
  const [voiceComposer, setVoiceComposer] = useState<{
    conversationId: string;
    text: string;
  } | null>(null);
  const voiceOpen = voiceComposer !== null && voiceComposer.conversationId === conversationId;
  const openVoiceComposer = useCallback((id: string) => {
    setVoiceComposer({ conversationId: id, text: composerSpeechText(bodyRef.current) });
  }, []);
  const updateComposerSnapshot = useCallback((value: string) => {
    bodyRef.current = value;
    for (const listener of composerTextListeners.current) listener(value);
    const assetIds = composerAssetIds(value);
    setHasComposerBody(value.length > 0);
    setSingleMediaBubbleable(canSendSingleMediaInBubble({ body: value }));
    setDraftMediaFingerprint(JSON.stringify([...assetIds].sort()));
    setVoiceComposer((current) => {
      if (!current) return current;
      const text = composerSpeechText(value);
      return text === current.text ? current : { ...current, text };
    });
    return assetIds.size > 0;
  }, []);
  // 「链接卡片」面板：填标题 / 描述 / 图标 / 跳转链接，summary 固定 [分享]。
  const [arkOpen, setArkOpen] = useState(false);
  // 「闪传」文件框：拖文件 / 选文件夹 → 灯箱确认封面 → 走 fileset 发送。
  // 它内联占掉输入框正文那一行（需求就是「输入框变成文件框」），所以与其余面板互斥。
  const [flashOpen, setFlashOpen] = useState(false);
  // 「红包」面板：群聊三档（普通 / 拼手气 / 口令），私聊两档（普通 / 拼手气）；
  // 下单出码后由应用层弹二维码灯箱。
  const [redPacketOpen, setRedPacketOpen] = useState(false);
  // 「红包 / 礼物」菜单：点红包按钮先出两项（与通话按钮同一套菜单）。
  const [redPacketMenu, setRedPacketMenu] = useState<{ x: number; y: number } | null>(null);
  // 「礼物」面板：私聊是礼物商城（可赠送），群聊是只读的群礼物面板。
  const [giftOpen, setGiftOpen] = useState(false);
  // 「位置」菜单：点工具栏那个位置按钮弹出的两项 —— 发送位置 / 共享位置。
  const [locationMenu, setLocationMenu] = useState<{ x: number; y: number } | null>(null);
  // 「发送位置」面板：搜 / 点地图 / 填地址，发一张静态位置卡片。
  const [locationCardOpen, setLocationCardOpen] = useState(false);
  // 「位置共享」面板：发起 / 心跳上报 / 看所有人在地图上的位置。房间靠上报续命，
  // 停上报约 60 秒后服务端自动结束 —— 没有单独的退出命令。
  const [locationShareOpen, setLocationShareOpen] = useState(false);

  // 闪传文件框占着输入框正文那一行：别的面板一打开就把它收起来，避免两套东西打架。
  useEffect(() => {
    if (emojiOpen || fontOpen || toolsOpen || arkOpen || redPacketOpen) {
      setFlashOpen(false);
    }
  }, [emojiOpen, fontOpen, toolsOpen, arkOpen, redPacketOpen]);
  // 图片内联进正文；文件和视频在托盘中排队，提交时各自交给现有发送队列。
  const [mediaAttachments, setMediaAttachments] = useState<ComposerAttachment[]>([]);
  const [preparingMedia, setPreparingMedia] = useState(false);
  const mediaPreparationRef = useRef(Promise.resolve());
  const [pendingSuperEmoji, setPendingSuperEmoji] = useState<EmojiItem | null>(null);
  // 右键「引用」挂上的待发送引用：显示在输入框上方，与「只能单独发」的卡片互斥。
  const [pendingQuote, setPendingQuote] = useState<ComposerQuote | null>(null);
  const composerQuoteBarRef = useRef<HTMLDivElement>(null);
  const pendingQuoteRef = useRef(pendingQuote);
  pendingQuoteRef.current = pendingQuote;
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [composerSendNotice, setComposerSendNotice] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!composerSendNotice) return;
    const timer = setTimeout(() => setComposerSendNotice(null), 2400);
    return () => clearTimeout(timer);
  }, [composerSendNotice]);
  const [dropActive, setDropActive] = useState(false);
  const emojiUtils = trpc.useUtils();
  const recordRecentEmoji = trpc.account.emojiPanel.recordRecent.useMutation({
    // 选完面板即关闭，仍刷新目录的「最近使用」，供下次打开使用。
    onSuccess: () =>
      Promise.all([
        emojiUtils.account.emojiPanel.catalog.invalidate(undefined, { refetchType: 'all' }),
        emojiUtils.account.emojiPanel.shortcuts.invalidate(),
      ]),
  });
  // 轻互动：戳一戳（0xED3_1）与群消息贴表情（0x9082）。都需要在线且已注入的 QQ。
  const sendPoke = trpc.account.sendPoke.useMutation();
  const setMessageReaction = trpc.account.setMessageReaction.useMutation({
    onSuccess: (_result, input) => {
      // 点击跟贴会卸载名单，inactive 缓存也要刷新；只更新本条消息的目标表情。
      void emojiUtils.account.messageReactionUsers
        .invalidate(
          { groupId: String(input.groupId), sequence: input.sequence, emojiId: input.code },
          { refetchType: 'all' },
        )
        .catch((error: unknown) => console.error('[reaction] refresh likers failed', error));
    },
  });
  const reactionRequestPending = useRef(false);
  const [pendingActions, setPendingActions] = useState<Record<string, string>>({});
  const actionContext = useRef(conversation?.id);
  actionContext.current = conversation?.id;
  useEffect(() => setPendingActions({}), [conversation?.id]);
  function beginInlineAction(id: string, label: string) {
    const context = conversation?.id;
    setPendingActions((current) => ({ ...current, [id]: label }));
    return () => {
      if (actionContext.current === context)
        setPendingActions((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
    };
  }
  // 会话治理：撤回 + 群管理（改群名片 / 踢人 / 禁言 / 设撤管理员）。同戳一戳一样需要
  // 在线且已注入的 QQ；一律不做乐观渲染，成功与否只看 toast。
  const recallMessage = trpc.account.recallMessage.useMutation();
  const muteGroupMember = trpc.account.muteGroupMember.useMutation();
  const setGroupAdmin = trpc.account.setGroupAdmin.useMutation();
  const adminActionPending = useRef(false);
  // 「随机表情」（骰子 / 包剪锤 / 活动表情）目录：打开表情面板时才拉 —— 来源是
  // 本机资源目录，不内置 faceId 白名单。结果片段变了（QQ 更新）刷新即得。
  const randomFacesQuery = trpc.account.sysEmoji.randomFaces.useQuery(undefined, {
    enabled: emojiOpen && !restrictedSource,
    staleTime: 5 * 60_000,
  });
  // 口令候选池：只在红包面板打开、且 QQ 在线时拉一次。
  const redbagPasswordsQuery = trpc.account.redbagPasswords.useQuery(undefined, {
    enabled: redPacketOpen && sendAvailable && !restrictedSource,
    staleTime: 5 * 60_000,
  });
  const pushToast = useToast((state) => state.push);
  // 没配 TTS 服务商时，文字转语音显示未配置状态。
  const mediaSettings = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const ttsProviders = mediaSettings.data?.voiceTranscribe?.ttsProviders ?? [];
  const synthesizeSpeechMutation = trpc.bootstrap.synthesizeSpeech.useMutation();

  /**
   * 输入框「文字转语音」：把文字交给**设置里配好的 TTS 服务商**合成，返回 base64 音频。
   *
   * 之前那一版用本机 `speechSynthesis` 只能出声、拿不到字节，所以「合成并发送」发出去的
   * 是一条空语音 —— 现在合成真的发生在服务商那侧，字节回到渲染层当普通音频发送。
   */
  async function synthesizeSpeech(request: {
    text: string;
    providerId?: string;
    voice?: string;
  }): Promise<TtsSpeechResult> {
    const result = await synthesizeSpeechMutation.mutateAsync(request);
    return {
      providerName: result.providerName,
      format: result.format,
      audioBase64: result.audioBase64,
    };
  }
  const [contextMenu, setContextMenu] = useState<MessageContextMenuState | null>(null);
  const activeContextMenu = useMemo(() => {
    if (!contextMenu) return null;
    const live = resolveLiveMessage(messages, contextMenu.message, conversation?.type === 'direct');
    return live && live !== contextMenu.message ? { ...contextMenu, message: live } : contextMenu;
  }, [contextMenu, messages, conversation?.type]);
  // 右键头像 → 「@他 / 戳一戳」轻互动菜单。
  const [adminEditor, setAdminEditor] = useState<{
    groupId: number;
    uid: string;
    name: string;
    anchor: HTMLElement | null;
  } | null>(null);
  const [avatarMenu, setAvatarMenu] = useState<AvatarContextMenuState | null>(null);
  const unmuteMember =
    avatarMenu && conversation?.type === 'group'
      ? conversation.members.find((member) =>
          selfIdentityValues(member).some((identity) =>
            selfIdentityValues(avatarMenu.sender).includes(identity),
          ),
        )
      : undefined;
  const unmuteAction = useGroupMemberUnmute({
    groupCode:
      avatarMenu && conversation?.type === 'group' && !conversation.generated
        ? conversation.group.identityValue
        : '',
    uid: avatarMenu ? (groupTargetUid(avatarMenu.sender) ?? '') : '',
    name: avatarMenu ? displayUserName(avatarMenu.sender) : '',
    role: unmuteMember?.role,
    muteUntil: unmuteMember?.muteUntil,
  });
  /** 通话按钮的选择菜单（语音 / 视频）。锚点是被点的那个按钮。 */
  const [callMenu, setCallMenu] = useState<{ x: number; y: number } | null>(null);
  const callButtonRef = useRef<HTMLButtonElement | null>(null);
  // 多选：右键进入，输入框让位给批量操作；选择数不设上限。
  const selection = useContentMultiSelect({
    ...(exportSelection?.owner ?? {
      kind: 'messages',
      container: `${conversation?.type ?? 'none'}:${conversation?.id ?? ''}`,
    }),
  });
  const {
    selectionMode,
    setSelectionMode,
    selectedIds,
    setSelectedIds,
    anchorRef: selectionAnchor,
  } = selection;
  const recallAccount = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled:
      (conversation?.type === 'group' ||
        selectionMode ||
        Boolean(contextMenu) ||
        arkOpen ||
        (tabActive && slashEmojiEnabled)) &&
      !restrictedSource,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const recallBinding =
    recallAccount.data?.uin === user.identityValue && recallAccount.data?.configId
      ? {
          expectedAccountUin: recallAccount.data.uin,
          expectedAccountConfigId: recallAccount.data.configId,
        }
      : null;
  const joinEffectBinding = accountBinding() ?? recallBinding;
  const joinEffectGroup =
    conversation?.type === 'group' &&
    /^[1-9]\d{0,19}$/.test(conversation.group.identityValue) &&
    tabActive &&
    !restrictedSource &&
    joinEffectBinding?.expectedAccountUin === user.identityValue
      ? conversation.group.identityValue
      : null;
  const [translation, setTranslation] = useState<{
    scope: string;
    id: string;
    value: string | null;
    error?: boolean;
  } | null>(null);
  const translationScope = JSON.stringify([recallBinding, conversation?.id]);
  const translationText =
    activeContextMenu &&
    !restrictedSource &&
    sendAvailable &&
    recallBinding &&
    !grayTipOf(activeContextMenu.message) &&
    !isLocalOutgoingMessage(activeContextMenu.message)
      ? messageTranslationText(activeContextMenu.message)
      : null;
  async function translateMessage(message: Message, text: string) {
    if (!recallBinding) return;
    setContextMenu(null);
    const pending = { scope: translationScope, id: message.id, value: null };
    setTranslation(pending);
    try {
      const value = await client.account.qqActions.translateEnglish.mutate({
        ...recallBinding,
        text,
      });
      setTranslation((current) => (current === pending ? { ...pending, value } : current));
    } catch (error) {
      setTranslation((current) =>
        current === pending
          ? {
              ...pending,
              value: error instanceof Error ? error.message : 'QQ 翻译失败',
              error: true,
            }
          : current,
      );
    }
  }
  const groupOperations = trpc.account.qqActions.groupPermissions.useQuery(
    { ...recallBinding!, groupId: Number(conversation?.id) || 0 },
    {
      enabled:
        conversation?.type === 'group' && Boolean(recallBinding) && sendAvailable && tabActive,
      staleTime: 15_000,
      refetchInterval: tabActive ? 15_000 : false,
      retry: false,
    },
  );
  const [permissionClock, updatePermissionClock] = useState(0);
  const muteUntil = groupOperations.data?.muteUntil;
  useEffect(() => {
    if (!tabActive || !muteUntil || muteUntil * 1000 <= Date.now()) return;
    const timer = setTimeout(
      () => updatePermissionClock((value) => value + 1),
      Math.min(muteUntil * 1000 - Date.now() + 10, 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [tabActive, muteUntil, permissionClock]);
  const groupSpeechBlocked =
    conversation?.type === 'group' &&
    !groupPermission('speak', {
      ...groupOperations.data,
      role: groupOperations.data ? groupOperations.data.role : conversation.group.role,
    });
  const groupSpeechReason =
    muteUntil && muteUntil > Date.now() / 1000
      ? '你在此群被禁言，暂时无法发送消息'
      : '此群已开启全员禁言，暂时无法发送消息';
  const groupSpeechRestriction: ComposerSpeechRestriction | null = !groupSpeechBlocked
    ? null
    : muteUntil && muteUntil > Date.now() / 1000
      ? { kind: 'personal', until: muteUntil }
      : { kind: 'all' };
  const selectionCancelRef = useRef<(() => void) | null>(null);
  const reactionMenuOpen =
    activeContextMenu !== null &&
    !restrictedSource &&
    conversation?.type === 'group' &&
    !grayTipOf(activeContextMenu.message) &&
    !isLocalOutgoingMessage(activeContextMenu.message);
  const recentReactions = trpc.account.emojiPanel.recentReactions.useQuery(
    { ...recallBinding },
    {
      enabled: reactionMenuOpen && Boolean(recallBinding),
      staleTime: 0,
    },
  );
  const reactionCatalog = trpc.account.emojiPanel.catalog.useQuery(undefined, {
    enabled: reactionMenuOpen,
    staleTime: 30_000,
  });
  const reactionFaces = reactionCatalog.data?.faces;
  const reactionChoices = useMemo(
    () => (reactionMenuOpen ? reactionItems(reactionFaces ?? []) : []),
    [reactionFaces, reactionMenuOpen],
  );
  const requestExport = useRequestContentExport();
  const requestAnalysis = useRequestContentAnalysis();
  const [selectionMenu, setSelectionMenu] = useState<{
    kind: 'copy' | 'forward';
    anchor: HTMLElement;
    x: number;
    y: number;
  } | null>(null);
  const closeSelectionMenu = useCallback(() => {
    setSelectionMenu(null);
    selectionMenu?.anchor.focus({ preventScroll: true });
  }, [selectionMenu]);
  const openSelectionMenu = (kind: 'copy' | 'forward', anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    setSelectionMenu({ kind, anchor, x: rect.left, y: rect.top });
  };
  const exportMessageIds = (ids: string[]) => {
    if (ids.some((id) => parseSelectionGap(id))) {
      pushToast({ tone: 'warning', durationKind: 'success', title: '请先补全或取消所选消息缺口' });
      return;
    }
    const scope = exportSelection;
    if (requestExport && scope && ids.length)
      requestExport({ ...scope, scope: { type: 'items', ids: [...ids] } });
    setContextMenu(null);
  };
  const messageDetailsScope = JSON.stringify([user.id, conversation?.id, accountBinding()]);
  const [messageDetails, setMessageDetails] = useState<{
    scope: string;
    selection: MessageDetailsSelection;
    target?: Parameters<typeof client.account.messageRecordDetails.query>[0];
  } | null>(null);
  // Local "清空聊天记录" hide set (localStorage). Per-message delete no longer
  // touches this — deleted messages stay visible under an overlay; this set
  // only backs the clear-conversation action.
  const [hiddenMessageIds, setHiddenMessageIds] = useState<Set<string>>(new Set());
  const [mentionMenu, setMentionMenu] = useState<MentionMenuState | null>(null);
  const rosterGroup = conversation?.type === 'group' && !restrictedSource ? conversation.id : '';
  const rosterNeeded = tabActive && Boolean(mentionMenu);
  const MemberPanel = mapGroupRosterMember ? GroupRosterPanel : GroupInfoPanel;
  useEffect(() => {
    if (!rosterGroup || !rosterNeeded || !onGroupMemberDemand) return;
    onGroupMemberDemand(rosterGroup, true);
    return () => onGroupMemberDemand(rosterGroup, false);
  }, [onGroupMemberDemand, rosterGroup, rosterNeeded]);
  const [mobileComposerExpanded, setMobileComposerExpanded] = useState(false);
  const mobileComposerPresent = useClosingContent(
    mobileComposerExpanded && tabActive ? true : null,
    conversation?.id,
  );
  const [slashMenu, setSlashMenu] = useState<
    (SlashEmojiTrigger & { editor: HTMLDivElement; activeIndex: number }) | null
  >(null);
  const slashDismissed = useRef<string | null>(null);
  const composerComposing = useRef(false);
  const slashEnabled = slashEmojiEnabled && !readOnly;
  const slashMenuId = useId();
  const shortcuts = trpc.account.emojiPanel.shortcuts.useQuery(
    { ...recallBinding },
    {
      enabled: tabActive && slashEnabled && Boolean(recallBinding),
      staleTime: 30_000,
    },
  );
  const slashItems = useMemo(
    () =>
      searchSlashEmojis(
        shortcuts.data?.faces ?? [],
        slashMenu?.query ?? '',
        shortcuts.data?.recent ?? [],
      ),
    [shortcuts.data, slashMenu?.query],
  );
  useEffect(() => {
    setSlashMenu(null);
    slashDismissed.current = null;
    composerComposing.current = false;
  }, [conversation?.id, tabActive, slashEnabled, mobileComposerExpanded, composerCollapsed]);
  const slashEditor = slashMenu?.editor;
  const slashOpen = Boolean(slashMenu && slashItems.length && slashEnabled && tabActive);
  useEffect(() => {
    if (!slashEditor) return;
    const close = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        (event.target.closest('.weq-slash-emoji-menu') || slashEditor.contains(event.target))
      )
        return;
      setSlashMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [slashEditor]);
  const atAllMention = useAtAllMention(
    Boolean(mentionMenu && tabActive && conversation?.type === 'group' && !restrictedSource),
    Number(conversation?.group?.identityValue),
  );
  const [clearMessagesConfirmOpen, setClearMessagesConfirmOpen] = useState(false);
  const [titleProfileGroup, setTitleProfileGroup] = useState<{
    id: string;
    trigger?: HTMLButtonElement;
  } | null>(null);
  const [cloneMemberProfile, setCloneMemberProfile] = useState<{
    member: User;
    anchor: { x: number; y: number };
  } | null>(null);
  const clonePrivateTargetFor = (member: User) =>
    directory?.virtual.find(
      (item) => item.kind === 'persona' && `virtual:${item.ownerId}` === member.id,
    );
  const clonePrivateTarget = cloneMemberProfile && clonePrivateTargetFor(cloneMemberProfile.member);
  const effectiveOpenGroupMember = dataLine
    ? undefined
    : restrictedSource
      ? !conversation?.generated || conversation.generated.kind === 'assistant'
        ? undefined
        : (member: User, anchor: { x: number; y: number }) =>
            setCloneMemberProfile({ member, anchor })
      : onOpenGroupMember;
  const profileShortcut = useContext(ProfileChatShortcutContext);
  const canPokeAvatar =
    sendAvailable &&
    !restrictedSource &&
    !readOnly &&
    !preference?.blocked &&
    !sending &&
    tabActive;
  const runAvatarPoke = useStableCallback((scope: object | null, poke: () => void) => {
    if (canPokeAvatar && scope && actionScopeRef.current === scope) poke();
  });
  const getAvatarShortcut = useStableCallback((member: User) => {
    if (restrictedSource) {
      if (conversation?.type !== 'group') return;
      const target = clonePrivateTargetFor(member);
      if (!target) return;
      return {
        landscape: () => {
          setCloneMemberProfile(null);
          directory?.onVirtual(target);
        },
      };
    }
    const shortcut = profileShortcut?.({
      kind: 'direct',
      user: member,
      pokeGroupCode: conversation?.type === 'group' ? conversation.group.identityValue : undefined,
      tempSourceGroupCode:
        conversation?.type === 'group' && !conversation.generated
          ? conversation.group.identityValue
          : undefined,
      tempSourceGroupName:
        conversation?.type === 'group' && !conversation.generated
          ? conversation.group.name
          : undefined,
    });
    const portrait = shortcut?.portrait;
    if (!canPokeAvatar || !portrait) return { landscape: shortcut?.landscape };
    const scope = actionScopeRef.current;
    return {
      landscape: shortcut?.landscape,
      portrait: () => runAvatarPoke(scope, portrait),
    };
  });
  const [mobileComposerEditorHeight, setMobileComposerEditorHeight] = useState(42);
  const [mobileComposerLong, setMobileComposerLong] = useState(false);
  const mobileComposerMeasureFrame = useRef<number | null>(null);
  useLayoutEffect(
    () => () => {
      if (mobileComposerMeasureFrame.current !== null) {
        window.cancelAnimationFrame(mobileComposerMeasureFrame.current);
        mobileComposerMeasureFrame.current = null;
      }
    },
    [],
  );
  useEffect(() => {
    setComposerMenu(null);
    setFontOpen(false);
  }, [tabActive, mobileComposerExpanded, composerCollapsed, conversation?.id]);
  const emojiPanelRef = useRef<HTMLDivElement | null>(null);
  const emojiButtonRef = useRef<HTMLButtonElement | null>(null);
  const expandedEmojiButtonRef = useRef<HTMLButtonElement | null>(null);
  const fontPanelRef = useRef<HTMLDivElement | null>(null);
  const fontButtonRef = useRef<HTMLButtonElement | null>(null);
  const expandedFontButtonRef = useRef<HTMLButtonElement | null>(null);

  function handleOpenGroupInfoDetail(detail: GroupInfoDetail) {
    if (conversation?.type === 'group') {
      if (restrictedSource && detail === 'profile') {
        setTitleProfileGroup({ id: conversation.id });
      } else {
        onOpenGroupInfoDetail?.(conversation, detail);
      }
    }
  }

  // 会话选区和锚点由独立 owner 保留，只关闭临时菜单。
  useEffect(() => {
    setSelectionMenu(null);
    setTitleProfileGroup(null);
    setCloneMemberProfile(null);
  }, [conversation?.id]);

  // 多选模式下按 Esc 退出。
  useLayoutEffect(() => {
    if (!tabActive || !selectionMode) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (hasActiveModal() || selectionMenu || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        selectionCancelRef.current?.();
        setSelectionMode(false);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [tabActive, selectionMode, setSelectionMode, selectionMenu]);

  const toolsPanelRef = useRef<HTMLDivElement | null>(null);
  const toolsButtonRef = useRef<HTMLButtonElement | null>(null);
  const arkPanelRef = useRef<HTMLDivElement | null>(null);
  const arkButtonRef = useRef<HTMLButtonElement | null>(null);
  const redPacketPanelRef = useRef<HTMLDivElement | null>(null);
  const redPacketButtonRef = useRef<HTMLButtonElement | null>(null);
  const flashPanelRef = useRef<HTMLDivElement | null>(null);
  const flashButtonRef = useRef<HTMLButtonElement | null>(null);
  const locationSharePanelRef = useRef<HTMLDivElement | null>(null);
  const locationCardPanelRef = useRef<HTMLDivElement | null>(null);
  /** 桌面端与手机端共用的位置按钮，点外关闭时排除自身。 */
  const locationMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const flashPhotoInputRef = useRef<HTMLInputElement | null>(null);
  const bubbleVideoInputRef = useRef<HTMLInputElement | null>(null);
  const mentionMenuRef = useRef<HTMLDivElement | null>(null);
  const composerEditorRef = useRef<HTMLDivElement | null>(null);
  const expandedComposerEditorRef = useRef<HTMLDivElement | null>(null);
  const composerSelectionRef = useRef<Range | null>(null);
  const deletedKeys = useMemo(
    () => new Set([...(deletedIds ?? [])].map(deletionIdentity)),
    [deletedIds],
  );
  const hiddenDeletedKeys = useMemo(
    () => new Set([...(hiddenDeletedIds ?? [])].map(deletionIdentity)),
    [hiddenDeletedIds],
  );
  const isTimelineMessageHidden = useCallback(
    (id: string) => hiddenMessageIds.has(id) || hiddenDeletedKeys.has(deletionIdentity(id)),
    [hiddenMessageIds, hiddenDeletedKeys],
  );
  const visibleMessages = useMemo(
    () => messages.filter((message) => !isTimelineMessageHidden(message.id)),
    [messages, isTimelineMessageHidden],
  );
  const waitingForEntry = Boolean(loading && !loadError && visibleMessages.length === 0);
  const mediaGalleryMessages = useMemo(
    () =>
      visibleMessages.map((message) => ({
        msgId: message.msgId || message.id,
        key: message.id,
        source: message.source,
        sourceFormat: message.sourceFormat,
        msgSeq: message.msgSeq,
        sendTime: (Date.parse(message.createdAt) || 0) / 1000,
        elements: message.qqElements ?? [],
      })),
    [visibleMessages],
  );
  const reactionFeedback = useReactionFeedback(
    `${user.id}:${conversation?.id ?? ''}`,
    visibleMessages,
  );
  const hasHiddenDeletionBetween = useMemo(
    () => hiddenDeletionLookup(messages, hiddenDeletedIds ?? new Set()),
    [messages, hiddenDeletedIds],
  );
  const canShowMissingJumpGap = Boolean(conversation && onOpenGapMessages);
  const timelineGaps = useMemo(() => {
    const gaps = new Map<string, SelectionGap & { id: string; autoFetch: boolean }>();
    if (restrictedSource) return gaps;
    let predecessor: Message | undefined;
    for (const message of visibleMessages) {
      const previous = predecessor;
      if (!isUnpositionedFailure(message)) predecessor = message;
      if (!previous?.msgSeq || !message.msgSeq) continue;
      const previousSeq = previous.msgSeq;
      const currentSeq = message.msgSeq;
      const deleted = hasHiddenDeletionBetween(previousSeq, currentSeq);
      let count = messageGapCount(previous, message, selectionMode || deleted || autoFetchGaps);
      // 跳转落在默认隐藏的单条缺口时，仍给这次跳转一个拉取入口。
      if (
        count === 0 &&
        missingJumpSeq &&
        canShowMissingJumpGap &&
        isSeqBetween(missingJumpSeq, previousSeq, currentSeq)
      ) {
        count = 1;
      }
      if (count === 0) continue;
      const id = selectionGapId({ previousSeq, currentSeq });
      if (!resolvedGapIds?.has(id)) {
        gaps.set(message.id, {
          id,
          previousSeq,
          currentSeq,
          count,
          autoFetch: autoFetchGaps && !deleted,
        });
      }
    }
    return gaps;
  }, [
    restrictedSource,
    visibleMessages,
    hasHiddenDeletionBetween,
    selectionMode,
    autoFetchGaps,
    missingJumpSeq,
    canShowMissingJumpGap,
    resolvedGapIds,
  ]);
  const unreadCount = conversation?.unreadCount;
  const { firstSeq, lastSeq } = unreadDividerRange ?? {};
  const viewportUnreadStart = readThroughViewport
    ? unreadTimelineStart(undefined, unreadCount, confirmedReadSeq)
    : undefined;
  const hideReadDivider = readThroughViewport && unreadCount === 0;
  const unreadBoundaryId = useMemo(() => {
    if (!firstSeq || !lastSeq || hideReadDivider) return undefined;
    const startSeq =
      viewportUnreadStart && BigInt(viewportUnreadStart) > BigInt(firstSeq)
        ? viewportUnreadStart
        : firstSeq;
    return unreadTimelineBoundary(visibleMessages, startSeq, lastSeq);
  }, [visibleMessages, firstSeq, lastSeq, viewportUnreadStart, hideReadDivider]);
  const unreadDividerScope = JSON.stringify([user.id, conversation?.type, conversation?.id]);
  const [dismissedUnreadDivider, setDismissedUnreadDivider] = useState<{
    scope: string;
    messageId: string;
  }>();
  if (dismissedUnreadDivider && dismissedUnreadDivider.scope !== unreadDividerScope)
    setDismissedUnreadDivider(undefined);
  const unreadDividerDismissed = dismissedUnreadDivider?.scope === unreadDividerScope;
  const unreadDividerPresent = useClosingContent(
    unreadDividerDismissed ? null : true,
    unreadDividerScope,
  );
  const visibleUnreadBoundaryId =
    showUnreadDivider && !unreadDividerDismissed ? unreadBoundaryId : undefined;
  const displayedUnreadBoundaryId =
    showUnreadDivider && unreadDividerDismissed && unreadDividerPresent
      ? dismissedUnreadDivider.messageId
      : visibleUnreadBoundaryId;
  const groupPositions = useMemo(() => {
    if (!groupConsecutiveMessages) return undefined;
    return messageGroups(visibleMessages, {
      standalone: (message) => deletedKeys.has(deletionIdentity(message.id)),
      breakBefore: (_previous, message) =>
        message.id === unreadBoundaryId || timelineGaps.has(message.id),
    });
  }, [groupConsecutiveMessages, visibleMessages, deletedKeys, timelineGaps, unreadBoundaryId]);
  const compactHeader = useMobileWebLayout();
  const desktopMessageRecords = useClosingContent(
    !compactHeader && tabActive ? (messageRecords ?? null) : null,
    conversation?.id,
  );
  // 分析和回复使用不同目标，自己的消息不触发推荐；跳过灰条、撤回和删除。
  const intentSupported = Boolean(
    !restrictedSource &&
      conversation &&
      !dataLine &&
      !conversation.id.startsWith('dataline:') &&
      conversation.id !== 'weq-assistant',
  );
  const intentKind = conversation?.type === 'group' ? 'group' : 'c2c';
  const intentConv = intentSupported ? (conversation?.id ?? '') : '';
  const intentStatus = useIntentSenseStatus();
  const intentActionAvailable =
    intentSupported &&
    !!intentStatus.data?.enabled &&
    intentStatus.data.conversationOverrides?.[`${intentKind}:${intentConv}`] !== false;
  const intentRun = useRef<object | null>(null);
  const [intentBusy, setIntentBusy] = useState(false);
  const [manualIntentPending, setManualIntentPending] = useState<{
    scope: string;
    run: object;
    ids: ReadonlySet<string>;
    singleMessageId?: string;
  } | null>(null);
  useEffect(() => {
    intentRun.current = null;
    setIntentBusy(false);
    setManualIntentPending(null);
    return () => {
      intentRun.current = null;
    };
  }, [intentKind, intentConv, tabActive]);
  const { latestMessageId, latestPeerMsgId, latestSuggestionId, latestSelfMessageIds } = useMemo(
    () =>
      intentSupported
        ? intentTimelineTargets(visibleMessages, new Set(selfIdentityValues(user)), (message) =>
            Boolean(grayTipOf(message)),
          )
        : {
            latestMessageId: null,
            latestPeerMsgId: null,
            latestSuggestionId: null,
            latestSelfMessageIds: [],
          },
    [intentSupported, visibleMessages, user],
  );
  const roamingMessageKey = useMemo(
    () =>
      visibleMessages
        .filter((message) => message.id.startsWith('roaming:'))
        .map((message) => message.id)
        .join('|'),
    [visibleMessages],
  );
  // 选中的消息（按时间线顺序）—— 合并转发 / 删除 / 复制 JSON 都用它。
  const selectionFlow = useMessageSelectionFlow({
    conversation: conversation ?? null,
    messages: restrictedSource
      ? visibleMessages.filter((message) => !message.generatedPending)
      : visibleMessages,
    selection,
    onLoad: onLoadSelectionMessages,
    sequenceGaps: !restrictedSource,
    missingJumpSeq,
    active: tabActive,
  });
  const messageImage = useMessageImage();
  selectionCancelRef.current = selectionFlow.cancel;
  const selectionOrder = selectionFlow.order;
  const hasComposerExtensions = Boolean(composerTools || composerAttachments);
  const hasComposerParameters = Boolean(composerParameters);
  useLayoutEffect(() => {
    const element = composerExtensionsRef.current;
    if (!element || !hasComposerExtensions || selectionMode) {
      setComposerExtensionsHeight(0);
      return;
    }
    const pane = element.closest<HTMLElement>('.chat-pane');
    const toolbar = element.parentElement?.querySelector<HTMLElement>(':scope > .composer-tools');
    const measure = () => {
      // 网格会按旧高度压缩本行，读取内容高度才能打破零高度的反馈循环。
      const maximum =
        pane && pane.clientHeight > 0
          ? Math.min(240, Math.max(40, pane.clientHeight * 0.3))
          : Number.parseFloat(getComputedStyle(element).maxHeight);
      const height = Math.min(element.scrollHeight, Number.isFinite(maximum) ? maximum : Infinity);
      const toolbarExtra =
        hasComposerParameters && toolbar ? Math.max(0, toolbar.scrollHeight - 42) : 0;
      setComposerExtensionsHeight(Math.ceil(height + toolbarExtra));
      if (pane && pane.clientHeight > 0) setComposerPaneHeight(pane.clientHeight);
    };
    const observer = new ResizeObserver(measure);
    const observeContents = () => {
      observer.disconnect();
      observer.observe(element);
      if (pane) observer.observe(pane);
      if (toolbar) observer.observe(toolbar);
      for (const child of element.children) observer.observe(child);
      measure();
    };
    const mutation = new MutationObserver(observeContents);
    mutation.observe(element, { childList: true });
    observeContents();
    return () => {
      observer.disconnect();
      mutation.disconnect();
    };
  }, [
    hasComposerExtensions,
    hasComposerParameters,
    selectionMode,
    conversation?.id,
    composerCollapsed,
    tabActive,
    emojiOpen,
    toolsOpen,
  ]);

  const {
    leaveBottom,
    keepLatestInView,
    dockImportantRemaining,
    locatedSeq,
    dockStop,
    unreadStop,
    importantStop,
    dismissUnreadDock,
    endRef,
    handleMessageScroll,
    handleReadGesture,
    isScrolledToBottom,
    jumpAfterSuccessfulSend,
    jumpDockStop,
    jumpMissing,
    jumpToBottomAndRead,
    jumpToSeq,
    dockJumping,
    jumpingToLatest,
    messageScrollRef,
    newMessagePill,
    pinnedToLatest,
    isActiveConversation,
    resetReadGesture,
    requestReadAtBottom,
    showBottomJump,
    timelineEnabled,
    timelineContentRef,
    observeMessageVisibility,
  } = useChatTimelineNavigation({
    atLatest,
    conversation,
    initialReadingPosition,
    jumpRequest,
    latestMessageSeq,
    loadError,
    loading,
    loadingNewer,
    timelineSettings: mediaSettings.data,
    messages,
    onJumpToLatest,
    readThroughViewport,
    confirmedReadSeq,
    onReadCurrentConversation,
    onSeeReplies,
    pendingInteractions,
    onSeeInteractions,
    parentJumpToSeq,
    tabActive,
    unreadDock,
    unreadDockEntryPending,
    unreadDockViewportActive:
      unreadDockViewportActive !== false &&
      !mobileGroupInfoVisible &&
      !(compactHeader && messageHistoryActive),
    onConsumeUnreadDock,
    user,
    visibleMessages,
  });
  const canOpenImportant = conversation?.type === 'group' && !restrictedSource;
  function openImportantMessages() {
    if (!conversation) return;
    onCloseMessageRecords?.();
    setImportantMessagesVisited(conversation.id);
    setImportantMessagesOpen(true);
    setMobileGroupInfoOpen(false);
  }
  const readingStop =
    onJumpToReadingPosition &&
    !loading &&
    !(readingJump?.run === onJumpToReadingPosition && readingJump.done)
      ? { kind: 'reading' as const }
      : undefined;
  const jumpStops = (
    chatJumpLayout === 'separate'
      ? [unreadStop, importantStop, readingStop]
      : [dockStop, readingStop]
  ).filter((stop): stop is ChatJumpStop => !!stop);
  const importantListStop =
    chatJumpLayout === 'separate' ? (importantStop ?? unreadStop) : dockStop;
  function dismissReadingJump() {
    if (onDismissReadingJump) onDismissReadingJump();
    else if (onJumpToReadingPosition) setReadingJump({ run: onJumpToReadingPosition, done: true });
  }
  function dismissJumpStop(stop: ChatJumpStop) {
    if (stop.kind === 'reading') dismissReadingJump();
    else dismissUnreadDock(chatJumpLayout === 'separate' ? unreadDockKind(stop) : undefined);
  }
  function dismissJumpLabel(stop: ChatJumpStop) {
    if (jumpStops.length === 1) return '收起跳转提示';
    if (stop.kind === 'reading') return '收起上次阅读位置跳转';
    if (chatJumpLayout === 'combined') return '收起未读跳转';
    if (chatJumpLayout === 'separate')
      return stop.kind === 'unread' ? '收起首条未读跳转' : '收起重要消息跳转';
    return '收起跳转提示';
  }
  async function jumpToSavedReadingPosition() {
    const run = onJumpToReadingPosition;
    if (!run) return;
    const pending = { run, done: false };
    setReadingJump(pending);
    try {
      const done = await run();
      setReadingJump((current) =>
        current === pending ? (done ? { run, done } : undefined) : current,
      );
      if (done) onDismissReadingJump?.();
    } catch {
      setReadingJump((current) => (current === pending ? undefined : current));
    }
  }
  const captureTimeline = useStableCallback((element: HTMLDivElement | null) => {
    messageScrollRef.current = element;
    onTimelineElement?.(element);
  });
  const pagingOlder = useStableCallback((element: HTMLElement) => {
    if (hasOlder && !loading && !loadingOlder) void onLoadOlder?.(element);
  });
  const pagingNewer = useStableCallback((element: HTMLElement) => {
    if (!atLatest && !loading && !loadingNewer && !loadingOlder) void onLoadNewer?.(element);
  });
  const pagingEnabled = Boolean(onLoadOlder || onLoadNewer);
  useEffect(() => {
    const element = messageScrollRef.current;
    if (!tabActive || !pagingEnabled || !element) return;
    return observeConversationPaging(element, pagingOlder, pagingNewer);
  }, [
    tabActive,
    pagingEnabled,
    conversation?.id,
    visibleMessages.length,
    hasOlder,
    atLatest,
    loading,
    loadingOlder,
    loadingNewer,
    messageScrollRef,
    pagingOlder,
    pagingNewer,
  ]);
  const rowRestore = useStableCallback(onRestoreMessage);
  const rowSwipeReply = useStableCallback(startQuote);
  const rowContext = useStableCallback(openMessageMenu);
  const quoteSearchMessage = useStableCallback((message: Message) => {
    if (tabActive && !restrictedSource && !readOnly && message.conversationId === conversation?.id)
      startQuote(message);
  });
  useEffect(() => {
    if (!searchQuote || !tabActive || searchQuote.conversationId !== conversation?.id) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      onSearchQuoteHandled?.(searchQuote);
      quoteSearchMessage(searchQuote);
    });
    return () => {
      active = false;
    };
  }, [searchQuote, tabActive, conversation?.id, quoteSearchMessage, onSearchQuoteHandled]);
  const rowLongPress = useStableCallback(
    (point: { x: number; y: number }, message: Message, target?: EventTarget | null) =>
      openMobileMessageMenu(point, message, undefined, undefined, target),
  );
  const rowAction = useStableCallback(onMessageAction);
  const rowReedit = useStableCallback(reeditMessage);
  const rowDismiss = useStableCallback(onDismissUnsentMessage);
  const rowStart = useStableCallback(onStartOutgoingMessage);
  const rowToggle = useStableCallback(toggleSelectMessage);
  const rowReaction = useStableCallback(changeMessageReaction);
  const rowAvatar = useStableCallback(effectiveOpenGroupMember);
  const rowAvatarMenu = useStableCallback(openAvatarMenu);
  const actionScope = useMemo(
    () => ({}),
    [conversation?.id, user.id, tabActive, recallBinding?.expectedAccountConfigId],
  );
  const actionScopeRef = useRef<object | null>(actionScope);
  actionScopeRef.current = actionScope;
  useEffect(() => {
    actionScopeRef.current = actionScope;
    return () => {
      if (actionScopeRef.current === actionScope) actionScopeRef.current = null;
    };
  }, [actionScope]);
  const [deletionBusy, setDeletionBusy] = useState(false);
  const [recallBusy, setRecallBusy] = useState(false);
  const recallRun = useRef<object | null>(null);
  const recallScope = useMemo(
    () => ({}),
    [
      actionScope,
      selectionMode,
      recallBinding?.expectedAccountUin,
      recallBinding?.expectedAccountConfigId,
    ],
  );
  const recallScopeRef = useRef<object | null>(recallScope);
  recallScopeRef.current = recallScope;
  useEffect(() => {
    recallScopeRef.current = recallScope;
    recallRun.current = null;
    setRecallBusy(false);
    return () => {
      if (recallScopeRef.current === recallScope) recallScopeRef.current = null;
    };
  }, [recallScope]);
  const selectionHasDeleted = selectionFlow.selectedMessages.some(
    (message) => deletedKeys.has(deletionIdentity(message.id)) || message.deletedKind,
  );
  const selectionBlockedReason = selectionFlow.busy
    ? '正在加载所选范围'
    : intentBusy
      ? '正在分析消息意图'
      : recallBusy
        ? '正在撤回所选消息'
        : null;
  const batchReview = useMessageBatchReview(recallScope);
  const reviewSelected = useStableCallback(
    async (
      action: MessageBatchAction,
      picked?: Message[],
      assess?: Parameters<typeof batchReview.ask>[2],
    ) => {
      const messages = picked ?? (await selectionFlow.prepare(messageBatchLabels[action]));
      if (!messages?.length || recallScopeRef.current !== recallScope) return null;
      const accepted = await batchReview.ask(action, messages, {
        deleted: (message) => deletedKeys.has(deletionIdentity(message.id)),
        ...assess,
      });
      return recallScopeRef.current === recallScope ? accepted : null;
    },
  );
  async function performBatchAction(
    action: 'export' | 'analysis' | 'delete' | 'recall' | 'restore',
    messages: Message[],
    approvedWarnings: ReadonlySet<string>,
  ) {
    setContextMenu(null);
    if (!conversation || !tabActive || selectionBlockedReason || !selectionMode) return;
    if (action === 'export') exportMessageIds(messages.map((message) => message.id));
    else if (action === 'analysis') {
      const target = conversationAnalysisTarget(conversation);
      if (target)
        requestAnalysis?.(
          target,
          messages.map((message) => message.id),
        );
    } else if (action === 'recall') await recallSelectedMessages(messages, approvedWarnings);
    else if (action === 'restore') await restoreSelectedMessages(messages);
    else {
      if (deletionBusy) return;
      const hidden = await confirmMessageDeletion(messages.length);
      if (hidden === null || actionScopeRef.current !== actionScope) return;
      setDeletionBusy(true);
      const processed = new Set<string>();
      for (const message of messages) {
        if (actionScopeRef.current !== actionScope) break;
        try {
          await onDeleteMessage?.(message, conversation, hidden);
          processed.add(message.id);
        } catch {
          /* 失败记录保留选择，上层统一报告。 */
        }
      }
      setDeletionBusy(false);
      if (actionScopeRef.current !== actionScope) return;
      // 只移除已处理的选择；不支持的记录留在原选区供后续同步或复制。
      if ([...selection.selectedIdsRef.current].every((id) => processed.has(id))) exitSelection();
      else {
        selection.removeSelectedIds([...processed]);
        if (selectionAnchor.current && processed.has(selectionAnchor.current))
          selectionAnchor.current = null;
      }
    }
  }
  async function restoreSelectedMessages(messages: Message[]) {
    if (!onRestoreMessage || deletionBusy || !messages.length) return;
    setDeletionBusy(true);
    const restored: string[] = [];
    for (const message of messages) {
      if (actionScopeRef.current !== actionScope) break;
      try {
        await onRestoreMessage(message.id);
        restored.push(message.id);
      } catch (error) {
        pushToast({ tone: 'error', title: '恢复消息失败', detail: String(error) });
      }
    }
    setDeletionBusy(false);
    if (actionScopeRef.current === actionScope) selection.removeSelectedIds(restored);
  }
  async function analyzeMessageIntents(messages?: Message[]) {
    if (!intentActionAvailable || intentRun.current || !tabActive || selectionBlockedReason) return;
    const run = {};
    intentRun.current = run;
    setContextMenu(null);
    let progressId: number | undefined;
    try {
      const selected = messages ?? (await selectionFlow.prepare('意图感知'));
      if (intentRun.current !== run || !selected?.length) return;
      let picked = selected;
      const batch = !messages;
      if (batch) {
        const cached = await client.account.intentSense.listMessageAnalyses.query({
          kind: intentKind,
          conv: intentConv,
        });
        if (intentRun.current !== run) return;
        const accepted = await reviewSelected('intent', selected, {
          analyzed: new Set(cached.map((result) => result.msgId)),
        });
        if (intentRun.current !== run || !accepted?.length) return;
        picked = accepted;
      }
      const targets = picked.filter(
        (message) =>
          !grayTipOf(message) && !isLocalOutgoingMessage(message) && messageHasIntentText(message),
      );
      const skipped = selected.length - targets.length;
      setIntentBusy(true);
      if (batch)
        progressId = pushToast({
          tone: 'info',
          loading: true,
          dismissible: false,
          title: `正在分析消息意图 0/${targets.length}`,
          detail: `跳过 ${skipped} 条已有结果或不可分析的消息`,
        });
      setManualIntentPending({
        scope: `${intentKind}:${intentConv}`,
        run,
        ids: new Set(targets.map((message) => message.id)),
        singleMessageId: batch ? undefined : targets[0]?.id,
      });
      let failed = 0;
      let succeeded = 0;
      const failureReasons = new Set<string>();
      for (const message of targets) {
        if (intentRun.current !== run) return;
        try {
          const result = await client.account.intentSense.analyzeMessage.mutate({
            kind: intentKind,
            conv: intentConv,
            msgId: message.id,
            manual: true,
          });
          if (result) succeeded++;
          else {
            failed++;
            failureReasons.add('未返回有效分析结果，请检查模型状态后重试');
          }
        } catch (error) {
          failed++;
          if (failureReasons.size < 3)
            failureReasons.add(error instanceof Error ? error.message : String(error));
        } finally {
          if (progressId !== undefined)
            useToast.getState().update(progressId, {
              title: `正在分析消息意图 ${succeeded + failed}/${targets.length}`,
              detail: `成功 ${succeeded} 条，失败 ${failed} 条，跳过 ${skipped} 条`,
            });
          setManualIntentPending((current) => {
            if (current?.run !== run) return current;
            const ids = new Set(current.ids);
            ids.delete(message.id);
            return { ...current, ids };
          });
        }
      }
      if ((failed || batch) && intentRun.current === run) {
        const completion = {
          tone: failed ? (succeeded ? 'warning' : 'error') : succeeded ? 'success' : 'info',
          loading: false,
          dismissible: true,
          title: failed
            ? succeeded
              ? '意图感知部分完成'
              : '意图感知失败'
            : succeeded
              ? '意图感知完成'
              : '没有可分析的消息',
          detail: [
            `成功 ${succeeded} 条，失败 ${failed} 条，跳过 ${skipped} 条`,
            ...failureReasons,
          ].join('\n'),
        } as const;
        if (progressId !== undefined) useToast.getState().update(progressId, completion);
        else pushToast(completion);
      }
    } catch (error) {
      const failure = {
        tone: 'error',
        loading: false,
        dismissible: true,
        title: '意图感知失败',
        detail: String(error),
      } as const;
      if (progressId !== undefined) useToast.getState().update(progressId, failure);
      else pushToast(failure);
    } finally {
      if (progressId !== undefined && intentRun.current !== run)
        useToast.getState().update(progressId, {
          tone: 'warning',
          loading: false,
          dismissible: true,
          title: '意图感知已中止',
        });
      if (intentRun.current === run) {
        intentRun.current = null;
        setIntentBusy(false);
        setManualIntentPending(null);
      }
    }
  }
  async function requestBatchAction(
    action: 'export' | 'analysis' | 'delete' | 'recall' | 'restore',
  ) {
    if (selectionBlockedReason || !selectedIds.size) return;
    const approvedWarnings = new Set<string>();
    const picked = await reviewSelected(action, undefined, {
      assess:
        action === 'recall'
          ? (message) => {
              if (
                grayTipOf(message) ||
                message.recall ||
                message.deletedKind ||
                deletedKeys.has(deletionIdentity(message.id))
              )
                return undefined;
              const availability = latestRecallAvailability.current(message);
              if (!availability.show) return { label: '没有撤回权限的消息' };
              if (availability.reason)
                return { label: availability.reason, detail: availability.reason };
              if (availability.warning) {
                approvedWarnings.add(message.id);
                return {
                  label: '超过通常撤回时限的消息',
                  include: false,
                  detail: availability.warning,
                };
              }
              return null;
            }
          : undefined,
    });
    if (picked?.length) await performBatchAction(action, picked, approvedWarnings);
  }
  const multi = useMultiSelection({
    ids: selectionOrder,
    selected: selectedIds,
    onChange: selectionFlow.onChange,
    enabled: selectionMode,
    disabled: !tabActive || Boolean(selectionMenu) || selectionFlow.busy || recallBusy,
    onStart: () => setSelectionMode(true),
    onExit: exitSelection,
    anchorRef: selectionAnchor,
    beforeSelect: selectionFlow.beforeSelect,
  });
  useLayoutEffect(() => {
    if (multi.focusRequest && messageScrollRef.current)
      timelineViewport(messageScrollRef.current)?.scrollTo(multi.focusRequest.id, {
        align: 'center',
        focus: true,
      });
  }, [multi.focusRequest, messageScrollRef]);
  const marquee = useMessageMarquee({
    conversationKey: conversation?.id,
    enabled:
      tabActive && Boolean(conversation) && !selectionMenu && !selectionFlow.busy && !recallBusy,
    selectionMode,
    selected: selectedIds,
    orderedIds: selectionOrder,
    anchorRef: selectionAnchor,
    onChange: selectionFlow.onChange,
    onStart: () => setSelectionMode(true),
    onSelect: (id, modifiers) => multi.toggle(id, modifiers),
  });
  const previewGapIndex = useMemo(
    () =>
      marquee.previewIds
        ? createSelectionGapIndex(
            [...marquee.previewIds].flatMap((id) => {
              const gap = parseSelectionGap(id);
              return gap ? [gap] : [];
            }),
          )
        : null,
    [marquee.previewIds],
  );
  const displayedGapSelected = (gap: SelectionGap) =>
    previewGapIndex ? previewGapIndex.containsGap(gap) : selectionFlow.gapSelected(gap);
  const displayedSelectedIds = marquee.previewIds ?? selectedIds;
  const copySelectedMessagesText = useCallback(async () => {
    if (!conversation) return;
    if (selectionBlockedReason) {
      pushToast({ tone: 'warning', durationKind: 'success', title: selectionBlockedReason });
      return;
    }
    const picked = await reviewSelected('text');
    if (!picked?.length) return;
    try {
      const copied = await writeMentionClipboard(
        originalMessageClipboard(
          picked,
          { account: user.identityValue, conversation: conversation.id },
          { text: selectedMessagesText(picked, conversation, user), html: '' },
        ),
      );
      if (!copied) throw new Error('未能写入剪贴板，请重新复制。');
      pushToast({ tone: 'success', title: `已复制 ${picked.length} 条消息` });
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '复制失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }, [conversation, reviewSelected, user, pushToast, selectionBlockedReason]);
  const copySelectedMessagesRich = useCallback(async () => {
    if (!conversation) return;
    if (selectionBlockedReason) {
      pushToast({ tone: 'warning', durationKind: 'success', title: selectionBlockedReason });
      return;
    }
    const picked = await reviewSelected('rich');
    if (!picked?.length) return;
    const value = messageRichClipboard(
      picked.map((message) => ({
        sender: displayUserName(resolveMessageSender(message, conversation, user)),
        time: message.createdAt,
        body: message.body,
        elements: message.qqElements,
      })),
    );
    try {
      if (
        !(await writeMentionClipboard(
          originalMessageClipboard(
            picked,
            { account: user.identityValue, conversation: conversation.id },
            value,
          ),
        ))
      )
        throw new Error('未能写入剪贴板，请重新复制。');
      pushToast({ tone: 'success', title: `已复制 ${picked.length} 条消息` });
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '复制富文本失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }, [conversation, reviewSelected, user, pushToast, selectionBlockedReason]);
  useLayoutEffect(() => {
    if (!tabActive || !selectionMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (hasActiveModal()) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')
      )
        return;
      if (event.key.toLowerCase() === 'c' && selectedIds.size) {
        event.preventDefault();
        if (event.shiftKey) void copySelectedMessagesRich();
        else void copySelectedMessagesText();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [
    tabActive,
    selectionMode,
    selectedIds.size,
    copySelectedMessagesText,
    copySelectedMessagesRich,
  ]);
  const scheduleMobileComposerMeasureRef = useRef<(editor?: HTMLElement | null) => void>(() => {});
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftConversationId = conversation?.id;
  const draftMediaScope = draftScope ?? user.identityValue;

  useEffect(() => {
    setEmojiOpen(false);
    setToolsOpen(false);
    // 切会话就关掉位置菜单与两个位置面板 —— 位置共享面板卸载会停心跳，
    // 等价于「退出上一场共享」。
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setSendButtonMenu(null);
    setContextMenu(null);
    setMentionMenu(null);
    setClearMessagesConfirmOpen(false);
    setMobileComposerExpanded(false);
    setHiddenMessageIds(loadHiddenMessageIds(conversation?.id));
  }, [conversation?.id]);

  useEffect(() => {
    const editor = composerEditorRef.current;
    const identity = JSON.stringify([draftMediaScope, user.id, conversation?.id]);
    if (identity === draftIdentity.current && composerEdited.current) return;
    draftIdentity.current = identity;
    composerEdited.current = false;
    const currentDraft = draftRef.current;
    updateComposerSnapshot(currentDraft);
    composerSelectionRef.current = null;
    if (editor) {
      restoreComposer(editor, currentDraft);
      scheduleMobileComposerMeasureRef.current(editor);
    }
  }, [conversation?.id, draftMediaScope, user.id, draft, updateComposerSnapshot]);

  useLayoutEffect(() => {
    // 切换会话/标签时收起键盘；仅切换窗口布局不打断当前输入。
    if (isMobileClient()) composerEditorRef.current?.blur();
  }, [conversation?.id, tabActive]);

  useLayoutEffect(() => {
    if (!isMobileWebComposer()) return;
    setComposerCollapsed(false);
    setMobileComposerExpanded(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setMentionMenu(null);
  }, [conversation?.id, tabActive, compactHeader]);

  useEffect(() => {
    if (!tabActive || isMobileClient()) return;
    const editor = composerEditorRef.current;
    if (editor?.contentEditable !== 'true') return;
    focusComposerEnd(editor);
  }, [conversation?.id, tabActive]);

  useEffect(() => {
    if (!tabActive || !mobileComposerExpanded) {
      return;
    }

    const editor = expandedComposerEditorRef.current;
    if (!editor) {
      return;
    }

    restoreComposer(editor, bodyRef.current);
    composerSelectionRef.current = null;
    const frame = window.requestAnimationFrame(() => focusComposerEnd(editor));
    return () => window.cancelAnimationFrame(frame);
  }, [tabActive, mobileComposerExpanded]);

  // 只关心「菜单开着 / 关着」和它锚在哪条消息上；重新定位读的是 setContextMenu 的
  // 函数式更新，所以不需要整体依赖 contextMenu（它每次重定位都会变新对象）。
  const contextMenuOpen = activeContextMenu !== null;
  const contextMenuVariant = activeContextMenu?.variant ?? null;
  const contextMenuMessageKey = activeContextMenu
    ? messageLogicalKey(activeContextMenu.message)
    : null;

  useLayoutEffect(() => {
    if (!tabActive || !contextMenuOpen) {
      return;
    }

    function closeMenu() {
      setContextMenu(null);
    }

    function closeOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        closeMenu();
      }
    }

    document.addEventListener('keydown', closeOnEscape);
    window.addEventListener('resize', closeMenu);
    return () => {
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('resize', closeMenu);
    };
  }, [tabActive, contextMenuOpen]);

  // 头像菜单同款：点外面 / Esc / 改窗口尺寸就收起。
  const avatarMenuOpen = avatarMenu !== null;
  useLayoutEffect(() => {
    if (!tabActive || !avatarMenuOpen) {
      return;
    }
    function closeAvatarMenu() {
      setAvatarMenu(null);
    }
    function closeAvatarOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAvatarMenu();
      }
    }
    document.addEventListener('keydown', closeAvatarOnEscape, true);
    window.addEventListener('resize', closeAvatarMenu);
    return () => {
      document.removeEventListener('keydown', closeAvatarOnEscape, true);
      window.removeEventListener('resize', closeAvatarMenu);
    };
  }, [tabActive, avatarMenuOpen]);

  // Keep the desktop context menu glued to its message as the list scrolls,
  // instead of floating in place. Dismisses once the message leaves the list
  // viewport. Mobile menus (long-press sheet) keep their fixed placement.
  useLayoutEffect(() => {
    if (!tabActive || !contextMenuMessageKey || contextMenuVariant === 'mobile') {
      return;
    }
    const scroll = messageScrollRef.current;
    if (!scroll) {
      return;
    }

    let frame = 0;
    function reposition() {
      if (frame) {
        return;
      }
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        setContextMenu((current) => {
          if (!current || current.variant === 'mobile') {
            return current;
          }
          const container = messageScrollRef.current;
          if (!container) {
            return current;
          }
          const escapeAttr = (value: string) => value.replace(/["\\]/g, '\\$&');
          const el =
            container.querySelector<HTMLElement>(
              `[data-message-id="${escapeAttr(current.message.id)}"]`,
            ) ??
            container.querySelector<HTMLElement>(
              `[data-weq-motion-key="${escapeAttr(messageLogicalKey(current.message))}"]`,
            );
          if (!el) {
            return null;
          }
          const rect = el.getBoundingClientRect();
          const bounds = container.getBoundingClientRect();
          // Message scrolled out of the list viewport → dismiss the menu.
          if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
            return null;
          }
          const x = Math.min(rect.left + (current.anchorOffsetX ?? 0), window.innerWidth - 126);
          const y = Math.min(
            Math.max(rect.top + (current.anchorOffsetY ?? 0), 8),
            window.innerHeight - 84,
          );
          return { ...current, x, y };
        });
      });
    }

    scroll.addEventListener('scroll', reposition, { passive: true });
    return () => {
      scroll.removeEventListener('scroll', reposition);
      if (frame) {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [tabActive, contextMenuMessageKey, contextMenuVariant, messageScrollRef]);

  useLayoutEffect(() => {
    if (!tabActive || (!emojiOpen && !fontOpen)) {
      return;
    }

    function closeComposerPickerFromOutside(event: globalThis.PointerEvent) {
      if (hasActiveModal() || topSurface(document)?.matches('.weq-conversation-actions-layer'))
        return;
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        emojiOpen &&
        !emojiPanelRef.current?.contains(target) &&
        !emojiButtonRef.current?.contains(target) &&
        !expandedEmojiButtonRef.current?.contains(target) &&
        !toolsButtonRef.current?.contains(target)
      )
        setEmojiOpen(false);
      if (
        fontOpen &&
        !fontPanelRef.current?.contains(target) &&
        !fontButtonRef.current?.contains(target) &&
        !expandedFontButtonRef.current?.contains(target)
      )
        setFontOpen(false);
    }

    function closeComposerPickerOnEscape(event: globalThis.KeyboardEvent) {
      if (
        event.defaultPrevented ||
        hasActiveModal() ||
        topSurface(document)?.matches('.weq-conversation-actions-layer')
      )
        return;
      if (event.key === 'Escape') {
        if (fontOpen && fontPanelRef.current?.contains(document.activeElement))
          (mobileComposerExpanded ? expandedFontButtonRef : fontButtonRef).current?.focus();
        setEmojiOpen(false);
        setFontOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeComposerPickerFromOutside, true);
    document.addEventListener('keydown', closeComposerPickerOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeComposerPickerFromOutside, true);
      document.removeEventListener('keydown', closeComposerPickerOnEscape);
    };
  }, [tabActive, emojiOpen, fontOpen, mobileComposerExpanded]);

  useLayoutEffect(() => {
    if (!tabActive || !toolsOpen) {
      return;
    }

    function closeToolsFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        toolsPanelRef.current?.contains(target) ||
        toolsButtonRef.current?.contains(target) ||
        emojiButtonRef.current?.contains(target) ||
        expandedEmojiButtonRef.current?.contains(target)
      ) {
        return;
      }
      setToolsOpen(false);
    }

    function closeToolsOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        setToolsOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeToolsFromOutside, true);
    document.addEventListener('keydown', closeToolsOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeToolsFromOutside, true);
      document.removeEventListener('keydown', closeToolsOnEscape);
    };
  }, [tabActive, toolsOpen]);

  useLayoutEffect(() => {
    if (tabActive && compactHeader && !voiceOpen) scheduleMobileComposerMeasureRef.current();
  }, [tabActive, compactHeader, voiceOpen]);

  useLayoutEffect(() => {
    setVoiceComposer((current) => (current?.conversationId === conversationId ? current : null));
  }, [conversationId]);

  useLayoutEffect(() => {
    if (!tabActive || !returnId || conversationId !== returnId) return;
    setComposerCollapsed(false);
    setMobileComposerExpanded(false);
    setFlashOpen(false);
    openVoiceComposer(returnId);
    setReturnId(null);
  }, [conversationId, openVoiceComposer, returnId, setReturnId, tabActive]);

  // 闪传文件框：点到外面 / Esc 就收起来（与语音 / ark 面板同一套交互）。
  // 灯箱在面板内部，所以点灯箱不会被误判成「点到外面」。
  useLayoutEffect(() => {
    if (!tabActive || !flashOpen) return;

    function closeFlashFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (flashPanelRef.current?.contains(target) || flashButtonRef.current?.contains(target)) {
        return;
      }
      // 灯箱 `createPortal` 到 document.body（见 FlashComposer 的注释）：DOM 上已经
      // 不算面板的子孙了。不认它会点一下灯箱就把整份草稿关掉。
      if (target instanceof Element && target.closest('.flash-lightbox') !== null) {
        return;
      }
      setFlashOpen(false);
    }

    function closeFlashOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      // 灯箱自己处理 Esc（只退回文件框）；它开着时这一层不要再抢。
      if (document.querySelector('.flash-lightbox')) return;
      setFlashOpen(false);
    }

    document.addEventListener('pointerdown', closeFlashFromOutside, true);
    document.addEventListener('keydown', closeFlashOnEscape);
    // 灯箱打开时不允许误关：合成/发送中也不关（见 FlashComposer 自己的 Esc 处理）。
    return () => {
      document.removeEventListener('pointerdown', closeFlashFromOutside, true);
      document.removeEventListener('keydown', closeFlashOnEscape);
    };
  }, [tabActive, flashOpen]);

  useLayoutEffect(() => {
    if (!tabActive || !arkOpen) {
      return;
    }

    function closeLinkFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        arkPanelRef.current?.contains(target) ||
        arkButtonRef.current?.contains(target) ||
        emojiButtonRef.current?.contains(target) ||
        toolsButtonRef.current?.contains(target) ||
        // 好友 / 群的选择下拉挂在 document.body 上（不被预览区截断），在 DOM 里
        // 已经不算面板的子孙了；不认它的话，点一行联系人会先把整个面板关掉。
        (target instanceof Element && target.closest('.ark-contact-list') !== null)
      ) {
        return;
      }
      setArkOpen(false);
    }

    function closeLinkOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        setArkOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeLinkFromOutside, true);
    document.addEventListener('keydown', closeLinkOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeLinkFromOutside, true);
      document.removeEventListener('keydown', closeLinkOnEscape);
    };
  }, [tabActive, arkOpen]);

  useLayoutEffect(() => {
    if (!tabActive || !redPacketOpen) {
      return;
    }

    function closeRedPacketFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        redPacketPanelRef.current?.contains(target) ||
        redPacketButtonRef.current?.contains(target)
      ) {
        return;
      }
      setRedPacketOpen(false);
    }

    function closeRedPacketOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        setRedPacketOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeRedPacketFromOutside, true);
    document.addEventListener('keydown', closeRedPacketOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeRedPacketFromOutside, true);
      document.removeEventListener('keydown', closeRedPacketOnEscape);
    };
  }, [tabActive, redPacketOpen]);

  /** 「位置」菜单 / 两个位置面板的点外关闭。 */
  const isLocationTrigger = useCallback(
    (target: Node): boolean => Boolean(locationMenuButtonRef.current?.contains(target)),
    [],
  );

  // 「发送位置」面板：点外面 / Esc 关闭。
  useLayoutEffect(() => {
    if (!tabActive || !locationCardOpen) {
      return;
    }

    function closeLocationCardFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node) || isLocationTrigger(target)) {
        return;
      }
      if (locationCardPanelRef.current?.contains(target)) {
        return;
      }
      setLocationCardOpen(false);
    }

    function closeLocationCardOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape' && !hasActiveModal()) {
        setLocationCardOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeLocationCardFromOutside, true);
    document.addEventListener('keydown', closeLocationCardOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeLocationCardFromOutside, true);
      document.removeEventListener('keydown', closeLocationCardOnEscape);
    };
  }, [tabActive, locationCardOpen, isLocationTrigger]);

  // 位置共享面板：点外面 / Esc 关闭。模态（灯箱等）开着时不抢 Esc。
  useLayoutEffect(() => {
    if (!tabActive || !locationShareOpen) {
      return;
    }

    function closeLocationShareFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (locationSharePanelRef.current?.contains(target) || isLocationTrigger(target)) {
        return;
      }
      setLocationShareOpen(false);
    }

    function closeLocationShareOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape' && !hasActiveModal()) {
        setLocationShareOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeLocationShareFromOutside, true);
    document.addEventListener('keydown', closeLocationShareOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeLocationShareFromOutside, true);
      document.removeEventListener('keydown', closeLocationShareOnEscape);
    };
  }, [tabActive, locationShareOpen, isLocationTrigger]);

  // 附件跟着会话走：切会话时清掉上一条会话的待发送素材（预览地址一并释放）。
  const mediaAttachmentRef = useRef<ComposerAttachment[]>([]);
  mediaAttachmentRef.current = mediaAttachments;
  const updateMediaAttachments = useCallback((next: ComposerAttachment[]) => {
    mediaAttachmentRef.current = next;
    setMediaAttachments(next);
  }, []);
  const clearMediaAttachments = useCallback(() => {
    for (const attachment of mediaAttachmentRef.current) releaseAttachment(attachment);
    updateMediaAttachments([]);
  }, [updateMediaAttachments]);
  const inlineImagesRef = useRef<ComposerAttachment[]>([]);
  const inlineImageScope = useRef<{ account: string; conversation: string } | null>(null);
  const retainedSendUrlsRef = useRef(new Set<string>());
  const reeditObjectUrlsRef = useRef<string[]>([]);
  const reeditLocalsRef = useRef<LocalMediaRef[]>([]);
  const reeditAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => reeditAbortRef.current?.abort(), [conversation?.id, user.id]);
  /** 释放所有内联图片的预览地址（发送成功 / 切会话 / 卸载时）。 */
  const releaseInlineImages = useCallback(() => {
    const scope = inlineImageScope.current;
    if (scope) {
      const ids = inlineImagesRef.current.flatMap((image) =>
        image.draftAssetId ? [image.draftAssetId] : [],
      );
      // 替换草稿会在同一轮写入新正文；清理必须读取交接后的快照。
      queueMicrotask(() => {
        void removeUnusedComposerImages(scope.account, scope.conversation, ids).catch(() => {});
      });
    }
    inlineImageScope.current = null;
    for (const item of inlineImagesRef.current) releaseAttachment(item);
    inlineImagesRef.current = [];
    for (const url of reeditObjectUrlsRef.current) releaseObjectUrl(url);
    reeditObjectUrlsRef.current = [];
  }, []);
  useEffect(() => {
    if (sending) return;
    const referenced = new Set(
      messages.flatMap((message) =>
        (message.composerDraft?.locals ?? []).flatMap((local) => [local.key, local.previewUrl]),
      ),
    );
    for (const url of retainedSendUrlsRef.current) {
      if (referenced.has(url)) continue;
      releaseObjectUrl(url);
      retainedSendUrlsRef.current.delete(url);
    }
  }, [messages, sending]);
  const attachmentConversationRef = useRef<string | null>(null);
  useEffect(() => {
    const conversationId = conversation?.id ?? null;
    if (attachmentConversationRef.current === conversationId) {
      return;
    }
    attachmentConversationRef.current = conversationId;
    reeditLocalsRef.current = [];
    releaseInlineImages();
    clearMediaAttachments();
    setPendingSuperEmoji(null);
    setFlashOpen(false);
    // 引用也跟着会话走：换了会话就不能再引用上一条会话里的消息了。
    setPendingQuote(null);
    setComposerMenu(null);
    setAttachmentError(null);
    setComposerSendNotice(null);
    setDropActive(false);
  }, [conversation?.id, releaseInlineImages, clearMediaAttachments]);

  useEffect(() => {
    const sequence = ++draftMediaRestore.current;
    const source = bodyRef.current;
    const ids = composerAssetIds(source);
    if (
      draftMediaFingerprint === '[]' ||
      !draftConversationId ||
      !ids.size ||
      [...ids].every((id) => inlineImagesRef.current.some((image) => image.id === id))
    ) {
      setRestoringDraftMedia(false);
      return;
    }
    setRestoringDraftMedia(true);
    let active = true;
    void restoreComposerImages(
      draftMediaScope,
      draftConversationId,
      source,
      undefined,
      user.identityValue,
    )
      .then((result) => {
        if (!active || sequence !== draftMediaRestore.current) {
          for (const image of result.images) releaseAttachment(image);
          return;
        }
        const ids = composerAssetIds(bodyRef.current);
        const retained = result.images.filter((image) => ids.has(image.id));
        for (const image of result.images) if (!ids.has(image.id)) releaseAttachment(image);
        const replaced = new Set(retained.map((image) => image.id));
        for (const image of inlineImagesRef.current)
          if (replaced.has(image.id)) releaseAttachment(image);
        inlineImagesRef.current = [
          ...inlineImagesRef.current.filter((image) => !replaced.has(image.id)),
          ...retained,
        ];
        inlineImageScope.current = {
          account: draftMediaScope,
          conversation: draftConversationId,
        };
        const next = result.rewrite(bodyRef.current);
        // 只刷新本次页面的预览地址，不把恢复动作当成新输入或重新上传。
        updateComposerSnapshot(next);
        for (const editor of [composerEditorRef.current, expandedComposerEditorRef.current])
          if (editor) refreshComposerImagePreviews(editor, result.rewrite);
        setRestoringDraftMedia(false);
      })
      .catch(() => {
        if (!active) return;
        pushToast({
          key: 'composer-draft-media',
          tone: 'error',
          title: '草稿图片恢复失败',
          detail: '原稿与素材未清理，请暂时不要发送含未恢复图片的内容。',
        });
        // 不允许把缺少真实素材的图片占位当作完整消息发出。
      });
    return () => {
      active = false;
    };
  }, [
    draftConversationId,
    draftMediaScope,
    user.identityValue,
    draft,
    draftMediaFingerprint,
    pushToast,
    updateComposerSnapshot,
  ]);

  useLayoutEffect(
    () => () => {
      releaseInlineImages();
      for (const url of retainedSendUrlsRef.current) releaseObjectUrl(url);
      retainedSendUrlsRef.current.clear();
      for (const attachment of mediaAttachmentRef.current) releaseAttachment(attachment);
    },
    [releaseInlineImages],
  );

  useLayoutEffect(() => {
    if (!tabActive || !mentionMenu) {
      return;
    }

    function closeMentionFromOutside(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        mentionMenuRef.current?.contains(target) ||
        composerEditorRef.current?.contains(target) ||
        expandedComposerEditorRef.current?.contains(target)
      ) {
        return;
      }
      setMentionMenu(null);
    }

    document.addEventListener('pointerdown', closeMentionFromOutside, true);
    return () => {
      document.removeEventListener('pointerdown', closeMentionFromOutside, true);
    };
  }, [tabActive, mentionMenu]);

  function currentComposerEditor() {
    if (mobileComposerExpanded) {
      return expandedComposerEditorRef.current ?? composerEditorRef.current;
    }
    return composerEditorRef.current;
  }

  function saveComposerSelection(editor = currentComposerEditor()) {
    const selection = window.getSelection();
    if (!editor || !selection || selection.rangeCount === 0) {
      return;
    }

    const range = selection.getRangeAt(0);
    if (isNodeInside(editor, range.startContainer) && isNodeInside(editor, range.endContainer)) {
      composerSelectionRef.current = range.cloneRange();
    }
  }

  function composerPreviewImage(event: ReactMouseEvent<HTMLDivElement>) {
    const editor = event.currentTarget;
    const ElementClass = editor.ownerDocument.defaultView?.Element;
    if (!ElementClass || !(event.target instanceof ElementClass)) return null;
    const image = event.target.closest<HTMLImageElement>(
      'img.composer-inline-attachment, img.composer-sticker-token',
    );
    return image && editor.contains(image) ? image : null;
  }

  function prepareComposerImagePreview(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || !composerPreviewImage(event)) return;
    saveComposerSelection(event.currentTarget);
    event.preventDefault();
  }

  function previewComposerImage(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const image = composerPreviewImage(event);
    if (!image) return;
    event.preventDefault();
    event.stopPropagation();
    const editor = event.currentTarget;
    const owner = editor.ownerDocument;
    const range = composerSelectionRef.current?.cloneRange();
    const id = conversation?.id;
    openMediaPreview({
      items: [
        {
          key: image.currentSrc || image.src,
          kind: 'image',
          src: image.currentSrc || image.src,
          title: image.alt,
          ocr: null,
        },
      ],
      ownerDocument: owner,
      onClose: () => {
        owner.defaultView?.requestAnimationFrame(() => {
          if (!editor.isConnected || owner.defaultView?.closed || !isActiveConversation(id)) return;
          if (
            range &&
            isNodeInside(editor, range.startContainer) &&
            isNodeInside(editor, range.endContainer)
          ) {
            editor.focus({ preventScroll: true });
            const selection = owner.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            composerSelectionRef.current = range.cloneRange();
          } else focusComposerEnd(editor);
        });
      },
    });
  }

  function syncComposerBody(editor = currentComposerEditor(), autoReplaceSlash = false) {
    if (!editor) {
      return;
    }

    saveComposerSelection(editor);
    const triggers = composerMenuTriggers(editor);
    if (
      autoReplaceSlash &&
      triggers.slash?.query &&
      preferenceValue('slashEmojiAutoReplace') &&
      !currentPreference.blocked &&
      !sending
    ) {
      const trigger = triggers.slash;
      const key = `${trigger.start}:${trigger.end}:${trigger.query}`;
      if (key !== slashDismissed.current) {
        const exact = searchSlashEmojis(shortcuts.data?.faces ?? [], trigger.query).filter(
          (item) => item.code === trigger.query.toLowerCase(),
        );
        if (exact.length === 1 && exact[0]) {
          insertEmoji(systemFaceItem(exact[0].id, exact[0].desc), trigger);
          setSlashMenu(null);
          return;
        }
      }
    }
    setComposerBody(serializeComposer(editor));
    if (editor === composerEditorRef.current) {
      scheduleMobileComposerMeasure(editor);
    }
    updateComposerMenus(editor, triggers);
  }

  function composerMenuTriggers(editor: HTMLElement | null) {
    return getActiveComposerTriggers(editor, composerSelectionRef.current, {
      mention: conversation?.type === 'group',
      slash: tabActive && slashEnabled && !composerComposing.current,
    });
  }

  function updateComposerMenus(
    editor: HTMLDivElement | null,
    triggers = composerMenuTriggers(editor),
  ) {
    updateMentionMenu(triggers.mention);
    if (!editor || !tabActive || !slashEnabled || composerComposing.current) {
      setSlashMenu(null);
      return;
    }
    const trigger = triggers.slash;
    const key = trigger ? `${trigger.start}:${trigger.end}:${trigger.query}` : null;
    if (slashDismissed.current && slashDismissed.current !== key) slashDismissed.current = null;
    if (!trigger || key === slashDismissed.current) {
      setSlashMenu(null);
      return;
    }
    setSlashMenu((current) => ({
      ...trigger,
      editor,
      activeIndex:
        current?.query === trigger.query && current.start === trigger.start
          ? current.activeIndex
          : 0,
    }));
  }

  function insertSlashEmoji(item: SlashEmojiFace) {
    if (!slashMenu || currentPreference.blocked || sending) return;
    const trigger = getActiveComposerSlashTrigger(slashMenu.editor, composerSelectionRef.current);
    if (
      !trigger ||
      trigger.start !== slashMenu.start ||
      trigger.end !== slashMenu.end ||
      trigger.query !== slashMenu.query
    ) {
      setSlashMenu(null);
      return;
    }
    insertEmoji(systemFaceItem(item.id, item.desc), trigger);
    setSlashMenu(null);
  }

  function insertComposerText(value: string, focus = true) {
    const editor = currentComposerEditor();
    if (!editor) {
      setComposerBody(`${bodyRef.current}${value}`);
      return;
    }

    const range = insertComposerNode(
      editor,
      document.createTextNode(value),
      composerSelectionRef.current,
      focus,
    );
    syncComposerBody();
    if (!focus && range) composerSelectionRef.current = range;
  }

  function insertMention(member: GroupMember, replaceTrigger = true) {
    if (
      conversation?.type !== 'group' ||
      currentPreference.blocked ||
      sending ||
      (member.id === 'all' && !atAllMention.selectable)
    ) {
      return;
    }

    const editor = currentComposerEditor();
    const label = mentionText(member);
    if (!editor) {
      setComposerBody(`${bodyRef.current}${label} `);
      setMentionMenu(null);
      return;
    }

    const trigger = replaceTrigger
      ? getActiveComposerMentionTrigger(editor, composerSelectionRef.current)
      : null;
    const token = document.createElement('span');
    token.className = cn('composer-mention-token');
    token.contentEditable = 'false';
    token.dataset.chatMention = label;
    token.dataset.weqAtUid = member.id;
    // 真正的 @ 语义（uid/uin）靠元素 token 带走：序列化时原样取回，发送时还原成
    // `at` 元素。只留 label 的话发出去会退化成一串纯文本 `@昵称`，不会真的提醒对方。
    const mentionUin = /^\d+$/.test(member.identityValue)
      ? Number(member.identityValue)
      : undefined;
    token.dataset.chatToken = elementToToken({
      kind: 'at',
      textContent: label,
      atTargetUid: member.id,
      ...(member.id === 'all' ? { all: true } : {}),
      ...(mentionUin ? { atTargetUin: mentionUin } : {}),
    });
    token.textContent = label;

    if (trigger) {
      replaceComposerTextRange(editor, trigger.start, trigger.end, [
        token,
        document.createTextNode(' '),
      ]);
    } else {
      insertComposerNode(editor, token, composerSelectionRef.current);
      insertComposerNode(editor, document.createTextNode(' '), null);
    }

    syncComposerBody(editor);
    setMentionMenu(null);
  }

  /** 头像菜单「@他」：把 `@昵称 ` 写进输入框（没有活动的 @ 触发词就插在光标处）。 */
  function mentionAvatar(sender: User) {
    setAvatarMenu(null);
    if (isMobileWebComposer()) setComposerCollapsed(false);
    insertMention(sender as GroupMember);
    window.requestAnimationFrame(() => focusComposerEnd(currentComposerEditor()));
  }

  /**
   * 头像菜单「戳一戳」：群聊戳成员 / 私聊戳对方或**自己**（OIDB 0xED3_1）。
   *
   * 被戳的人在协议里是 `uin`、AIO 是 `friendUin`，两者可以不同（SnowLuma 的
   * friend poke 就是 `uin = targetUin ?? peerUin`、`friendUin = peerUin`；群聊
   * 也是同一套形状 —— 群号 + 被戳成员）。所以右键**自己的**头像时，`friendUin`
   * 仍填对方、被戳人换成自己 = 戳自己。之前私聊分支把被戳人写死成对方，导致
   * 戳自己也会戳到对方。
   */
  function pokeAvatar(sender: User) {
    if (!conversation || (conversation.type !== 'group' && conversation.type !== 'direct')) return;
    setAvatarMenu(null);
    if (!conversation) {
      return;
    }
    const targetId =
      conversation.type === 'group'
        ? conversation.group.identityValue
        : conversation.otherUser.identityValue;
    // 私聊里「被戳的人」可能是对方，也可能是我（右键自己的头像）。sender 是
    // 已解析好的 User：命中「自己」的身份集合（`self:<uin>` / uin / uid）即戳自己。
    const pokingSelf =
      conversation.type === 'direct' &&
      isSelfIdentity(new Set(selfIdentityValues(user)), sender.id);
    const params =
      conversation.type === 'group'
        ? { peerType: 'group' as const, targetId, targetUin: sender.identityValue }
        : {
            peerType: 'c2c' as const,
            targetId,
            ...(pokingSelf ? { targetUin: user.identityValue } : {}),
          };
    const finish = atLatest ? beginInlineAction('timeline:poke', '正在戳一戳') : () => {};
    sendPoke.mutate(params, {
      onSettled: finish,
      onError: (error) => {
        pushToast({
          tone: 'error',
          title: '戳一戳失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  function openAvatarMenu(event: ReactMouseEvent, sender: User) {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu(null);
    window.getSelection()?.removeAllRanges();
    const target = event.currentTarget;
    const HTMLElementType = target.ownerDocument.defaultView?.HTMLElement;
    setAvatarMenu({
      sender,
      x: Math.min(event.clientX, window.innerWidth - 140),
      y: Math.min(event.clientY, window.innerHeight - 72),
      anchor: HTMLElementType && target instanceof HTMLElementType ? target : null,
    });
  }

  function renderedMessage(id: string) {
    return messageScrollRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(id)}"]`,
    );
  }

  function messageReactionBlockedReason(message: Message): string | null {
    if (grayTipOf(message)) return '系统消息不支持贴表情';
    if (conversation?.type !== 'group') return '只有群消息支持贴表情';
    if (reactionRequestPending.current || reactionFeedback.pending) return '正在处理表情回应';
    return (
      outgoingActionBlockReason(message) ??
      reactionBlockedReason ??
      (Number.isSafeInteger(Number(message.msgSeq)) && Number(message.msgSeq) > 0
        ? null
        : '这条消息缺少会话内序号，无法贴表情')
    );
  }

  function changeMessageReaction(message: Message, code: string, isSet: boolean) {
    const current = resolveLiveMessage(visibleMessages, message, false);
    if (!current || !conversation || conversation.type !== 'group') return;
    const reason = messageReactionBlockedReason(current);
    if (reason) {
      pushToast({ tone: 'warning', message: reason });
      return;
    }
    if (!isSet && !current.setEmojiList?.some((item) => item.emojiId === code && item.isSelfSet))
      return;
    reactionRequestPending.current = true;
    const scope = actionScope;
    const feedback = reactionFeedback.begin(
      current.id,
      code,
      isSet,
      current.setEmojiList,
      (item) => {
        animateReactionConfirmation(renderedMessage(current.id), code, isSet, Boolean(item));
      },
    );
    setMessageReaction.mutate(
      {
        ...recallBinding,
        groupId: conversation.group.identityValue,
        sequence: Number(current.msgSeq),
        code,
        isSet,
      },
      {
        onSuccess: () => {
          if (actionScopeRef.current !== scope) return;
          feedback.acknowledge();
          if (isSet) void emojiUtils.account.emojiPanel.recentReactions.invalidate();
        },
        onError: (error) => {
          feedback.cancel();
          if (actionScopeRef.current !== scope) return;
          pushToast({
            tone: 'error',
            title: isSet ? '贴表情失败' : '撤回贴表情失败',
            detail: error instanceof Error ? error.message : String(error),
          });
        },
        onSettled: () => {
          reactionRequestPending.current = false;
        },
      },
    );
  }

  /** 头像是否是「我」——按身份串集合判定（id / uin / uid 任一命中）。 */
  function isSelfAvatar(sender: User): boolean {
    if (sender.id === user.id) {
      return true;
    }
    return isSelfIdentity(new Set(selfIdentityValues(user)), sender.id);
  }

  /**
   * 取群管理协议需要的目标 uid。别人 = 发送者 uid（群消息 sender.id 就是 uid）；
   * 自己 = 当前账号 uid，全局资料里没有时退回成员表按 uin 反查。
   */
  function groupTargetUid(sender: User): string | null {
    if (!isSelfAvatar(sender)) {
      const identities = [
        ...new Set(
          [sender.id, sender.uid].filter((identity): identity is string =>
            Boolean(identity && /^u_[A-Za-z0-9_-]+$/.test(identity)),
          ),
        ),
      ];
      return identities.length === 1 ? (identities[0] ?? null) : null;
    }
    if (user.uid) {
      return user.uid;
    }
    if (conversation?.type === 'group') {
      const me = conversation.members.find(
        (m) => m.identityValue === user.identityValue || m.uin === user.identityValue,
      );
      return me?.id ?? null;
    }
    return null;
  }

  /**
   * 名片／头衔与资料卡共用展示规则；踢人、禁言等仍要求目标职权更低。
   */
  function avatarModerationFlags(sender: User): {
    showChangeCard: boolean;
    showChangeTitle: boolean;
    showKick: boolean;
    showMute: boolean;
    showSetAdmin: boolean;
    showUnsetAdmin: boolean;
  } | null {
    if (conversation?.type !== 'group') {
      return null;
    }
    const myRole = groupOperations.data
      ? groupOperations.data.role
      : conversation.group.roleKnown === false
        ? null
        : conversation.group.role;
    const targetUid = groupTargetUid(sender);
    const targetMember = conversation.members.find((member) =>
      selfIdentityValues(member).some((identity) => selfIdentityValues(sender).includes(identity)),
    );
    const senderRole =
      'role' in sender &&
      (sender.role === 'owner' || sender.role === 'admin' || sender.role === 'member')
        ? sender.role
        : undefined;
    const targetRole = isSelfAvatar(sender) ? myRole : (targetMember?.role ?? senderRole);
    const editing = groupMemberEditing(myRole, targetRole, isSelfAvatar(sender));
    const validUid = Boolean(targetUid && /^u_[A-Za-z0-9_-]+$/.test(targetUid));
    if (isSelfAvatar(sender)) {
      return {
        showChangeCard: editing.card && validUid,
        showChangeTitle: editing.title && validUid,
        showKick: false,
        showMute: false,
        showSetAdmin: false,
        showUnsetAdmin: false,
      };
    }
    const operationContext = {
      ...groupOperations.data,
      role: myRole,
      targetRole,
      isSelf: isSelfAvatar(sender),
    };
    const canModerate = groupPermission('mute', { role: myRole, targetRole });
    return {
      showChangeCard: editing.card && validUid,
      showChangeTitle: editing.title && validUid,
      showKick: groupPermission('kick', operationContext),
      showMute: canModerate,
      showSetAdmin: canModerate && myRole === 'owner' && targetRole === 'member',
      showUnsetAdmin: canModerate && myRole === 'owner' && targetRole === 'admin',
    };
  }

  /**
   * 右键消息「撤回」的可用性。
   *   - 私聊 / 群聊：自己的消息都显示；群聊里群主 / 管理员对**任何**消息都显示（越级）。
   *   - 本人普通文本超出通常时限时，由用户确认后交给 QQ 裁决。
   * 返回 `show=false` 表示不出现；`reason` 非空表示置灰，`warning` 提交前确认。
   */
  function recallAvailability(message: Message): {
    show: boolean;
    reason: string | null;
    warning?: string;
  } {
    if (!conversation || grayTipOf(message)) {
      return { show: false, reason: null };
    }
    const mine = isSelfIdentity(new Set(selfIdentityValues(user)), message.senderId);
    const role =
      conversation.type === 'group'
        ? groupOperations.data
          ? groupOperations.data.role
          : conversation.group.role
        : null;
    const elevated =
      conversation.type === 'group' &&
      (role === 'owner' || role === 'admin' || groupOperations.data?.temporaryRecall === true);
    if (!mine && !elevated) {
      return { show: false, reason: null };
    }
    if (
      message.source === 'roaming' &&
      !(conversation.type === 'direct' && message.ntSeqVerified === true)
    ) {
      return { show: true, reason: '漫游消息缺少已确认的撤回定位，等待 QQ 同步后重试' };
    }
    if (moderationBlockedReason) {
      return { show: true, reason: moderationBlockedReason };
    }
    const pendingReason = outgoingActionBlockReason(message);
    if (pendingReason) return { show: true, reason: pendingReason };
    const seq = Number((message as { msgSeq?: unknown }).msgSeq);
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      return { show: true, reason: '这条消息缺少会话内序号，无法撤回' };
    }
    if (conversation.type === 'direct') {
      const clientSeq = Number(message.clientSeq);
      const random = Number(message.msgRandom);
      if (
        !Number.isSafeInteger(clientSeq) ||
        clientSeq <= 0 ||
        !Number.isSafeInteger(random) ||
        random < 0 ||
        random > 0xffff_ffff ||
        !Number.isFinite(Date.parse(message.createdAt))
      ) {
        return { show: true, reason: '这条私聊消息缺少完整定位信息，等待 QQ 同步后重试' };
      }
    }
    const target =
      conversation.type === 'group'
        ? conversation.members.find((member) =>
            selfIdentityValues(member).includes(message.senderId),
          )
        : undefined;
    const senderRole = message.sender && 'role' in message.sender ? message.sender.role : undefined;
    const targetRole =
      target?.role ??
      (senderRole === 'owner' || senderRole === 'admin' || senderRole === 'member'
        ? senderRole
        : undefined);
    const sentAt = Date.parse(message.createdAt);
    return {
      show: true,
      ...recallPermission({
        kind: conversation.type === 'group' ? 'group' : 'c2c',
        mine,
        role,
        recallAllowed: groupOperations.data?.recallAllowed,
        temporaryRecall: groupOperations.data?.temporaryRecall,
        targetRole,
        file: message.qqElements?.some((element) => element.type === 'file') === true,
        plainText:
          Boolean(message.qqElements?.length) &&
          message.qqElements?.every((element) => element.type === 'text'),
        ageMs: Number.isFinite(sentAt) ? Date.now() - sentAt : undefined,
      }),
    };
  }

  /** 撤回一条消息。不做乐观渲染，只把结果 toast 出来，等 QQ 同步翻新会话。 */
  function recallMessageFor(
    message: Message,
    options?: {
      binding: { expectedAccountUin: string; expectedAccountConfigId: string };
      quiet?: boolean;
      confirmedTimeWarning?: boolean;
    },
  ): Promise<boolean> {
    setContextMenu(null);
    const current =
      resolveLiveMessage(visibleMessages, message, conversation?.type === 'direct') ??
      (options ? selection.messageCache.get(message.id) : undefined);
    if (!current || grayTipOf(current)) return Promise.resolve(false);
    message = current;
    const availability = recallAvailability(message);
    if (!availability.show || availability.reason) {
      if (availability.reason && !options?.quiet)
        pushToast({ tone: 'warning', message: availability.reason });
      return Promise.resolve(false);
    }
    if (availability.warning && !options?.confirmedTimeWarning) {
      if (options || !recallBinding) return Promise.resolve(false);
      const binding = recallBinding;
      return useDialog
        .getState()
        .confirm('尝试撤回消息', availability.warning, { danger: 'outline' })
        .then((confirmed) =>
          confirmed && recallScopeRef.current === recallScope
            ? latestRecallMessageFor.current(message, { binding, confirmedTimeWarning: true })
            : false,
        );
    }
    if (
      !conversation ||
      (conversation.type !== 'group' && conversation.type !== 'direct') ||
      moderationBlockedReason
    ) {
      return Promise.resolve(false);
    }
    const seq = Number((message as { msgSeq?: unknown }).msgSeq);
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      pushToast({ tone: 'warning', message: '这条消息缺少会话内序号，无法撤回' });
      return Promise.resolve(false);
    }
    const random = Number((message as { msgRandom?: unknown }).msgRandom) || 0;
    const timestamp = Math.floor(Date.parse(message.createdAt) / 1000) || 0;
    const params =
      conversation.type === 'group'
        ? {
            kind: 'group' as const,
            conv: conversation.group.identityValue,
            sequence: seq,
            ...(random > 0 ? { random } : {}),
          }
        : {
            kind: 'c2c' as const,
            conv: conversation.otherUser.id,
            sequence: seq,
            clientSequence: Number(message.clientSeq),
            ...(random > 0 ? { random } : {}),
            ...(timestamp > 0 ? { timestamp } : {}),
          };
    const finish = beginInlineAction(message.id, '正在撤回消息');
    if (options) {
      return recallMessage
        .mutateAsync({ ...params, ...options.binding })
        .then(() => true)
        .catch((error) => {
          if (!options.quiet)
            pushToast({
              tone: 'error',
              title: '撤回失败',
              detail: error instanceof Error ? error.message : String(error),
            });
          return false;
        })
        .finally(finish);
    }
    return new Promise((resolve) => {
      recallMessage.mutate(params, {
        onSettled: finish,
        onSuccess: () => {
          pushToast({
            tone: 'success',
            title: '已提交撤回请求',
            detail: '以 QQ 后续同步结果为准。',
            source: messageNotificationSource(conversation, message, recallBinding ?? undefined),
          });
          resolve(true);
        },
        onError: (error) => {
          pushToast({
            tone: 'error',
            title: '撤回失败',
            detail: error instanceof Error ? error.message : String(error),
          });
          resolve(false);
        },
      });
    });
  }

  const latestRecallMessageFor = useRef(recallMessageFor);
  latestRecallMessageFor.current = recallMessageFor;
  const latestRecallAvailability = useRef(recallAvailability);
  latestRecallAvailability.current = recallAvailability;

  async function recallSelectedMessages(
    messages: Message[],
    approvedWarnings: ReadonlySet<string>,
  ) {
    if (
      !recallBinding ||
      recallScopeRef.current !== recallScope ||
      recallRun.current ||
      moderationBlockedReason ||
      !messages.length
    )
      return;
    const token = {},
      scope = recallScope,
      binding = { ...recallBinding };
    recallRun.current = token;
    setRecallBusy(true);
    const current = () => recallScopeRef.current === scope && recallRun.current === token;
    try {
      if (
        !(await useDialog
          .getState()
          .confirm(
            '撤回所选消息',
            `将依次向 QQ 提交 ${messages.length} 条消息的撤回请求，是否继续？`,
            { danger: 'outline' },
          )) ||
        !current()
      )
        return;
      const processed: string[] = [];
      let failed = 0;
      for (const message of messages) {
        if (!current()) break;
        const ok = await latestRecallMessageFor.current(message, {
          binding,
          quiet: true,
          confirmedTimeWarning: approvedWarnings.has(message.id),
        });
        if (ok) processed.push(message.id);
        else {
          failed++;
          break;
        }
      }
      if (!current()) return;
      if (processed.length) {
        const submitted = new Set(processed);
        if ([...selection.selectedIdsRef.current].every((id) => submitted.has(id))) exitSelection();
        else {
          selection.removeSelectedIds(processed);
          if (selectionAnchor.current && submitted.has(selectionAnchor.current))
            selectionAnchor.current = null;
        }
      }
      pushToast({
        tone: failed ? 'warning' : 'success',
        title: `已提交 ${processed.length} 条撤回请求${failed ? `，${failed} 条未完成` : ''}`,
        detail: failed
          ? `已停止后续提交，${messages.length - processed.length} 条消息保留在选区中，不会自动重试。以 QQ 后续同步结果为准。`
          : '以 QQ 后续同步结果为准。',
      });
    } finally {
      if (recallRun.current === token) {
        recallRun.current = null;
        setRecallBusy(false);
      }
    }
  }

  /**
   * 群管理：改群昵称 / 踢人 —— 弹窗挂在应用层（与群公告 / 群精华同层），
   * 这里只负责解析目标 uid 并上报意图，不再自己开灯箱。
   */
  function startCardEdit(sender: User) {
    setAvatarMenu(null);
    if (conversation?.type !== 'group' || !avatarModerationFlags(sender)?.showChangeCard) {
      return;
    }
    const targetUid = groupTargetUid(sender);
    if (!targetUid) {
      pushToast({ tone: 'warning', message: '拿不到该成员的 uid，无法修改群昵称' });
      return;
    }
    onRenameGroupMember?.(conversation, sender, targetUid);
  }

  function startTitleEdit(sender: User) {
    setAvatarMenu(null);
    if (conversation?.type !== 'group' || conversation.group.role !== 'owner') return;
    const targetUid = groupTargetUid(sender);
    if (!targetUid || !/^u_[A-Za-z0-9_-]+$/.test(targetUid)) {
      pushToast({ tone: 'warning', message: '拿不到该成员的 uid，无法编辑头衔' });
      return;
    }
    onChangeGroupMemberTitle?.(conversation, sender, targetUid);
  }

  function startKick(sender: User) {
    setAvatarMenu(null);
    if (conversation?.type !== 'group') {
      return;
    }
    if (restrictedSource) {
      if (sender.clone && onKickGroupMember && sendAvailable)
        onKickGroupMember(conversation, sender, sender.id);
      return;
    }
    if (!avatarModerationFlags(sender)?.showKick) return;
    const targetUid = groupTargetUid(sender);
    if (!targetUid) {
      pushToast({ tone: 'warning', message: '拿不到该成员的 uid，无法踢出' });
      return;
    }
    onKickGroupMember?.(conversation, sender, targetUid);
  }

  /** 群管理：禁言（时长由子菜单给定，秒）。 */
  function muteAvatar(sender: User, durationSeconds: number) {
    setAvatarMenu(null);
    if (conversation?.type !== 'group') {
      return;
    }
    const targetUid = groupTargetUid(sender);
    if (!targetUid) {
      pushToast({ tone: 'warning', message: '拿不到该成员的 uid，无法禁言' });
      return;
    }
    muteGroupMember.mutate(
      {
        groupId: conversation.group.identityValue,
        targetUid,
        duration: durationSeconds,
      },
      {
        onSuccess: () =>
          pushToast({ tone: 'success', message: `已禁言 ${formatMuteDuration(durationSeconds)}` }),
        onError: (error) =>
          pushToast({
            tone: 'error',
            title: '禁言失败',
            detail: error instanceof Error ? error.message : String(error),
          }),
      },
    );
  }

  /** 群管理：设置 / 取消管理员（仅群主）。 */
  async function toggleAvatarAdmin(sender: User, enable: boolean) {
    setAvatarMenu(null);
    if (conversation?.type !== 'group' || adminActionPending.current) return;
    const targetUid = groupTargetUid(sender);
    if (!targetUid) {
      pushToast({ tone: 'warning', message: '拿不到该成员的 uid，无法设置管理员' });
      return;
    }
    const name = displayUserName(sender);
    const action = enable ? '设为管理员' : '取消管理员';
    const ownerDocument = avatarMenu?.anchor?.ownerDocument;
    const dialog = useDialog.getState();
    adminActionPending.current = true;
    try {
      const confirmed = await dialog.confirm(
        action,
        enable ? `确定将「${name}」设为管理员？` : `确定取消「${name}」的管理员身份？`,
        { okLabel: action, ownerDocument },
      );
      if (!confirmed || actionScopeRef.current !== actionScope) return;
      const result = await setGroupAdmin.mutateAsync({
        ...recallBinding,
        groupId: conversation.group.identityValue,
        targetUid,
        enable,
      });
      if (actionScopeRef.current !== actionScope) return;
      if (!result.ok) {
        const count =
          result.adminCount === null ? '当前人数暂无法读取' : `当前 ${result.adminCount} 人`;
        dialog.showError('设置管理员失败', `管理员人数已达到上限（${count}）`, { ownerDocument });
        return;
      }
      pushToast(
        result.roleSynced
          ? { tone: 'success', message: enable ? '已设为管理员' : '已取消管理员' }
          : { tone: 'info', message: 'QQ 已接受操作，群成员身份暂未同步' },
      );
    } catch (error) {
      if (actionScopeRef.current !== actionScope) return;
      pushToast({
        tone: 'error',
        title: enable ? '设置管理员失败' : '取消管理员失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      adminActionPending.current = false;
    }
  }

  function insertComposerLineBreak() {
    const editor = currentComposerEditor();
    if (!editor) {
      setComposerBody(`${bodyRef.current}\n`);
      return;
    }

    if (!serializeComposer(editor)) {
      editor.replaceChildren();
      composerSelectionRef.current = null;
    }
    insertComposerNode(editor, createComposerLineBreak(), composerSelectionRef.current);
    insertComposerNode(editor, document.createTextNode('\u200b'), null);
    syncComposerBody(editor);
  }

  function insertEmoji(item: EmojiItem, replaceRange?: { start: number; end: number }) {
    if (currentPreference.blocked || sending) {
      return;
    }

    // 使用系统 / 字符表情时写回 QQ 的「最近使用」表（颜文字不算）。
    if (!restrictedSource && item.kind === 'system') {
      recordRecentEmoji.mutate({
        faceId: Number(item.id) || 0,
        unicode: false,
        sourceType: 0,
      });
    } else if (!restrictedSource && item.kind === 'unicode' && !item.id.startsWith('kaomoji:')) {
      recordRecentEmoji.mutate({ faceId: 0, unicode: true, extra: item.glyph });
    }

    const mobileEmojiMode = isMobileComposerViewport();
    const focus = !(mobileEmojiMode && emojiOpen);

    // 字符 / 颜文字：直接插入字形文本。
    if (!item.src) {
      insertComposerText(item.glyph || item.name, focus);
      if (!mobileEmojiMode) {
        setEmojiOpen(false);
      }
      return;
    }

    const editor = currentComposerEditor();
    if (!editor) {
      setComposerBody(`${bodyRef.current}${createEmojiToken(item)}`);
      return;
    }

    const image = document.createElement('img');
    image.src = item.src;
    image.alt = item.name;
    image.title = item.name;
    image.draggable = false;
    image.dataset.chatToken = createEmojiToken(item);
    image.className = cn(
      item.large
        ? 'composer-token-image composer-sticker-token'
        : 'composer-token-image composer-inline-emoji',
    );

    let range: Range | undefined;
    if (replaceRange)
      replaceComposerTextRange(editor, replaceRange.start, replaceRange.end, [image], true);
    else range = insertComposerNode(editor, image, composerSelectionRef.current, focus);
    syncComposerBody();
    if (!focus && range) composerSelectionRef.current = range;
    if (!mobileEmojiMode) {
      setEmojiOpen(false);
    }
  }

  function sendDirectEmoji(
    item: EmojiItem,
    options: { wrapInBubble?: boolean; omitQuote?: boolean } = {},
  ) {
    if (currentPreference.blocked || sending || readOnly) {
      return;
    }
    if (sendGateReason || restoringDraftMedia || preparingMedia) {
      setComposerSendNotice({
        text:
          sendGateReason ??
          (restoringDraftMedia ? '正在恢复草稿附件，请稍候' : '正在准备附件，请稍候'),
      });
      return;
    }
    setComposerSendNotice(null);
    const mobileEmojiMode = isMobileComposerViewport();
    void submitMessage({
      text: '',
      extraTokens: [createEmojiToken(item)],
      keepBody: true,
      omitQuote: options.omitQuote,
      wrapInBubble: options.wrapInBubble,
      preserveFocus: mobileEmojiMode && emojiOpen,
    });
    if (!mobileEmojiMode) {
      setEmojiOpen(false);
    }
  }

  function selectPanelEmoji(item: EmojiItem) {
    if (item.kind === 'fav' || item.kind === 'market') {
      const mode = preferenceValue(
        isMobileComposerViewport() ? 'stickerClickModeNarrow' : 'stickerClickModeWide',
      );
      if (mode === 'insert') {
        insertEmoji(item);
        return;
      }
      if (mode === 'send') {
        sendDirectEmoji(item);
        return;
      }
      const editor = currentComposerEditor();
      const currentBody = editor ? serializeComposer(editor) : bodyRef.current;
      const hasDraft =
        currentBody.length > 0 ||
        mediaAttachmentRef.current.length > 0 ||
        pendingSuperEmoji !== null ||
        pendingQuoteRef.current !== null ||
        hasExternalAttachments;
      if (!hasDraft && !sendGateReason && !readOnly && !restoringDraftMedia && !preparingMedia) {
        sendDirectEmoji(item);
        return;
      }
    }
    insertEmoji(item);
  }

  /**
   * 选中一枚超级表情。
   *
   * 大表情只能单独发（跟视频 / 文件同一个约束），所以它不进输入框，而是占住「单独发」
   * 那个槽位：先把已经挂着的视频 / 文件卸掉（预览地址一并释放），再挂上这张卡片，
   * 并把表情 / 语音 / 更多面板收起来。
   */
  function stageSuperEmoji(item: EmojiItem) {
    if (currentPreference.blocked || sending) {
      return;
    }

    // 跟普通表情一样写回 QQ 的「最近使用」表。
    if (item.kind === 'system') {
      recordRecentEmoji.mutate({
        faceId: Number(item.id) || 0,
        unicode: false,
        sourceType: 0,
      });
    }

    clearMediaAttachments();
    // 「单独发」的卡片与引用互斥：挂上卡片就把引用条收起来。
    setPendingQuote(null);
    setPendingSuperEmoji(item);
    setAttachmentError(null);
    setEmojiOpen(false);
    setToolsOpen(false);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setArkOpen(false);
    setMentionMenu(null);
    setSlashMenu(null);
  }

  function removePendingSuperEmoji() {
    setPendingSuperEmoji(null);
    window.requestAnimationFrame(() => focusComposerEnd(currentComposerEditor()));
  }

  /**
   * 从消息菜单或左滑引用：把消息挂到输入框上方，接着输入正文。
   *
   * 不能引用的消息（系统灰条 / 无 seq）在菜单里已经置灰，这里再兜一层。
   * **嵌套引用是允许的**：引用的消息自己也是引用也行，只是它的 reply 元素会被排掉
   * （见 composerQuote 的 composerQuoteElement / quotePreview），不会嵌到新引用里。
   * 引用条与「只能单独发」的卡片互斥 —— 挂上引用就把卡片卸掉（预览地址一并释放），
   * 反过来卡片顶掉引用见 setMedia / stageSuperEmoji。
   */
  function startQuote(message: Message) {
    if (!conversation || quoteBlockReason(message)) {
      return;
    }
    const sender = resolveMessageSender(message, conversation, user);
    const quote = quoteFromMessage({
      ...message,
      sender,
    });
    if (!quote) {
      return;
    }
    const replacing = Boolean(pendingQuoteRef.current);

    // 在点击或松手事件内露出正文并聚焦，下一帧聚焦可能无法唤起软键盘。
    flushSync(() => {
      setContextMenu(null);
      clearMediaAttachments();
      setPendingSuperEmoji(null);
      setAttachmentError(null);
      setPendingQuote(quote);
      setComposerCollapsed(false);
      setFontOpen(false);
      setEmojiOpen(false);
      setToolsOpen(false);
      setLocationMenu(null);
      setLocationCardOpen(false);
      setArkOpen(false);
      if (voiceOpen) closeVoicePanel();
      setFlashOpen(false);
    });
    const editor = currentComposerEditor();
    if (editor?.contentEditable !== 'true') return;
    focusComposerEnd(editor);
    animateComposerQuote(
      composerQuoteBarRef.current,
      renderedMessage(message.id)?.querySelector<HTMLElement>('.message-content'),
      replacing,
    );

    if (conversation.type === 'group' && preferenceValue('autoMentionOnQuote')) {
      const self = new Set(selfIdentityValues(user));
      const alreadyMentioned = [...editor.querySelectorAll<HTMLElement>('[data-weq-at-uid]')].some(
        (node) =>
          node.dataset.weqAtUid === sender.id ||
          (node.dataset.weqAtUin && node.dataset.weqAtUin === sender.identityValue),
      );
      if (
        !isSelfIdentity(self, sender.id) &&
        !isSelfIdentity(self, sender.identityValue) &&
        !alreadyMentioned
      ) {
        insertMention(sender as GroupMember, false);
      }
    }
  }

  function removeQuote() {
    setPendingQuote(null);
    window.requestAnimationFrame(() => focusComposerEnd(composerEditorRef.current));
  }

  /**
   * 发消息。
   *
   * 内联图片本来就在正文里（`serializeComposer` 会把 `<img>` 上的 token 原样取回），
   * 语音 / 视频 / 文件 / 超级表情的 token 在这里续到正文后面（`voiceClipToken` /
   * `attachmentToken` / `createEmojiToken`）—— 素材走的都是草稿里既有的「元素 token」通路。
   *
   * 正文与图片一起提交；托盘中的视频 / 文件各自提交，只有超级表情仍独占一次发送。
   */
  /**
   * 收集本次要发的本地媒体句柄：内联图片 + 托盘附件 + 调用方额外
   * 交进来的（语音条）。key 与 composerSend 的 {@link localKeyOf} 的复算规则对齐。
   *
   * 优先给绝对路径（`webUtils.getPathForFile`）；剪贴板截图这类没有落盘来源的图
   * 读不到路径，回退成字节。
   */
  function collectLocalMedia(extra: LocalMediaRef[]): LocalMediaRef[] {
    const out: LocalMediaRef[] = [...extra];
    const attachments = [...inlineImagesRef.current, ...mediaAttachmentRef.current];
    for (const attachment of attachments) {
      if (attachment.special) continue;
      const key = attachment.kind === 'file' ? attachment.id : (attachment.url ?? attachment.id);
      if (out.some((local) => local.key === key || local.previewUrl === key)) continue;
      const path = window.weq?.pathForFile?.(attachment.file) ?? '';
      // 预览地址只给乐观渲染用（发完即丢）；拿不到就退回本地路径 / 不预览。
      const previewUrl = attachment.url ?? undefined;
      if (path) {
        out.push({ key, path, name: attachment.name, ...(previewUrl ? { previewUrl } : {}) });
        continue;
      }
      out.push({
        key,
        file: attachment.file,
        name: attachment.name,
        ...(previewUrl ? { previewUrl } : {}),
      });
    }
    return out;
  }

  async function submitMessage(
    options: ComposerSubmitOptions & {
      /** 本条第额外本地媒体句柄（如语音条）。 */
      locals?: LocalMediaRef[];
      speechOnly?: boolean;
      sentSpeechText?: string;
      /** 移动端在表情面板内直接发贴纸时不抢回输入框焦点，避免弹出软键盘。 */
      preserveFocus?: boolean;
    } = {},
  ) {
    const editor = currentComposerEditor();
    const draftBody = editor ? serializeComposer(editor) : bodyRef.current;
    const stagedMedia = options.speechOnly ? [] : [...mediaAttachmentRef.current];
    const sendsSpecialMedia = stagedMedia.some((attachment) => attachment.special);
    const singleToken =
      !options.speechOnly && pendingSuperEmoji ? createEmojiToken(pendingSuperEmoji) : null;
    // 引用元素必须排在最前面（与 service 的 buildTextElements 一致）：
    // 它描述的是「本消息在回复哪一条」，不是正文的一部分。
    const quote = options.omitQuote ? null : pendingQuote;
    const { payloadBody, empty, clearsBody } = composerSubmission({
      body: draftBody,
      singleToken,
      quoteToken: quote ? composerQuoteToken(quote) : null,
      options: sendsSpecialMedia
        ? { ...options, text: '', keepBody: true, omitQuote: true }
        : options,
    });
    if (
      !conversation ||
      (empty && stagedMedia.length === 0 && !hasExternalAttachments) ||
      !sendAvailable ||
      groupSpeechBlocked ||
      readOnly ||
      currentPreference.blocked ||
      sending ||
      preparingMedia ||
      restoringDraftMedia ||
      composerSendRef.current
    ) {
      return;
    }

    const request = { conversationId: conversation.id };
    composerSendRef.current = request;
    const sentImages = clearsBody ? [...inlineImagesRef.current] : [];
    const sentReeditUrls = clearsBody ? [...reeditObjectUrlsRef.current] : [];
    const initialFocus = document.activeElement;
    const isCurrentComposer = () =>
      mentionConversation.current === request.conversationId &&
      composerEditorRef.current?.isConnected;
    const sentSpeechText = options.sentSpeechText;
    const clearSentSpeech = sentSpeechText
      ? () => {
          if (isCurrentComposer()) {
            if (composerSpeechText(bodyRef.current).trim() === sentSpeechText)
              setSpeechDraftText('');
          } else {
            onSentSpeechDraft?.(request.conversationId, sentSpeechText);
          }
        }
      : undefined;
    const restoreSendFocus = () => {
      if (!isCurrentComposer() || !composerTabActive.current) return;
      const focused = document.activeElement;
      if (focused === composerEditorRef.current) return;
      if (
        focused !== initialFocus &&
        focused !== editor &&
        focused !== composerEditorRef.current &&
        focused !== expandedComposerEditorRef.current &&
        focused !== document.body
      )
        return;
      focusComposerEnd(clearsBody ? composerEditorRef.current : currentComposerEditor());
    };
    const readAfterSend = atLatest && isScrolledToBottom(2);
    if (readAfterSend) requestReadAtBottom();
    resetReadGesture();
    setSendButtonMenu(null);
    setSending(true);
    void jumpAfterSuccessfulSend(conversation).catch((error) => {
      console.error('[composer] jump to latest failed:', error);
    });
    try {
      // 先捕获媒体句柄；清空后它们归本次发送所有，不能释放仍在读取的预览。
      const localMedia =
        planNeedsLocalMedia(payloadBody) || stagedMedia.length > 0
          ? collectLocalMedia([...(options.locals ?? []), ...reeditLocalsRef.current])
          : undefined;
      if (clearsBody) {
        inlineImagesRef.current = [];
        reeditLocalsRef.current = [];
        reeditObjectUrlsRef.current = [];
        setComposerBody('');
        onDraftClear(request.conversationId);
        setPendingQuote(null);
        for (const target of [composerEditorRef.current, expandedComposerEditorRef.current]) {
          if (target) target.innerHTML = '';
        }
        composerSelectionRef.current = null;
        setMentionMenu(null);
        resetMobileComposerHeight();
        setMobileComposerExpanded(false);
        setEmojiOpen(false);
        setToolsOpen(false);
      } else if (quote) {
        setPendingQuote(null);
      }
      if (!options.preserveFocus) {
        restoreSendFocus();
        window.requestAnimationFrame(restoreSendFocus);
      }
      const locals = localMedia;
      // 读媒体期间切会话时不交给新会话的发送回调，也不清除它的新附件。
      if (!isCurrentComposer()) return;
      // 内容交接后即允许下一条输入；不能让迟到回执清掉下一张附件或下一条草稿。
      if (singleToken) {
        setPendingSuperEmoji((current) => (current === pendingSuperEmoji ? null : current));
      }
      for (const attachment of stagedMedia) {
        if (attachment.url) retainedSendUrlsRef.current.add(attachment.url);
      }
      if (stagedMedia.length) {
        updateMediaAttachments(
          mediaAttachmentRef.current.filter((item) => !stagedMedia.includes(item)),
        );
      }
      if ((singleToken || options.keepBody) && !options.preserveFocus)
        window.requestAnimationFrame(restoreSendFocus);
      // 每项独立交接，某一项失败不会阻断后面的附件；底层仍使用已有有序发送队列。
      const outgoing = [...(!empty ? [payloadBody] : []), ...stagedMedia];
      const sent = (async () => {
        const failures: unknown[] = [];
        // 每项同步建立本地预览并入队；网络与媒体准备不阻塞下一项回显。
        for (const item of outgoing) {
          try {
            if (typeof item !== 'string' && item.special) {
              await (item.special === 'flashPhoto'
                ? sendFlashPhoto(item.file)
                : sendBubbleVideo(item.file));
              continue;
            }
            const value = typeof item === 'string' ? item : attachmentToken(item);
            const keys = new Set(
              (composerTextToElements(value) as Record<string, unknown>[]).map(localKeyOf),
            );
            // 每条失败草稿只保留自己的素材，不把整批 File / 图片都挂到每条消息上。
            const ownLocals = locals?.filter(
              (local) => keys.has(local.key) || (local.previewUrl && keys.has(local.previewUrl)),
            );
            if (clearSentSpeech) await onSend(value, ownLocals, clearSentSpeech);
            else await onSend(value, ownLocals);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw failures[0];
      })();
      if (clearsBody)
        void removeUnusedComposerImages(
          draftMediaScope,
          request.conversationId,
          sentImages.flatMap((image) => (image.draftAssetId ? [image.draftAssetId] : [])),
        ).catch(() => {});
      if (outgoing.length === 1) {
        composerSendRef.current = null;
        setSending(false);
      }
      await sent;
      if (isCurrentComposer() && readAfterSend) requestReadAtBottom();
      return true;
    } catch (error) {
      // 失败通过原消息重试，不回填或覆盖下一条草稿。
      if (restrictedSource && clearsBody && isCurrentComposer() && !bodyRef.current) {
        setComposerBody(draftBody);
        const editor = composerEditorRef.current;
        if (editor) restoreComposer(editor, draftBody);
      }
      console.error('[composer] send failed:', error);
    } finally {
      // 回执不等于真实消息已接管；占位或灯箱仍引用的地址不能随发送结束撤销。
      for (const url of [...sentImages.map((image) => image.url), ...sentReeditUrls]) {
        if (!url) continue;
        if (composerEditorRef.current) retainedSendUrlsRef.current.add(url);
        else releaseObjectUrl(url);
      }
      if (composerSendRef.current === request) {
        composerSendRef.current = null;
        setSending(false);
      }
    }
  }

  /** 语音面板「发送」：语音本身编成 ptt 元素 token；本地 blob 作为字节一并交出。 */
  async function sendVoiceClip(clip: VoiceClip, speechOnly = false) {
    const locals: LocalMediaRef[] = [];
    if (clip.blob) {
      try {
        locals.push({
          key: `voice-${clip.id}.silk`,
          file: new File([clip.blob], `voice-${clip.id}.silk`, { type: clip.blob.type }),
          name: `voice-${clip.id}.silk`,
          // 乐观渲染：直接放录音 blob（浏览器放得了 webm/opus），并用采样峰值画波形。
          ...(clip.url ? { previewUrl: clip.url } : {}),
          ...(clip.levels.length > 0
            ? { waveform: clip.levels.map((level) => Math.round(level * 255)) }
            : {}),
        });
      } catch {
        // 读不出字节时让上层报错（不静默丢语音）。
      }
    }
    return submitMessage({
      extraTokens: [voiceClipToken(clip)],
      locals,
      ...(speechOnly ? { text: '', keepBody: true, omitQuote: true, speechOnly } : {}),
      ...(clip.source === 'tts' ? { sentSpeechText: clip.transcript } : {}),
    });
  }

  /** 将 TTS 合成结果作为独立语音消息发送。 */
  async function sendTtsAudio(bytes: Uint8Array, text: string) {
    if (!conversation || !isActiveConversation(conversation.id)) return;
    const blob = new Blob([bytes.slice().buffer]);
    const url = URL.createObjectURL(blob);
    const clip: VoiceClip = {
      id: createMediaId('audio'),
      source: 'tts',
      url,
      blob,
      durationMs: 0,
      levels: [],
      transcript: text,
    };
    try {
      await sendVoiceClip(clip, true);
    } finally {
      // 乐观预览的 blob 要留到发送完成后再释放。
      window.setTimeout(() => releaseObjectUrl(url), 30_000);
    }
  }

  /** 语音面板「发送文字」：只把识别 / 合成的文字发出去。 */
  async function sendTranscriptText(text: string) {
    if (!text) return;
    return submitMessage({ text, keepBody: true, omitQuote: true, speechOnly: true });
  }

  /**
   * Ark 卡片面板「发送」：面板已经收好了卡片（五类各有各的校验），这里只把
   * **当前会话**一起交给应用层（`onSendArk`），由它补 peerType / targetId 再走 IPC。
   *
   * 不走输入框那条「元素 token」通路是有意的：推荐好友 / 推荐群 / 位置卡片根本编不
   * 成草稿元素（取卡与位置卡片是两条独立协议），让「图文 / 自定义 JSON」也走同一条
   * 路，五类卡片的行为才一致。
   *
   * 与旧的链接卡片一致：卡片是**独立的一条消息**，输入框里的文字原样留着；发送失败
   * 会抛出来，面板负责显示原因并保留已填内容。
   */
  /**
   * 闪传文件框「确认 → 发送」：单独一条消息（顶掉挂着的引用），失败原样抛给面板。
   *
   * 与 Ark 卡片一样，闪传编不成输入框的元素 token（它是 fileset，不是 richText 元素），
   * 所以走「面板 → 应用层 → IPC」这条独立通路。
   */
  async function sendFlashTransfer(payload: FlashSendPayload): Promise<void> {
    if (!conversation || conversation.type === 'merged' || !onSendFlash) {
      throw new Error('这个会话不支持发送闪传。');
    }
    setPendingQuote(null);
    await onSendFlash(conversation, payload);
    await jumpAfterSuccessfulSend(conversation);
  }

  /**
   * 闪照按老式图片上传（`LongConn.OffPicUp` + `PicUp.DataUp`）独立发送。
   */
  async function sendFlashPhoto(file: File): Promise<void> {
    if (!conversation || conversation.type === 'merged' || !onSendFlashPhoto) {
      throw new Error('这个会话不支持发送闪照。');
    }
    // 闪照只能单独发：顶掉挂着的引用（与视频 / 文件同一套互斥）。
    setPendingQuote(null);
    await onSendFlashPhoto(conversation, { file, name: file.name });
    await jumpAfterSuccessfulSend(conversation);
  }

  /**
   * 泡泡消息按 `commonElem.businessType=14` 独立发送。
   */
  async function sendBubbleVideo(file: File): Promise<void> {
    if (!conversation || conversation.type === 'merged' || !onSendBubbleVideo) {
      throw new Error('这个会话不支持发送泡泡消息。');
    }
    // 泡泡只能单独发：顶掉挂着的引用（与视频 / 文件同一套互斥）。
    setPendingQuote(null);
    await onSendBubbleVideo(conversation, {
      file,
      name: file.name,
    });
    await jumpAfterSuccessfulSend(conversation);
  }

  async function sendArkCard(payload: ArkPayload) {
    if (!conversation || conversation.type === 'merged' || !onSendArk) {
      throw new Error('这个会话不支持发送 Ark 卡片。');
    }
    // 卡片只能单独发：它顶掉挂着的引用（跟视频 / 文件同一套互斥）。
    setPendingQuote(null);
    await onSendArk(conversation, payload);
    await jumpAfterSuccessfulSend(conversation);
    setArkOpen(false);
  }

  /**
   * 「发送位置」面板「发送」：与 Ark 卡片走**同一条**应用层通路（`onSendArk`，
   * 载荷 `type:'location'` → trpc LocationArk 裸 SSO），只是入口从 Ark 面板里
   * 挪到了位置菜单下。面板成功后自行关闭，这里只负责把失败原样抛回去。
   */
  async function sendLocationCard(payload: LocationCardPayload) {
    if (!conversation || conversation.type === 'merged' || !onSendArk) {
      throw new Error('这个会话不支持发送位置卡片。');
    }
    // 位置卡片只能单独发：顶掉挂着的引用（跟 Ark 卡片同一套互斥）。
    setPendingQuote(null);
    await onSendArk(conversation, payload);
    await jumpAfterSuccessfulSend(conversation);
    setLocationCardOpen(false);
  }

  /**
   * 红包面板「发红包」：把当前会话与草稿交给应用层，由它补目标走 IPC 下单出码。
   *
   * 成功才关面板 —— 下单失败（服务端拒绝 / 未在线）就保留面板与已填内容，错误由
   * 应用层 toast 出来（与 ark / 闪传同一套）。
   */
  async function sendRedPacket(draft: RedPacketDraft): Promise<void> {
    if (!conversation || conversation.type === 'merged' || !onSendRedPacket) {
      throw new Error('这个会话不支持发红包。');
    }
    setPendingQuote(null);
    await onSendRedPacket(conversation, draft);
    setRedPacketOpen(false);
  }

  /**
   * 位置共享的「发起了位置共享」卡片。
   *
   * 真实客户端由服务端推送这条消息，但 WeQ 的 SSO 是「发一包就断」，服务端判定
   * 发起方不在线就不投递 —— 所以自己发。元素由协议层构造（私聊只需灰条 + 文本；
   * 群聊必须额外带 `generalFlags(37)`，否则能显示但点不了）。
   *
   * 卡片是独立一条消息，不带输入框里的文字 / 引用。
   */
  async function sendLocationShareCard(): Promise<void> {
    if (!conversation || conversation.type === 'merged') return;
    const target = sendTargetOf(conversation);
    if (!target) return;
    // 元素在主进程构造：渲染层不能 import `@weqbot/protocol`（远程 Web 端复用这份
    // 代码，而 protocol 里有 `node:crypto` 的红包签名，浏览器端打不出来）。
    await client.account.sendLocationShareCard.mutate({
      expectedAccountUin: user.identityValue,
      scene: target.peerType,
      targetId: target.targetId,
      ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
    });
  }

  /**
   * AI 声聊面板「合成并发送」：这条语音**只能单独发** —— 不带输入框里的文字、
   * 也不带挂着的引用（跟视频 / 文件那套「单独发」同一套互斥）。
   *
   * 合成成功后清掉本次用过的文字。
   */
  async function sendAiVoice(draft: AiVoiceDraft) {
    await submitMessage({
      extraTokens: [aiVoiceToken(draft)],
      text: '',
      keepBody: true,
      omitQuote: true,
      speechOnly: true,
      sentSpeechText: draft.text,
    });
  }

  /**
   * 弹射表情面板「发射」：一枚 `emojiBounce` 元素编成 token 走既有的 `extraTokens`
   * 通路（跟链接卡片 / 语音同一条）。弹射是**独立的一条消息** —— 不带输入框里的
   * 文字、不带挂着的引用，`keepBody` 让用户正在打的字原样留着。
   *
   * 只做前端：这里不碰任何协议，真正下发由上层 `onSend` 决定（没接上会报错，
   * 输入框里的内容不会丢）。
   */
  async function sendBounceEmoji(draft: BounceEmojiDraft) {
    setEmojiOpen(false);
    setPendingQuote(null);
    // 跟普通表情一样写回 QQ 的「最近使用」表（失败不影响发送）。
    recordRecentEmoji.mutate({ faceId: draft.faceId, unicode: false, sourceType: 0 });
    await submitMessage({
      extraTokens: [bounceEmojiToken(draft)],
      text: '',
      keepBody: true,
      omitQuote: true,
    });
  }

  /**
   * 戳一戳面板「戳一下」：一枚 `pokeEmoji` 元素编成 token 走既有的 `extraTokens`
   * 通路（跟弹射表情 / 语音同一条）。戳一戳是**独立的一条消息** —— 不带输入框里的
   * 文字、不带挂着的引用，`keepBody` 让用户正在打的字原样留着。群聊 / 私聊都能发。
   *
   * 只做前端：这里不碰任何协议，真正下发由上层 `onSend` 决定。
   */
  async function sendPokeEmoji(draft: PokeEmojiDraft) {
    setEmojiOpen(false);
    setPendingQuote(null);
    await submitMessage({
      extraTokens: [pokeEmojiToken(draft)],
      text: '',
      keepBody: true,
      omitQuote: true,
    });
  }

  /**
   * 随机表情面板「发送」：把「faceId + 目录三件套 + innerId」编成一枚 face 元素
   * token（superSticker.resultId = innerId），同样走 `extraTokens` 单独成一条消息。
   * 收端/乐观渲染都会播 `lottie/<faceId>_<innerId>.json` 那个结果片段。
   */
  async function sendRandomFace(draft: RandomFaceDraft) {
    setEmojiOpen(false);
    setPendingQuote(null);
    await submitMessage({
      extraTokens: [randomFaceToken(draft)],
      text: '',
      keepBody: true,
      omitQuote: true,
    });
  }

  /**
   * 发起语音通话：独立动作，不动输入框内容。
   */
  async function startCall(media: 'audio' | 'video') {
    if ((conversation?.type !== 'direct' && conversation?.type !== 'group') || !onStartCall) return;
    if (currentPreference.blocked) return;
    try {
      await onStartCall(conversation, media);
    } catch (error) {
      console.error('[composer] start call failed:', error);
    }
  }

  /**
   * 光标移动后补扫 @ 触发词（清掉 / 挪动已经失效的菜单）。
   *
   * 内容变化的按键不用走这里 —— `onInput` 的 `syncComposerBody` 已经扫过一遍。
   * 但「只挪光标」的按键不产生 input 事件，菜单会滞留在原处，所以单独补一次。
   */
  function rescanMentionOnKeyUp(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (!MENTION_RESCAN_KEYS.has(event.key)) return;
    if (mentionMenu && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) return;
    // 用事件源而不是 currentComposerEditor()：桌面的窄输入框与移动端展开态是两个
    // 编辑器，按「当前该用哪个」去猜会在切换瞬间扫错对象。
    saveComposerSelection(event.currentTarget);
    updateComposerMenus(event.currentTarget);
  }

  function requestComposerSend() {
    if (composerSendBlockedReason) {
      setComposerSendNotice({ text: composerSendBlockedReason });
      return;
    }
    setComposerSendNotice(null);
    void submitMessage();
  }

  const composerBeforeInputRef = useRef<(event: InputEvent) => void>(() => {});
  composerBeforeInputRef.current = (event: InputEvent) => {
    if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') {
      return;
    }
    if (composerComposing.current || event.isComposing) {
      return;
    }
    if (readOnly) {
      event.preventDefault();
      return;
    }
    // 手机软键盘的发送/回车键有时绕过 keydown(Enter) 直接触发原生 beforeinput，
    // React 的 onBeforeInput 不覆盖所有 insertParagraph/insertLineBreak，因此用原生监听。
    event.preventDefault();
    if (!slashMenu && !mentionMenu) {
      requestComposerSend();
    }
  };
  useEffect(() => {
    const editor = composerEditorRef.current;
    if (!editor) return;
    const onBeforeInput = (event: InputEvent) => composerBeforeInputRef.current(event);
    editor.addEventListener('beforeinput', onBeforeInput);
    return () => editor.removeEventListener('beforeinput', onBeforeInput);
  }, [conversation?.id, composerVisible]);

  function handleComposerKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (readOnly) {
      event.preventDefault();
      return;
    }
    if (event.currentTarget.ownerDocument.querySelector('.weq-lightbox-layer')) {
      event.preventDefault();
      return;
    }
    if (
      composerComposing.current ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.key === 'Process'
    ) {
      return;
    }

    if (slashMenu && slashItems.length) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        slashDismissed.current = `${slashMenu.start}:${slashMenu.end}:${slashMenu.query}`;
        setSlashMenu(null);
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        const delta = event.key === 'ArrowUp' ? -1 : 1;
        setSlashMenu((current) =>
          current
            ? {
                ...current,
                activeIndex: (current.activeIndex + delta + slashItems.length) % slashItems.length,
              }
            : null,
        );
        return;
      }
      if (
        (event.key === 'Enter' || event.key === 'Tab') &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        const selected = slashItems[Math.min(slashMenu.activeIndex, slashItems.length - 1)];
        if (selected) insertSlashEmoji(selected);
        return;
      }
    }
    if (mentionMenu) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionMenu((current) => {
          if (!current || current.members.length === 0) {
            return current;
          }
          const offset = event.key === 'ArrowDown' ? 1 : -1;
          const activeIndex = nextMentionIndex(
            current.members,
            current.activeIndex,
            offset,
            atAllMention.selectable,
          );
          const member = current.members[activeIndex];
          return {
            ...current,
            activeIndex,
            keyboardScroll: member
              ? {
                  id: member.id,
                  revision: Math.max(Date.now(), (current.keyboardScroll?.revision ?? 0) + 1),
                }
              : undefined,
          };
        });
        return;
      }

      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const selected = mentionMenu.members[mentionMenu.activeIndex];
        const member =
          selected?.id === 'all' && !atAllMention.selectable
            ? mentionMenu.members[
                nextMentionIndex(mentionMenu.members, mentionMenu.activeIndex, 1, false)
              ]
            : selected;
        if (member) {
          insertMention(member);
        }
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        setMentionMenu(null);
        return;
      }
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      // 展开的长文编辑器用独立按钮发送，回车用于换行。
      if (event.shiftKey || (mobileComposerExpanded && !pendingSuperEmoji)) {
        insertComposerLineBreak();
        return;
      }
      if (!event.repeat) requestComposerSend();
    }
    if (
      event.key === 'Backspace' &&
      !event.repeat &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      pendingQuote &&
      preferenceValue('backspaceRemovesQuote') &&
      isComposerCaretAtStart(event.currentTarget)
    ) {
      event.preventDefault();
      setPendingQuote(null);
    }
  }

  function handleComposerCopy(event: ReactClipboardEvent<HTMLDivElement>) {
    const editor = event.currentTarget;
    const range = writeComposerClipboard(editor, event.clipboardData, inlineImagesRef.current);
    if (!range) return;
    event.preventDefault();
    const selected = range.cloneContents();
    const image = selected.childNodes.length === 1 ? selected.firstChild : null;
    const element =
      image instanceof HTMLImageElement ? tokenToElement(image.dataset.chatToken ?? '') : null;
    if (
      image instanceof HTMLImageElement &&
      element &&
      typeof element === 'object' &&
      'kind' in element &&
      element.kind === 'pic'
    ) {
      // 单张图片同时走现有系统图片剪贴板，便于粘到其他应用；图文混排保留富文本。
      void exportMedia({ url: image.src }, editor.ownerDocument, {
        text: event.clipboardData.getData('text/plain'),
        html: event.clipboardData.getData('text/html'),
      });
    }
    if (event.type === 'cut' && !currentPreference.blocked) {
      range.deleteContents();
      range.collapse(true);
      const selection = editor.ownerDocument.defaultView?.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      syncComposerBody(editor);
    }
  }

  function handleComposerPaste(event: ReactClipboardEvent<HTMLDivElement>) {
    const original = readOriginalMessageClipboard(
      event.clipboardData.getData('text/html'),
      user.identityValue,
    );
    if (original && conversation) {
      event.preventDefault();
      const editor = event.currentTarget;
      const selection = editor.ownerDocument.defaultView?.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      const conversationId = conversation.id;
      const previous = serializeComposer(editor);
      const previousAttachment = mediaAttachmentRef.current;
      reeditAbortRef.current?.abort();
      const controller = new AbortController();
      reeditAbortRef.current = controller;
      const unchanged = () =>
        !controller.signal.aborted &&
        editor.isConnected &&
        currentComposerEditor() === editor &&
        mentionConversation.current === conversationId &&
        serializeComposer(editor) === previous &&
        mediaAttachmentRef.current === previousAttachment &&
        pendingQuoteRef.current === pendingQuote &&
        composerSendRef.current === null;
      void (async () => {
        let prepared: Awaited<ReturnType<typeof prepareOriginalMessageClipboard>> | undefined;
        let preserved: Awaited<ReturnType<typeof preserveReeditImages>> | undefined;
        let inserted = false;
        try {
          prepared = await prepareOriginalMessageClipboard(
            original,
            conversationId,
            controller.signal,
          );
          const pastedElements = composerTextToElements(prepared.body) as Record<string, unknown>[];
          if (pastedElements.some((element) => element.kind === 'at')) {
            if (conversation.type === 'group' && onResolveMentions) {
              const resolved = await onResolveMentions(
                pastedElements.map(({ kind, ...data }) => ({ type: String(kind), data })),
                conversation,
              );
              prepared.body = elementsToComposerText(
                resolved.map((element) => ({ ...element.data, kind: element.type })),
              );
            } else if (conversation.type !== 'group') {
              prepared.body = elementsToComposerText(
                pastedElements.map((element) =>
                  element.kind === 'at'
                    ? { kind: 'text', textContent: element.textContent }
                    : element,
                ),
              );
            }
          }
          const pictureCount = composerTextToElements(prepared.body).filter(
            (element) => (element as { kind?: string }).kind === 'pic',
          ).length;
          if (
            inlineImagesRef.current.length + mediaAttachmentRef.current.length + pictureCount >
            MAX_COMPOSER_ATTACHMENTS
          )
            throw new Error(`最多只能插 ${MAX_COMPOSER_ATTACHMENTS} 张图片`);
          preserved = await preserveReeditImages(
            draftMediaScope,
            conversationId,
            prepared.body,
            prepared.locals,
            controller.signal,
          );
          if (!unchanged()) return;
          let pastedBody = preserved.body;
          let pastedQuote: ComposerQuote | null = null;
          if (
            original.messages.length === 1 &&
            !pendingQuote &&
            !mediaAttachmentRef.current.length &&
            !pendingSuperEmoji
          ) {
            const elements = composerTextToElements(pastedBody) as Record<string, unknown>[];
            const reply = elements.find((element) => element.kind === 'reply');
            if (reply) {
              const quoted = original.messages[0]?.qqElements?.find(
                (element) => element.type === 'reply',
              )?.data;
              pastedQuote = {
                msgSeq: Number(reply.origMsgIndex ?? reply.origMsgSeq),
                senderName: String(
                  quoted?.origSenderDisplayName ||
                    quoted?.origSenderNick ||
                    quoted?.origSenderName ||
                    quoted?.origSenderUin ||
                    quoted?.origSenderUid ||
                    '',
                ),
                preview: messageContentText(
                  Array.isArray(quoted?.origElements) ? quoted.origElements : [],
                  String(quoted?.origText ?? '引用消息'),
                ),
                originalElement: reply,
              };
              pastedBody = elementsToComposerText(elements.filter((element) => element !== reply));
            }
          }
          const holder = document.createElement('div');
          restoreComposer(holder, pastedBody);
          const fragment = document.createDocumentFragment();
          fragment.append(...holder.childNodes);
          if (
            range &&
            editor.contains(range.startContainer) &&
            editor.contains(range.endContainer)
          ) {
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
          insertComposerNode(editor, fragment, range);
          inlineImagesRef.current.push(...preserved.images);
          inlineImageScope.current = { account: draftMediaScope, conversation: conversationId };
          reeditLocalsRef.current.push(...prepared.locals);
          reeditObjectUrlsRef.current.push(
            ...prepared.objectUrls.filter(
              (url) => !preserved?.images.some((image) => image.url === url),
            ),
          );
          if (pastedQuote) setPendingQuote(pastedQuote);
          inserted = true;
          syncComposerBody(editor);
        } catch (error) {
          if (unchanged())
            pushToast({
              tone: 'error',
              title: '粘贴消息失败',
              detail: error instanceof Error ? error.message : String(error),
            });
        } finally {
          if (!inserted) {
            for (const url of prepared?.objectUrls ?? []) releaseObjectUrl(url);
            void removeComposerImages(
              draftMediaScope,
              conversationId,
              preserved?.images.flatMap((image) =>
                image.draftAssetId ? [image.draftAssetId] : [],
              ) ?? [],
            ).catch(() => {});
          }
        }
      })();
      return;
    }
    if (restrictedSource) {
      event.preventDefault();
      insertComposerText(event.clipboardData.getData('text/plain'));
      if (event.clipboardData.files.length) setAttachmentError(qqUnavailable ?? null);
      return;
    }
    const snapshot = readComposerClipboard(event.clipboardData);
    if (snapshot) {
      event.preventDefault();
      const editor = event.currentTarget;
      const selection = editor.ownerDocument.defaultView?.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      const conversationId = conversation?.id;
      if (!conversationId) return;
      const retained = snapshot.images.map((image) =>
        inlineImagesRef.current.find((item) => item.file === image.file),
      );
      const missing = snapshot.images.filter((_image, index) => !retained[index]);
      if (
        inlineImagesRef.current.length + mediaAttachmentRef.current.length + missing.length >
        MAX_COMPOSER_ATTACHMENTS
      ) {
        setAttachmentError(`最多只能插 ${MAX_COMPOSER_ATTACHMENTS} 张图片`);
        return;
      }
      void createAttachments(missing.map((image) => image.file))
        .then(async (created) => {
          try {
            await preserveComposerImages(draftMediaScope, conversationId, created);
          } catch (error) {
            for (const image of created) releaseAttachment(image);
            void removeComposerImages(
              draftMediaScope,
              conversationId,
              created.flatMap((image) => (image.draftAssetId ? [image.draftAssetId] : [])),
            ).catch(() => {});
            throw error;
          }
          if (
            !editor.isConnected ||
            currentComposerEditor() !== editor ||
            attachmentConversationRef.current !== conversationId
          ) {
            for (const image of created) releaseAttachment(image);
            void removeComposerImages(
              draftMediaScope,
              conversationId,
              created.flatMap((image) => (image.draftAssetId ? [image.draftAssetId] : [])),
            ).catch(() => {});
            return;
          }
          let next = 0;
          const images = retained.map((image) => image ?? created[next++]!);
          inlineImagesRef.current.push(...created);
          inlineImageScope.current = { account: draftMediaScope, conversation: conversationId };
          if (
            range &&
            editor.contains(range.startContainer) &&
            editor.contains(range.endContainer)
          ) {
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
          insertComposerNode(editor, composerClipboardFragment(snapshot, images), range);
          syncComposerBody(editor);
        })
        .catch((error) =>
          pushToast({
            tone: 'error',
            message: '粘贴图片失败',
            detail: error instanceof Error ? error.message : String(error),
          }),
        );
      return;
    }
    // 剪贴板里带文件（截图 / 复制的图片）就吃进来：图片直接内联插进输入框，
    // 视频 / 文件挂成待发送的单独卡片。其余情况当纯文本贴。
    const files = clipboardFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      void addFiles(files);
      return;
    }
    event.preventDefault();
    const structured = readMentionClipboard(event.clipboardData.getData('text/html'));
    if (structured && onResolveMentions && conversation?.type === 'group') {
      const editor = event.currentTarget;
      const savedRange = composerSelectionRef.current?.cloneRange() ?? null;
      const currentConversation = conversation;
      void onResolveMentions(structured, currentConversation)
        .then((resolved) => {
          if (
            !editor.isConnected ||
            currentComposerEditor() !== editor ||
            mentionConversation.current !== currentConversation.id
          )
            return;
          const holder = document.createElement('div');
          restoreComposer(
            holder,
            elementsToComposerText(
              resolved.map((element) => ({ ...element.data, kind: element.type })),
            ),
          );
          const fragment = document.createDocumentFragment();
          fragment.append(...holder.childNodes);
          if (savedRange && editor.contains(savedRange.startContainer)) {
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(savedRange);
          }
          insertComposerNode(editor, fragment, savedRange);
          syncComposerBody(editor);
        })
        .catch((error) =>
          pushToast({
            tone: 'error',
            message: '粘贴提及失败',
            detail: error instanceof Error ? error.message : String(error),
          }),
        );
      return;
    }
    insertComposerText(event.clipboardData.getData('text/plain'));
  }

  // ── 图片（内联进输入框）/ 视频、文件（单独发）────────────────────────────

  /**
   * 图片像表情一样直接插进输入框：一个 `<img data-chat-token>`，token 里装着可无损
   * 还原的 pic 元素。发送时 `serializeComposer` 会把它取回，跟草稿里其它元素同一条通路。
   */
  function insertInlineImage(attachment: ComposerAttachment) {
    const editor = currentComposerEditor();
    if (!editor || !attachment.url) {
      return;
    }

    const image = document.createElement('img');
    image.src = attachment.url;
    image.alt = attachment.name;
    image.title = `${attachment.name}（${formatFileSize(attachment.size)}）`;
    image.draggable = false;
    image.dataset.chatToken = attachmentToken(attachment);
    image.className = cn('composer-token-image composer-inline-attachment');

    insertComposerNode(editor, image, composerSelectionRef.current);
    syncComposerBody(editor);
  }

  function removeMediaAttachment(id: string) {
    const current = mediaAttachmentRef.current;
    const removed = current.find((item) => item.id === id);
    if (removed) releaseAttachment(removed);
    updateMediaAttachments(current.filter((item) => item.id !== id));
    setAttachmentError(null);
    window.requestAnimationFrame(() => focusComposerEnd(composerEditorRef.current));
  }

  function addFiles(files: File[], sendAs?: ComposerFileSendMode, fromPicker = false) {
    const sourceConversation = conversation?.id;
    if (!files.length || currentPreference.blocked || sending || composerSendRef.current)
      return Promise.resolve();
    setPreparingMedia(true);
    const task = mediaPreparationRef.current.then(async () => {
      if (attachmentConversationRef.current !== sourceConversation) return;
      await prepareFiles(files, sendAs, sourceConversation, fromPicker);
    });
    const completed = task
      .catch((error) => {
        if (attachmentConversationRef.current === sourceConversation)
          setAttachmentError(error instanceof Error ? error.message : '附件读取失败，请重新选择');
      })
      .finally(() => {
        if (mediaPreparationRef.current === completed) setPreparingMedia(false);
      });
    mediaPreparationRef.current = completed;
    return completed;
  }

  async function prepareFiles(
    files: File[],
    sendAs?: ComposerFileSendMode,
    sourceConversation?: string,
    fromPicker = false,
  ) {
    const previousFocus = fromPicker ? document.activeElement : null;
    let sizeError: string | null = null;
    const usable: { file: File; sendAs?: ComposerFileSendMode }[] = [];
    for (const file of files) {
      const path = window.weq?.pathForFile?.(file);
      const resolved = resolveComposerFileSendMode({
        file,
        sendAs,
        dataLine,
        hasLocalPath: Boolean(path),
        maxBrowserFileBytes: PICKED_BROWSER_FILE_MAX_BYTES,
      });
      if (resolved.error) {
        sizeError ??= resolved.error;
        continue;
      }
      usable.push({ file, sendAs: resolved.sendAs });
    }
    if (usable.length === 0) {
      setAttachmentError(sizeError);
      return;
    }

    // SVG 之类的「看起来是图、服务端不收」的文件按普通文件发：用户是拖着它 / 选了它
    // 要发出去，转成文件附件至少能到对面手里；直接当图片发只会在上传时失败。
    if (!dataLine && !sendAs && usable.some(({ file }) => isUnsupportedImageFile(file))) {
      pushToast({
        tone: 'warning',
        title: 'SVG 按文件发送',
        durationKind: 'success',
        detail: 'QQ 服务端不收 SVG 图片，已改为文件附件发送。',
      });
    }

    const room =
      MAX_COMPOSER_ATTACHMENTS - inlineImagesRef.current.length - mediaAttachmentRef.current.length;
    if (room <= 0) {
      setAttachmentError(`最多只能添加 ${MAX_COMPOSER_ATTACHMENTS} 项附件`);
      return;
    }

    const created = await Promise.all(
      usable.slice(0, room).map((item) => createAttachment(item.file, item.sendAs)),
    );
    if (
      sendAs === 'emoji' &&
      created.some((item) => !item.width || !item.height || isUnsupportedImageFile(item.file))
    ) {
      for (const item of created) releaseAttachment(item);
      setAttachmentError('无法读取这张表情图片，请换一张。');
      return;
    }
    const images = created.filter((item) => item.kind === 'image');
    const media = created.filter((item) => item.kind !== 'image');
    try {
      await preserveComposerImages(draftMediaScope, sourceConversation ?? '', images);
    } catch {
      for (const image of created) releaseAttachment(image);
      void removeComposerImages(
        draftMediaScope,
        sourceConversation ?? '',
        created.flatMap((image) => (image.draftAssetId ? [image.draftAssetId] : [])),
      ).catch(() => {});
      pushToast({
        tone: 'error',
        title: '图片草稿保存失败',
        detail: '图片尚未插入，请保留原始文件后重试。',
      });
      return;
    }
    if (
      !composerEditorRef.current?.isConnected ||
      attachmentConversationRef.current !== sourceConversation
    ) {
      for (const image of created) releaseAttachment(image);
      void removeComposerImages(
        draftMediaScope,
        sourceConversation ?? '',
        created.flatMap((image) => (image.draftAssetId ? [image.draftAssetId] : [])),
      ).catch(() => {});
      return;
    }
    // 批量素材准备结束后再交接，避免切会话的迟到结果覆盖新草稿。
    setPendingSuperEmoji(null);
    if (media.length) setPendingQuote(null);
    setEmojiOpen(false);
    setToolsOpen(false);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setArkOpen(false);
    if (media.length && mobileComposerExpanded) closeMobileComposerExpanded();
    if (fromPicker && images.length > 0 && media.length === 0 && voiceOpen) closeVoicePanel();
    updateMediaAttachments([...mediaAttachmentRef.current, ...media]);
    inlineImagesRef.current = [...inlineImagesRef.current, ...images];
    inlineImageScope.current = {
      account: draftMediaScope,
      conversation: sourceConversation ?? '',
    };
    for (const item of images) {
      insertInlineImage(item);
    }
    setAttachmentError(
      sizeError ??
        (usable.length > room
          ? `最多只能添加 ${MAX_COMPOSER_ATTACHMENTS} 项附件，多余的已忽略`
          : null),
    );
    if (fromPicker) {
      window.requestAnimationFrame(() => {
        if (!composerTabActive.current || attachmentConversationRef.current !== sourceConversation)
          return;
        const editor = media.length ? composerEditorRef.current : currentComposerEditor();
        if (!editor?.isConnected) return;
        const focused = document.activeElement;
        if (focused !== editor && focused !== document.body && focused !== previousFocus) return;
        if (focused !== editor) focusComposerEnd(editor);
        setMentionMenu(null);
        setSlashMenu(null);
      });
    }
  }

  function openMediaPicker(kind: 'image' | 'video' | 'file') {
    if (currentPreference.blocked || sending) {
      return;
    }
    (kind === 'image'
      ? imageInputRef
      : kind === 'video'
        ? videoInputRef
        : fileInputRef
    ).current?.click();
  }

  function handleMediaPickerChange(event: ReactChangeEvent<HTMLInputElement>) {
    const files = collectFiles(event.target.files);
    // 清空 value：同一个文件再选一次也要能触发 change。
    event.target.value = '';
    void addFiles(files, event.target === fileInputRef.current ? 'file' : undefined, true);
  }

  function handleFlashPhotoPick(event: ReactChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    // 用 `isImageFile` 而不是 MIME 前缀：SVG 也是 `image/*`，但它不是 QQ 收的
    // 图片格式（协议层会在上传前挡掉），这里提前给出提示。
    if (!isImageFile(file)) {
      pushToast({ tone: 'warning', durationKind: 'success', message: '闪照只能发送图片' });
      return;
    }
    void addFiles([file], 'flashPhoto', true);
  }

  function handleBubbleVideoPick(event: ReactChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('video/')) {
      pushToast({ tone: 'warning', durationKind: 'success', message: '泡泡消息只能发送视频' });
      return;
    }
    void addFiles([file], 'bubbleVideo', true);
  }

  // ── 拖拽投递 ──────────────────────────────────────────────────────────────

  function handleComposerDragOver(event: ReactDragEvent<HTMLDivElement>) {
    if (restrictedSource) {
      event.preventDefault();
      return;
    }
    if (!dataTransferHasFiles(event.dataTransfer)) {
      return;
    }
    // 闪传文件框开着时拖拽归它（见 FlashComposer 里挂在 .composer 上的捕获监听）：
    // 这里让开，否则整块输入区会亮起「松开即可添加」的纱，让人以为会铺成一张单独发的卡。
    if (flashOpen) {
      setDropActive(false);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dropActive) setDropActive(true);
  }

  function handleComposerDragLeave(event: ReactDragEvent<HTMLDivElement>) {
    // 在输入区内部移动时 relatedTarget 仍在容器里，不算离开。
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) {
      return;
    }
    setDropActive(false);
  }

  function handleComposerDrop(event: ReactDragEvent<HTMLDivElement>) {
    if (restrictedSource) {
      event.preventDefault();
      setAttachmentError(qqUnavailable ?? null);
      return;
    }
    if (!dataTransferHasFiles(event.dataTransfer)) {
      return;
    }
    // 闪传文件框开着时落点归它（同上）。这里只吃掉这次事件 —— 不 preventDefault
    // 的话浏览器会直接打开这个文件，那是更糟的结果。
    if (flashOpen) {
      event.preventDefault();
      setDropActive(false);
      return;
    }
    event.preventDefault();
    setDropActive(false);
    void addFiles(clipboardFiles(event.dataTransfer));
  }

  function updateMentionMenu(trigger: ReturnType<typeof getActiveComposerMentionTrigger>) {
    const request = ++mentionRequest.current;
    if (!trigger || conversation?.type !== 'group') {
      setMentionMenu(null);
      return;
    }

    const members = filterMentionMembers(conversation, trigger.query, user.id);
    setMentionMenu((current) => ({
      query: trigger.query,
      members,
      activeIndex:
        current?.query === trigger.query ? Math.min(current.activeIndex, members.length - 1) : 0,
    }));
    if (trigger.query && onSearchMentionMembers) {
      const context = conversation;
      void onSearchMentionMembers(trigger.query, context)
        .then((found) => {
          if (request !== mentionRequest.current || mentionConversation.current !== context.id)
            return;
          const merged = filterMentionMembers(
            {
              ...context,
              members: [
                ...new Map(
                  [...context.members, ...found].map((member) => [member.id, member]),
                ).values(),
              ],
            },
            trigger.query,
            user.id,
          );
          setMentionMenu((current) =>
            current?.query === trigger.query
              ? { ...current, members: merged, activeIndex: 0 }
              : current,
          );
        })
        .catch(() => {
          /* 本地已加载成员仍可选，远端失败不替换为猜测结果。 */
        });
    }
  }

  /**
   * 键盘浏览消息。聊天区容器可聚焦；方向键在消息行之间移动焦点，
   * Enter / Shift+F10 / 菜单键打开当前消息的操作菜单，Esc 回到聊天区。
   * 消息行本身 tabIndex=-1，不额外制造大量 Tab 站点。
   */
  function timelineFocusedRow(): HTMLElement | null {
    const scroll = messageScrollRef.current;
    const active = document.activeElement;
    if (!scroll || !(active instanceof HTMLElement)) return null;
    const row = active.closest<HTMLElement>('[data-message-id]');
    return row && scroll.contains(row) ? row : null;
  }

  function focusTimelineRow(id: string, attempts = 0): void {
    const scroll = messageScrollRef.current;
    if (!scroll) return;
    if (attempts === 0) setInputModality('keyboard');
    const find = () =>
      [...scroll.querySelectorAll<HTMLElement>('[data-message-id]')].find(
        (element) => element.dataset.messageId === id,
      );
    const row = find();
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
      return;
    }
    // 虚拟列表里下一行可能还没挂载：先滚到该条，再等一帧继续找。
    if (attempts === 0) revealTimelineMessage(scroll, id);
    if (attempts > 12) return;
    window.setTimeout(() => focusTimelineRow(id, attempts + 1), attempts === 0 ? 16 : 40);
  }

  function handleTimelineKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const focused = timelineFocusedRow();
    if (event.target !== event.currentTarget && event.target !== focused) return;
    const ids = visibleMessages.map((message) => message.id);
    if (!ids.length) return;
    const currentId = focused?.dataset.messageId;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!currentId) {
        focusTimelineRow(event.key === 'ArrowDown' ? ids[0]! : ids[ids.length - 1]!);
        return;
      }
      const next = adjacentMessageId(ids, currentId, event.key === 'ArrowDown' ? 1 : -1);
      if (next) focusTimelineRow(next);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusTimelineRow(event.key === 'Home' ? ids[0]! : ids[ids.length - 1]!);
      return;
    }
    if (!focused) {
      if (event.key === 'Enter') {
        event.preventDefault();
        focusTimelineRow(ids[0]!);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      focused.blur();
      messageScrollRef.current?.focus({ preventScroll: true });
      return;
    }
    if (
      event.key === 'Enter' ||
      event.key === 'ContextMenu' ||
      (event.shiftKey && event.key === 'F10')
    ) {
      event.preventDefault();
      // 复用鼠标右键路径：菜单定位、锚点跟踪和多选/引用状态都按同一入口处理。
      const target = focused.querySelector<HTMLElement>('.message-bubble') ?? focused;
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: rect.left + Math.min(24, rect.width / 2),
          clientY: rect.top + Math.min(24, rect.height / 2),
        }),
      );
    }
  }

  function openMessageMenu(event: ReactMouseEvent, message: Message) {
    event.preventDefault();
    const selection = window.getSelection();
    const quote = event.target instanceof Element ? event.target.closest('.qq-reply-quote') : null;
    const selected =
      selection?.rangeCount && selection.getRangeAt(0).intersectsNode(event.currentTarget)
        ? selectedMessageClipboard(event.currentTarget.closest('.chat-pane'))
        : null;
    const clipboard = selected ?? (quote ? messageNodeClipboard(quote) : undefined);
    // 交互形态 = 布局 ∧ 指针能力：只有「单栏 + 粗指针」才用移动款菜单。
    // 宽布局一律桌面款；桌面窄窗口用鼠标右键仍然是桌面右键菜单。
    if (isSingleColumnLayout() && isTouchClient()) {
      const rect = event.currentTarget.getBoundingClientRect();
      openMobileMessageMenu(
        {
          x: rect.left + rect.width / 2,
          y: rect.bottom,
        },
        message,
        clipboard,
        messageFavoriteEmojiUrl(message, event.target),
        event.target,
      );
      return;
    }
    window.getSelection()?.removeAllRanges();
    // Record where the click landed inside the message row so the menu can
    // track that row as the list scrolls (see the reposition effect below).
    const anchorEl = (event.currentTarget as HTMLElement).closest?.(
      '[data-message-id]',
    ) as HTMLElement | null;
    const anchorRect = anchorEl?.getBoundingClientRect();
    const imageUrl =
      event.target instanceof HTMLImageElement
        ? event.target.currentSrc || event.target.src
        : pureImageUrl(message);
    setContextMenu({
      message,
      forwardTarget: messageForwardTarget(message, event.target),
      mediaTarget: messageMediaTarget(message, event.target),
      imageUrl,
      favoriteEmojiUrl:
        messageFavoriteEmojiUrl(message, event.target) ||
        messageMediaTarget(message, event.target)?.favoriteUrl,
      clipboard,
      downloadUrl:
        (event.target instanceof HTMLImageElement
          ? event.target.currentSrc || event.target.src
          : undefined) || getMessageDownloadUrl(message),
      x: event.clientX,
      y: event.clientY,
      variant: 'desktop',
      originElement: anchorEl ?? (event.currentTarget as HTMLElement),
      anchorOffsetX: anchorRect ? event.clientX - anchorRect.left : undefined,
      anchorOffsetY: anchorRect ? event.clientY - anchorRect.top : undefined,
    });
  }

  function openMobileMessageMenu(
    point: { x: number; y: number },
    message: Message,
    clipboard?: { text: string; html: string },
    favoriteEmojiUrl = messageFavoriteEmojiUrl(message),
    target?: EventTarget | null,
  ) {
    const origin =
      target instanceof Element
        ? target.closest<HTMLElement>('[data-message-id]')
        : [
            ...(messageScrollRef.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []),
          ].find((element) => element.dataset.messageId === message.id);
    setContextMenu({
      message,
      forwardTarget: messageForwardTarget(message, target),
      imageUrl: pureImageUrl(message),
      mediaTarget: messageMediaTarget(message, target),
      favoriteEmojiUrl: favoriteEmojiUrl || messageMediaTarget(message, target)?.favoriteUrl,
      clipboard,
      downloadUrl: getMessageDownloadUrl(message),
      x: point.x,
      y: point.y + 10,
      variant: 'mobile',
      originElement: origin ?? null,
    });
  }

  /** 进入多选：右键「多选」→ 选中该条并切到多选模式。 */
  function enterSelection(message: Message) {
    if (message.generatedPending) return;
    setContextMenu(null);
    setMessageDetails(null);
    window.getSelection()?.removeAllRanges();
    setSelectionMode(true);
    selection.messageCache.set(message.id, message);
    setSelectedIds((previous) => new Set([...previous, message.id]));
    selectionAnchor.current = message.id;
  }

  function toggleSelectMessage(message: Message, event?: ReactMouseEvent) {
    window.getSelection()?.removeAllRanges();
    multi.toggle(message.id, event);
  }

  function exitSelection() {
    selectionFlow.cancel();
    setSelectionMode(false);
    selectionAnchor.current = null;
  }

  async function mergeForwardSelected() {
    if (!conversation || selectionBlockedReason || !selectedIds.size) {
      return;
    }
    const picked = await selectionFlow.prepare('合并转发');
    if (!picked?.length) return;
    const scope = recallScope;
    const accepted = await onMergeForward?.(picked, conversation);
    if (accepted && recallScopeRef.current === scope) exitSelection();
  }

  async function forwardSelected() {
    if (!conversation) return;
    const picked = await selectionFlow.prepare('逐条转发');
    if (picked?.length) onForwardMessages?.(picked, conversation);
  }

  async function addSelectedToComposition() {
    const picked = await selectionFlow.prepare('添加到素材库');
    if (picked?.length) onAddToComposition?.(picked, conversation ?? undefined);
  }

  function deleteSelectedMessages() {
    requestBatchAction('delete');
  }

  async function copySelectedMessagesJson() {
    if (selectionBlockedReason) {
      pushToast({ tone: 'warning', durationKind: 'success', title: selectionBlockedReason });
      return;
    }
    const picked = await reviewSelected('json');
    if (!picked?.length) return;
    const payload = picked.map((message) => {
      const sender = resolveMessageSender(message, conversation as Conversation, user);
      const decoration = (message as { decoration?: unknown }).decoration ?? null;
      const qqElements = (message as { qqElements?: unknown }).qqElements ?? null;
      return {
        msgId: message.msgId ?? message.id,
        senderId: message.senderId,
        senderUin: sender.identityValue,
        senderName: displayUserName(sender),
        createdAt: message.createdAt,
        body: message.body,
        decoration,
        elements: qqElements,
      };
    });
    try {
      if (!(await copyTextToClipboard(JSON.stringify(payload, null, 2))))
        throw new Error('未能写入剪贴板，请重新复制。');
      pushToast({ tone: 'success', title: `已复制 ${picked.length} 条消息（JSON）` });
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '复制失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function updateComposerHeight(height: number) {
    setComposerHeight(height);
    saveLayoutNumber(composerHeightStorageKey, height);
  }

  function setComposerBody(value: string) {
    composerEdited.current = true;
    const hasDraftMedia = updateComposerSnapshot(value);
    if (conversation) {
      onDraftChange(conversation.id, value);
    }
    if (!hasDraftMedia) setRestoringDraftMedia(false);
  }

  function setSpeechDraftText(text: string) {
    const value = updateComposerSpeechText(bodyRef.current, text);
    if (value === bodyRef.current) return;
    for (const editor of [composerEditorRef.current, expandedComposerEditorRef.current]) {
      if (editor) restoreComposer(editor, value);
    }
    composerSelectionRef.current = null;
    setComposerBody(value);
  }

  function applyTranscriptToEmptyDraft() {
    if (!conversation) return;
    const text = takeTranscriptDraft(conversation.id);
    if (text && !composerSpeechText(bodyRef.current).trim()) setSpeechDraftText(text);
  }

  async function reeditMessage(message: Message): Promise<boolean> {
    if (
      !conversation ||
      message.conversationId !== conversation.id ||
      message.senderId !== user.id ||
      sending
    )
      return false;
    const sourceConversation = conversation.id;
    const editor = currentComposerEditor();
    const previous = editor ? serializeComposer(editor) : bodyRef.current;
    const attachment = mediaAttachmentRef.current;
    if (previous || attachment.length || pendingSuperEmoji || pendingQuote) {
      const replace = await useDialog
        .getState()
        .confirm('替换当前草稿？', '输入框已有内容，重新编辑将替换当前草稿。', {
          danger: 'outline',
          okLabel: '替换并编辑',
          cancelLabel: '保留草稿',
        });
      if (!replace) return false;
    }
    const unchanged = () => {
      const currentEditor = currentComposerEditor();
      return !(
        mentionConversation.current !== sourceConversation ||
        !composerTabActive.current ||
        !currentEditor?.isConnected ||
        serializeComposer(currentEditor) !== previous ||
        mediaAttachmentRef.current !== attachment ||
        composerSendRef.current !== null
      );
    };
    if (!unchanged()) return false;
    reeditAbortRef.current?.abort();
    const controller = new AbortController();
    reeditAbortRef.current = controller;
    let prepared: Awaited<ReturnType<typeof prepareReeditDraft>> | undefined;
    let preserved: Awaited<ReturnType<typeof preserveReeditImages>> | undefined;
    try {
      prepared = await prepareReeditDraft(message, messageElements(message), controller.signal);
      preserved = await preserveReeditImages(
        draftMediaScope,
        sourceConversation,
        prepared.body,
        prepared.locals,
        controller.signal,
      );
      prepared.body = preserved.body;
    } catch (error) {
      for (const url of prepared?.objectUrls ?? []) releaseObjectUrl(url);
      if (!controller.signal.aborted && unchanged())
        pushToast({
          tone: 'error',
          message: '重新编辑失败，当前草稿已保留',
          detail: error instanceof Error ? error.message : String(error),
        });
      return false;
    }
    if (controller.signal.aborted || !unchanged()) {
      void removeComposerImages(
        draftMediaScope,
        sourceConversation,
        preserved?.images.flatMap((image) => (image.draftAssetId ? [image.draftAssetId] : [])) ??
          [],
      ).catch(() => {});
      for (const url of prepared.objectUrls) releaseObjectUrl(url);
      return false;
    }
    const text = prepared.body;
    if (!text) {
      for (const url of prepared.objectUrls) releaseObjectUrl(url);
      return false;
    }
    releaseInlineImages();
    inlineImagesRef.current = preserved?.images ?? [];
    inlineImageScope.current = { account: draftMediaScope, conversation: sourceConversation };
    clearMediaAttachments();
    setPendingSuperEmoji(null);
    setPendingQuote(null);
    reeditLocalsRef.current = prepared.locals;
    reeditObjectUrlsRef.current = prepared.objectUrls.filter(
      (url) => !preserved?.images.some((image) => image.url === url),
    );
    setComposerBody(text);
    if (isMobileWebComposer()) setComposerCollapsed(false);
    for (const target of [composerEditorRef.current, expandedComposerEditorRef.current]) {
      if (target) restoreComposer(target, text);
    }
    composerSelectionRef.current = null;
    setMobileComposerExpanded(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    scheduleMobileComposerMeasure();
    window.requestAnimationFrame(() => {
      if (mentionConversation.current === sourceConversation && composerTabActive.current)
        focusComposerEnd(composerEditorRef.current);
    });
    return true;
  }

  function scheduleMobileComposerMeasure(editor: HTMLElement | null = composerEditorRef.current) {
    if (!editor || !tabActive || !compactHeader || mobileComposerMeasureFrame.current !== null)
      return;

    mobileComposerMeasureFrame.current = window.requestAnimationFrame(() => {
      mobileComposerMeasureFrame.current = null;
      if (!editor.isConnected || editor !== composerEditorRef.current) return;
      const currentHeight = editor.clientHeight;
      if (currentHeight === 0) return;
      const styles = window.getComputedStyle(editor);
      const lineHeight = Number.parseFloat(styles.lineHeight) || 22;
      const paddingTop = Number.parseFloat(styles.paddingTop) || 0;
      const paddingBottom = Number.parseFloat(styles.paddingBottom) || 0;
      const minHeight = Math.ceil(lineHeight + paddingTop + paddingBottom);
      const maxHeight = Math.ceil(lineHeight * mobileComposerMaxLines + paddingTop + paddingBottom);
      const scrollHeight = editor.scrollHeight;
      // 固定高度会掩盖内容收缩；仅在需要识别多行缩回时测量不受高度限制的副本。
      const contentHeight =
        currentHeight <= minHeight || scrollHeight > currentHeight
          ? scrollHeight
          : measureComposerContentHeight(editor);
      const nextHeight = Math.min(Math.max(contentHeight, minHeight), maxHeight);
      const nextLong = contentHeight >= maxHeight - 1;

      setMobileComposerEditorHeight((current) => (current === nextHeight ? current : nextHeight));
      setMobileComposerLong((current) => (current === nextLong ? current : nextLong));
    });
  }
  scheduleMobileComposerMeasureRef.current = scheduleMobileComposerMeasure;

  function measureComposerContentHeight(editor: HTMLElement) {
    const rect = editor.getBoundingClientRect();
    const clone = editor.cloneNode(true) as HTMLDivElement;

    clone.contentEditable = 'false';
    clone.removeAttribute('id');
    clone.style.position = 'fixed';
    clone.style.left = '-10000px';
    clone.style.top = '0';
    clone.style.zIndex = '-1';
    clone.style.visibility = 'hidden';
    clone.style.pointerEvents = 'none';
    clone.style.width = `${Math.max(1, rect.width)}px`;
    clone.style.height = 'auto';
    clone.style.minHeight = '0';
    clone.style.maxHeight = 'none';
    clone.style.overflow = 'visible';

    document.body.appendChild(clone);
    const height = Math.ceil(clone.scrollHeight);
    clone.remove();
    return height;
  }

  function resetMobileComposerHeight() {
    if (mobileComposerMeasureFrame.current !== null) {
      window.cancelAnimationFrame(mobileComposerMeasureFrame.current);
      mobileComposerMeasureFrame.current = null;
    }
    setMobileComposerEditorHeight(42);
    setMobileComposerLong(false);
  }

  function openMobileComposerExpanded() {
    setContextMenu(null);
    setToolsOpen(false);
    setEmojiOpen(false);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setArkOpen(false);
    setMobileComposerExpanded(true);
  }

  function toggleFontPanel() {
    if (isMobileWebComposer() && !fontOpen) currentComposerEditor()?.blur();
    setComposerMenu(null);
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setRedPacketOpen(false);
    setEmojiOpen(false);
    setFontOpen((open) => !open);
  }

  function toggleEmojiPanel() {
    setFontOpen(false);
    if (isMobileWebComposer() && (!emojiOpen || toolsOpen)) currentComposerEditor()?.blur();
    setComposerMenu(null);
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setEmojiOpen((open) => (toolsOpen ? true : !open));
  }

  function toggleToolsPanel() {
    setFontOpen(false);
    if (isMobileWebComposer() && (!toolsOpen || emojiOpen)) currentComposerEditor()?.blur();
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setArkOpen(false);
    setToolsOpen((open) => (emojiOpen ? true : !open));
  }

  function prepareMobileComposerKeyboard() {
    if (!isMobileWebComposer()) return;
    setFontOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
  }

  function closeVoicePanel() {
    applyTranscriptToEmptyDraft();
    setVoiceComposer(null);
  }

  function toggleVoicePanel() {
    setComposerMenu(null);
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setFlashOpen(false);
    setMentionMenu(null);
    setSlashMenu(null);
    if (voiceOpen) closeVoicePanel();
    else if (conversationId !== null) openVoiceComposer(conversationId);
  }

  function toggleArkPanel() {
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setFlashOpen(false);
    setArkOpen((open) => !open);
  }

  /**
   * 闪传文件框：与其余面板互斥，同一时刻只开一个。
   */
  function openFlashPicker() {
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setFlashOpen(true);
  }

  /**
   * 红包按钮：先弹「红包 / 礼物」两项菜单（与通话按钮同款）。
   * 已经开着别的面板时再点一次 = 全部收起，不弹菜单。
   */
  function openRedPacketMenu(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const alreadyOpen = redPacketMenu !== null || redPacketOpen || giftOpen;
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setComposerMenu(null);
    setRedPacketOpen(false);
    setGiftOpen(false);
    if (alreadyOpen) {
      setRedPacketMenu(null);
      return;
    }
    // 菜单从按钮上沿往上长；两项文字短，宽高相对固定。
    setRedPacketMenu({ x: rect.left, y: rect.top - 96 });
  }

  /** 红包面板：和其余面板互斥；下单出码在应用层，成功后弹二维码灯箱。 */
  function toggleRedPacketPanel() {
    setRedPacketMenu(null);
    setGiftOpen(false);
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setRedPacketOpen((open) => !open);
  }

  /** 礼物面板（私聊商城 / 群聊只读）：和其余面板互斥。 */
  function openGiftPanel() {
    setRedPacketMenu(null);
    setRedPacketOpen(false);
    setContextMenu(null);
    setLocationMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setGiftOpen(true);
  }

  /**
   * 位置菜单：点工具栏那个位置按钮弹出「发送位置 / 共享位置」两项。
   *
   * 位置这件事原本有两个入口 —— Ark 面板里的「位置」tab（发静态位置卡片）和工具栏
   * 单独的位置共享按钮。两个按钮都叫「位置」，用户得先猜哪个是自己的；合成一个按钮
   * + 两项菜单后，「发一个地点」与「一起看彼此位置」才分得清。
   */
  function openLocationMenu(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    // 已经开着菜单 / 任一个位置面板时，再点这个按钮就是收起（与其它工具栏按钮一致）。
    const alreadyOpen = locationMenu !== null || locationCardOpen || locationShareOpen;
    setContextMenu(null);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setRedPacketOpen(false);
    setComposerMenu(null);
    setLocationCardOpen(false);
    setLocationShareOpen(false);
    // 菜单从按钮上沿往上长；各项文字短，宽高相对固定。
    setLocationMenu(alreadyOpen ? null : { x: rect.left, y: rect.top - 88 });
  }

  /** 「发送位置」面板：和其余面板互斥，菜单点完就收。 */
  function openLocationCardPanel() {
    setLocationMenu(null);
    setContextMenu(null);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setRedPacketOpen(false);
    setFlashOpen(false);
    setLocationShareOpen(false);
    setLocationCardOpen(true);
  }

  /**
   * 位置共享面板：和其余面板互斥。
   *
   * 面板内部自己管心跳（打开才开始上报，关掉/切会话即停）—— 这里只负责显隐，
   * 不把「是否在共享」提到 chatPane 层，避免关面板后还在后台偷偷上报位置。
   */
  function openLocationSharePanel() {
    setLocationMenu(null);
    setContextMenu(null);
    setEmojiOpen(false);
    setToolsOpen(false);
    setArkOpen(false);
    setRedPacketOpen(false);
    setFlashOpen(false);
    setLocationCardOpen(false);
    setLocationShareOpen(true);
  }

  function closeMobileComposerExpanded() {
    const editor = expandedComposerEditorRef.current;
    const nextBody = editor ? serializeComposer(editor) : bodyRef.current;
    setComposerBody(nextBody);
    setMobileComposerExpanded(false);
    setEmojiOpen(false);

    window.requestAnimationFrame(() => {
      const compactEditor = composerEditorRef.current;
      if (!compactEditor) {
        return;
      }
      restoreComposer(compactEditor, nextBody);
      scheduleMobileComposerMeasure(compactEditor);
      focusComposerEnd(compactEditor);
    });
  }

  function toggleGroupInfoCollapsed() {
    const next = !groupInfoCollapsed;
    setGroupInfoMotionId(conversation?.id);
    setGroupInfoCollapsed(next);
    saveGroupInfoCollapsed(next);
  }

  /**
   * 收起 / 展开输入区。收起来时把挂在输入区上的浮层一并关掉（表情 / 更多 /
   * @ 菜单）—— 它们都锚在输入区上，输入区没了就会悬在半空。
   */
  function toggleComposerCollapsed() {
    if (isMobileWebComposer()) return;
    const next = !composerCollapsed;
    setComposerCollapsed(next);
    saveComposerCollapsed(next);
    if (next) {
      setEmojiOpen(false);
      setToolsOpen(false);
      setMentionMenu(null);
    }
  }

  async function copyMessage(message: Message) {
    const selected = contextMenu?.clipboard;
    const image = contextMenu?.imageUrl;
    if (image && !selected) {
      setContextMenu(null);
      const result = await exportMedia({ url: image });
      if (!result.ok) pushToast({ tone: 'error', title: '复制图片失败', detail: result.error });
      else pushToast({ tone: 'success', title: '已复制' });
      return;
    }
    const body = message.body?.trim() ? message.body : `msgid=${message.msgId ?? message.id}`;
    try {
      const rich =
        selected ??
        originalMessageClipboard(
          [message],
          { account: user.identityValue, conversation: conversation?.id ?? message.conversationId },
          messageContentClipboard(message.qqElements, body),
        );
      if (!(await writeMentionClipboard(rich))) throw new Error('未能写入剪贴板，请重新复制。');
      pushToast({ tone: 'success', title: '已复制' });
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '复制失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    setContextMenu(null);
  }

  // 失败占位只清理本机状态；原库消息仍沿用 QQ 式删除遮罩。
  async function deleteMessage(message: Message) {
    if (messageBatchBlockReason(message, 'delete')) return;
    if (!conversation) {
      return;
    }
    setContextMenu(null);
    setMessageDetails(null);
    const hidden = await confirmMessageDeletion(1);
    if (hidden === null || actionScopeRef.current !== actionScope) return;
    if (canDiscardFailedMessage(message) && selectedIds.has(message.id)) {
      const next = new Set(selectedIds);
      next.delete(message.id);
      setSelectedIds(next);
      if (!next.size) setSelectionMode(false);
      if (selectionAnchor.current === message.id) selectionAnchor.current = null;
    }
    try {
      await onDeleteMessage?.(message, conversation, hidden);
    } catch {
      /* 上层统一报告失败。 */
    }
  }

  function openMessageDetails(selection: MessageDetailsSelection) {
    const binding = accountBinding() ?? recallBinding;
    const target =
      binding?.expectedAccountUin === user.identityValue
        ? messageDetailsTarget(binding, conversation, selection.message)
        : undefined;
    setMessageDetails({ scope: messageDetailsScope, selection, target });
  }

  function _requestClearConversationMessages() {
    setContextMenu(null);
    setClearMessagesConfirmOpen(true);
  }

  function clearConversationMessagesLocally() {
    if (!conversation) {
      return;
    }

    const next = new Set(messages.map((message) => message.id));
    saveHiddenMessageIds(conversation.id, next);
    setHiddenMessageIds(next);
    setContextMenu(null);
    setClearMessagesConfirmOpen(false);
  }

  function downloadMessageImage(url: string) {
    setContextMenu(null);
    void mediaSave.run({ kind: 'url', url, name: imageFilenameFromUrl(url), mediaKind: 'image' });
  }

  if (!conversation) {
    return (
      <section className={cn('chat-empty')}>
        <img
          className={cn('chat-empty-logo')}
          src={resourceUrl('img', theme === 'dark' ? 'im_2.jpg' : 'im_1.png')}
          alt=""
          draggable={false}
        />
      </section>
    );
  }

  const showSenderNames = conversation.type !== 'direct';
  const bottomUnreadCount =
    readThroughViewport && unreadCount !== undefined ? Math.max(0, unreadCount) : newMessagePill;
  const showNewMessagePill = bottomUnreadCount > 0 && (newMessagePill > 0 || !atLatest);
  const currentPreference = {
    ...defaultConversationPreference,
    ...preference,
  };
  const composerActionRegistry = resolveComposerActionRegistry(composerActions);
  // 托盘附件和超级表情占用发送工具状态，只有超级表情会隐藏正文。
  const hasSingleSend = mediaAttachments.length > 0 || pendingSuperEmoji !== null;
  const singleSendHint = pendingSuperEmoji ? '超级表情只能单独发送' : '请先发送或移除待发送附件';
  // 引用是正文之外的第二种内容，而它**不占**「单独发」那个槽位（引用 + 正文一起发）。
  const hasQuote = pendingQuote !== null;
  const sendTitle = !sendAvailable
    ? sendBlockedReason || '在线能力受限，无法发送消息'
    : groupSpeechBlocked
      ? groupSpeechReason
      : '发送';
  // 所有「发包类」操作（戳一戳 / 贴表情 / 撤回 / 群管理）与发送按钮共用同一套硬限制：
  // QQ 在线且未完全离线 + 会话未被屏蔽 + 当前没有消息正在发送。渲染层不再各自放一套
  // 宽松判断，避免「戳一戳能点、发送键却灰着」这类不一致。
  const actionGateReason = !sendAvailable
    ? sendBlockedReason || '在线能力受限，无法发送消息'
    : currentPreference.blocked
      ? '当前会话已被屏蔽'
      : sending
        ? '消息发送中，请稍候'
        : null;
  // 来源群禁言只限制在原地发送；转发另选目标，不使用此限制。
  const sendGateReason = actionGateReason || (groupSpeechBlocked ? groupSpeechReason : null);
  // 图片 token 算正文，单发内容、引用和外部附件也可以独立发送。
  const hasSendableContent = hasComposerBody || hasSingleSend || hasQuote || hasExternalAttachments;
  const composerSendBlockedReason =
    sendGateReason ??
    (restoringDraftMedia
      ? '正在恢复草稿附件，请稍候'
      : preparingMedia
        ? '正在准备附件，请稍候'
        : hasSendableContent
          ? null
          : '请输入消息');
  const canSendDraftInBubble =
    composerSendBlockedReason === null &&
    singleMediaBubbleable &&
    !hasQuote &&
    !hasSingleSend &&
    mediaAttachments.length === 0;

  function openSendButtonMenu(point: { x: number; y: number }) {
    const editor = currentComposerEditor();
    const currentBody = editor ? serializeComposer(editor) : bodyRef.current;
    if (
      composerSendBlockedReason !== null ||
      !canSendSingleMediaInBubble({
        body: currentBody,
        hasQuote,
        hasSingleSend,
        hasMediaAttachments: mediaAttachments.length > 0,
      })
    ) {
      return;
    }
    setSendButtonMenu(point);
  }

  function handleSendButtonContextMenu(event: ReactMouseEvent<HTMLButtonElement>) {
    if (!canSendDraftInBubble) return;
    event.preventDefault();
    event.stopPropagation();
    openSendButtonMenu({ x: event.clientX, y: event.clientY });
  }

  function handleSendButtonKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (!canSendDraftInBubble) return;
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    openSendButtonMenu({ x: rect.left, y: rect.top });
  }
  const visibleComposerSendNotice =
    tabActive && composerSendNotice?.text === composerSendBlockedReason
      ? composerSendBlockedReason
      : null;
  const pokeBlockedReason = !sendAvailable
    ? '在线能力受限，无法戳一戳'
    : actionGateReason
      ? `${actionGateReason}，暂不可戳一戳`
      : null;
  const reactionBlockedReason =
    conversation.type !== 'group'
      ? '仅群消息支持贴表情'
      : !sendAvailable
        ? '在线能力受限，无法贴表情'
        : actionGateReason
          ? `${actionGateReason}，暂不可贴表情`
          : null;
  const moderationBlockedReason = !sendAvailable
    ? '在线能力受限，无法撤回消息或执行群管理操作'
    : actionGateReason
      ? `${actionGateReason}，暂不可执行该操作`
      : null;
  // 头像菜单里群管理操作的可见性（按我的身份 vs 目标身份算），以及右键消息的撤回可用性。
  const avatarMenuFlags = avatarMenu ? avatarModerationFlags(avatarMenu.sender) : null;
  const selectionRecallBlockedReason =
    selectionBlockedReason ||
    moderationBlockedReason ||
    (!recallBinding ? '账号信息尚未就绪' : null);
  const contextRecallInfo = activeContextMenu
    ? recallAvailability(activeContextMenu.message)
    : null;
  // 闪传文件框同样是**内联**的：占掉正文编辑区那一行（小屏与「只能单独发」的卡片
  // 占着那一行时仍是浮层，见 flash-composer.css 里那条 media query）。
  const flashPanelActive = flashOpen && !mobileComposerExpanded;
  const flashPanelInline = flashPanelActive && !hasSingleSend;
  const voicePanelActive =
    voiceOpen &&
    tabActive &&
    !readOnly &&
    !restrictedSource &&
    !mobileComposerExpanded &&
    !hasSingleSend &&
    !flashPanelInline;
  const hasMobileSendButton =
    !selectionMode && !voicePanelActive && !flashPanelInline && hasSendableContent;
  // 红包面板：群聊 / 私聊都能发，浮层形态（不占正文那一行）。
  const redPacketPanelActive = redPacketOpen && !mobileComposerExpanded;
  // 位置共享面板：私聊 / 群聊都能发起，浮层形态。
  const locationSharePanelActive = locationShareOpen && !mobileComposerExpanded;
  /**
   * 位置共享的会话键：私聊是对端 QQ 号，群聊是群号。
   * 临时会话（来源群号）不参与 —— 位置共享协议没有 grpTmp 路由，直接按 c2c 走。
   */
  const locationSharePeer =
    conversation.type === 'group'
      ? Number(conversation.group.id)
      : conversation.type === 'direct'
        ? Number(conversation.otherUser.identityValue)
        : 0;
  const locationShareSelfUin = Number(user.identityValue);
  const mediaSendDisabled = Boolean(sendGateReason);
  const repeatMessage = repeatTarget(messages, atLatest, (message) =>
    deletedKeys.has(deletionIdentity(message.id)),
  );
  function messageCanRepeat(message: Message) {
    return (
      (conversation?.type === 'group' || conversation?.type === 'direct') &&
      !grayTipOf(message) &&
      canRepeatMessage(message)
    );
  }
  async function repeatMessageFor(message: Message) {
    if (
      !conversation ||
      !messageCanRepeat(message) ||
      !onRepeatMessage ||
      repeatBusy.current ||
      sendGateReason ||
      sending
    )
      return;
    setContextMenu(null);
    repeatBusy.current = true;
    setRepeating(true);
    try {
      await onRepeatMessage(message, conversation);
      await jumpAfterSuccessfulSend(conversation);
    } catch (error) {
      pushToast({
        tone: 'error',
        message: '重发失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      repeatBusy.current = false;
      setRepeating(false);
    }
  }
  const composerActionContext: ComposerActionContext = {
    conversation,
    blocked: currentPreference.blocked,
    sending,
    closePanels: () => {
      setContextMenu(null);
      setEmojiOpen(false);
      setToolsOpen(false);
      setArkOpen(false);
      setRedPacketOpen(false);
      setLocationMenu(null);
      setLocationCardOpen(false);
    },
  };
  // 引用和附件至少留下同样的一行正文，替换正文的面板则有独立的最小高度。
  const composerPanelReplacesEditor =
    pendingSuperEmoji !== null || voicePanelActive || flashPanelInline;
  const composerContentMinHeight = composerPanelReplacesEditor
    ? composerPanelHeightMin
    : composerHeightMin + (mediaAttachments.length > 0 ? 76 : hasQuote ? 38 : 0);
  const desktopComposerHeight = Math.max(
    composerContentMinHeight,
    Math.min(composerHeight, composerPaneHeight ? composerPaneHeight * 0.35 : composerHeight),
  );
  // 收起时只清空网格占位，保留输入区原高用于退出过渡。把手和新消息提示随占位移动。
  // 多选时输入区让位给操作条 —— 只留一条矮栏（即使输入区本来是收起的也要露出来）。
  const expandedComposerHeight = selectionMode
    ? 64
    : !composerVisible
      ? 0
      : desktopComposerHeight + composerExtensionsHeight;
  const paneStyle = {
    '--composer-height': `${composerCollapsed && !selectionMode ? 0 : expandedComposerHeight}px`,
    '--desktop-composer-height': `${expandedComposerHeight}px`,
    '--mobile-composer-editor-height': `${mobileComposerEditorHeight}px`,
    '--composer-extensions-height': `${composerExtensionsHeight}px`,
    '--composer-extensions-max-height': `${composerPaneHeight ? Math.min(240, Math.max(40, composerPaneHeight * 0.3)) : 240}px`,
  } as CSSProperties;
  const hasPlusActions = composerActionRegistry.plusPanel.length > 0;

  function openComposerMenu(kind: 'file', event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    composerActionContext.closePanels();
    setFlashOpen(false);
    setComposerMenu((current) =>
      current?.kind === kind ? null : { kind, x: rect.left, y: rect.top - 144 },
    );
  }

  const specialEmojiProps = {
    disabled: mediaSendDisabled,
    disabledHint: sendTitle,
    onSendBounce: (draft: BounceEmojiDraft) => void sendBounceEmoji(draft),
    onSendPoke: (draft: PokeEmojiDraft) => void sendPokeEmoji(draft),
    randomFaces: randomFacesQuery.data?.items ?? [],
    onSendRandom: (draft: RandomFaceDraft) => void sendRandomFace(draft),
  };

  const composerMenuActions = dataLine
    ? [
        {
          label: '发送视频',
          icon: <Video size={16} />,
          action: () => openMediaPicker('video'),
        },
        {
          label: '发送图片',
          icon: <ImageIcon size={16} />,
          action: () => openMediaPicker('image'),
        },
        {
          label: '发送文件',
          icon: <FolderOpen size={16} />,
          action: () => openMediaPicker('file'),
        },
      ]
    : [
        {
          label: '发送图片',
          icon: <ImageIcon size={16} />,
          action: () => openMediaPicker('image'),
          disabled: pendingSuperEmoji !== null,
          reason: pendingSuperEmoji ? singleSendHint : undefined,
        },
        {
          label: '发送视频',
          icon: <Video size={16} />,
          action: () => openMediaPicker('video'),
          disabled: pendingSuperEmoji !== null,
          reason: pendingSuperEmoji ? singleSendHint : undefined,
        },
        {
          label: '发送文件',
          icon: <FolderOpen size={16} />,
          action: () => openMediaPicker('file'),
        },
        {
          label: '闪照',
          icon: <Flame size={16} />,
          action: () => flashPhotoInputRef.current?.click(),
          disabled: hasSingleSend,
          reason: hasSingleSend ? singleSendHint : undefined,
        },
        {
          label: '泡泡消息',
          icon: <Sparkles size={16} />,
          action: () => bubbleVideoInputRef.current?.click(),
          disabled: hasSingleSend,
          reason: hasSingleSend ? singleSendHint : undefined,
        },
        { label: 'QQ闪传', icon: <Zap size={16} />, action: openFlashPicker },
      ];

  function runComposerAction(action: ComposerButtonAction) {
    if (isComposerActionDisabled(action, composerActionContext)) {
      return;
    }

    setContextMenu(null);
    void action.onClick?.(composerActionContext);
  }

  const portraitPeer =
    intentSupported && conversation.type === 'direct' && !isBotConversation(conversation)
      ? conversation.otherUser
      : null;
  const headerTitle = chatHeaderTitle(conversation);
  function timelineMessageAppearance(message: Message, groupPosition?: MessageGroupPosition) {
    const translationResult =
      translation?.scope === translationScope && translation.id === message.id
        ? translation
        : undefined;
    return {
      message,
      groupPosition,
      conversation: conversation!,
      user,
      sender: resolveMessageSender(message, conversation!, user),
      renderers: messageRenderers,
      showSenderName: showSenderNames,
      deleted: deletedKeys.has(deletionIdentity(message.id)),
      deletedKind: message.deletedKind,
      recallRevokerName: message.recallRevokerName,
      textResultRevision: translationResult,
      textResult: translationResult ? (
        <MessageTextResult
          label="译文"
          error={translationResult.error}
          onCollapse={() => setTranslation(null)}
        >
          <span
            role="status"
            data-privacy-sensitive={
              Boolean(translationResult.value && !translationResult.error) || undefined
            }
          >
            {translationResult.value ?? '正在翻译…'}
          </span>
        </MessageTextResult>
      ) : undefined,
    };
  }

  async function copySelectedMessagesImage() {
    if (!conversation || messageImage.busy) return;
    if (selectionBlockedReason) {
      pushToast({ tone: 'warning', durationKind: 'success', title: selectionBlockedReason });
      return;
    }
    const picked = await reviewSelected('image');
    const source = messageScrollRef.current;
    if (!source || !picked?.length) return;
    const layout = selectedMessageLayout(picked, visibleMessages, {
      group: groupConsecutiveMessages,
      standalone: (message) => deletedKeys.has(deletionIdentity(message.id)),
      breakBefore: (message) => timelineGaps.has(message.id) || message.id === unreadBoundaryId,
    });
    try {
      const incomplete = await messageImage.copy(source, picked.length, (start, end) => (
        <div className="weq-virtual-timeline">
          {picked.slice(start, end).map((message, batchIndex) => {
            const index = start + batchIndex;
            const { groupPosition, showTime } = layout[index]!;
            return (
              <div
                className="weq-virtual-timeline-row"
                data-weq-message-image-row
                key={message.id}
                style={{
                  paddingBlockEnd: messageTimelineSpacing(
                    groupPosition,
                    index === picked.length - 1,
                  ),
                }}
              >
                <MessageTimeDivider
                  value={message.createdAt}
                  visible={showTime}
                  precision={
                    conversation.generated || message.optimistic ? 'millisecond' : 'second'
                  }
                />
                {message.id === visibleUnreadBoundaryId ? (
                  <div className="weq-unread-divider" role="separator" aria-label="以下为未读消息">
                    <div className="weq-unread-divider-content" aria-hidden>
                      以下为未读消息
                    </div>
                  </div>
                ) : null}
                <MessageRow
                  {...timelineMessageAppearance(message, groupPosition)}
                  alwaysShowSenderName
                />
              </div>
            );
          })}
        </div>
      ));
      pushToast({
        tone: incomplete ? 'warning' : 'success',
        title: '已复制聊天长图',
        detail: incomplete ? '部分图片或装扮加载超时，使用了占位或默认样式。' : undefined,
      });
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '复制为图片失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const conversationScope = JSON.stringify([user.id, conversation.type, conversation.id]);
  const pane = (
    <section
      {...multi.rootProps}
      className={cn(
        'chat-pane',
        messageHistoryActive && 'with-message-history',
        !composerVisible && !selectionMode && 'without-composer',
        hasComposerExtensions && !selectionMode && 'has-composer-extensions',
        compactHeader && 'has-compact-header',
        conversation.type === 'group' ? 'with-group-info' : '',
        conversation.type === 'group' &&
          (groupInfoCollapsed || sidecarOpen) &&
          !messageHistoryActive
          ? 'group-info-collapsed'
          : '',
        mobileGroupInfoVisible && 'is-mobile-group-info-open',
        groupInfoOverlay && groupInfoPresent && 'is-mobile-group-info-present',
        composerCollapsed && !selectionMode ? 'composer-collapsed' : '',
        selectionMode ? 'selection-mode' : '',
        mobileComposerLong ? 'mobile-composer-long' : '',
        mobileComposerExpanded ? 'mobile-composer-expanded-open' : '',
      )}
      data-group-info-motion={groupInfoMotionId === conversation.id ? '' : undefined}
      style={paneStyle}
      onPointerDownCapture={(event) => {
        multi.rootProps.onPointerDownCapture();
        handleReadGesture(event);
      }}
      onClickCapture={(event) => {
        if (!isForceClick(event.nativeEvent)) {
          handleReadGesture(event);
          return;
        }
        const row = event.target as HTMLElement;
        if (
          messageScrollRef.current?.contains(row) &&
          runForceClick(event.nativeEvent, 'message', (target) => {
            if (selectionMode) return false;
            const message = visibleMessages.find(({ id }) => id === row.dataset.messageId);
            if (!message) return false;
            openMessageDetails({
              message,
              cardElements: messageCardElements({
                message,
                originElement: row,
                forwardTarget: messageForwardTarget(message, target),
                mediaTarget: messageMediaTarget(message, target),
              }),
            });
            setContextMenu(null);
            return true;
          })
        ) {
          event.stopPropagation();
        }
      }}
      onWheelCapture={(event) => {
        if (event.deltaY < 0 && (event.target as Element).closest('.message-scroll')) leaveBottom();
        handleReadGesture(event);
      }}
      onTouchMoveCapture={handleReadGesture}
      onKeyDownCapture={(event) => {
        if (readThroughViewport && ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key))
          handleReadGesture(event);
      }}
      onKeyUpCapture={handleReadGesture}
      onCopyCapture={(event) => {
        if ((event.target as Element).closest('.composer-editor')) return;
        const rich = selectedMessageClipboard(event.currentTarget);
        if (!rich) return;
        event.clipboardData.setData('text/plain', rich.text);
        event.clipboardData.setData('text/html', rich.html);
        event.preventDefault();
      }}
    >
      <ChatBackdrop {...backdrop} />
      <ChatHeader
        onBack={onBack}
        title={
          <>
            {conversation.type === 'group' ||
            (conversation.type === 'direct' &&
              (effectiveOpenGroupMember || onOpenSourceProfile)) ? (
              <button
                className={cn('chat-title-text', 'weq-conversation-title-profile')}
                type="button"
                title={`${headerTitle} · ${conversation.type === 'group' ? '查看群名片' : '查看好友名片'}`}
                onClick={(event) => {
                  const trigger = event.currentTarget;
                  activateProfile(event, () => {
                    if (onOpenSourceProfile) {
                      onOpenSourceProfile();
                    } else if (conversation.type === 'group') {
                      setTitleProfileGroup({ id: conversation.id, trigger });
                    } else if (conversation.type === 'direct') {
                      const rect = trigger.getBoundingClientRect();
                      const anchor = { x: rect.left, y: rect.bottom, trigger };
                      effectiveOpenGroupMember?.(conversation.otherUser, anchor);
                    }
                  });
                }}
              >
                {conversation.type === 'group' ? (
                  <>
                    <span data-privacy-sensitive>{displayGroupName(conversation.group)}</span>
                    <span className="weq-number weq-number-inherit">
                      {` (${conversation.group.memberCount})`}
                    </span>
                  </>
                ) : (
                  <span data-privacy-sensitive>{headerTitle}</span>
                )}
              </button>
            ) : (
              <span className="chat-title-text" title={headerTitle}>
                <span data-privacy-sensitive>{headerTitle}</span>
              </span>
            )}
            {isBotConversation(conversation) && !conversation.generated ? (
              <small className={cn('bot-badge')} aria-label="机器人" title="机器人">
                <Bot size={12} strokeWidth={2.4} />
              </small>
            ) : null}
            {conversation.generated ? (
              <small
                className="bot-badge"
                aria-label={conversation.generated?.kind === 'assistant' ? 'WeQ 助手' : '克隆会话'}
                title={conversation.generated?.kind === 'assistant' ? 'WeQ 助手' : '克隆会话'}
              >
                <Sparkles size={12} />
              </small>
            ) : null}
            {conversation.type === 'group' &&
            !conversation.generated &&
            conversation.group.luckyChar ? (
              <img
                className="lucky-char-badge"
                src={dressUrl(
                  `https://tianquan.gtimg.cn/groupluckyword/item/${conversation.group.luckyChar.id}/pic-${conversation.group.luckyChar.litCount}.png`,
                )}
                alt=""
                title={`幸运字符 · 已点亮 ${conversation.group.luckyChar.litCount} 人`}
                referrerPolicy="no-referrer"
                onError={(event) => {
                  event.currentTarget.hidden = true;
                }}
                onLoad={(event) => {
                  event.currentTarget.hidden = false;
                }}
              />
            ) : null}
          </>
        }
        status={
          peerTyping ? (
            <span className="weq-online-status" role="status">
              {peerTyping}
            </span>
          ) : !restrictedSource && !dataLine && conversation.type === 'direct' ? (
            <OnlineStatus
              uid={conversation.otherUser.id}
              selfUin={
                conversation.otherUser.identityValue === user.identityValue
                  ? user.identityValue
                  : undefined
              }
            />
          ) : null
        }
        mobileStatus={
          peerTyping ? (
            <span className="weq-online-status" role="status">
              {peerTyping}
            </span>
          ) : !restrictedSource && !dataLine && conversation.type === 'direct' ? (
            <OnlineStatus
              uid={conversation.otherUser.id}
              selfUin={
                conversation.otherUser.identityValue === user.identityValue
                  ? user.identityValue
                  : undefined
              }
              showBaseStatus
              refetchInterval={15_000}
            />
          ) : null
        }
        actions={
          <>
            {!compactHeader && portraitPeer ? (
              <AffinityPill peerUid={portraitPeer.id} peerName={displayUserName(portraitPeer)} />
            ) : null}
            {conversation.type === 'group' || conversation.type === 'direct' ? (
              <ConversationMessageActions
                conversation={conversation}
                onRoaming={onOpenRoamingBackfill}
                onAdd={onAddMessage}
                onDeleted={
                  onViewDeleted
                    ? (target) => {
                        setImportantMessagesOpen(false);
                        setMobileGroupInfoOpen(false);
                        onViewDeleted(target);
                      }
                    : undefined
                }
                onRecalled={
                  onViewRecalled
                    ? (target) => {
                        setImportantMessagesOpen(false);
                        setMobileGroupInfoOpen(false);
                        onViewRecalled(target);
                      }
                    : undefined
                }
                compact={compactHeader}
                showPortrait={Boolean(portraitPeer && intentStatus.data?.profileEnabled)}
                onSearch={
                  onSearchChatRecords
                    ? () =>
                        onSearchChatRecords(
                          conversation,
                          !restrictedSource && !readOnly && composerVisible
                            ? quoteSearchMessage
                            : undefined,
                        )
                    : undefined
                }
                onImportant={canOpenImportant ? openImportantMessages : undefined}
                dismissJumpActions={
                  compactHeader
                    ? jumpStops.map((stop) => ({
                        label: dismissJumpLabel(stop),
                        action: () => dismissJumpStop(stop),
                      }))
                    : undefined
                }
                onGroupInfo={
                  conversation.type === 'group' && !sidecarOpen
                    ? (anchor) => {
                        groupInfoTriggerRef.current = anchor;
                        setImportantMessagesOpen(false);
                        onCloseMessageRecords?.();
                        if (groupInfoOverlay) setMobileGroupInfoOpen((previous) => !previous);
                        else if (messageHistoryActive) {
                          setGroupInfoCollapsed(false);
                          saveGroupInfoCollapsed(false);
                        } else toggleGroupInfoCollapsed();
                      }
                    : undefined
                }
                onSettings={
                  onOpenConversationSettings
                    ? (anchor) =>
                        onOpenConversationSettings(conversation, compactHeader ? undefined : anchor)
                    : undefined
                }
                settingsLabel={settingsLabel}
                onBug={
                  !restrictedSource &&
                  conversation.type === 'group' &&
                  onOpenGroupBug &&
                  PROJECT_GROUP_IDS.includes(conversation.id)
                    ? () => onOpenGroupBug(conversation)
                    : undefined
                }
                bugOnline={groupBugOnline}
              />
            ) : null}
            {headerActions}
          </>
        }
      />
      {conversation.type === 'group' && titleProfileGroup?.id === conversation.id ? (
        <GroupProfileDialog
          conversation={conversation}
          profileTrigger={titleProfileGroup.trigger}
          onOpenMember={restrictedSource ? effectiveOpenGroupMember : undefined}
          onOpenChat={restrictedSource ? () => setTitleProfileGroup(null) : undefined}
          onClose={() => setTitleProfileGroup(null)}
        />
      ) : null}
      {restrictedSource && cloneMemberProfile ? (
        <CloneMemberProfileCard
          key={cloneMemberProfile.member.id}
          member={cloneMemberProfile.member}
          anchor={cloneMemberProfile.anchor}
          user={user}
          conversation={conversation}
          messages={messages}
          onOpenChat={
            conversation.type === 'direct'
              ? () => setCloneMemberProfile(null)
              : clonePrivateTarget && directory
                ? () => directory.onVirtual(clonePrivateTarget)
                : undefined
          }
          onClose={() => setCloneMemberProfile(null)}
        />
      ) : null}

      <IntentSenseProvider
        kind={intentKind}
        conv={intentConv}
        latestPeerMsgId={latestPeerMsgId}
        latestMessageId={latestMessageId}
        latestSelfMessageIds={latestSelfMessageIds}
        roamingMessageKey={roamingMessageKey}
        manualPendingMessageIds={
          manualIntentPending?.scope === `${intentKind}:${intentConv}` &&
          manualIntentPending.run === intentRun.current
            ? manualIntentPending.ids
            : undefined
        }
        manualSingleMessageId={
          manualIntentPending?.scope === `${intentKind}:${intentConv}` &&
          manualIntentPending.run === intentRun.current
            ? manualIntentPending.singleMessageId
            : undefined
        }
      >
        <ChatTimeline
          messages={visibleMessages}
          gaps={timelineGaps}
          groupPositions={groupPositions}
          orderedIds={selectionOrder}
          scrollRef={messageScrollRef}
          contentRef={timelineContentRef}
          scope={`${user.id}:${conversation.id}`}
          active={tabActive}
          live={atLatest}
          followLive={mediaSettings.data?.autoFollowLatestMessages !== false}
          pinnedToLatest={pinnedToLatest}
          keepLatestInView={keepLatestInView}
          loading={Boolean(loading || loadingOlder || loadingNewer)}
          jumpRevision={jumpRequest?.revision}
          deleted={deletedKeys}
          isHidden={isTimelineMessageHidden}
          unreadBoundary={visibleUnreadBoundaryId}
          unreadBoundaryClosing={Boolean(displayedUnreadBoundaryId && unreadDividerDismissed)}
          prewarmBudgetMiB={mediaSettings.data?.chatMessagePrewarmMiB}
          ownSenderId={user.id}
          observeMessageVisibility={observeMessageVisibility}
        >
          {(timeline, captureTimelineContent, rowSpacing, preview, rowCache) => (
            <div
              className={cn(
                'message-scroll',
                timeline.enabled && 'is-virtualized',
                marquee.dragging && 'is-marquee-selecting',
              )}
              ref={captureTimeline}
              data-snapshot-conversation={conversationScope}
              data-latest-message-id={visibleMessages.at(-1)?.id}
              tabIndex={0}
              aria-label="聊天消息，方向键浏览消息，回车打开消息操作"
              onKeyDown={handleTimelineKeyDown}
              onScroll={handleMessageScroll}
              {...marquee.handlers}
            >
              {timelineNotice}
              {jumpMissing && !loadError ? <div role="status">该条记录已不在当前会话中</div> : null}
              {loadError ? <MessageLoadFailure>{loadError}</MessageLoadFailure> : null}
              {pagingLoadError === 'older' && !loadingOlder ? (
                <MessageLoadFailure>更早的聊天记录暂时无法加载</MessageLoadFailure>
              ) : null}
              {marquee.box ? (
                <div className="weq-message-marquee" aria-hidden style={marquee.box} />
              ) : null}
              {waitingForEntry ? (
                <span className="sr-only" role="status">
                  正在加载消息
                </span>
              ) : visibleMessages.length === 0 && !loadingNewer && !loadError ? (
                (emptyTimeline ?? (
                  <EmptyState
                    title="还没有消息"
                    body={composerVisible && !readOnly && sendAvailable ? '发出第一条消息。' : ''}
                    icon={<MessageSquareText />}
                  />
                ))
              ) : (
                (() => {
                  // 灰条分流 + 气泡组装统一走 messageRow 的 MessageRow —— 转发窗口与合成转发
                  // 预览用的是同一份实现，所以三处的画法不会再各写一套。
                  const out: React.ReactNode[] = [];
                  timeline.items.forEach((virtualRow) => {
                    const index = virtualRow.index;
                    const cached = rowCache.get(index);
                    if (cached?.key === virtualRow.key) {
                      out.push(cached.node);
                      return;
                    }
                    const message = visibleMessages[index];
                    if (!message) return;
                    const deleted = deletedKeys.has(deletionIdentity(message.id));
                    const layoutState = message.qqElements?.some(
                      ({ type }) => type === 'grayTipRevoke',
                    )
                      ? 'recall-tip'
                      : message.deletedKind || deleted
                        ? 'deleted'
                        : message.recall
                          ? 'recalled'
                          : undefined;
                    const blockStart = out.length;
                    const previous = visibleMessages[index - 1];
                    const gap = timelineGaps.get(message.id);
                    if (gap) {
                      out.push(
                        <MessageGapDivider
                          key={`gap-${message.id}`}
                          id={gap.id}
                          selectionMode={selectionMode}
                          selected={displayedGapSelected(gap)}
                          selectionProps={multi.itemProps(gap.id)}
                          count={gap.count}
                          autoFetch={gap.autoFetch}
                          onOpen={
                            conversation && onOpenGapMessages
                              ? (automatic) =>
                                  onOpenGapMessages(
                                    {
                                      conversation,
                                      previousSeq: gap.previousSeq,
                                      currentSeq: gap.currentSeq,
                                      count: gap.count,
                                    },
                                    automatic,
                                  )
                              : undefined
                          }
                        />,
                      );
                    }
                    out.push(
                      <Fragment key={virtualRow.key}>
                        <MessageTimeDivider
                          value={message.createdAt}
                          visible={shouldShowMessageTime(previous?.createdAt, message.createdAt)}
                          animate={Boolean(message.optimistic || message.outgoingId)}
                          precision={
                            conversation.generated || message.optimistic ? 'millisecond' : 'second'
                          }
                        />
                        {message.id === displayedUnreadBoundaryId ? (
                          <div
                            className="weq-unread-divider"
                            role="separator"
                            aria-label="以下为未读消息"
                            aria-hidden={unreadDividerDismissed || undefined}
                            data-closing={unreadDividerDismissed || undefined}
                          >
                            <div className="weq-unread-divider-content">
                              <button
                                className="weq-unread-divider-dismiss"
                                type="button"
                                aria-label="以下为未读消息，关闭未读分界线"
                                disabled={unreadDividerDismissed}
                                onClick={(event) => {
                                  if (event.detail === 0)
                                    messageScrollRef.current?.focus({ preventScroll: true });
                                  setDismissedUnreadDivider({
                                    scope: unreadDividerScope,
                                    messageId: message.id,
                                  });
                                }}
                              >
                                以下为未读消息
                                <X
                                  className="weq-unread-divider-close-icon"
                                  size={12}
                                  aria-hidden
                                />
                              </button>
                            </div>
                          </div>
                        ) : null}
                        <MessageRow
                          {...timelineMessageAppearance(message, groupPositions?.[index])}
                          active={activeContextMenu?.message.id === message.id}
                          onRestore={rowRestore}
                          onContextMenu={rowContext}
                          onLongPress={rowLongPress}
                          onSwipeReply={
                            swipeToQuote &&
                            composerVisible &&
                            !readOnly &&
                            !currentPreference.blocked &&
                            !selectionMode &&
                            !restrictedSource &&
                            !outgoingActionBlockReason(message) &&
                            !quoteBlockReason(message)
                              ? rowSwipeReply
                              : undefined
                          }
                          onAction={rowAction}
                          onReedit={!readOnly && composerVisible ? rowReedit : undefined}
                          onDismissUnsent={rowDismiss}
                          onStartOutgoing={
                            !sendAvailable || currentPreference.blocked ? undefined : rowStart
                          }
                          repeatAction={
                            !selectionMode &&
                            onRepeatMessage &&
                            repeatMessage?.id === message.id &&
                            messageCanRepeat(message) ? (
                              <button
                                type="button"
                                className="weq-message-repeat"
                                title={
                                  !sendAvailable
                                    ? '在线能力受限，无法复读消息'
                                    : sendGateReason || '发送一条相同的消息'
                                }
                                aria-label="+1，发送相同消息"
                                disabled={Boolean(sendGateReason) || sending || repeating}
                                aria-busy={repeating}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void repeatMessageFor(message);
                                }}
                              >
                                {repeating ? <Loader2 size={15} className="spin" /> : '+1'}
                              </button>
                            ) : undefined
                          }
                          selectionMode={selectionMode && !message.generatedPending}
                          selected={
                            (selectionMode || Boolean(marquee.previewIds)) &&
                            displayedSelectedIds.has(message.id)
                          }
                          onToggleSelect={rowToggle}
                          onReactionChange={rowReaction}
                          reactionBlockedReason={messageReactionBlockedReason(message)}
                          reactionBusy={
                            setMessageReaction.isLoading || Boolean(reactionFeedback.pending)
                          }
                          reactionPending={
                            reactionFeedback.pending?.messageId === message.id
                              ? reactionFeedback.pending
                              : undefined
                          }
                          pendingAction={
                            pendingActions[message.id] ? (
                              <span
                                className="weq-message-sending"
                                role="status"
                                aria-label={pendingActions[message.id]}
                                title={pendingActions[message.id]}
                              >
                                <Loader2 size={15} />
                              </span>
                            ) : undefined
                          }
                          onAvatarClick={
                            !selectionMode &&
                            (conversation.type === 'group' || conversation.type === 'direct') &&
                            effectiveOpenGroupMember
                              ? rowAvatar
                              : undefined
                          }
                          getAvatarChatShortcut={getAvatarShortcut}
                          onAvatarContextMenu={!selectionMode ? rowAvatarMenu : undefined}
                        />
                      </Fragment>,
                    );
                    {
                      const children = out.splice(blockStart);
                      const node = (
                        <div
                          className={cn(
                            'weq-virtual-timeline-row',
                            jumpRequest?.messageId === message.id && 'is-search-hit',
                          )}
                          role="listitem"
                          aria-posinset={index + 1}
                          aria-setsize={visibleMessages.length}
                          key={virtualRow.key}
                          data-index={index}
                          data-weq-motion-key={virtualRow.key}
                          data-weq-motion-state={layoutState}
                          style={{ paddingBlockEnd: rowSpacing(index) }}
                          ref={timeline.measure}
                        >
                          {children}
                        </div>
                      );
                      rowCache.set(index, { key: virtualRow.key, node });
                      out.push(node);
                    }
                  });
                  return (
                    <div
                      ref={captureTimelineContent}
                      className={cn('weq-virtual-timeline', timeline.enabled && 'is-windowed')}
                      role="list"
                      aria-label="聊天消息"
                      data-total-items={visibleMessages.length}
                      data-prewarm-enabled={timeline.prewarmEnabled || undefined}
                    >
                      {preview}
                      {out}
                    </div>
                  );
                })()
              )}
              {pagingLoadError === 'newer' && !loadingNewer ? (
                <MessageLoadFailure>后续聊天记录暂时无法加载</MessageLoadFailure>
              ) : null}
              {pendingActions['timeline:poke'] ? (
                <div
                  className="weq-inline-interaction-pending"
                  role="status"
                  aria-label="正在戳一戳"
                >
                  <span className="weq-message-sending">
                    <Loader2 size={15} />
                  </span>
                </div>
              ) : null}
              <div ref={endRef} />
            </div>
          )}
        </ChatTimeline>
        {messageImage.portal}
      </IntentSenseProvider>
      {loadingOlder ? (
        <div className="weq-conversation-loading is-older" role="status">
          加载更早消息…
        </div>
      ) : null}
      <span className="sr-only" role="status">
        {locatingMessage ? '正在定位消息' : ''}
      </span>
      {locatingMessage ? (
        <div className="weq-conversation-loading is-locating" aria-hidden />
      ) : null}
      {loadingNewer ? (
        <div className="weq-conversation-loading" role="status" aria-label="正在加载后续消息">
          <Loader2 size={18} />
        </div>
      ) : null}
      <OverlayScrollbar
        scrollRef={messageScrollRef}
        className="weq-message-scrollbar"
        refreshKey={`${conversation.id}:${visibleMessages.length}:${timelineEnabled}`}
      />

      {showNewMessagePill ||
      (showBottomJump && mediaSettings.data?.showScrollToBottomButton !== false) ? (
        <NewMessagePill
          active={tabActive}
          ariaLabel={bottomUnreadCount > 0 ? '新消息' : '定位到底部'}
        >
          {onPreviewLatest ? (
            <button
              className="new-message-preview"
              type="button"
              title={bottomUnreadCount > 0 ? '预览新消息' : '预览最新消息'}
              aria-label={bottomUnreadCount > 0 ? '预览新消息' : '预览最新消息'}
              onClick={() => onPreviewLatest(conversation)}
            >
              <Eye size={15} />
            </button>
          ) : null}
          <button
            className="new-message-bottom"
            type="button"
            title="定位到底部"
            aria-label="定位到底部"
            disabled={jumpingToLatest}
            onClick={() => void jumpToBottomAndRead()}
          >
            {jumpingToLatest ? <Loader2 size={14} /> : <ChevronDown size={14} strokeWidth={2.8} />}
            {bottomUnreadCount > 0 ? (
              <span>
                <span className="weq-number weq-number-inherit">
                  {formatUnreadJumpCount(bottomUnreadCount)}
                </span>{' '}
                条新消息
              </span>
            ) : null}
          </button>
        </NewMessagePill>
      ) : null}

      {jumpStops.length || joinEffectGroup ? (
        <div
          className="weq-chat-jump-stack"
          key={`unread-dock:${conversation.type}:${conversation.id}`}
        >
          {joinEffectGroup && joinEffectBinding ? (
            <GroupJoinEffect
              key={`${joinEffectBinding.expectedAccountConfigId}:${joinEffectGroup}`}
              binding={joinEffectBinding}
              groupId={joinEffectGroup}
              user={user}
            />
          ) : null}
          {jumpStops.map((stop) => {
            const reading = stop.kind === 'reading';
            const importantKind =
              stop.kind !== 'reading' && stop.kind !== 'unread' ? stop.kind : undefined;
            const anchorsImportantList = stop === importantListStop;
            const dismissLabel = dismissJumpLabel(stop);
            const dismiss = () => dismissJumpStop(stop);
            return (
              <div
                key={
                  reading
                    ? 'reading'
                    : chatJumpLayout === 'combined'
                      ? 'combined'
                      : importantKind
                        ? 'important'
                        : 'unread'
                }
                ref={anchorsImportantList ? importantDockRef : undefined}
                className={cn(
                  'unread-dock-button weq-chat-jump',
                  !reading && 'weq-important-dock',
                  `tone-${reading ? 'info' : dockStopTone(stop)}`,
                )}
                data-important-kind={importantKind}
              >
                <UnreadDockJumpButton
                  stop={stop}
                  importantRemaining={dockImportantRemaining}
                  jumping={reading ? readingJump?.run === onJumpToReadingPosition : dockJumping}
                  onJump={() => void (reading ? jumpToSavedReadingPosition() : jumpDockStop(stop))}
                  onOpenImportant={!reading && canOpenImportant ? openImportantMessages : undefined}
                  onSwipeDismiss={compactHeader ? dismiss : undefined}
                />
                {anchorsImportantList && !compactHeader && canOpenImportant ? (
                  <button
                    type="button"
                    title="展开重要消息列表"
                    aria-label="展开重要消息列表"
                    aria-expanded={importantMessagesActive}
                    aria-controls="weq-important-messages"
                    onClick={openImportantMessages}
                  >
                    <ListFilter size={14} />
                  </button>
                ) : null}
                {!compactHeader ? (
                  <button
                    type="button"
                    title={dismissLabel}
                    aria-label={dismissLabel}
                    onClick={dismiss}
                  >
                    <X size={14} aria-hidden />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {conversation.type === 'group' ? (
        <>
          {!sidecarOpen && !messageHistoryActive ? (
            <button
              className={cn('group-info-toggle')}
              type="button"
              title={groupInfoCollapsed ? '展开群聊侧栏' : '收起群聊侧栏'}
              aria-label={groupInfoCollapsed ? '展开群聊侧栏' : '收起群聊侧栏'}
              aria-expanded={!groupInfoCollapsed}
              onClick={toggleGroupInfoCollapsed}
            >
              {groupInfoCollapsed ? <ChevronLeft size={18} /> : <ChevronRight size={18} />}
            </button>
          ) : null}
          {mobileGroupInfoVisible ? (
            // 浮在上层时，聊天区那一侧既不能"看得见点不着"，也不能让点击
            // 穿透到消息上（会误触语音、图片、引用）。这层透明遮罩负责吃掉
            // 那一下：只关浮层，不动消息。
            <div
              className="weq-group-info-scrim"
              aria-hidden="true"
              onPointerDown={(event) => {
                event.preventDefault();
                closeMobileGroupInfo();
              }}
            />
          ) : null}
          {groupInfoPresent && !messageHistoryActive ? (
            <MemberPanel
              mapMember={mapGroupRosterMember}
              hidden={sidecarOpen}
              closing={!groupInfoVisible}
              conversation={conversation}
              onOpenDetail={handleOpenGroupInfoDetail}
              onOpenAnnouncements={
                onOpenGroupAnnouncements
                  ? (anchor) => onOpenGroupAnnouncements(conversation, anchor)
                  : undefined
              }
              groupTodos={groupTodos}
              activeFeature={groupSidebarFeature}
              onOpenSign={
                onOpenGroupSign ? (anchor) => onOpenGroupSign(conversation, anchor) : undefined
              }
              onOpenEssence={
                onOpenGroupEssence
                  ? (anchor) => onOpenGroupEssence(conversation, anchor)
                  : undefined
              }
              onOpenAlbums={onOpenGroupAlbums ? () => onOpenGroupAlbums(conversation) : undefined}
              onOpenFiles={onOpenGroupFiles ? () => onOpenGroupFiles(conversation) : undefined}
              onClose={mobileGroupInfoVisible ? closeMobileGroupInfo : undefined}
              onOpenMember={effectiveOpenGroupMember}
              getMemberChatShortcut={getAvatarShortcut}
              onMemberContextMenu={!selectionMode ? openAvatarMenu : undefined}
              onLoadMoreMembers={onLoadMoreGroupMembers}
              onAddMember={onAddGroupMember}
              loadingMoreMembers={groupMembersLoading}
              loadingError={groupMembersError}
              memberSearch={groupMemberSearch}
              onMemberSearchChange={onGroupMemberSearchChange}
              profileLoading={profileLoading}
              onOpenLeftMembers={
                onOpenGroupLeftMembers ? () => onOpenGroupLeftMembers(conversation) : undefined
              }
            />
          ) : null}
        </>
      ) : null}

      {conversation.type === 'group' && importantMessagesVisited === conversation.id ? (
        <ImportantMessagesPanel
          key={conversation.id}
          groupCode={conversation.id}
          open={importantMessagesActive}
          onClose={() => setImportantMessagesOpen(false)}
          onLocate={jumpToSeq}
          activeSeq={locatedSeq}
          senderName={(uid) => {
            const member = conversation.members.find((item) => item.id === uid);
            return member ? displayUserName(member) : '';
          }}
          locatePending={dockJumping}
          navigationAnchor={importantDockRef.current}
        />
      ) : null}

      {tabActive && !importantMessagesActive ? (
        <MessageHistoryClosingContext.Provider value={!messageRecords}>
          {compactHeader ? messageRecords : desktopMessageRecords}
        </MessageHistoryClosingContext.Provider>
      ) : null}

      {/* 收纳输入区的把手 —— 与群资料栏同一个交互：贴在两个区域的交界线上，
          平时隐形，压上去（或键盘聚焦）才浮出来；收起来以后整条输入区从布局里
          消失，只剩它在底边，负责把输入框再请回来。 */}
      {composerVisible && !compactHeader && !emojiOpen && !fontOpen ? (
        <button
          className={cn('composer-toggle')}
          type="button"
          title={composerCollapsed ? '展开输入框' : '收起输入框'}
          aria-label={composerCollapsed ? '展开输入框' : '收起输入框'}
          aria-expanded={!composerCollapsed}
          onClick={toggleComposerCollapsed}
        >
          {composerCollapsed ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
        </button>
      ) : null}

      {/* 关键词联想梗图：整段输入命中官方关联词库时，在回复建议条之上横向铺一排，
          点击直接发送（不写进输入框）。开关在设置 → 聊天交互。 */}
      {intentSupported &&
      !composerCollapsed &&
      !selectionMode &&
      conversation?.type !== undefined &&
      !readOnly &&
      memeSuggestEnabled &&
      onSendMeme ? (
        <MemeSuggestBar
          subscribeText={subscribeComposerText}
          scope={`${conversation.type}:${conversation.id}`}
          onSendMeme={(item) => onSendMeme(conversation, item)}
        />
      ) : null}

      {/* 意图感知的回复建议：开启时出现在输入框上方，点击填入编辑器草稿。 */}
      {intentSupported &&
      !composerCollapsed &&
      !selectionMode &&
      conversation?.type !== undefined ? (
        <IntentSuggestionBar
          kind={intentKind}
          conv={intentConv}
          replyTargetId={latestPeerMsgId}
          latestMessageId={latestSuggestionId}
          messages={visibleMessages}
          messageScrollRef={messageScrollRef}
          onLocate={async (target) => {
            await jumpToSeq({
              msgId: target.msgId,
              seq: target.msgSeq,
              index: target.msgSeq,
              senderUin: target.senderUin,
              sendTime: target.sendTime,
            });
          }}
          onInsert={(text) => {
            const prefix = bodyRef.current.trim().length > 0 ? ' ' : '';
            insertComposerText(`${prefix}${text}`);
            window.requestAnimationFrame(() => focusComposerEnd(currentComposerEditor()));
          }}
        />
      ) : null}

      {composerVisible || selectionMode ? (
        <div
          inert={composerCollapsed && !selectionMode && !compactHeader}
          className={cn(
            'composer',
            !composerPanelReplacesEditor &&
              desktopComposerHeight === composerContentMinHeight &&
              'single-line-editor',
            hasComposerExtensions && !selectionMode && 'has-extensions',
            pendingSuperEmoji && 'has-single-send',
            hasMobileSendButton && 'has-mobile-send',
            mediaAttachments.length > 0 && 'has-media-attachments',
            hasQuote && 'has-quote',
            voicePanelActive && 'voice-open',
            flashPanelInline && 'flash-open',
            dropActive && 'is-dropping',
            selectionMode && 'selection-mode',
          )}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
        >
          {selectionMode ? (
            <MessageSelectionBar
              count={selectionFlow.selectedCount}
              detail={
                selectionFlow.gaps.length ? (
                  <span>
                    {
                      <span className="weq-number weq-number-inherit">
                        {selectionFlow.gaps.length}
                      </span>
                    }{' '}
                    处缺口
                  </span>
                ) : null
              }
            >
              {intentActionAvailable ? (
                <button
                  type="button"
                  className="selection-action"
                  aria-label="意图感知"
                  title={selectionBlockedReason || '意图感知'}
                  disabled={Boolean(selectionBlockedReason) || !selectedIds.size}
                  onClick={() => void analyzeMessageIntents()}
                >
                  <BrainCircuit size={17} />
                </button>
              ) : null}
              {requestAnalysis && conversationAnalysisTarget(conversation) && !restrictedSource ? (
                <button
                  type="button"
                  className="selection-action"
                  aria-label="分析所选消息"
                  title={selectionUnavailable || selectionBlockedReason || '分析所选消息'}
                  disabled={
                    restrictedSource || Boolean(selectionBlockedReason) || !selectedIds.size
                  }
                  onClick={() => requestBatchAction('analysis')}
                >
                  <BarChart3 size={17} />
                </button>
              ) : null}
              {requestExport && conversationExportSelection(conversation) ? (
                <button
                  type="button"
                  className="selection-action"
                  aria-label="导出所选消息"
                  title={selectionBlockedReason || '导出所选消息'}
                  disabled={Boolean(selectionBlockedReason) || !selectedIds.size}
                  onClick={() => requestBatchAction('export')}
                >
                  <Download size={17} />
                </button>
              ) : null}
              {onAddToComposition && !restrictedSource ? (
                <button
                  type="button"
                  className="selection-action"
                  aria-label="添加到素材库"
                  title={selectionUnavailable || selectionBlockedReason || '添加到素材库'}
                  disabled={
                    restrictedSource || Boolean(selectionBlockedReason) || !selectedIds.size
                  }
                  onClick={() => void addSelectedToComposition()}
                >
                  <ListPlus size={17} />
                </button>
              ) : null}
              {!restrictedSource ? (
                <button
                  type="button"
                  className={cn('selection-action')}
                  aria-label="转发"
                  title={
                    selectionUnavailable ||
                    selectionBlockedReason ||
                    (!sendAvailable
                      ? '在线能力受限，无法转发消息'
                      : actionGateReason
                        ? `${actionGateReason}，暂不可发送`
                        : '转发')
                  }
                  aria-haspopup="menu"
                  aria-expanded={selectionMenu?.kind === 'forward'}
                  disabled={
                    restrictedSource ||
                    Boolean(selectionBlockedReason) ||
                    Boolean(actionGateReason) ||
                    !selectedIds.size
                  }
                  onClick={(event) => openSelectionMenu('forward', event.currentTarget)}
                >
                  <Share2 size={17} />
                </button>
              ) : null}
              <button
                type="button"
                className="selection-action"
                aria-label={
                  messageImage.progress === null
                    ? '复制'
                    : `正在生成聊天长图 ${messageImage.progress}%`
                }
                title={
                  messageImage.progress === null
                    ? selectionBlockedReason || '复制'
                    : `正在生成聊天长图 ${messageImage.progress}%`
                }
                aria-busy={messageImage.busy || undefined}
                aria-haspopup="menu"
                aria-expanded={selectionMenu?.kind === 'copy'}
                disabled={messageImage.busy || Boolean(selectionBlockedReason) || !selectedIds.size}
                onClick={(event) => openSelectionMenu('copy', event.currentTarget)}
              >
                {messageImage.progress === null ? (
                  <Copy size={17} />
                ) : (
                  <MessageImageProgress percent={messageImage.progress} />
                )}
              </button>
              {!restrictedSource ? (
                <button
                  data-danger="outline"
                  type="button"
                  className={cn('selection-action')}
                  aria-label="撤回所选消息"
                  title={selectionUnavailable || selectionRecallBlockedReason || '撤回所选消息'}
                  disabled={
                    restrictedSource || Boolean(selectionRecallBlockedReason) || !selectedIds.size
                  }
                  onClick={() => requestBatchAction('recall')}
                >
                  <RotateCcw size={17} />
                </button>
              ) : null}
              <button
                data-danger="outline"
                type="button"
                className={cn('selection-action')}
                aria-label="删除"
                disabled={
                  !onDeleteMessage ||
                  deletionBusy ||
                  Boolean(selectionBlockedReason) ||
                  !selectedIds.size
                }
                title={
                  (!onDeleteMessage && selectionUnavailable) ||
                  selectionBlockedReason ||
                  '删除所选消息；失败占位仅从本机移除'
                }
                onClick={deleteSelectedMessages}
              >
                <Trash2 size={17} />
              </button>
              {onRestoreMessage && selectionHasDeleted ? (
                <button
                  type="button"
                  className="selection-action"
                  aria-label="恢复所选已删除消息"
                  title="恢复所选已删除消息"
                  disabled={deletionBusy || Boolean(selectionBlockedReason)}
                  onClick={() => requestBatchAction('restore')}
                >
                  <RotateCcw size={17} />
                </button>
              ) : null}
              <button
                type="button"
                className={cn('selection-action')}
                onClick={exitSelection}
                title="退出多选"
                aria-label="退出多选"
              >
                <X size={17} />
              </button>
            </MessageSelectionBar>
          ) : null}
          {!selectionMode && hasComposerExtensions ? (
            <div ref={composerExtensionsRef} className="composer-extensions">
              {composerTools}
              {composerAttachments}
            </div>
          ) : null}
          {selectionMode && selectionMenu ? (
            <ConversationActionsMenu
              label={selectionMenu.kind === 'copy' ? '复制格式' : '转发方式'}
              x={selectionMenu.x}
              y={selectionMenu.y}
              scrollAnchor={selectionMenu.anchor}
              onClose={closeSelectionMenu}
              actions={
                selectionMenu.kind === 'copy'
                  ? [
                      {
                        label: '纯文本',
                        icon: <FileText size={16} />,
                        action: () => void copySelectedMessagesText(),
                      },
                      {
                        label: '富文本',
                        icon: <Copy size={16} />,
                        action: () => void copySelectedMessagesRich(),
                      },
                      ...(messageImageAvailable()
                        ? [
                            {
                              label: '复制为图片',
                              icon: <ImageIcon size={16} />,
                              disabled: messageImage.busy,
                              action: () => void copySelectedMessagesImage(),
                            },
                          ]
                        : []),
                      {
                        label: 'JSON',
                        icon: <ClipboardCopy size={16} />,
                        action: copySelectedMessagesJson,
                      },
                    ]
                  : [
                      {
                        label: '合并转发',
                        icon: <Share2 size={16} />,
                        action: mergeForwardSelected,
                      },
                      {
                        label: '逐条转发',
                        icon: <Forward size={16} />,
                        disabled: !onForwardMessages,
                        action: () => void forwardSelected(),
                      },
                    ]
              }
            />
          ) : null}
          {batchReview.review ? (
            <MessageBatchActionDialog
              {...batchReview.review}
              conversation={conversation}
              user={user}
              renderMessage={(message) => (
                <MessageRow
                  {...timelineMessageAppearance(message)}
                  alwaysShowSenderName
                  alwaysShowTime
                />
              )}
              onClose={() => batchReview.finish(null)}
              onContinue={batchReview.finish}
            />
          ) : null}
          <ComposerResizeHandle
            height={desktopComposerHeight}
            minHeight={composerContentMinHeight}
            maxHeight={composerHeightMax}
            onHeightChange={updateComposerHeight}
          />
          <ComposerDropVeil visible={dropActive} />
          <div className={cn('composer-tools')}>
            <button
              ref={emojiButtonRef}
              type="button"
              className={cn('composer-tool', emojiOpen && 'active')}
              title={hasSingleSend ? singleSendHint : '表情'}
              aria-expanded={emojiOpen}
              disabled={readOnly || currentPreference.blocked || hasSingleSend}
              onClick={toggleEmojiPanel}
            >
              <Smile size={21} strokeWidth={1.5} />
            </button>
            {composerFontAvailable ? (
              <button
                ref={fontButtonRef}
                type="button"
                className={cn('composer-tool', fontOpen && 'active')}
                title="个性字体"
                aria-label="个性字体"
                aria-expanded={fontOpen}
                disabled={readOnly || currentPreference.blocked || voicePanelActive}
                onClick={toggleFontPanel}
              >
                <Type size={21} strokeWidth={1.5} />
              </button>
            ) : null}
            {composerToolbar}
            {/* 红包 / 礼物：点一下先出两项菜单（与通话按钮同款）。红包群聊三档 / 私聊两档，
              下单后弹二维码灯箱；礼物私聊打开商城，群聊打开只读的群礼物面板。 */}
            {!restrictedSource ? (
              <button
                ref={redPacketButtonRef}
                type="button"
                className={cn(
                  'composer-tool',
                  (redPacketOpen || giftOpen || redPacketMenu) && 'active',
                )}
                title={qqUnavailable || (hasSingleSend ? singleSendHint : '红包 / 礼物')}
                aria-label="发红包"
                aria-haspopup="menu"
                aria-expanded={redPacketMenu !== null}
                disabled={readOnly || restrictedSource || currentPreference.blocked}
                onClick={openRedPacketMenu}
              >
                <AiOutlineRedEnvelope size={21} />
              </button>
            ) : null}
            {(conversation?.type === 'direct' || conversation?.type === 'group') &&
            onStartCall &&
            !restrictedSource ? (
              <button
                ref={callButtonRef}
                type="button"
                className={cn('composer-tool', callMenu && 'active')}
                title={qqUnavailable || '通话'}
                aria-label="通话"
                disabled={readOnly || restrictedSource || currentPreference.blocked}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setCallMenu({ x: rect.left, y: rect.top - 8 });
                }}
              >
                <PhoneCall size={21} strokeWidth={1.5} />
              </button>
            ) : null}
            {!restrictedSource ? (
              <button
                type="button"
                className={cn('composer-tool', 'composer-desktop-tool', voiceOpen && 'active')}
                title={qqUnavailable || (hasSingleSend ? singleSendHint : '语音')}
                aria-label="语音"
                aria-expanded={voiceOpen}
                disabled={
                  readOnly || restrictedSource || currentPreference.blocked || hasSingleSend
                }
                onClick={toggleVoicePanel}
              >
                <Mic size={21} strokeWidth={1.5} />
              </button>
            ) : null}
            {!restrictedSource ? (
              <button
                ref={flashButtonRef}
                type="button"
                className={cn(
                  'composer-tool',
                  'composer-desktop-tool',
                  (flashOpen || composerMenu?.kind === 'file') && 'active',
                )}
                title={qqUnavailable || '发送图片或文件'}
                aria-label="发送图片或文件"
                aria-haspopup="menu"
                aria-expanded={composerMenu?.kind === 'file'}
                disabled={readOnly || restrictedSource || currentPreference.blocked || sending}
                onClick={(event) => openComposerMenu('file', event)}
              >
                <FolderOpen size={21} strokeWidth={1.5} />
              </button>
            ) : null}
            {!restrictedSource ? (
              <button
                ref={arkButtonRef}
                type="button"
                className={cn('composer-tool', 'composer-desktop-tool', arkOpen && 'active')}
                title={qqUnavailable || (hasSingleSend ? singleSendHint : '发送 Ark 卡片')}
                aria-label="发送 Ark 卡片"
                disabled={
                  readOnly ||
                  restrictedSource ||
                  currentPreference.blocked ||
                  sending ||
                  hasSingleSend
                }
                onClick={toggleArkPanel}
              >
                <Link2 size={21} strokeWidth={1.5} />
              </button>
            ) : null}
            {/* 位置：点开两项 —— 发送位置（静态卡片）/ 共享位置（实时、房间靠上报续命）。 */}
            {!restrictedSource ? (
              <button
                ref={locationMenuButtonRef}
                type="button"
                className={cn(
                  'composer-tool',
                  'composer-desktop-tool',
                  (locationMenu || locationCardOpen || locationShareOpen) && 'active',
                )}
                title={qqUnavailable || '位置'}
                aria-label="位置"
                aria-haspopup="menu"
                aria-expanded={locationMenu !== null}
                disabled={readOnly || restrictedSource || currentPreference.blocked || sending}
                onClick={openLocationMenu}
              >
                <MapPin size={21} strokeWidth={1.5} />
              </button>
            ) : null}
            {composerActionRegistry.desktopToolbar.map((action) => (
              <ComposerToolbarActionButton
                key={action.id}
                action={action}
                className={cn('composer-tool', 'composer-desktop-tool')}
                context={composerActionContext}
                iconSize={27}
                onClick={runComposerAction}
              />
            ))}
            {composerActionRegistry.mobileToolbar.map((action) => (
              <ComposerToolbarActionButton
                key={action.id}
                action={action}
                className={cn('composer-tool', 'composer-mobile-tool')}
                context={composerActionContext}
                iconSize={24}
                onClick={runComposerAction}
              />
            ))}
            <span />
            {hasPlusActions ? (
              <button
                ref={toolsButtonRef}
                type="button"
                className={cn('composer-tool', toolsOpen && 'active')}
                title="更多功能"
                disabled={currentPreference.blocked}
                onClick={toggleToolsPanel}
              >
                <CirclePlus size={28} />
              </button>
            ) : null}
            {conversation.type === 'direct' && !restrictedSource && !dataLine && (
              <TypingStatus
                key={conversation.id}
                uid={conversation.otherUser.id}
                editors={[composerEditorRef, expandedComposerEditorRef]}
              />
            )}
            {composerParameters ? (
              <div className="weq-assistant-parameters">{composerParameters}</div>
            ) : null}
          </div>
          {locationMenu && tabActive ? (
            <ConversationActionsMenu
              label="位置"
              x={locationMenu.x}
              y={locationMenu.y}
              onClose={() => setLocationMenu(null)}
              actions={[
                {
                  label: '发送位置',
                  icon: <MapPin size={16} />,
                  // 位置卡片只能单独发，与 Ark 卡片同一套限制（挂着视频 / 文件时不让发）。
                  disabled: hasSingleSend,
                  reason: hasSingleSend ? singleSendHint : undefined,
                  action: openLocationCardPanel,
                },
                {
                  label: '共享位置',
                  icon: <Radio size={16} />,
                  action: openLocationSharePanel,
                },
              ]}
            />
          ) : null}
          {composerMenu && tabActive ? (
            <ConversationActionsMenu
              label="发送图片或文件"
              x={composerMenu.x}
              y={composerMenu.y}
              actions={composerMenuActions}
              onClose={() => setComposerMenu(null)}
            />
          ) : null}
          {sendButtonMenu && tabActive && canSendDraftInBubble ? (
            <ConversationActionsMenu
              label="发送方式"
              x={sendButtonMenu.x}
              y={sendButtonMenu.y}
              onClose={() => setSendButtonMenu(null)}
              actions={[
                {
                  label: '在气泡中发送',
                  icon: <MessageSquare size={16} />,
                  action: () => void submitMessage({ wrapInBubble: true }),
                },
              ]}
            />
          ) : null}
          {mediaAttachments.length > 0 ? (
            <ComposerMediaStage attachments={mediaAttachments} onRemove={removeMediaAttachment} />
          ) : pendingSuperEmoji && !mobileComposerExpanded ? (
            <ComposerSuperEmojiStage
              item={pendingSuperEmoji}
              onRemove={removePendingSuperEmoji}
              onSend={requestComposerSend}
            />
          ) : null}
          {pendingQuote ? (
            <div className="composer-quote-slot">
              <ComposerQuoteBar
                quote={pendingQuote}
                panelRef={composerQuoteBarRef}
                onRemove={removeQuote}
              />
            </div>
          ) : null}
          {composerFontAvailable && fontOpen && !mobileComposerExpanded ? (
            <ComposerFontPanel panelRef={fontPanelRef} font={composerFont} />
          ) : null}
          {emojiOpen && !mobileComposerExpanded ? (
            <EmojiPanel
              panelRef={emojiPanelRef}
              onSelect={selectPanelEmoji}
              onInsert={(item) => insertEmoji(item)}
              onSendInBubble={(item) =>
                sendDirectEmoji(item, { wrapInBubble: true, omitQuote: true })
              }
              onSelectSuper={stageSuperEmoji}
              {...specialEmojiProps}
              onInsertCustomEmoji={
                canInsertCustomEmoji ? (file) => void addFiles([file], 'emoji') : undefined
              }
              textOnly={restrictedSource}
            />
          ) : null}
          {voicePanelActive ? (
            <VoicePanel
              key={conversation.id}
              conversationId={conversation.id}
              conversationLabel={chatHeaderTitle(conversation)}
              text={voiceComposer?.text ?? ''}
              onTextChange={setSpeechDraftText}
              onUseTranscriptDraft={applyTranscriptToEmptyDraft}
              onExitVoiceMode={closeVoicePanel}
              groupId={
                conversation.type === 'group' ? Number(conversation.group.identityValue) : undefined
              }
              onSendAiVoice={(draft) => void sendAiVoice(draft)}
              canSend={!mediaSendDisabled}
              sendHint={sendTitle}
              onSendVoice={(clip) => sendVoiceClip(clip, true)}
              onSendTranscript={sendTranscriptText}
              onSendTts={sendTtsAudio}
              ttsProviders={ttsProviders}
              onSynthesizeSpeech={synthesizeSpeech}
            />
          ) : null}
          {flashPanelActive ? (
            <FlashComposer
              key={conversation.id}
              panelRef={flashPanelRef}
              canSend={!mediaSendDisabled}
              sendHint={sendTitle}
              onSend={sendFlashTransfer}
              onClose={() => setFlashOpen(false)}
            />
          ) : null}
          {arkOpen && !mobileComposerExpanded ? (
            <ArkPanel
              miniAppScope={translationScope}
              panelRef={arkPanelRef}
              disabled={mediaSendDisabled}
              disabledHint={sendTitle}
              contacts={arkContacts}
              defaultSignupGroupCode={defaultSignupGroupCode}
              onPrepareMiniApp={
                recallBinding && !restrictedSource
                  ? (input) =>
                      client.account.qqActions.miniAppCard.mutate({ ...recallBinding, ...input })
                  : undefined
              }
              onSend={sendArkCard}
              onClose={() => setArkOpen(false)}
            />
          ) : null}
          {giftOpen && conversation?.type === 'direct' ? (
            <GiftMallPanel
              peer={conversation.otherUser?.id ?? ''}
              peerName={chatHeaderTitle(conversation)}
              onClose={() => setGiftOpen(false)}
            />
          ) : null}
          {giftOpen && conversation?.type === 'group' ? (
            <GroupGiftPanel
              groupUin={Number(conversation.group.id)}
              groupName={chatHeaderTitle(conversation)}
              onClose={() => setGiftOpen(false)}
            />
          ) : null}
          {redPacketPanelActive ? (
            <RedPacketPanel
              panelRef={redPacketPanelRef}
              group={conversation.type === 'group'}
              disabled={mediaSendDisabled}
              disabledHint={sendTitle}
              passwords={redbagPasswordsQuery.data ?? []}
              passwordsLoading={redbagPasswordsQuery.isFetching}
              onReloadPasswords={() => void redbagPasswordsQuery.refetch()}
              onSend={(draft) => sendRedPacket(draft)}
              onClose={() => setRedPacketOpen(false)}
            />
          ) : null}
          {locationCardOpen && !mobileComposerExpanded ? (
            <LocationCardPanel
              panelRef={locationCardPanelRef}
              disabled={mediaSendDisabled}
              disabledHint={sendTitle}
              location={arkLocation}
              onSend={sendLocationCard}
              onClose={() => setLocationCardOpen(false)}
            />
          ) : null}
          {locationSharePanelActive ? (
            <LocationSharePanel
              panelRef={locationSharePanelRef}
              scene={conversation.type === 'group' ? 'group' : 'c2c'}
              peer={locationSharePeer}
              selfUin={locationShareSelfUin}
              selfName={user.displayName || user.username}
              selfAvatarUrl={user.avatarUrl}
              selfUid={user.uid}
              conversationName={chatHeaderTitle(conversation)}
              members={conversation.type === 'group' ? conversation.members : undefined}
              disabled={mediaSendDisabled}
              disabledHint={sendTitle}
              onSendCard={sendLocationShareCard}
              onClose={() => setLocationShareOpen(false)}
            />
          ) : null}
          <input
            ref={imageInputRef}
            type="file"
            multiple
            hidden
            accept="image/*"
            onChange={handleMediaPickerChange}
          />
          <input
            ref={videoInputRef}
            type="file"
            multiple
            hidden
            accept="video/*"
            onChange={handleMediaPickerChange}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={handleMediaPickerChange}
          />
          <input
            ref={flashPhotoInputRef}
            type="file"
            hidden
            accept="image/*"
            onChange={handleFlashPhotoPick}
          />
          <input
            ref={bubbleVideoInputRef}
            type="file"
            hidden
            accept="video/*"
            onChange={handleBubbleVideoPick}
          />
          {toolsOpen && hasPlusActions ? (
            <ComposerPlusPanel
              panelRef={toolsPanelRef}
              actions={composerActionRegistry.plusPanel}
              context={composerActionContext}
              onAction={runComposerAction}
            />
          ) : null}
          {mentionMenu && !mobileComposerExpanded ? (
            <MentionMenu
              atAll={atAllMention}
              menu={mentionMenu}
              menuRef={mentionMenuRef}
              onLoadMore={!mentionMenu.query ? onLoadMoreGroupMembers : undefined}
              onActiveIndexChange={(activeIndex) =>
                setMentionMenu((current) => (current ? { ...current, activeIndex } : current))
              }
              onSelect={insertMention}
            />
          ) : null}
          {slashMenu && !mobileComposerExpanded && slashEnabled && tabActive ? (
            <SlashEmojiMenu
              id={slashMenuId}
              items={slashItems}
              activeIndex={Math.min(slashMenu.activeIndex, Math.max(0, slashItems.length - 1))}
              editor={slashMenu.editor}
              onSelect={insertSlashEmoji}
              onActiveIndexChange={(activeIndex) =>
                setSlashMenu((current) => (current ? { ...current, activeIndex } : null))
              }
            />
          ) : null}
          <div
            ref={composerEditorRef}
            className={cn('composer-editor', composerPanelReplacesEditor && 'composer-row-hidden')}
            role="textbox"
            aria-multiline="true"
            aria-label="消息"
            aria-autocomplete={slashEnabled ? 'list' : undefined}
            aria-controls={slashOpen ? slashMenuId : undefined}
            aria-activedescendant={
              slashOpen
                ? `${slashMenuId}-${Math.min(slashMenu?.activeIndex ?? 0, slashItems.length - 1)}`
                : undefined
            }
            enterKeyHint="send"
            aria-disabled={readOnly || currentPreference.blocked}
            contentEditable={!readOnly && !currentPreference.blocked}
            suppressContentEditableWarning
            onPointerDown={prepareMobileComposerKeyboard}
            onInput={(event) =>
              syncComposerBody(
                event.currentTarget,
                (event.nativeEvent as InputEvent).inputType?.startsWith('insert'),
              )
            }
            onCompositionStart={() => {
              composerComposing.current = true;
              setSlashMenu(null);
            }}
            onCompositionEnd={() => {
              composerComposing.current = false;
              syncComposerBody(composerEditorRef.current, true);
            }}
            onMouseDown={prepareComposerImagePreview}
            onClick={previewComposerImage}
            onKeyDown={handleComposerKeyDown}
            onKeyUp={rescanMentionOnKeyUp}
            onMouseUp={() => {
              saveComposerSelection(composerEditorRef.current);
              updateComposerMenus(composerEditorRef.current);
            }}
            onFocus={() => {
              saveComposerSelection(composerEditorRef.current);
              updateComposerMenus(composerEditorRef.current);
            }}
            onBlur={() => saveComposerSelection(composerEditorRef.current)}
            onPaste={handleComposerPaste}
            onCopy={handleComposerCopy}
            onCut={handleComposerCopy}
          />
          <div className="composer-send-controls">
            <ComposerSendButton
              variant="desktop"
              title={composerSendBlockedReason ?? '发送'}
              disabled={composerSendBlockedReason !== null}
              restriction={groupSpeechRestriction}
              active={tabActive && !mobileComposerExpanded}
              onSend={requestComposerSend}
              hasMenu={canSendDraftInBubble}
              onContextMenu={handleSendButtonContextMenu}
              onKeyDown={handleSendButtonKeyDown}
            />
            <ComposerSendNotice
              text={mobileComposerExpanded ? null : visibleComposerSendNotice}
              scope={conversation.id}
            />
          </div>
          {attachmentError ? (
            <span className={cn('composer-attachment-error')} role="status">
              {attachmentError}
            </span>
          ) : null}
          <button
            className={cn('mobile-composer-expand-button')}
            type="button"
            title="展开输入"
            aria-label="展开输入"
            onClick={openMobileComposerExpanded}
          >
            <ChevronDown size={22} />
          </button>
        </div>
      ) : null}
      {mobileComposerPresent && tabActive && compactHeader ? (
        <div className={cn('mobile-composer-expanded')} inert={!mobileComposerExpanded}>
          <section
            className={cn('mobile-composer-expanded-sheet', pendingSuperEmoji && 'has-super-emoji')}
          >
            <button
              className={cn('mobile-composer-expanded-close')}
              type="button"
              title="收起输入"
              aria-label="收起输入"
              disabled={emojiOpen}
              onClick={closeMobileComposerExpanded}
            >
              <ChevronDown size={27} />
            </button>
            <div
              ref={expandedComposerEditorRef}
              className={cn('composer-editor mobile-composer-expanded-editor')}
              role="textbox"
              aria-multiline="true"
              aria-label="消息"
              aria-autocomplete={slashEnabled ? 'list' : undefined}
              aria-controls={slashOpen ? slashMenuId : undefined}
              aria-activedescendant={
                slashOpen
                  ? `${slashMenuId}-${Math.min(slashMenu?.activeIndex ?? 0, slashItems.length - 1)}`
                  : undefined
              }
              enterKeyHint="enter"
              aria-disabled={readOnly || currentPreference.blocked}
              contentEditable={!readOnly && !currentPreference.blocked}
              suppressContentEditableWarning
              onPointerDown={prepareMobileComposerKeyboard}
              onInput={(event) =>
                syncComposerBody(
                  event.currentTarget,
                  (event.nativeEvent as InputEvent).inputType?.startsWith('insert'),
                )
              }
              onCompositionStart={() => {
                composerComposing.current = true;
                setSlashMenu(null);
              }}
              onCompositionEnd={() => {
                composerComposing.current = false;
                syncComposerBody(expandedComposerEditorRef.current, true);
              }}
              onMouseDown={prepareComposerImagePreview}
              onClick={previewComposerImage}
              onKeyDown={handleComposerKeyDown}
              onKeyUp={rescanMentionOnKeyUp}
              onMouseUp={() => {
                saveComposerSelection(expandedComposerEditorRef.current);
                updateComposerMenus(expandedComposerEditorRef.current);
              }}
              onFocus={() => {
                saveComposerSelection(expandedComposerEditorRef.current);
                updateComposerMenus(expandedComposerEditorRef.current);
              }}
              onBlur={() => saveComposerSelection(expandedComposerEditorRef.current)}
              onPaste={handleComposerPaste}
              onCopy={handleComposerCopy}
              onCut={handleComposerCopy}
            />
            {pendingSuperEmoji ? (
              <ComposerSuperEmojiStage
                item={pendingSuperEmoji}
                onRemove={removePendingSuperEmoji}
                onSend={requestComposerSend}
              />
            ) : null}
            {mentionMenu ? (
              <MentionMenu
                atAll={atAllMention}
                menu={mentionMenu}
                menuRef={mentionMenuRef}
                onLoadMore={!mentionMenu.query ? onLoadMoreGroupMembers : undefined}
                onActiveIndexChange={(activeIndex) =>
                  setMentionMenu((current) => (current ? { ...current, activeIndex } : current))
                }
                onSelect={insertMention}
              />
            ) : null}
            {slashMenu && slashEnabled && tabActive ? (
              <SlashEmojiMenu
                id={slashMenuId}
                items={slashItems}
                activeIndex={Math.min(slashMenu.activeIndex, Math.max(0, slashItems.length - 1))}
                editor={slashMenu.editor}
                onSelect={insertSlashEmoji}
                onActiveIndexChange={(activeIndex) =>
                  setSlashMenu((current) => (current ? { ...current, activeIndex } : null))
                }
              />
            ) : null}
            <div className={cn('mobile-composer-expanded-tools')}>
              {composerActionRegistry.mobileExpandedToolbar.map((action) => (
                <ComposerToolbarActionButton
                  key={action.id}
                  action={action}
                  context={composerActionContext}
                  iconSize={29}
                  onClick={runComposerAction}
                />
              ))}
              <button
                ref={expandedEmojiButtonRef}
                type="button"
                title="表情"
                aria-expanded={emojiOpen}
                className={cn(emojiOpen && 'active')}
                disabled={readOnly || currentPreference.blocked}
                onClick={toggleEmojiPanel}
              >
                <Smile size={22} strokeWidth={1.5} />
              </button>
              {composerFontAvailable ? (
                <button
                  ref={expandedFontButtonRef}
                  type="button"
                  title="个性字体"
                  aria-label="个性字体"
                  aria-expanded={fontOpen}
                  className={cn(fontOpen && 'active')}
                  disabled={readOnly || currentPreference.blocked}
                  onClick={toggleFontPanel}
                >
                  <Type size={22} strokeWidth={1.5} />
                </button>
              ) : null}
              {!restrictedSource ? (
                <button
                  type="button"
                  title="发红包"
                  className={cn(redPacketOpen && 'active')}
                  disabled={restrictedSource || currentPreference.blocked}
                  onClick={toggleRedPacketPanel}
                >
                  <AiOutlineRedEnvelope size={22} />
                </button>
              ) : null}
              <div className="composer-send-controls">
                <ComposerSendButton
                  variant="expanded"
                  title={composerSendBlockedReason ?? '发送'}
                  disabled={composerSendBlockedReason !== null}
                  restriction={groupSpeechRestriction}
                  active={tabActive}
                  onSend={requestComposerSend}
                  hasMenu={canSendDraftInBubble}
                  onContextMenu={handleSendButtonContextMenu}
                  onKeyDown={handleSendButtonKeyDown}
                />
                <ComposerSendNotice
                  text={mobileComposerExpanded ? visibleComposerSendNotice : null}
                  scope={conversation.id}
                />
              </div>
            </div>
            {composerFontAvailable && fontOpen ? (
              <ComposerFontPanel panelRef={fontPanelRef} font={composerFont} />
            ) : null}
            {emojiOpen ? (
              <EmojiPanel
                panelRef={emojiPanelRef}
                onSelect={selectPanelEmoji}
                onInsert={(item) => insertEmoji(item)}
                onSendInBubble={(item) =>
                  sendDirectEmoji(item, { wrapInBubble: true, omitQuote: true })
                }
                onSelectSuper={stageSuperEmoji}
                {...specialEmojiProps}
                onInsertCustomEmoji={
                  canInsertCustomEmoji ? (file) => void addFiles([file], 'emoji') : undefined
                }
                textOnly={restrictedSource}
              />
            ) : null}
            {redPacketOpen ? (
              <RedPacketPanel
                panelRef={redPacketPanelRef}
                group={conversation.type === 'group'}
                disabled={mediaSendDisabled}
                disabledHint={sendTitle}
                passwords={redbagPasswordsQuery.data ?? []}
                passwordsLoading={redbagPasswordsQuery.isFetching}
                onReloadPasswords={() => void redbagPasswordsQuery.refetch()}
                onSend={(draft) => sendRedPacket(draft)}
                onClose={() => setRedPacketOpen(false)}
              />
            ) : null}
          </section>
        </div>
      ) : null}
      {clearMessagesConfirmOpen ? (
        <ConfirmDialog
          title="确定删除本地聊天记录？"
          onCancel={() => setClearMessagesConfirmOpen(false)}
          onConfirm={clearConversationMessagesLocally}
        />
      ) : null}
      {activeContextMenu ? (
        <MessageContextMenu
          onClose={() => setContextMenu(null)}
          metadataPrecision={
            !grayTipOf(activeContextMenu.message)
              ? conversation.generated || activeContextMenu.message.optimistic
                ? 'millisecond'
                : 'second'
              : undefined
          }
          favoriteEmojiAction={
            !restrictedSource &&
            !isLocalOutgoingMessage(activeContextMenu.message) &&
            activeContextMenu.favoriteEmojiUrl ? (
              <MessageFavoriteEmojiAction
                key={activeContextMenu.favoriteEmojiUrl}
                url={activeContextMenu.favoriteEmojiUrl}
                mediaLabel={activeContextMenu.mediaTarget?.label}
                onClose={() => setContextMenu(null)}
              />
            ) : null
          }
          translationAction={
            translationText ? (
              <MessageMenuButton
                type="button"
                onClick={() => void translateMessage(activeContextMenu.message, translationText)}
              >
                <Languages size={17} />
                <span>翻译成中文</span>
              </MessageMenuButton>
            ) : null
          }
          intentAction={
            intentActionAvailable &&
            messageHasIntentText(activeContextMenu.message) &&
            !grayTipOf(activeContextMenu.message) &&
            !isLocalOutgoingMessage(activeContextMenu.message) ? (
              <MessageMenuButton
                type="button"
                title={messageBatchBlockReason(activeContextMenu.message, 'analysis') || '意图感知'}
                disabled={Boolean(messageBatchBlockReason(activeContextMenu.message, 'analysis'))}
                onClick={() => void analyzeMessageIntents([activeContextMenu.message])}
              >
                <BrainCircuit size={17} />
                <span>意图感知</span>
              </MessageMenuButton>
            ) : null
          }
          essenceAction={
            !restrictedSource &&
            conversation.type === 'group' &&
            !grayTipOf(activeContextMenu.message) ? (
              <QQMessageEssenceAction
                key={messageLogicalKey(activeContextMenu.message)}
                removeLabel="移除精华"
                conversation={conversation}
                message={activeContextMenu.message}
                onClose={() => setContextMenu(null)}
              />
            ) : null
          }
          todoAction={
            !restrictedSource &&
            conversation.type === 'group' &&
            !grayTipOf(activeContextMenu.message) ? (
              <MessageTodoAction
                conversation={conversation}
                message={activeContextMenu.message}
                onClose={() => setContextMenu(null)}
              />
            ) : null
          }
          revealAction={
            !IS_WEB && activeContextMenu.mediaTarget ? (
              <MessageMediaRevealAction
                key={JSON.stringify([recallBinding, activeContextMenu.mediaTarget])}
                target={activeContextMenu.mediaTarget}
                binding={recallBinding}
                onClose={() => setContextMenu(null)}
              />
            ) : null
          }
          reactions={quickReactions(recentReactions.data ?? [], reactionChoices)}
          onSetReaction={(message, code, isSet) => {
            setContextMenu(null);
            changeMessageReaction(message, code, isSet);
          }}
          onAddToComposition={
            onAddToComposition
              ? (message) => {
                  setContextMenu(null);
                  onAddToComposition([message]);
                }
              : undefined
          }
          state={activeContextMenu}
          onExport={
            requestExport &&
            conversationExportSelection(conversation) &&
            activeContextMenu.forwardTarget &&
            !messageBatchBlockReason(activeContextMenu.message, 'export')
              ? (message) => {
                  const scope = conversationExportSelection(conversation)!;
                  requestExport({
                    ...scope,
                    owner: { ...scope.owner, forwardTarget: activeContextMenu.forwardTarget },
                    scope: { type: 'items', ids: [message.id] },
                  });
                  setContextMenu(null);
                }
              : undefined
          }
          onCopy={copyMessage}
          onRepeat={
            onRepeatMessage && messageCanRepeat(activeContextMenu.message)
              ? (message) => void repeatMessageFor(message)
              : undefined
          }
          repeatBlockedReason={
            sendGateReason || (sending || repeating ? '正在发送消息，请稍候' : null)
          }
          onForward={
            onForwardMessages
              ? (message) => {
                  setContextMenu(null);
                  onForwardMessages([message], conversation);
                }
              : undefined
          }
          forwardBlockedReason={
            outgoingActionBlockReason(activeContextMenu.message) ||
            (!sendAvailable ? sendBlockedReason || 'QQ 在线能力暂不可用' : null)
          }
          onDownloadImage={downloadMessageImage}
          onSaveMedia={
            activeContextMenu.mediaTarget && messageMediaSaveSource(activeContextMenu.mediaTarget)
              ? () => {
                  const source = messageMediaSaveSource(activeContextMenu.mediaTarget!);
                  setContextMenu(null);
                  if (source) void mediaSave.run(source);
                }
              : undefined
          }
          downloadDisabled={mediaSave.disabled}
          onDelete={
            onDeleteMessage && !messageBatchBlockReason(activeContextMenu.message, 'delete')
              ? deleteMessage
              : undefined
          }
          deleteLabel={
            canDiscardFailedMessage(activeContextMenu.message) ? '移除失败消息' : '本地删除'
          }
          onViewDetails={openMessageDetails}
          onReply={restrictedSource ? undefined : startQuote}
          // 系统消息 / 缺少会话内序号不给引：菜单里那枚「引用」直接置灰并说明原因。
          replyBlockedReason={
            outgoingActionBlockReason(activeContextMenu.message) ??
            quoteBlockReason(activeContextMenu.message)
          }
          onMultiSelect={activeContextMenu.message.generatedPending ? undefined : enterSelection}
          reactionCatalog={reactionMenuOpen ? reactionChoices : undefined}
          // 贴表情仅群聊且需在线已注入的 QQ —— 不满足就置灰并说明原因。
          reactBlockedReason={messageReactionBlockedReason(activeContextMenu.message)}
          // 撤回：不是自己的消息且无群管理权限时整项不出现；否则受 2 分钟 / 越级规则。
          onRecall={
            !restrictedSource && contextRecallInfo?.show
              ? (message) => void recallMessageFor(message)
              : undefined
          }
          recallBlockedReason={contextRecallInfo?.show ? contextRecallInfo.reason : undefined}
        />
      ) : null}
      {redPacketMenu ? (
        <ConversationActionsMenu
          x={redPacketMenu.x}
          y={redPacketMenu.y}
          label="红包与礼物"
          onClose={() => setRedPacketMenu(null)}
          actions={[
            {
              label: '红包',
              icon: <AiOutlineRedEnvelope size={16} />,
              action: () => {
                setRedPacketMenu(null);
                toggleRedPacketPanel();
              },
            },
            {
              label: '礼物',
              icon: <Gift size={16} />,
              ...(conversation?.type === 'direct' || conversation?.type === 'group'
                ? {}
                : { disabled: true, reason: '礼物只支持私聊和群聊' }),
              action: () => {
                setRedPacketMenu(null);
                openGiftPanel();
              },
            },
          ]}
        />
      ) : null}
      {callMenu ? (
        <ConversationActionsMenu
          x={callMenu.x}
          y={callMenu.y}
          label="发起通话"
          onClose={() => setCallMenu(null)}
          actions={[
            {
              label: '语音通话',
              icon: <PhoneCall size={16} />,
              action: () => {
                setCallMenu(null);
                void startCall('audio');
              },
            },
            {
              label: '视频通话',
              icon: <Video size={16} />,
              action: () => {
                setCallMenu(null);
                void startCall('video');
              },
            },
          ]}
        />
      ) : null}
      {avatarMenu ? (
        <AvatarContextMenu
          onClose={() => setAvatarMenu(null)}
          state={avatarMenu}
          onAnalyze={
            !restrictedSource && conversation?.type === 'group' && directory?.onAnalyzeMember
              ? (member) => {
                  setAvatarMenu(null);
                  directory.onAnalyzeMember?.(conversation, member);
                }
              : undefined
          }
          onMention={conversation?.type === 'group' ? mentionAvatar : undefined}
          onPoke={pokeAvatar}
          pokeBlockedReason={restrictedSource ? qqUnavailable : pokeBlockedReason}
          onChangeCard={startCardEdit}
          onChangeTitle={startTitleEdit}
          onKick={startKick}
          onMute={muteAvatar}
          onUnmute={() =>
            void unmuteAction.unmute().then((done) => {
              if (done) setAvatarMenu(null);
            })
          }
          onToggleAdmin={(sender, enable) => void toggleAvatarAdmin(sender, enable)}
          onAdminPermissions={(member) => {
            if (conversation?.type !== 'group') return;
            const uid = groupTargetUid(member);
            const groupId = Number(conversation.group.identityValue);
            if (!uid || !Number.isSafeInteger(groupId) || groupId <= 0) return;
            setAvatarMenu(null);
            setAdminEditor({
              groupId,
              uid,
              name: displayUserName(member),
              anchor: avatarMenu.anchor,
            });
          }}
          showChangeCard={!restrictedSource && (avatarMenuFlags?.showChangeCard ?? false)}
          showChangeTitle={
            !restrictedSource &&
            Boolean(avatarMenuFlags?.showChangeTitle) &&
            Boolean(onChangeGroupMemberTitle)
          }
          showKick={
            restrictedSource
              ? Boolean(avatarMenu.sender.clone && onKickGroupMember)
              : (avatarMenuFlags?.showKick ?? false)
          }
          showMute={!restrictedSource && (avatarMenuFlags?.showMute ?? false)}
          showUnmute={
            !conversation?.generated && Boolean(avatarMenuFlags?.showMute) && unmuteAction.muted
          }
          unmuteBlockedReason={
            unmuteAction.available ? null : unmuteAction.busy ? '正在解除禁言' : '当前无法解除禁言'
          }
          showSetAdmin={!restrictedSource && (avatarMenuFlags?.showSetAdmin ?? false)}
          showUnsetAdmin={!restrictedSource && (avatarMenuFlags?.showUnsetAdmin ?? false)}
          moderationBlockedReason={
            restrictedSource
              ? !sendAvailable
                ? sendBlockedReason || '当前无法移除成员'
                : undefined
              : moderationBlockedReason
          }
        />
      ) : null}
      {tabActive &&
      adminEditor &&
      adminEditor.anchor?.isConnected !== false &&
      conversation?.type === 'group' &&
      adminEditor.groupId === Number(conversation.group.identityValue) ? (
        <GroupAdminPermissionsPopover
          key={`${adminEditor.groupId}:${adminEditor.uid}`}
          groupId={adminEditor.groupId}
          targetUid={adminEditor.uid}
          name={adminEditor.name}
          anchor={adminEditor.anchor}
          onClose={() => setAdminEditor(null)}
        />
      ) : null}
      {messageDetails && messageDetails.scope === messageDetailsScope ? (
        <MessageDetails
          key={messageDetails.selection.message.id}
          selection={messageDetails.selection}
          conversation={conversation ?? undefined}
          user={user}
          target={messageDetails.target}
          onEdited={onMessageRecordEdited}
          isSender={isSelfIdentity(
            new Set(selfIdentityValues(user)),
            messageDetails.selection.message.senderId,
          )}
          onClose={() => setMessageDetails(null)}
        />
      ) : null}
    </section>
  );
  const gallery = (
    <ChatMediaGallery
      key={conversation?.id}
      scopeKey={conversation?.id}
      conv={
        conversation?.type === 'group'
          ? conversation.group.identityValue
          : conversation?.type === 'direct'
            ? conversation.otherUser.id
            : ''
      }
      kind={conversation?.type === 'group' ? 'group' : 'c2c'}
      paged={Boolean(
        conversation &&
          !restrictedSource &&
          conversation.type !== 'merged' &&
          !conversation.id.startsWith('dataline:') &&
          conversation.id !== 'weq-assistant',
      )}
      messages={mediaGalleryMessages}
    >
      <ReplyJumpContext.Provider value={jumpToSeq}>{pane}</ReplyJumpContext.Provider>
    </ChatMediaGallery>
  );
  return (
    <ConversationEntryTransition
      scope={conversationScope}
      active={tabActive}
      waiting={waitingForEntry}
      scrollRef={messageScrollRef}
      contentRef={timelineContentRef}
    >
      {gallery}
    </ConversationEntryTransition>
  );
}

export function ConfirmDialog({
  title,
  onCancel,
  onConfirm,
}: {
  title: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <OverlayLayer
      className={cn('confirm-dialog-scrim')}
      onClose={onCancel}
      dismissOnOutside={false}
    >
      <section
        className={cn('confirm-dialog')}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
      >
        <strong>{title}</strong>
        <div className={cn('confirm-dialog-actions')}>
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="button" data-weq-dialog-confirm onClick={onConfirm}>
            确定
          </button>
        </div>
      </section>
    </OverlayLayer>
  );
}

function NewMessagePill({
  active,
  ariaLabel,
  children,
}: {
  active: boolean;
  ariaLabel: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useSurfaceRemovalFade(ref, { enabled: active });
  return (
    <div ref={ref} className="new-message-pill" role="group" aria-label={ariaLabel}>
      {children}
    </div>
  );
}

function ComposerPlusPanel({
  panelRef,
  actions,
  context,
  onAction,
}: {
  panelRef: RefObject<HTMLDivElement | null>;
  actions: ComposerButtonAction[];
  context: ComposerActionContext;
  onAction: (action: ComposerButtonAction) => void;
}) {
  const pageSize = 8;
  const pageCount = Math.ceil(actions.length / pageSize);
  const rootRef = useRef<HTMLDivElement>(null);
  useSurfaceRemovalFade(rootRef);

  return (
    <div
      className={cn('composer-plus-panel', pageCount <= 1 && 'single-page')}
      data-weq-surface-motion="enter"
      ref={(node) => {
        rootRef.current = node;
        panelRef.current = node;
      }}
    >
      <div className={cn('composer-plus-grid')}>
        {actions.map((action) => {
          const Icon = action.icon;
          return (
            <button
              key={action.id}
              type="button"
              title={action.label}
              disabled={isComposerActionDisabled(action, context)}
              onClick={() => onAction(action)}
            >
              <span>
                <Icon size={28} />
              </span>
              <strong>{action.label}</strong>
            </button>
          );
        })}
      </div>
      {pageCount > 1 ? (
        <div className={cn('composer-plus-dots')} aria-hidden="true">
          {Array.from({ length: pageCount }).map((_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
            <span className={cn(index === 0 && 'active')} key={index} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MentionMenu({
  atAll,
  menu,
  menuRef,
  onActiveIndexChange,
  onSelect,
  onLoadMore,
}: {
  atAll: AtAllMentionState;
  menu: MentionMenuState;
  menuRef: RefObject<HTMLDivElement | null>;
  onActiveIndexChange: (activeIndex: number) => void;
  onSelect: (member: GroupMember) => void;
  onLoadMore?: () => void;
}) {
  const singleColumn = useMobileWebLayout();
  useSurfaceRemovalFade(menuRef);
  return (
    <div
      className={cn('mention-menu')}
      ref={menuRef}
      data-weq-surface-motion="enter"
      role="listbox"
      aria-label="提及群成员"
    >
      {menu.members.length ? (
        <WindowedList
          items={menu.members}
          rowHeight={singleColumn ? 58 : 42}
          height={320}
          itemKey={(member) => member.id}
          resetKey={menu.query}
          scrollAlign="nearest"
          scrollToKey={menu.keyboardScroll?.id}
          scrollRevision={menu.keyboardScroll?.revision}
          onNearEnd={onLoadMore}
          nearEndOffset={80}
          renderItem={(member, index) => (
            <button
              role="option"
              aria-selected={
                index === menu.activeIndex && (member.id !== 'all' || atAll.selectable)
              }
              aria-disabled={member.id === 'all' && !atAll.selectable}
              disabled={member.id === 'all' && !atAll.selectable}
              title={member.id === 'all' ? atAll.detail : undefined}
              type="button"
              className={cn(index === menu.activeIndex && 'active')}
              onMouseMove={() => {
                if (menu.activeIndex !== index) onActiveIndexChange(index);
              }}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => onSelect(member)}
            >
              {member.id === 'all' ? (
                <span className="mention-all-icon" aria-hidden="true">
                  <UsersRound size={20} />
                </span>
              ) : (
                <Avatar
                  name={displayUserName(member)}
                  avatarUrl={member.avatarUrl}
                  seed={member.identityValue}
                />
              )}
              <span className={cn('mention-member-name')}>{displayUserName(member)}</span>
              {member.id === 'all' ? (
                <span className="mention-all-quota" aria-label={atAll.detail}>
                  {atAll.summary}
                </span>
              ) : member.role !== 'member' || member.kind === 'bot' ? (
                <span className={cn('mention-member-trailing')}>
                  {member.role !== 'member' ? (
                    <small
                      className={cn(
                        'mention-role-badge',
                        member.role === 'owner' ? 'owner' : 'admin',
                      )}
                    >
                      {member.role === 'owner' ? '群主' : '管理'}
                    </small>
                  ) : null}
                  {member.kind === 'bot' ? (
                    <span
                      className={cn('bot-badge mention-bot-badge')}
                      aria-label="机器人"
                      title="机器人"
                    >
                      <Bot size={12} strokeWidth={2.4} />
                    </span>
                  ) : null}
                </span>
              ) : null}
            </button>
          )}
        />
      ) : (
        <span className="mention-member-empty">暂无匹配成员</span>
      )}
    </div>
  );
}

function ComposerToolbarActionButton({
  action,
  className,
  context,
  iconSize,
  onClick,
}: {
  action: ComposerButtonAction;
  className?: string;
  context: ComposerActionContext;
  iconSize: number;
  onClick: (action: ComposerButtonAction) => void;
}) {
  const Icon = action.icon;

  return (
    <button
      className={className}
      type="button"
      title={action.label}
      aria-label={action.label}
      disabled={isComposerActionDisabled(action, context)}
      onClick={() => onClick(action)}
    >
      <Icon size={iconSize} />
    </button>
  );
}
